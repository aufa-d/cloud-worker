"""
Pure-stdlib media MIME, atomic MD5-dedup file I/O, and native filename helpers for GGXView.
Zero third-party dependencies so lightweight runners (e.g. ubuntu-latest GitHub Scenes Sync)
can import server/indexer.py without UnityPy, Pillow, or FMOD installed.
"""
from __future__ import annotations

import hashlib
import os
import re
import threading
import time
from pathlib import Path, PurePosixPath
from typing import Dict, Tuple

MIME_BY_EXT: Dict[str, str] = {
    # Web UI & fonts
    ".html": "text/html",
    ".htm": "text/html",
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".xml": "application/xml",
    ".wasm": "application/wasm",
    ".otf": "font/otf",
    ".ttf": "font/ttf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    # Media & game assets
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".txt": "text/plain",
    ".atlas": "text/plain",
    ".skel": "application/octet-stream",
}

_FSYNC_EXTS = {
    ".txt", ".md", ".csv", ".tsv", ".log", ".json", ".jsonl", ".gz", ".etag",
    ".py", ".pyc", ".pyw", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
    ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg", ".yaml", ".yml",
    ".ini", ".cfg", ".toml", ".sh", ".bat", ".cmd", ".ps1", ".sql", ".atlas",
}

_PART_PREFIX = ".ggxpart-"


def media_type_for_path(path: Path) -> str:
    return MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")


def md5_bytes(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(131072)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _new_part_path(dest: Path) -> Path:
    """Short sibling filename in dest's own folder (same volume for atomic rename)."""
    return dest.with_name(f"{_PART_PREFIX}{os.getpid()}-{threading.get_ident()}-{os.urandom(4).hex()}")


def _should_fsync(dest: Path) -> bool:
    mode = (os.environ.get("GGX_FSYNC_WRITES") or "auto").strip().lower()
    if mode in ("1", "true", "yes", "all", "always"):
        return True
    if mode in ("0", "false", "no", "none", "off"):
        return False
    return dest.suffix.lower() in _FSYNC_EXTS


def _remove_part(part: Path) -> None:
    try:
        if part.exists():
            part.unlink()
    except OSError:
        pass


def _finalize_part_file(part: Path, dest: Path, existed: bool) -> None:
    """Atomically replace dest in place with transient Windows WinError 5/32 retry."""
    for attempt in range(5):
        try:
            os.replace(str(part), str(dest))
            return
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(0.05 * (attempt + 1))


def cleanup_part_files(root: Path, recursive: bool = True) -> int:
    """Delete leftover .ggxpart-* files from an interrupted import/write."""
    removed = 0
    if not root.is_dir():
        return 0
    if recursive:
        for dirpath, _dirnames, filenames in os.walk(root):
            for fn in filenames:
                if not fn.startswith(_PART_PREFIX):
                    continue
                try:
                    os.unlink(os.path.join(dirpath, fn))
                    removed += 1
                except OSError:
                    pass
    else:
        try:
            with os.scandir(root) as it:
                for entry in it:
                    if entry.is_file() and entry.name.startswith(_PART_PREFIX):
                        try:
                            os.unlink(entry.path)
                            removed += 1
                        except OSError:
                            pass
        except OSError:
            pass
    return removed


def write_bytes_if_changed(dest: Path, data: bytes) -> Tuple[str, str]:
    """
    Atomically create/replace dest with MD5 deduplication.
    Returns (status, md5_hex) where status is 'created', 'updated', or 'skipped'.
    """
    new_md5 = md5_bytes(data)
    existed = dest.is_file()
    if existed:
        try:
            if md5_file(dest) == new_md5:
                return "skipped", new_md5
        except OSError:
            pass
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = _new_part_path(dest)
    try:
        with part.open("wb") as fh:
            fh.write(data)
            fh.flush()
            if _should_fsync(dest):
                os.fsync(fh.fileno())
        _finalize_part_file(part, dest, existed)
    finally:
        _remove_part(part)
    return ("updated" if existed else "created"), new_md5


def copy_file_if_changed(src: Path, dest: Path) -> Tuple[str, str]:
    """
    Atomically copy src to dest with MD5 deduplication using a same-folder sibling file.
    Returns (status, md5_hex) where status is 'created', 'updated', or 'skipped'.
    """
    src_md5 = md5_file(src)
    existed = dest.is_file()
    if existed:
        try:
            if md5_file(dest) == src_md5:
                return "skipped", src_md5
        except OSError:
            pass
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = _new_part_path(dest)
    try:
        h = hashlib.md5()
        with src.open("rb") as rf, part.open("wb") as wf:
            while True:
                chunk = rf.read(131072)
                if not chunk:
                    break
                wf.write(chunk)
                h.update(chunk)
            wf.flush()
            if _should_fsync(dest):
                os.fsync(wf.fileno())
        if h.hexdigest() != src_md5:
            raise OSError(f"Source changed while copying: {src}")
        _finalize_part_file(part, dest, existed)
    finally:
        _remove_part(part)
    return ("updated" if existed else "created"), src_md5


def native_filename_for_key(asset_key: str, ext: str = ".png") -> str:
    """Return the exact native filename (e.g. 'ICV/102301' -> '102301.png') for downloads."""
    parts = [p for p in PurePosixPath(asset_key.replace("\\", "/")).parts if p not in ("", ".", "..", "/")]
    base = parts[-1] if parts else "asset"
    base = re.sub(r'[<>:"/\\|?*]+', "_", base).strip() or "asset"
    if ext and Path(base).suffix.lower() != ext.lower():
        return f"{Path(base).stem}{ext}" if Path(base).suffix else f"{base}{ext}"
    return base
