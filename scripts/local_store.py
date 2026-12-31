"""Locked compare-and-swap snapshots shared by the server and offline importer."""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

try:
    from .data_contract import MAX_DATA_BYTES, validate_data
except ImportError:
    from data_contract import MAX_DATA_BYTES, validate_data


class RevisionConflict(ValueError):
    pass


TARGET_WORKBOOK_PATTERN = re.compile(r"^特气每日用量记录表(20[0-9]{2})年最新版(?:\s*\([0-9]+\))?\.(xlsx|xlsm|xls)$", re.I)


def matching_workbooks(directory: Path) -> list[Path]:
    """Order by business year first, then modification time within that year."""
    candidates = []
    for path in directory.iterdir():
        match = TARGET_WORKBOOK_PATTERN.fullmatch(path.name)
        if match and path.is_file():
            candidates.append((match[1], path.stat().st_mtime_ns, path.name, path))
    return [item[-1] for item in sorted(candidates, reverse=True)]


@contextmanager
def file_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            handle.seek(0, 2)
            if not handle.tell():
                handle.write(b"0")
                handle.flush()
            deadline = time.monotonic() + 10
            while True:
                try:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("本地数据正在保存，请稍后再试")
                    time.sleep(.05)
        else:
            import fcntl
            deadline = time.monotonic() + 10
            while True:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("本地数据正在保存，请稍后再试")
                    time.sleep(.05)
        try:
            yield
        finally:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)


def atomic_write(path: Path, content: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".gasreport-", delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        # Replacement either commits the complete file or leaves the old one intact.
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def read_json(path: Path):
    with path.open("rb") as handle:
        raw = handle.read(MAX_DATA_BYTES + 1)
    if len(raw) > MAX_DATA_BYTES:
        raise ValueError("本地数据超过 64 MiB，已停止加载")
    return json.loads(raw)


def encode_snapshot(snapshot: dict) -> bytes:
    encoded = json.dumps(snapshot, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()
    if len(encoded) > MAX_DATA_BYTES:
        raise ValueError("解析数据超过 64 MiB，拒绝覆盖缓存")
    return encoded


def read_legacy(path: Path):
    if not path.exists():
        return None
    with path.open("rb") as handle:
        raw = handle.read(MAX_DATA_BYTES + 1)
    if len(raw) > MAX_DATA_BYTES:
        raise ValueError("旧缓存超过 64 MiB")
    text = raw.decode("utf-8").strip()
    prefix = "window.GAS_REPORT_DATA = "
    if not text.startswith(prefix):
        raise ValueError("旧缓存格式无效")
    data = json.loads(text[len(prefix):].removesuffix(";"))
    if data is None or (isinstance(data, dict) and data.get("gases") == []):
        return None
    validate_data(data, allow_legacy=True)
    return data


class LocalStore:
    def __init__(self, path: Path, legacy_path: Path | None = None):
        self.path = path
        self.backup = path.with_suffix(".backup.json")
        self.lock = path.with_suffix(".lock")
        self.legacy_path = legacy_path
        self.corrections_path = path.with_name("reading-corrections.json")

    @staticmethod
    def validate_snapshot(snapshot):
        if not isinstance(snapshot, dict) or snapshot.get("storageVersion") != 1 or type(snapshot.get("revision")) is not int or not 1 <= snapshot["revision"] <= 9_007_199_254_740_991 or "data" not in snapshot:
            raise ValueError("本地快照格式无效")
        if snapshot.get("data") is not None:
            validate_data(snapshot["data"], allow_legacy=True)
        return snapshot

    def _read(self):
        if self.path.exists():
            try:
                return self.validate_snapshot(read_json(self.path)), None
            except (ValueError, OSError):
                return self._recover()
        if self.backup.exists():
            return self._recover()
        try:
            legacy = read_legacy(self.legacy_path) if self.legacy_path else None
        except (ValueError, OSError):
            warning = "旧缓存无法迁移，原文件已保留，请重新导入 Excel。"
            snapshot = dict(storageVersion=1, revision=1, data=None, warning=warning)
            atomic_write(self.path, encode_snapshot(snapshot))
            return snapshot, warning
        if legacy:
            warning = None
            if self.corrections_path.exists():
                original_corrections = legacy['dataCorrections'][:]
                try:
                    corrections = read_json(self.corrections_path)
                    if not isinstance(corrections, list) or not all(isinstance(item, dict) for item in corrections):
                        raise ValueError("本地修正配置格式无效")
                    existing = {(item['id'].upper(), item['date']) for item in original_corrections}
                    for item in corrections:
                        if not isinstance(item.get('id'), str) or not isinstance(item.get('date'), str):
                            raise ValueError("本地修正配置格式无效")
                        key = item['id'].upper(), item['date']
                        if key not in existing:
                            legacy['dataCorrections'].append(item)
                            existing.add(key)
                    validate_data(legacy, allow_legacy=True)
                except (ValueError, OSError):
                    legacy['dataCorrections'] = original_corrections
                    warning = "本地修正配置无效，未应用该配置；旧数据已保留，请检查修正文件。"
            snapshot = dict(storageVersion=1, revision=1, data=legacy, warning=warning)
            atomic_write(self.path, encode_snapshot(snapshot))
            return snapshot, warning
        return dict(storageVersion=1, revision=0, data=None), None

    def _recover(self):
        try:
            backup = self.validate_snapshot(read_json(self.backup))
        except (OSError, ValueError):
            backup = {"revision": 0, "data": None}
        revision = max(time.time_ns() // 1_000_000, backup["revision"] + 1)
        if self.path.exists():
            import shutil
            shutil.copy2(self.path, self.path.with_name(self.path.name + f".corrupt-{revision}"))
        warning = "缓存损坏，已恢复上一份有效备份；请核对最新日期。" if backup["data"] is not None else "缓存损坏，已隔离保留原文件，请重新导入 Excel。"
        snapshot = dict(storageVersion=1, revision=revision, data=backup["data"], warning=warning)
        atomic_write(self.path, encode_snapshot(snapshot))
        return snapshot, warning

    def load(self):
        with file_lock(self.lock):
            snapshot, warning = self._read()
            return {**snapshot, "warning": warning or snapshot.get("warning")}

    def save(self, data, expected_revision):
        validate_data(data)
        if type(expected_revision) is not int or not 0 <= expected_revision < 9_007_199_254_740_991:
            raise RevisionConflict("缺少数据修订号，请重新加载应用")
        with file_lock(self.lock):
            current, warning = self._read()
            if expected_revision != current["revision"]:
                raise RevisionConflict("本地数据已被其他页面更新，本次未覆盖。请重新加载后再操作。")
            snapshot = dict(storageVersion=1, revision=current["revision"] + 1, data=data)
            encoded = encode_snapshot(snapshot)
            if current["data"] is not None:
                atomic_write(self.backup, encode_snapshot(current))
            atomic_write(self.path, encoded)
            return {"ok": True, "revision": snapshot["revision"]}
