from __future__ import annotations

import argparse
import json
import re
import secrets
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlparse

try:
    from .data_contract import ALGORITHM_VERSION, validate_data
    from .local_store import LocalStore, RevisionConflict, atomic_write, file_lock, read_json
except ImportError:
    from data_contract import ALGORITHM_VERSION, validate_data
    from local_store import LocalStore, RevisionConflict, atomic_write, file_lock, read_json

ROOT = Path(__file__).resolve().parents[1]
DATA_PATH = ROOT / ".gasreport" / "state.json"
TARGET_WORKBOOK_PATTERN = re.compile(r"^特气每日用量记录表2026年最新版(?:\s*\(\d+\))?\.(xlsx|xlsm|xls)$", re.I)
MAX_WORKBOOK_BYTES = 50 * 1024 * 1024
MAX_JSON_BODY_BYTES = 40 * 1024 * 1024
DATA_ALGORITHM_VERSION = ALGORITHM_VERSION
STATIC_FILES = {
    "/index.html", "/src/app.js", "/src/styles.css", "/src/data-contract.js",
    "/src/data-store.js", "/src/consumption-engine.js", "/src/encyclopedia-data.js",
    "/src/vendor/xlsx.full.min.js", "/src/vendor/echarts.min.js",
}


class GasReportServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, *, root=ROOT, store_path=DATA_PATH):
        self.root = Path(root).resolve()
        self.store = LocalStore(Path(store_path), self.root / "src" / "data.js")
        self.config_path = Path(store_path).with_name("source.json")
        self.csrf_token = secrets.token_urlsafe(32)
        super().__init__(address, GasReportHandler)

    def source_directory(self):
        try:
            config = read_json(self.config_path)
            value = config.get("sourceDirectory") if isinstance(config, dict) else None
            return Path(value) if isinstance(value, str) and value else None
        except (OSError, ValueError):
            return None

    def set_source_directory(self, directory):
        with file_lock(self.config_path.with_suffix(".lock")):
            atomic_write(self.config_path, json.dumps({"sourceDirectory": str(directory)}, ensure_ascii=False).encode())


class GasReportHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(args[2].root), **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
        super().end_headers()

    def trusted_request(self, *, api=False, mutation=False):
        port = self.server.server_port
        host = self.headers.get("Host", "").lower()
        if host not in {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}:
            self.write_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "untrusted host"})
            return False
        origin = self.headers.get("Origin")
        site = self.headers.get("Sec-Fetch-Site")
        if (origin and origin != f"http://{host}") or (api and site not in {None, "same-origin", "none"}):
            self.write_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "same-origin requests only"})
            return False
        # Cross-origin simple requests and script tags cannot supply this header.
        if api and self.headers.get("X-GasReport-Request") != "1":
            self.write_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "missing application request header"})
            return False
        if mutation and (self.headers.get_content_type() != "application/json" or not secrets.compare_digest(self.headers.get("X-GasReport-CSRF", "").encode(), self.server.csrf_token.encode())):
            self.write_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "invalid request token or content type"})
            return False
        return True

    def do_OPTIONS(self):
        self.send_error(HTTPStatus.FORBIDDEN)

    def do_HEAD(self):
        if not self.trusted_request():
            return
        if not self.static_path():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        super().do_HEAD()

    def static_path(self):
        path = unquote(urlparse(self.path).path)
        if path == "/":
            path = "/index.html"
        if path not in STATIC_FILES:
            return False
        target = (self.server.root / path.lstrip("/")).resolve()
        if not target.is_relative_to(self.server.root) or not target.is_file():
            return False
        self.path = path
        return True

    def do_GET(self):
        path = urlparse(self.path).path
        if not self.trusted_request(api=path.startswith("/api/")):
            return
        try:
            if path == "/api/data":
                self.write_json(HTTPStatus.OK, {"ok": True, **self.server.store.load()})
                return
            if path == "/api/status":
                directory = self.server.source_directory()
                try:
                    latest = self.latest_workbook(directory)
                    warning = None
                except OSError:
                    latest, warning = None, "来源目录不可读取，请重新选择"
                self.write_json(HTTPStatus.OK, {
                    "ok": True, "csrfToken": self.server.csrf_token,
                    "sourceDirectory": str(directory) if directory else None,
                    "latestWorkbook": self.file_payload(latest), "warning": warning,
                })
                return
            if path == "/api/latest-workbook":
                directory = self.server.source_directory()
                if not directory:
                    self.write_json(HTTPStatus.CONFLICT, {"ok": False, "error": "尚未选择来源目录"})
                    return
                latest = self.latest_workbook(directory)
                if not latest:
                    self.write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "所选目录未找到目标表格"})
                    return
                with latest.open("rb") as handle:
                    body = handle.read(MAX_WORKBOOK_BYTES + 1)
                if len(body) > MAX_WORKBOOK_BYTES:
                    self.write_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": "Excel 文件超过 50 MB"})
                    return
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("X-File-Name", quote(latest.name))
                self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(latest.name)}")
                self.end_headers()
                self.wfile.write(body)
                return
            if not self.static_path():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            super().do_GET()
        except (ValueError, OSError) as error:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(error)})

    def do_POST(self):
        if not self.trusted_request(api=True, mutation=True):
            return
        try:
            path = urlparse(self.path).path
            payload = self.read_json_body()
            if path == "/api/source-directory":
                raw = payload.get("path")
                if not isinstance(raw, str) or not raw.strip():
                    raise ValueError("请选择有效目录")
                directory = Path(raw).expanduser().resolve()
                if not directory.is_dir():
                    raise ValueError("请选择有效目录")
                latest = self.latest_workbook(directory)
                self.server.set_source_directory(directory)
                self.write_json(HTTPStatus.OK, {"ok": True, "sourceDirectory": str(directory), "latestWorkbook": self.file_payload(latest)})
            elif path == "/api/save-data":
                result = self.server.store.save(payload.get("data"), payload.get("expectedRevision"))
                self.write_json(HTTPStatus.OK, result)
            else:
                self.write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "unknown endpoint"})
        except RevisionConflict as error:
            self.write_json(HTTPStatus.CONFLICT, {"ok": False, "conflict": True, "error": str(error)})
        except (ValueError, OSError) as error:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(error)})

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_JSON_BODY_BYTES:
            raise ValueError("请求为空或超过大小限制")
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("请求必须为 JSON 对象")
        return payload

    @staticmethod
    def matching_workbooks(directory):
        files = [path for path in directory.iterdir() if TARGET_WORKBOOK_PATTERN.fullmatch(path.name) and not path.name.startswith("~$") and path.is_file()]
        return sorted(files, key=lambda path: (path.stat().st_mtime, path.name), reverse=True)

    @classmethod
    def latest_workbook(cls, directory):
        return next(iter(cls.matching_workbooks(directory)), None) if directory else None

    @staticmethod
    def file_payload(path):
        if path is None:
            return None
        info = path.stat()
        return {"name": path.name, "lastModified": int(info.st_mtime * 1000), "size": info.st_size}

    validate_data = staticmethod(validate_data)

    def write_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description="Serve GasReport locally with private, revisioned storage.")
    parser.add_argument("--host", choices=["127.0.0.1", "localhost"], default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--source-dir", default="")
    args = parser.parse_args()
    server = GasReportServer((args.host, args.port))
    if args.source_dir:
        directory = Path(args.source_dir).expanduser().resolve()
        if not directory.is_dir():
            parser.error("--source-dir 必须是有效目录")
        server.set_source_directory(directory)
    print(f"GasReport server: http://{args.host}:{server.server_port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
