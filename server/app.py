"""
GGXView FastAPI backend server.
Serves:
  - Game engine assets (Fonts, UI textures) from /engine
  - Persistent imported Spine / Audio (.ogg/.wav) / Images / Direct Media from /data
  - Web UI static assets from /web and /
  - REST APIs under /api/* including flexible Import & native folder picker
Source unity_data/ and local_data/ folders are strictly read-only during Import
and are never needed at runtime after import.
"""

from __future__ import annotations

import gzip
import hashlib
import ipaddress
import json
import mimetypes
import os
import re
import sys
import threading
from pathlib import Path
from typing import Any, Dict, FrozenSet, List, Optional, Set, Tuple
from urllib.parse import urlsplit

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = Path(__file__).resolve().parent
WEB_DIR = ROOT_DIR / "web"
ENGINE_DIR = ROOT_DIR / "engine_assets"
DATA_DIR = ROOT_DIR / "data"
SPINE_DATA_DIR = DATA_DIR / "spine"

if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from extractor import (
    MIME_BY_EXT,
    cleanup_part_files,
    get_audio_info_from_file,
    media_type_for_path,
    native_filename_for_key,
)

# Override broken/incomplete Windows registry MIME entries (e.g. .otf/.ttf/.woff2 -> None, .jpg -> application/jpg)
for _ext, _mime in MIME_BY_EXT.items():
    mimetypes.add_type(_mime, _ext, strict=True)
from importer import (
    GGXImporter,
    load_import_config,
    open_folder_dialog,
    validate_source_dirs,
)
from indexer import GGXIndex, IndexSnapshot


app = FastAPI(title="GGXView Asset & Scene Archive", version="0.4.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
# Note: Do NOT add GZipMiddleware (forces Transfer-Encoding: chunked on FileResponse/StaticFiles)
# or BaseHTTPMiddleware (@app.middleware("http"), wraps streaming responses in anyio task groups).
# All responses below use pure ASGI + exact Content-Length framing matching python http.server.

DATA_DIR.mkdir(parents=True, exist_ok=True)
SPINE_DATA_DIR.mkdir(parents=True, exist_ok=True)
WEB_DIR.mkdir(parents=True, exist_ok=True)
cleanup_part_files(DATA_DIR / "meta", recursive=False)

ggx_index = GGXIndex(ROOT_DIR)
ggx_importer = GGXImporter(ROOT_DIR)
_INDEX_CACHE_LOCK = threading.Lock()
# (snapshot generation, raw JSON bytes, compressed JSON bytes)
_INDEX_BYTES_CACHE: Optional[Tuple[int, bytes, Optional[bytes]]] = None
_DISABLE_GZIP = os.environ.get("GGX_DISABLE_GZIP", "").strip().lower() in ("1", "true", "yes", "on")


def _invalidate_index_gzip(*_args: Any) -> None:
    global _INDEX_BYTES_CACHE
    with _INDEX_CACHE_LOCK:
        _INDEX_BYTES_CACHE = None


def _accepts_gzip(request: Request) -> bool:
    if _DISABLE_GZIP:
        return False
    if request.query_params.get("nogz") in ("1", "true"):
        return False
    raw = (request.headers.get("accept-encoding") or "").lower()
    if not raw:
        return False
    for part in raw.split(","):
        token, *params = [p.strip() for p in part.split(";")]
        if token != "gzip":
            continue
        q = 1.0
        for p in params:
            if p.startswith("q="):
                try:
                    q = float(p[2:].strip())
                except ValueError:
                    q = 0.0
        return q > 0.0
    return False


def _index_bytes_for_snapshot(snapshot: IndexSnapshot, want_gzip: bool) -> Tuple[bytes, bool]:
    """Return cached raw/gzip JSON bytes for this exact snapshot generation."""
    global _INDEX_BYTES_CACHE
    generation = snapshot.generation
    with _INDEX_CACHE_LOCK:
        cached = _INDEX_BYTES_CACHE
        if cached is not None and cached[0] == generation:
            _, raw_b, gz_b = cached
            if not want_gzip:
                return raw_b, False
            if gz_b is not None:
                return gz_b, True
        else:
            raw_b = json.dumps(snapshot.ui_payload, ensure_ascii=False).encode("utf-8")
            gz_b = None
    if want_gzip and gz_b is None:
        gz_b = gzip.compress(raw_b, compresslevel=5)
    with _INDEX_CACHE_LOCK:
        if ggx_index.snapshot.generation == generation:
            _INDEX_BYTES_CACHE = (generation, raw_b, gz_b)
    if want_gzip and gz_b is not None:
        return gz_b, True
    return raw_b, False


ggx_index.add_publish_listener(_invalidate_index_gzip)
ggx_index.load_persistent()


# ==================== OPTIONAL REQUEST GUARD ====================
# Unrestricted by default so LAN, reverse proxies, tunnels, and custom domains work out of the box.
# Optionally set GGX_ALLOWED_HOSTS or GGX_ALLOWED_ORIGINS env vars to enforce an explicit allowlist.
_MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


def _normalize_hostname(value: str) -> str:
    return value.strip().lower().rstrip(".")


def _parse_host_header(host_header: str) -> str:
    """Return the normalized hostname from a Host header, or '' when malformed."""
    raw = (host_header or "").strip()
    if not raw or any(ch in raw for ch in ("/", "\\", "@", " ", "\t", "\r", "\n", "#", "?")):
        return ""
    try:
        parsed = urlsplit("//" + raw)
        if parsed.username is not None or parsed.password is not None:
            return ""
        _ = parsed.port  # Raises ValueError for an invalid port.
        hostname = parsed.hostname
    except ValueError:
        return ""
    return _normalize_hostname(hostname) if hostname else ""


def _load_allowed_hosts() -> FrozenSet[str]:
    raw = os.environ.get("GGX_ALLOWED_HOSTS", "")
    configured = {
        _normalize_hostname(item)
        for item in raw.split(",")
        if item.strip()
    }
    return frozenset(configured)


def _parse_origin_value(origin: str) -> Optional[Tuple[str, str]]:
    """Return (scheme, netloc) for an http(s) origin, or None when invalid."""
    raw = (origin or "").strip()
    if not raw or raw.lower() == "null":
        return None
    try:
        parsed = urlsplit(raw)
        if parsed.username is not None or parsed.password is not None:
            return None
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            return None
        if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            return None
        _ = parsed.port  # Raises ValueError for an invalid port.
    except ValueError:
        return None
    return parsed.scheme.lower(), parsed.netloc.lower()


def _load_allowed_origins() -> FrozenSet[str]:
    raw = os.environ.get("GGX_ALLOWED_ORIGINS", "")
    origins: Set[str] = set()
    for item in raw.split(","):
        if not item.strip():
            continue
        parsed = _parse_origin_value(item)
        if parsed is not None:
            origins.add(f"{parsed[0]}://{parsed[1]}")
    return frozenset(origins)


_ALLOWED_HOSTS = _load_allowed_hosts()
_ALLOWED_ORIGINS = _load_allowed_origins()


def _is_allowed_host(hostname: str) -> bool:
    if not _ALLOWED_HOSTS or "*" in _ALLOWED_HOSTS:
        return True
    return bool(hostname and hostname in _ALLOWED_HOSTS)


def _is_allowed_origin(origin: str, request: Request) -> bool:
    if not _ALLOWED_ORIGINS:
        return True
    parsed = _parse_origin_value(origin)
    if parsed is None:
        return False
    scheme, netloc = parsed
    return f"{scheme}://{netloc}" in _ALLOWED_ORIGINS


_TEXT_GZIP_EXTS = frozenset({".html", ".htm", ".css", ".js", ".mjs", ".json", ".svg", ".txt", ".xml"})
_STATIC_GZ_LOCK = threading.Lock()
# path_str -> (mtime_ns, size, gzipped_bytes)
_STATIC_GZ_CACHE: Dict[str, Tuple[int, int, bytes]] = {}


def _normalize_media_type(media_type: str) -> str:
    """Strip explicit charset suffix on text/* so Starlette does not duplicate '; charset=utf-8'."""
    base = (media_type or "application/octet-stream").split(";", 1)[0].strip().lower()
    return base or "application/octet-stream"


def _serve_exact_file(
    request: Request,
    file_path: Path,
    media_type: str,
    headers: Optional[Dict[str, str]] = None,
) -> Response:
    """Serve a file with exact Content-Length (never Transfer-Encoding: chunked), ETag/304, and HEAD support.
    Uses cached gzip bytes with explicit Content-Length for text assets when accepted and enabled.
    """
    base_headers = dict(headers or {})
    clean_mime = _normalize_media_type(media_type)
    st = file_path.stat()
    etag_base = hashlib.md5(f"{st.st_mtime_ns}:{st.st_size}".encode("ascii")).hexdigest()[:16]
    want_gz = (
        file_path.suffix.lower() in _TEXT_GZIP_EXTS
        and st.st_size >= 1024
        and _accepts_gzip(request)
    )
    etag = f'"{etag_base}-gz"' if want_gz else f'"{etag_base}"'
    base_headers["ETag"] = etag
    inm = (request.headers.get("if-none-match") or "").strip()
    if inm and (inm == etag or inm == f'W/{etag}'):
        return Response(status_code=304, headers=base_headers)

    is_head = (request.method or "").upper() == "HEAD"
    if want_gz:
        key = str(file_path)
        with _STATIC_GZ_LOCK:
            cached = _STATIC_GZ_CACHE.get(key)
            if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
                gz_bytes = cached[2]
            else:
                gz_bytes = gzip.compress(file_path.read_bytes(), compresslevel=5)
                _STATIC_GZ_CACHE[key] = (st.st_mtime_ns, st.st_size, gz_bytes)
        base_headers["Content-Encoding"] = "gzip"
        base_headers["Vary"] = "Accept-Encoding"
        base_headers["Content-Length"] = str(len(gz_bytes))
        return Response(
            content=b"" if is_head else gz_bytes,
            media_type=clean_mime,
            headers=base_headers,
        )
    base_headers["Content-Length"] = str(st.st_size)
    if is_head:
        return Response(content=b"", media_type=clean_mime, headers=base_headers)
    return FileResponse(file_path, media_type=clean_mime, headers=base_headers)


class OptionalRequestGuardMiddleware:
    """Pure ASGI optional host/origin guard (only active if GGX_ALLOWED_* env vars are set)."""

    def __init__(self, asgi_app: Any) -> None:
        self.asgi_app = asgi_app

    async def __call__(self, scope: Dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.asgi_app(scope, receive, send)
            return

        hdr_map = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers") or ()}
        if _ALLOWED_HOSTS:
            hostname = _parse_host_header(hdr_map.get("host") or "")
            if not _is_allowed_host(hostname):
                resp = JSONResponse(status_code=400, content={"detail": "Invalid host header"})
                await resp(scope, receive, send)
                return

        if (
            _ALLOWED_ORIGINS
            and (scope.get("method") or "").upper() in _MUTATING_METHODS
            and (scope.get("path") or "").startswith("/api/")
        ):
            origin = hdr_map.get("origin")
            if origin is not None:
                parsed = _parse_origin_value(origin)
                if parsed is None or f"{parsed[0]}://{parsed[1]}" not in _ALLOWED_ORIGINS:
                    resp = JSONResponse(status_code=403, content={"detail": "Origin not allowed"})
                    await resp(scope, receive, send)
                    return

        await self.asgi_app(scope, receive, send)


if _ALLOWED_HOSTS or _ALLOWED_ORIGINS:
    app.add_middleware(OptionalRequestGuardMiddleware)


def _serve_range_file(request: Request, file_path: Path, media_type: str) -> Response:
    """Serve media file cleanly with exact Content-Length and HTTP 206 Byte-Range seeking."""
    size = file_path.stat().st_size
    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
    }
    range_hdr = request.headers.get("range")
    if not range_hdr:
        return FileResponse(file_path, media_type=media_type, headers=base_headers)

    m = re.match(r"bytes=(\d*)-(\d*)", range_hdr.strip())
    if not m:
        return FileResponse(file_path, media_type=media_type, headers=base_headers)

    start_s, end_s = m.groups()
    start = int(start_s) if start_s else 0
    end = int(end_s) if end_s else size - 1
    if start >= size or end < start:
        raise HTTPException(
            status_code=416,
            detail="Requested Range Not Satisfiable",
            headers={"Content-Range": f"bytes */{size}"},
        )
    end = min(end, size - 1)
    length = end - start + 1

    def _iter_file(chunk_size: int = 65536):
        with file_path.open("rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(chunk_size, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    return StreamingResponse(
        _iter_file(),
        status_code=206,
        media_type=media_type,
        headers={
            **base_headers,
            "Content-Range": f"bytes {start}-{end}/{size}",
            "Content-Length": str(length),
        },
    )

# Exact CharacterFacialType mapping from GameUi.dll
ANIM_TYPE_MAP = {
    0: "Normal",
    1: "Shy",
    2: "Delighted",
    3: "Angry",
    4: "Sadness",
    5: "Surprise",
    6: "Confusion",
    7: "Fear",
    8: "Special",
}

COCKPIT_ANIM_MAP = {
    0: "IdlingLoop",
    1: "SequenceIn",
    2: "DamageIn",
    3: "DamageLoop",
    4: "VictoryIn",
    5: "VictoryLoop",
}

ADULT_ANIM_MAP = {
    0: "Animation_1_Loop",
    1: "Animation_2_In|Animation_2_Loop",
    2: "Animation_2_Loop",
    3: "Animation_3_In|Animation_3_Loop",
    4: "Animation_3_Loop",
    5: "Animation_4_In|Animation_4_Loop",
    6: "Animation_4_Loop",
    7: "Animation_5_In|Animation_5_Loop",
    8: "Animation_5_Loop",
}

BG_SPINE_ANIM_MAP = {
    0: "IdlingLoop",
    1: "FirstCameraIn|IdlingLoop",
    2: "SecondCameraIn|IdlingLoop",
    3: "ThirdCameraIn|IdlingLoop",
}


def _safe_scene_id(scene_id: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9_-]+", "", scene_id)
    if not clean:
        raise HTTPException(status_code=400, detail="Invalid scene_id")
    return clean


def _resolve_spine_candidate(
    asset_id: str,
    resolved_keys: Dict[str, str],
    prefer_cockpit: bool = False,
    prefer_back: bool = False,
) -> Optional[str]:
    if not asset_id:
        return None
    s = str(asset_id).strip()
    if s.startswith(("SCS/", "SCBS/", "SBSX/", "SBM/", "SBC/", "SBCV/")):
        return s if s in resolved_keys else None

    if prefer_cockpit:
        cands = [f"SBCV/{s}", f"SCBS/{s}", f"SCS/{s}s", f"SCS/{s}", f"SBC/{s}", f"SBSX/c{s}"]
    elif prefer_back:
        cands = [f"SCBS/{s}", f"SCBS/{s}s", f"SCS/{s}", f"SCS/{s}s"]
    else:
        cands = [f"SCS/{s}", f"SCS/{s}s", f"SCS/{s}c", f"SCBS/{s}", f"SBSX/{s}", f"SBSX/c{s}", f"SBC/{s}"]

    for c in cands:
        if c in resolved_keys:
            return c
    return None


def _extract_color_tag(raw: str) -> str:
    """Extract leading Unity TMP hex color from <color=#HEX> tags."""
    if not raw:
        return ""
    m = re.search(r"<color=(#[0-9a-fA-F]{3,8})>", str(raw), re.I)
    return m.group(1) if m else ""


def _clean_vn_text(text: str) -> str:
    if not text:
        return ""
    text = text.replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
    text = re.sub(r"</?(?:color|material|size)[^>]*>", "", text, flags=re.I)
    # Strip stray leading/trailing empty lines from MasterData (e.g. 40000101 ord 101) while keeping internal breaks
    text = re.sub(r"^(?:[ \t\u3000]*\r?\n)+", "", text)
    text = re.sub(r"(?:\r?\n[ \t\u3000]*)+$", "", text)
    return text


def _clean_talk_text(text: str) -> str:
    if not text:
        return ""
    text = str(text).replace("\\n", "\n")
    text = text.replace("@T_Commander", "@Commander")
    text = text.replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
    return text.strip()


def _pick_frame_speaker_slot(slots_resolved: List[dict], speaker_idx_list: Optional[List[int]]) -> Optional[dict]:
    """Choose the primary active character/cockpit slot matching GameUi SpeakerTypes (1..5=Char, 6..10=Cockpit)."""
    if not slots_resolved:
        return None
    if speaker_idx_list:
        for sp_code in speaker_idx_list:
            if not isinstance(sp_code, int) or sp_code <= 0:
                continue
            target_slot = f"Character{sp_code}" if sp_code <= 5 else f"Cockpit{sp_code - 5}"
            hit = next((s for s in slots_resolved if s.get("slot") == target_slot), None)
            if hit:
                return hit
        for s in slots_resolved:
            if s.get("hasMove"):
                return s
    center = next((s for s in slots_resolved if s.get("x", 0) == 0), None)
    return center or slots_resolved[0]


@app.api_route("/", methods=["GET", "HEAD"], response_class=HTMLResponse)
def serve_root(request: Request):
    index_html = WEB_DIR / "index.html"
    if not index_html.is_file():
        raise HTTPException(status_code=404, detail="web/index.html not found")
    return _serve_exact_file(
        request,
        index_html,
        media_type="text/html",
        headers={"Cache-Control": "no-cache"},
    )


@app.api_route("/web/{rel_path:path}", methods=["GET", "HEAD"])
def serve_web_asset(request: Request, rel_path: str):
    web_root = WEB_DIR.resolve()
    target = (web_root / rel_path).resolve()
    try:
        target.relative_to(web_root)
    except ValueError:
        raise HTTPException(status_code=403, detail="Forbidden")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Web asset not found")
    return _serve_exact_file(
        request,
        target,
        media_type=media_type_for_path(target),
        headers={"Cache-Control": "no-cache"},
    )


@app.api_route("/api/ping", methods=["GET", "HEAD"])
def api_ping():
    return {"ok": True}


@app.get("/api/health")
def api_health():
    snap = ggx_index.snapshot
    stats = snap.ui_payload.get("stats", {})
    return {
        "ok": True,
        "hasImportedData": snap.has_imported_data,
        "dataDir": str(DATA_DIR),
        "resolvedKeys": len(snap.resolved_keys),
        "stats": stats,
        "importing": ggx_importer.is_running(),
    }


@app.api_route("/api/index", methods=["GET", "HEAD"])
def api_index(request: Request):
    snap = ggx_index.snapshot
    if not snap.ui_payload:
        ggx_index.load_persistent()
        snap = ggx_index.snapshot
    payload_bytes, is_gz = _index_bytes_for_snapshot(snap, want_gzip=_accepts_gzip(request))
    hdrs: Dict[str, str] = {
        "Content-Length": str(len(payload_bytes)),
        "Cache-Control": "no-cache",
    }
    if is_gz:
        hdrs["Content-Encoding"] = "gzip"
        hdrs["Vary"] = "Accept-Encoding"
    is_head = (request.method or "").upper() == "HEAD"
    return Response(
        content=b"" if is_head else payload_bytes,
        media_type="application/json",
        headers=hdrs,
    )


@app.get("/api/import/config")
def api_import_config():
    snap = ggx_index.snapshot
    cfg = load_import_config(ROOT_DIR)
    val = validate_source_dirs(cfg.get("unityDataDir", ""), cfg.get("localDataDir", ""))
    return {
        **cfg,
        "hasImportedData": snap.has_imported_data,
        "validation": val,
        "status": ggx_importer.get_status(),
    }


@app.post("/api/import/browse")
def api_import_browse(payload: Dict[str, Any] = Body(default={})):
    title = str(payload.get("title") or "Select Folder")
    initial_dir = str(payload.get("initialDir") or "")
    return open_folder_dialog(title=title, initial_dir=initial_dir)


@app.post("/api/import/validate")
def api_import_validate(payload: Dict[str, Any] = Body(...)):
    unity_dir = str(payload.get("unityDataDir") or "")
    local_dir = str(payload.get("localDataDir") or "")
    return validate_source_dirs(unity_dir, local_dir)


@app.post("/api/import/start")
def api_import_start(payload: Dict[str, Any] = Body(...)):
    unity_dir = str(payload.get("unityDataDir") or "")
    local_dir = str(payload.get("localDataDir") or "")
    try:
        st = ggx_importer.start_import(
            unity_dir_str=unity_dir,
            local_dir_str=local_dir,
            ggx_index=ggx_index,
            on_complete=_invalidate_index_gzip,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return {"ok": True, "status": st}


@app.get("/api/import/status")
def api_import_status():
    snap = ggx_index.snapshot
    return {
        "hasImportedData": snap.has_imported_data,
        **ggx_importer.get_status(),
    }


@app.post("/api/import/cancel")
def api_import_cancel():
    cancelled = ggx_importer.cancel()
    return {"ok": cancelled, "status": ggx_importer.get_status()}


@app.get("/api/spine")
def api_spine(key: str = Query(..., description="Addressables Spine key, e.g. SCS/100201")):
    snap = ggx_index.snapshot
    manifest = ggx_index.resolve_persistent_spine(key, snapshot=snap)
    if not manifest:
        raise HTTPException(status_code=404, detail=f"Imported Spine not found: {key}")

    slug = manifest["slug"]
    base_url = f"/data/spine/{slug}"
    return {
        **manifest,
        "baseUrl": base_url,
        "skeletonUrl": f"{base_url}/{manifest['skeletonFile']}",
        "atlasUrl": f"{base_url}/{manifest['atlasFile']}",
        "textureUrls": [f"{base_url}/{t}" for t in manifest.get("textures", [])],
    }


@app.get("/api/audio")
def api_audio(
    request: Request,
    key: str = Query(..., description="Addressables Audio key, e.g. 40000102/1.ogg"),
):
    snap = ggx_index.snapshot
    hit = ggx_index.resolve_persistent_audio(key, snapshot=snap)
    if not hit:
        raise HTTPException(status_code=404, detail=f"Imported audio not found: {key}")
    _, audio_path, meta = hit
    media_type = meta.get("mediaType") or media_type_for_path(audio_path)
    return _serve_range_file(request, audio_path, media_type)


@app.get("/api/audio-info")
def api_audio_info(
    key: str = Query(..., description="Addressables Audio key, e.g. 40000102/1.ogg"),
):
    snap = ggx_index.snapshot
    hit = ggx_index.resolve_persistent_audio(key, snapshot=snap)
    if not hit:
        raise HTTPException(status_code=404, detail=f"Imported audio not found: {key}")
    resolved_key, audio_path, meta = hit
    return get_audio_info_from_file(resolved_key, audio_path, cached_meta=meta)


@app.get("/api/image")
def api_image(
    key: str = Query(..., description="Addressables Texture/Sprite key, e.g. TAB/60030"),
    download: bool = Query(False, description="Force attachment download with original asset name"),
):
    snap = ggx_index.snapshot
    img_path = ggx_index.resolve_persistent_image(key, snapshot=snap)
    if not img_path:
        raise HTTPException(status_code=404, detail=f"Imported image not found: {key}")
    ext = img_path.suffix.lower() or ".png"
    orig_name = native_filename_for_key(key, ext)
    return FileResponse(
        img_path,
        media_type=media_type_for_path(img_path),
        filename=orig_name,
        content_disposition_type="attachment" if download else "inline",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@app.get("/api/direct")
def api_direct(
    request: Request,
    rel: str = Query(..., description="Relative path inside imported direct media directory"),
    download: bool = Query(False),
):
    snap = ggx_index.snapshot
    try:
        hit = ggx_index.resolve_persistent_direct(rel, snapshot=snap)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    if not hit:
        raise HTTPException(status_code=404, detail=f"Imported direct file not found: {rel}")
    file_path, media_type = hit

    if download:
        return FileResponse(
            file_path,
            media_type=media_type,
            filename=file_path.name,
            content_disposition_type="attachment",
            headers={"Cache-Control": "public, max-age=31536000, immutable"},
        )
    return _serve_range_file(request, file_path, media_type)


@app.get("/api/scene/{scene_id}")
def api_scene_detail(scene_id: str):
    sid = _safe_scene_id(scene_id)
    snap = ggx_index.snapshot
    ui_payload = snap.ui_payload
    master_data = snap.master_data
    resolved_keys = snap.resolved_keys
    scene_meta = next((s for s in ui_payload.get("scenes", []) if s["id"] == sid), None)
    raw_frames = master_data.get("scene_frames", {}).get(sid, [])

    enriched_frames: List[dict] = []
    discovered_spines: List[str] = []
    discovered_bgs: List[str] = []
    last_bg_key: Optional[str] = None
    last_bg_asset_raw: str = ""
    last_bg_x: int = 0
    last_bg_y: int = 0
    last_bg_scale: int = 1000
    last_bg_anim_speed: float = 1.0
    last_bg_spine_key: Optional[str] = None
    last_bg_spine_anim: Optional[str] = None
    last_bg_spine_anim_code: Optional[int] = None
    last_adult_anim_code: Optional[int] = None

    branch_meta_map = master_data.get("scene_branch_meta", {})
    branches_by_bid: Dict[int, List[dict]] = {}
    for b_opt in master_data.get("scene_branches", {}).values():
        bid_val = int(b_opt.get("branchId") or 0)
        if bid_val > 0:
            branches_by_bid.setdefault(bid_val, []).append(b_opt)
    for b_list in branches_by_bid.values():
        b_list.sort(key=lambda o: int(o.get("id") or 0))

    for fr in raw_frames:
        cfg = fr.get("config") or {}
        phrase = cfg.get("Phrase") or {}
        bg = cfg.get("Background") or {}

        # Resolve Character1..5 (SCS) & Cockpit1..5 (SCBS) first so speaker context assists voice resolution
        chars_resolved: List[dict] = []
        cockpit_fade_outs: Dict[str, dict] = {}
        for slot_prefix in ("Character", "Cockpit"):
            is_cockpit = slot_prefix == "Cockpit"
            for idx in range(1, 6):
                slot = cfg.get(f"{slot_prefix}{idx}")
                if not isinstance(slot, dict):
                    continue
                if is_cockpit and slot.get("FadeOutType"):
                    cockpit_fade_outs[f"{slot_prefix}{idx}"] = {
                        "fadeOutType": int(slot.get("FadeOutType") or 0),
                        "fadeOutDuration": int(slot["FadeOutDuration"]) if slot.get("FadeOutDuration") is not None else 0,
                    }
                aid = str(slot.get("AssetId") or "").strip()
                if not aid or aid == "0" or aid in ("#REF!", "#VALUE!"):
                    continue
                sp_key = _resolve_spine_candidate(
                    aid,
                    resolved_keys,
                    prefer_cockpit=is_cockpit,
                    prefer_back=(not is_cockpit and bool(slot.get("IsBack"))),
                )
                if sp_key and sp_key not in discovered_spines:
                    discovered_spines.append(sp_key)

                anim_name = slot.get("AnimationName") or slot.get("FacialExpression") or ""
                if not anim_name:
                    ft = slot.get("FacialType")
                    at = slot.get("AnimationType")
                    code = ft if isinstance(ft, int) else (at if isinstance(at, int) else 0)
                    if is_cockpit or (sp_key and sp_key.startswith("SBCV/")):
                        anim_name = COCKPIT_ANIM_MAP.get(code, "IdlingLoop")
                    else:
                        anim_name = ANIM_TYPE_MAP.get(code, "Normal")

                chars_resolved.append(
                    {
                        "slot": f"{slot_prefix}{idx}",
                        "assetId": aid,
                        "spineKey": sp_key,
                        "animation": anim_name,
                        "x": int(slot["X"]) if slot.get("X") is not None else 0,
                        "y": int(slot["Y"]) if slot.get("Y") is not None else 0,
                        "scale": int(slot["Scale"]) if slot.get("Scale") is not None else 1000,
                        "hasMove": bool(slot.get("HasMove")),
                        "isCockpit": is_cockpit,
                        "orderInLayer": slot.get("OrderInLayer") if isinstance(slot.get("OrderInLayer"), int) else idx,
                        "emotionType": slot.get("EmotionType"),
                        "fadeInType": slot.get("FadeInType"),
                        "fadeInDuration": int(slot["FadeInDuration"]) if slot.get("FadeInDuration") is not None else 0,
                        "fadeOutType": slot.get("FadeOutType"),
                        "fadeOutDuration": int(slot["FadeOutDuration"]) if slot.get("FadeOutDuration") is not None else 0,
                        "shakeAxisFlags": slot.get("ShakeAxisFlags"),
                        "shakeStrength": slot.get("ShakeStrength"),
                        "shakeOnce": slot.get("ShakeOnce"),
                        "isBack": bool(slot.get("IsBack")),
                        "movePathXs": slot.get("MovePathXs") or [],
                        "movePathYs": slot.get("MovePathYs") or [],
                        "movePathDuration": int(slot.get("MovePathDuration") or 0),
                        "movePathLoopCount": int(slot.get("MovePathLoopCount") or 0),
                        "movePathEase": int(slot.get("MovePathEase") or 0),
                        "moveImmediately": bool(slot.get("MoveImmediately")),
                        "moveScale": slot.get("MoveScale"),
                        "moveScaleDuration": int(slot.get("MoveScaleDuration") or 0),
                    }
                )

        explicit_speakers = [sp for sp in (phrase.get("Speakers") or []) if isinstance(sp, int) and sp > 0]
        explicit_slot_list = [
            f"Character{sp}" if sp <= 5 else f"Cockpit{sp - 5}"
            for sp in explicit_speakers
        ]
        # Master-data fallback: some 5-pilot cockpit chorus frames specify Speakers=[1..5] even though
        # only Cockpit1..5 are active (no Character1..5). Map them to Cockpit1..5 when zero direct matches exist.
        active_slot_names = {c_slot["slot"] for c_slot in chars_resolved}
        if (
            explicit_slot_list
            and chars_resolved
            and all(c_slot.get("isCockpit") for c_slot in chars_resolved)
            and not any(s in active_slot_names for s in explicit_slot_list)
            and all(1 <= sp <= 5 for sp in explicit_speakers)
        ):
            explicit_slot_list = [f"Cockpit{sp}" for sp in explicit_speakers]
        explicit_slots = set(explicit_slot_list)
        speaker_track_idx = {s_name: idx_sp for idx_sp, s_name in enumerate(explicit_slot_list)}
        primary = _pick_frame_speaker_slot(chars_resolved, phrase.get("Speakers"))
        for c_slot in chars_resolved:
            if explicit_slots:
                c_slot["isSpeaker"] = c_slot["slot"] in explicit_slots
                if c_slot["isSpeaker"]:
                    c_slot["voiceTrackIndex"] = speaker_track_idx.get(c_slot["slot"], 0)
            elif c_slot.get("isCockpit"):
                c_slot["isSpeaker"] = False
            else:
                c_slot["isSpeaker"] = len(chars_resolved) == 1
                if c_slot["isSpeaker"]:
                    c_slot["voiceTrackIndex"] = 0

        # Resolve HiddenCharacter (bottom-left Shot bust)
        hidden_char_resolved: Optional[dict] = None
        hc = cfg.get("HiddenCharacter")
        if isinstance(hc, dict) and hc.get("AssetId") and not hc.get("Deactivate"):
            hc_aid = str(hc.get("AssetId") or "").strip()
            if hc_aid and hc_aid not in ("0", "#REF!", "#VALUE!"):
                hc_spine = _resolve_spine_candidate(hc_aid, resolved_keys, prefer_cockpit=False, prefer_back=False)
                if hc_spine and hc_spine not in discovered_spines:
                    discovered_spines.append(hc_spine)
                hc_ft = hc.get("FacialType")
                hc_anim = ANIM_TYPE_MAP.get(hc_ft, "Normal") if isinstance(hc_ft, int) else "Normal"
                hc_img_cands = [f"ICV/{hc_aid}"]
                if len(hc_aid) >= 3 and hc_aid[:3].isdigit():
                    hc_base = hc_aid[:3]
                    hc_img_cands.extend([f"ICV/{hc_base}301", f"ICV/{hc_base}201", f"ICV/{hc_base}101"])
                # Never use cropped square ICS/ bust icons for HiddenCharacter fallback; always full ICV/ standing art
                hc_img = next((k for k in hc_img_cands if k in resolved_keys), "")
                sp_raw = str(phrase.get("SpeakerName") or "")
                hidden_char_resolved = {
                    "assetId": hc_aid,
                    "spineKey": hc_spine,
                    "portraitKey": hc_img,
                    "animation": hc_anim,
                    "emotionType": hc.get("EmotionType"),
                    "isSpeaker": bool(sp_raw and not sp_raw.startswith("%username")),
                }

        # Resolve voice audio keys cleanly (supports ASA/<id>/<n>, ASCM c<id>/<clip>, dot-joined IDs, and /Mood)
        speaker_char_id = ""
        raw_sp_aid = (
            (primary or {}).get("assetId")
            or (hidden_char_resolved or {}).get("assetId")
            or str(phrase.get("LogCharacterAssetId") or "").strip()
            or (chars_resolved[0].get("assetId") if chars_resolved else "")
        )
        if raw_sp_aid:
            m_dig = re.search(r"(\d{6})", str(raw_sp_aid))
            if m_dig:
                speaker_char_id = m_dig.group(1)

        raw_vids = list(phrase.get("VoiceAssetIds") or [])
        if bg.get("VoiceAssetId"):
            raw_vids.append(str(bg["VoiceAssetId"]))

        expanded_vids: List[str] = []
        for vid in raw_vids:
            v = str(vid).strip()
            if not v or v in ("#REF!", "#VALUE!") or v.endswith("/") or v.endswith("/0"):
                continue
            if "." in v and not v.lower().endswith((".ogg", ".wav")):
                parts = [p.strip() for p in re.split(r"\.(?=\d+/)", v) if p.strip()]
                expanded_vids.extend(parts)
            else:
                expanded_vids.append(v)

        voice_keys: List[str] = []
        for v in expanded_vids:
            if not v or v.endswith("/") or v.endswith("/0"):
                continue
            cand_keys: List[str] = []
            if v.startswith("/") and speaker_char_id:
                cand_keys.extend([f"ASCM/{speaker_char_id}{v}.ogg", f"ASCM/{speaker_char_id}{v}"])
            if v.startswith("c") and "/" in v:
                cand_keys.extend([f"ASCM/{v[1:]}.ogg", f"ASCM/{v[1:]}"])
            cand_keys.extend(
                [
                    v,
                    f"{v}.ogg",
                    f"ASA/{v}",
                    f"ASA/{v}.ogg",
                    f"{sid}/{v}",
                    f"{sid}/{v}.ogg",
                    f"ASA/{sid}/{v}",
                    f"ASA/{sid}/{v}.ogg",
                    f"ASCM/{v}",
                    f"ASCM/{v}.ogg",
                ]
            )
            hit = next((ck for ck in cand_keys if ck in resolved_keys), None)
            if hit and hit not in voice_keys:
                voice_keys.append(hit)

        # Resolve Background / Full-Screen Spine CG cleanly across frames
        bg_asset = str(bg.get("AssetId") or "").strip()
        bg_type = bg.get("Type")
        bg_color_type = bg.get("ColorType")
        bg_fade_type = bg.get("FadeType")
        bg_blackout = bool((not bg_asset) and bg_color_type == 1)
        if bg_blackout:
            last_bg_spine_key = None
            last_bg_spine_anim = None
            last_bg_spine_anim_code = None
            last_adult_anim_code = None
        if bg_asset and bg_asset not in ("#REF!", "#VALUE!"):
            if bg_asset != last_bg_asset_raw:
                last_bg_asset_raw = bg_asset
                last_bg_x = 0
                last_bg_y = 0
                last_bg_scale = 1000
                last_bg_anim_speed = 1.0
            if bg_type == 2:
                if f"SBSX/{bg_asset}" in resolved_keys:
                    new_sp = f"SBSX/{bg_asset}"
                    if new_sp != last_bg_spine_key:
                        last_bg_spine_anim = None
                        last_bg_spine_anim_code = None
                        last_adult_anim_code = None
                    last_bg_spine_key = new_sp
                    last_bg_key = None
                    if last_bg_spine_key not in discovered_spines:
                        discovered_spines.append(last_bg_spine_key)
                else:
                    last_bg_spine_key = None
                    last_bg_spine_anim = None
                    last_bg_spine_anim_code = None
                    last_adult_anim_code = None
                    for bc in (f"TCBX/{bg_asset}", f"TMCB/{bg_asset}", f"TSTX/{bg_asset}"):
                        if bc in resolved_keys:
                            last_bg_key = bc
                            if bc not in discovered_bgs:
                                discovered_bgs.append(bc)
                            break
            elif bg_type == 1:
                sp_hit = next(
                    (sc for sc in (f"SBC/{bg_asset}", f"SBSX/{bg_asset}", f"SCS/{bg_asset}") if sc in resolved_keys),
                    None,
                )
                if sp_hit:
                    if sp_hit != last_bg_spine_key:
                        last_bg_spine_anim = None
                        last_bg_spine_anim_code = None
                        last_adult_anim_code = None
                    last_bg_spine_key = sp_hit
                    last_bg_key = None
                    if sp_hit not in discovered_spines:
                        discovered_spines.append(sp_hit)
                else:
                    last_bg_spine_key = None
                    last_bg_spine_anim = None
                    last_bg_spine_anim_code = None
                    last_adult_anim_code = None
                    for bc in (f"TMB/{bg_asset}", f"TMCB/{bg_asset}", f"TAB/{bg_asset}"):
                        if bc in resolved_keys:
                            last_bg_key = bc
                            if bc not in discovered_bgs:
                                discovered_bgs.append(bc)
                            break
            elif bg_type == 4:
                last_bg_spine_key = None
                last_bg_spine_anim = None
                last_bg_spine_anim_code = None
                last_adult_anim_code = None
                for bc in (f"TMB/{bg_asset}", f"TMCB/{bg_asset}", f"TAB/{bg_asset}"):
                    if bc in resolved_keys:
                        last_bg_key = bc
                        if bc not in discovered_bgs:
                            discovered_bgs.append(bc)
                        break
            elif bg_type in (3, 5):
                last_bg_spine_key = None
                last_bg_spine_anim = None
                last_bg_spine_anim_code = None
                last_adult_anim_code = None
                for bc in (f"TCBX/{bg_asset}", f"TMCB/{bg_asset}", f"TSTX/{bg_asset}"):
                    if bc in resolved_keys:
                        last_bg_key = bc
                        if bc not in discovered_bgs:
                            discovered_bgs.append(bc)
                        break
            else:
                last_bg_spine_key = None
                last_bg_spine_anim = None
                last_bg_spine_anim_code = None
                last_adult_anim_code = None
                for bc in (f"TAB/{bg_asset}", f"TMCB/{bg_asset}", f"TCBX/{bg_asset}", f"TSTX/{bg_asset}", f"TMB/{bg_asset}"):
                    if bc in resolved_keys:
                        last_bg_key = bc
                        if bc not in discovered_bgs:
                            discovered_bgs.append(bc)
                        break

        bg_anim_trigger = False
        if last_bg_spine_key:
            if isinstance(bg.get("AdultStillAnimationType"), int):
                a_code = bg["AdultStillAnimationType"]
                last_bg_spine_anim = ADULT_ANIM_MAP.get(a_code, "Animation_1_Loop")
                bg_anim_trigger = (a_code != last_adult_anim_code)
                last_adult_anim_code = a_code
            elif isinstance(bg.get("SpineAnimationType"), int):
                s_code = bg["SpineAnimationType"]
                last_bg_spine_anim = BG_SPINE_ANIM_MAP.get(s_code, "IdlingLoop")
                # Only trigger a fresh CameraIn / motion transition when SpineAnimationType actually changes
                # (prevents repeating FirstCameraIn/ThirdCameraIn on every dialogue line in stories like Kate's "Someday, to Be Your Blade").
                bg_anim_trigger = (s_code != last_bg_spine_anim_code)
                last_bg_spine_anim_code = s_code
            else:
                # No explicit motion command on this frame -> keep flowing / stay idle (never replay CameraIn)
                last_bg_spine_anim_code = None
                if last_bg_spine_key.startswith("SBC/"):
                    last_bg_spine_anim = "IdlingLoop"
                elif not last_bg_spine_anim:
                    last_bg_spine_anim = "Animation_1_Loop" if last_bg_spine_key.startswith("SBSX/") else "IdlingLoop"

        bgm_asset = str(bg.get("BgmAssetId") or "").strip()
        frame_bgm_key = f"ASBM/{bgm_asset}" if (bgm_asset and f"ASBM/{bgm_asset}" in resolved_keys) else ""

        se_name = str(bg.get("SoundEffect") or "").strip()
        se_key = None
        if se_name and se_name not in ("#REF!", "#VALUE!"):
            for sec in (
                f"ASASE/{se_name}",
                f"SE/{se_name}",
                f"Local/SoundEffects/{se_name}.ogg",
                f"Local/SoundEffects/{se_name}",
                f"ASASE/{se_name.replace(' ', '_')}",
                f"SE/{se_name}.ogg",
                f"SE/{se_name}.wav",
            ):
                if sec in resolved_keys:
                    se_key = sec
                    break
        if not se_key:
            for scr in bg.get("ScreenAssetIds") or []:
                scr_s = str(scr).strip()
                if scr_s and scr_s not in ("#REF!", "#VALUE!") and f"SE/{scr_s}" in resolved_keys:
                    se_key = f"SE/{scr_s}"
                    break

        if bg.get("AnimationSpeed") is not None:
            raw_spd = int(bg.get("AnimationSpeed") or 1000)
            last_bg_anim_speed = max(0.1, min(4.0, raw_spd / 1000.0)) if raw_spd > 0 else 1.0

        if bg_blackout:
            frame_spine = primary["spineKey"] if primary else None
            frame_anim = primary["animation"] if primary else "Normal"
            is_full_spine = False
        elif last_bg_spine_key:
            frame_spine = last_bg_spine_key
            frame_anim = last_bg_spine_anim or "Animation_1_Loop"
            is_full_spine = True
        else:
            frame_spine = primary["spineKey"] if primary else None
            frame_anim = primary["animation"] if primary else "Normal"
            is_full_spine = False

        # Track sticky Background camera position/scale + HasMove tween (reset omitted X/Y/Scale to default when BG key/transform is specified)
        has_bg_spec = (
            bool(bg.get("AssetId"))
            or (bg.get("X") is not None)
            or (bg.get("Y") is not None)
            or (bg.get("Scale") is not None)
            or bool(bg.get("HasMove"))
        )
        if has_bg_spec:
            last_bg_x = int(bg["X"]) if bg.get("X") is not None else 0
            last_bg_y = int(bg["Y"]) if bg.get("Y") is not None else 0
            last_bg_scale = int(bg["Scale"]) if bg.get("Scale") is not None else 1000
        bg_start_x = last_bg_x
        bg_start_y = last_bg_y
        bg_start_scale = last_bg_scale
        bg_has_move = bool(bg.get("HasMove"))
        if bg_has_move:
            bg_move_x = int(bg["MoveX"]) if bg.get("MoveX") is not None else 0
            bg_move_y = int(bg["MoveY"]) if bg.get("MoveY") is not None else 0
            bg_move_scale = int(bg["MoveScale"]) if bg.get("MoveScale") is not None else bg_start_scale
            bg_move_duration = int(bg.get("MoveDuration") or bg.get("MoveScaleDuration") or 0)
            last_bg_x = bg_move_x
            last_bg_y = bg_move_y
            last_bg_scale = bg_move_scale
        else:
            bg_move_x = bg_start_x
            bg_move_y = bg_start_y
            bg_move_scale = bg_start_scale
            bg_move_duration = 0

        branch_id = int(fr.get("branchId") or 0)
        branch_sel_id = fr.get("branchSelectionId") or 0
        branch_lbl = (
            master_data.get("scene_branches", {})
            .get(str(branch_sel_id), {})
            .get("label", "")
        )
        choices_for_frame = [
            {"id": int(opt["id"]), "label": opt.get("label", "")}
            for opt in branches_by_bid.get(branch_id, [])
        ] if branch_id > 0 else []
        branch_caution = bool(
            branch_meta_map.get(str(branch_id), {}).get("isAffectStory", False)
        ) if branch_id > 0 else False

        # Resolve Camera shake, Background shake, Phrase.TextSize, and Item1 popup
        cam_cfg = cfg.get("Camera") or {}
        cam_shake_strength = int(cam_cfg.get("ShakeStrength") or 0)
        cam_shake_flags = int(cam_cfg.get("ShakeAxisFlags") or (3 if cam_shake_strength > 0 else 0))

        bg_shake_strength = int(bg.get("ShakeStrength") or 0)
        bg_shake_flags = int(bg.get("ShakeAxisFlags") or (3 if bg_shake_strength > 0 else 0))
        bg_shake_once = int(bg.get("ShakeOnce") or 0)

        raw_ts = phrase.get("TextSize")
        text_size = int(raw_ts) if isinstance(raw_ts, int) and raw_ts in (0, 1, 2) else 0

        item1_resolved: Optional[dict] = None
        it_cfg = cfg.get("Item1")
        if isinstance(it_cfg, dict) and it_cfg.get("AssetId") and not it_cfg.get("Deactivate"):
            it_aid = str(it_cfg.get("AssetId") or "").strip()
            if it_aid and it_aid not in ("0", "#REF!", "#VALUE!"):
                it_img = next(
                    (k for k in (f"TIBI/{it_aid}", f"TEII/{it_aid}", f"TI/{it_aid}") if k in resolved_keys),
                    "",
                )
                if it_img:
                    item1_resolved = {
                        "assetId": it_aid,
                        "imageKey": it_img,
                        "x": int(it_cfg.get("X") or 0),
                        "y": int(it_cfg.get("Y") or 0),
                        "scale": int(it_cfg.get("Scale") or 1000),
                        "fadeInDuration": int(it_cfg.get("FadeInDuration") or 0),
                        "fadeOutDuration": int(it_cfg.get("FadeOutDuration") or 0),
                    }

        enriched_frames.append(
            {
                "order": fr["order"],
                "branchId": branch_id,
                "branchSelectionId": branch_sel_id,
                "branchLabel": branch_lbl,
                "choices": choices_for_frame,
                "branchCaution": branch_caution,
                "titleAssetId": str(phrase.get("TitleAssetId") or "").strip(),
                "needsHideText": bool(phrase.get("NeedsHideText")),
                "speaker": _clean_vn_text(phrase.get("SpeakerName") or ""),
                "team": _clean_vn_text(phrase.get("TeamName") or ""),
                "teamColor": _extract_color_tag(phrase.get("TeamName") or ""),
                "logCharacterAssetId": str(phrase.get("LogCharacterAssetId") or "").strip(),
                "logIconType": phrase.get("LogIconType"),
                "text": _clean_vn_text(phrase.get("Text") or ""),
                "textSpeed": phrase.get("TextSpeed"),
                "textSize": text_size,
                "voiceKeys": voice_keys,
                "seKey": se_key,
                "bgKey": last_bg_key,
                "bgBlackout": bg_blackout,
                "bgX": bg_start_x,
                "bgY": bg_start_y,
                "bgScale": bg_start_scale,
                "bgAnimSpeed": round(last_bg_anim_speed, 3),
                "bgHasMove": bg_has_move,
                "bgMoveX": bg_move_x,
                "bgMoveY": bg_move_y,
                "bgMoveScale": bg_move_scale,
                "bgMoveDuration": bg_move_duration,
                "bgShakeStrength": bg_shake_strength,
                "bgShakeAxisFlags": bg_shake_flags,
                "bgShakeOnce": bg_shake_once,
                "cameraShakeStrength": cam_shake_strength,
                "cameraShakeAxisFlags": cam_shake_flags,
                "item1": item1_resolved,
                "bgmKey": frame_bgm_key,
                "primarySpine": frame_spine,
                "primaryAnim": frame_anim,
                "animTrigger": bg_anim_trigger,
                "isFullSpine": is_full_spine,
                "isCockpitFrame": any(c.get("isCockpit") for c in chars_resolved),
                "cockpitFadeOuts": cockpit_fade_outs,
                "hiddenCharacter": hidden_char_resolved,
                "bgColorType": bg_color_type,
                "fadeType": bg_fade_type,
                "bgFadeType": int(bg.get("FadeType") or 0),
                "bgFadeInDuration": int(bg.get("FadeInDuration") or 0),
                "bgFadeOutDuration": int(bg.get("FadeOutDuration") or 0),
                "bgFadeWaitDuration": int(bg.get("FadeWaitDuration") or 0),
                "bgFadeWaitDurationBefore": int(bg.get("FadeWaitDurationBefore") or 0),
                "bgFadeFlashDuration": int(bg.get("FadeFlashDuration") or 0),
                "bgFadeTiming": int(bg.get("FadeTiming") or 0),
                "bgFadeFlashCount": int(bg.get("FadeFlashCount") or 0),
                "waitAnimation": bool(bg.get("WaitAnimation")),
                "screenEffects": [
                    str(sa).strip()
                    for sa in (bg.get("ScreenAssetIds") or [])
                    if str(sa).strip() and str(sa).strip() not in ("#REF!", "#VALUE!")
                ],
                "characters": chars_resolved,
            }
        )

    sc_master = master_data.get("scenes", {}).get(sid, {})
    ep_id = sc_master.get("episodeId") or (scene_meta or {}).get("episodeId") or 0
    ep_master = master_data.get("episodes", {}).get(str(ep_id), {}) if ep_id else {}
    ep_title = ep_master.get("title") or (scene_meta or {}).get("episodeTitle") or ""
    ep_sub = ep_master.get("subtitle") or ""
    sc_title = sc_master.get("title") or (scene_meta or {}).get("title") or f"Scene {sid}"
    return {
        "scene": scene_meta or {"id": sid, "title": sc_title},
        "episodeTitle": ep_title,
        "episodeSubtitle": ep_sub,
        "episodeAssetId": str(ep_master.get("charMasterId") or ep_master.get("assetId") or "").strip(),
        "sceneTitle": sc_title,
        "hasFullScript": bool(enriched_frames),
        "hasFullSpine": any(f["isFullSpine"] for f in enriched_frames),
        "frames": enriched_frames,
        "discoveredSpines": discovered_spines,
        "discoveredBgs": discovered_bgs,
    }


@app.get("/api/talk/{talk_id}")
def api_talk_detail(talk_id: str):
    tid = _safe_scene_id(talk_id)
    snap = ggx_index.snapshot
    ui_payload = snap.ui_payload
    master_data = snap.master_data
    resolved_keys = snap.resolved_keys
    raw_msgs = master_data.get("talks", {}).get(tid)
    if raw_msgs is None:
        raise HTTPException(status_code=404, detail=f"Talk thread not found: {tid}")

    chars = master_data.get("characters", {})
    bases = master_data.get("characters_base", {})
    npcs = master_data.get("npc_profiles", {})
    choices_map = master_data.get("talk_choices", {})
    chars_by_asset = {c["assetId"]: c for c in chars.values() if c.get("assetId")}
    npc_by_num = {np["id"]: np for np in npcs.values() if isinstance(np.get("id"), int)}
    summary = next((t for t in ui_payload.get("talks", []) if t["id"] == tid), None)

    resolved_msgs: List[dict] = []
    for m in raw_msgs:
        sid_num = m.get("senderId", 0)
        is_commander = sid_num == 2
        np_hit = npc_by_num.get(sid_num)
        sender_name = "Commander" if is_commander else ""
        sender_handle = (np_hit.get("handle") or "") if np_hit else ("@T_Commander" if is_commander else "")
        avatar_key = ""
        base_id = ""
        if not is_commander:
            ch = chars_by_asset.get(str(sid_num)) or chars.get(str(sid_num))
            if ch:
                base_id = str(ch["baseId"])
                sender_name = (np_hit.get("name") if np_hit and np_hit.get("name") else None) or bases.get(base_id, {}).get("name") or ch["name"]
                aid = ch.get("assetId") or str(sid_num)
                avatar_key = next(
                    (ck for ck in (f"ICS/{aid}", f"ICV/{aid}", f"TMB/{aid}") if ck in resolved_keys),
                    "",
                )
            elif np_hit:
                sender_name = np_hit["name"]
                np_aid = np_hit.get("assetId", "")
                if sid_num == 501302:
                    base_id = "5012"
                elif sid_num == 501303:
                    base_id = "5013"
                avatar_key = next(
                    (ck for ck in (f"ICS/{np_aid}", f"ICV/{np_aid}") if ck in resolved_keys),
                    "",
                )
            if not sender_name:
                sender_name = f"Unit {sid_num}"

        cg_id = m.get("choiceGroupId") or 0
        raw_choices = choices_map.get(str(cg_id), []) if cg_id > 0 else []
        choices = [{**ch, "text": _clean_talk_text(ch.get("text") or "")} for ch in raw_choices]
        resolved_msgs.append(
            {
                "id": m["id"],
                "order": m["order"],
                "senderId": sid_num,
                "senderName": sender_name,
                "senderHandle": sender_handle,
                "senderAvatar": avatar_key,
                "baseId": base_id,
                "isCommander": is_commander,
                "text": _clean_talk_text(m.get("text") or ""),
                "replyToChoiceId": m.get("replyToChoiceId") or 0,
                "choices": choices,
            }
        )
    return {
        "id": tid,
        "title": summary["title"] if summary else f"Tweety #{tid}",
        "participants": summary["participants"] if summary else [],
        "messages": resolved_msgs,
    }


# /web/* is served directly by serve_web_asset() with exact Content-Length framing.
app.mount("/data/spine", StaticFiles(directory=str(SPINE_DATA_DIR)), name="spine_data")
if ENGINE_DIR.is_dir():
    app.mount("/engine", StaticFiles(directory=str(ENGINE_DIR)), name="engine")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8765, log_level="info")
