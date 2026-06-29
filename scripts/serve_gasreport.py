from __future__ import annotations

import argparse
import json
import re
import tempfile
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse


ROOT = Path(__file__).resolve().parents[1]
DATA_PATH = ROOT / "src" / "data.js"
TARGET_WORKBOOK_PATTERN = re.compile(r"^特气每日用量记录表2026年最新版(?:\s*\(\d+\))?\.(xlsx|xlsm|xls)$", re.I)
SOURCE_DIRECTORY: Path | None = None
MAX_WORKBOOK_BYTES = 50 * 1024 * 1024
MAX_JSON_BODY_BYTES = 40 * 1024 * 1024


class GasReportHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def do_OPTIONS(self) -> None:
        # The local API is intentionally same-origin. Enabling CORS here would
        # let arbitrary websites read the generated gas data from localhost.
        self.send_error(HTTPStatus.FORBIDDEN)

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/status":
            latest = self.latest_workbook(SOURCE_DIRECTORY) if SOURCE_DIRECTORY else None
            self.write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "dataPath": str(DATA_PATH),
                    "dataExists": DATA_PATH.exists(),
                    "sourceDirectory": str(SOURCE_DIRECTORY) if SOURCE_DIRECTORY else None,
                    "latestWorkbook": self.file_payload(latest) if latest else None,
                },
            )
            return
        if path == "/api/latest-workbook":
            if not SOURCE_DIRECTORY:
                self.write_json(HTTPStatus.CONFLICT, {"ok": False, "error": "source directory is not configured"})
                return
            latest = self.latest_workbook(SOURCE_DIRECTORY)
            if not latest:
                self.write_json(
                    HTTPStatus.NOT_FOUND,
                    {"ok": False, "error": f"no matching workbook in {SOURCE_DIRECTORY}"},
                )
                return
            if latest.stat().st_size > MAX_WORKBOOK_BYTES:
                self.write_json(
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                    {"ok": False, "error": "Excel file exceeds the 50 MB limit"},
                )
                return
            body = latest.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(latest.name)}")
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/source-directory":
            self.handle_source_directory()
            return
        if path != "/api/save-data":
            self.write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "unknown endpoint"})
            return

        try:
            payload = self.read_json_body()
            data = payload.get("data")
            if not isinstance(data, dict):
                raise ValueError("payload.data must be an object")
            self.validate_data(data)
            self.write_data_js(data)
            self.write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "savedPath": str(DATA_PATH),
                    "sourceWorkbook": data.get("sourceWorkbook"),
                    "latestReadingDate": (data.get("overview") or {}).get("latestReadingDate"),
                },
            )
        except Exception as error:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(error)})

    def handle_source_directory(self) -> None:
        global SOURCE_DIRECTORY
        try:
            payload = self.read_json_body()
            raw_path = payload.get("path")
            if not isinstance(raw_path, str) or not raw_path.strip():
                raise ValueError("path is required")
            directory = Path(raw_path).expanduser().resolve()
            if not directory.exists() or not directory.is_dir():
                raise ValueError(f"not a directory: {directory}")
            SOURCE_DIRECTORY = directory
            latest = self.latest_workbook(directory)
            self.write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "sourceDirectory": str(directory),
                    "latestWorkbook": self.file_payload(latest) if latest else None,
                },
            )
        except Exception as error:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(error)})

    def read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            raise ValueError("empty request body")
        if length > MAX_JSON_BODY_BYTES:
            raise ValueError("request body is too large")
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("request body must be a JSON object")
        return payload

    @staticmethod
    def matching_workbooks(directory: Path) -> list[Path]:
        files = [
            path
            for path in directory.iterdir()
            if path.is_file() and not path.name.startswith("~$") and TARGET_WORKBOOK_PATTERN.match(path.name)
        ]
        return sorted(files, key=lambda path: (path.stat().st_mtime, path.name), reverse=True)

    @classmethod
    def latest_workbook(cls, directory: Path | None) -> Path | None:
        if not directory:
            return None
        files = cls.matching_workbooks(directory)
        return files[0] if files else None

    @staticmethod
    def file_payload(path: Path | None) -> dict[str, Any] | None:
        if not path:
            return None
        stat = path.stat()
        return {
            "name": path.name,
            "path": str(path),
            "lastModified": int(stat.st_mtime * 1000),
            "size": stat.st_size,
        }

    @staticmethod
    def validate_data(data: dict[str, Any]) -> None:
        required = ["sourceWorkbook", "overview", "gases", "daily", "inventory", "units", "months", "years"]
        missing = [key for key in required if key not in data]
        if missing:
            raise ValueError(f"missing required data keys: {', '.join(missing)}")
        if not isinstance(data["daily"], list) or not data["daily"]:
            raise ValueError("daily data is empty")
        if not isinstance(data["gases"], list) or not data["gases"]:
            raise ValueError("gas data is empty")

    @staticmethod
    def write_data_js(data: dict[str, Any]) -> None:
        DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
        content = "window.GAS_REPORT_DATA = "
        content += json.dumps(data, ensure_ascii=False, indent=2)
        content += ";\n"
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=DATA_PATH.parent, delete=False) as temp:
            temp.write(content)
            temp_path = Path(temp.name)
        temp_path.replace(DATA_PATH)

    def write_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> int:
    global SOURCE_DIRECTORY
    parser = argparse.ArgumentParser(description="Serve GasReport and persist imported data to src/data.js.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--source-dir", default="", help="Optional DingTalk download directory to scan for the latest workbook")
    args = parser.parse_args()
    if args.source_dir:
        SOURCE_DIRECTORY = Path(args.source_dir).expanduser().resolve()

    server = ThreadingHTTPServer((args.host, args.port), GasReportHandler)
    print(f"GasReport server: http://{args.host}:{args.port}/")
    print(f"Persist target: {DATA_PATH}")
    if SOURCE_DIRECTORY:
        print(f"Source directory: {SOURCE_DIRECTORY}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping GasReport server.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
