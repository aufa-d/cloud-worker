"""
Persistent format-preserving UnityPy asset extractor & MD5 deduplicator for GGXView.
Handles Unity 6000.0.59f2 bundles:
  - Spine 4.2 Skeleton (.json or binary .skel), .atlas, Texture2D PNG pages, Material straight/PMA alpha
  - AudioClip preserving native format (.ogg Vorbis with deterministic OggS serial, .wav PCM, .m4a AAC)
  - Texture2D / Sprite (.png)
  - DirectCache (.mp4/.webm/.png/.jpg/.webp/.ogg/.wav/.json verbatim; .dds -> .png for browser display)
Every write performs MD5 comparison:
  - Identical MD5 -> skip (no redundant write)
  - Different MD5 -> overwrite atomically
  - New file -> create atomically
Everything writes strictly into GGXView/data/, never modifying source unity_data/ or local_data/.
"""

from __future__ import annotations

import ctypes
from datetime import datetime
import gc
import hashlib
import io
import json
import os
import re
import shutil
import struct
import threading
import time
import wave
import zlib
from pathlib import Path, PurePosixPath
from typing import Any, Dict, List, Optional, Tuple

import UnityPy
from PIL import Image

# Bump whenever extraction output for the same bundle/keys may change.
# Included in the importer's request fingerprint so cached manifest entries revalidate.
EXTRACTOR_VERSION = 1

# Unity 6000.0.59f2 fallback required for Muv-Luv Girls Garden X bundles
UnityPy.config.FALLBACK_UNITY_VERSION = "6000.0.59f2"

_LOCKS_GUARD = threading.Lock()
_KEY_LOCKS: Dict[str, threading.Lock] = {}

# Thread-safe zero-reencode FSB5 Vorbis bitstream extractor state (initialized lazily once)
_FSB5_LOCK = threading.Lock()
_FSB5_INIT_DONE = False
_FSB5_AVAILABLE = False
_FSB5_MOD: Any = None
_FSB5_VORBIS_MOD: Any = None
_FMOD_SETUP_BY_CRC: Dict[int, bytes] = {}
# Cache of discovered (bs_short, bs_long, setup_packet_bytes) keyed by (crc32, channels, freq)
_VORBIS_HEADER_CACHE: Dict[Tuple[int, int, int], Optional[Tuple[int, int, bytes]]] = {}

# Standard Ogg CRC32 lookup table (polynomial 0x04C11DB7, MSB-first, unreflected)
_OGG_CRC_TABLE: List[int] = []
for _i in range(256):
    _r = _i << 24
    for _ in range(8):
        _r = ((_r << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if (_r & 0x80000000) else ((_r << 1) & 0xFFFFFFFF)
    _OGG_CRC_TABLE.append(_r)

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


def media_type_for_path(path: Path) -> str:
    return MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")


def _get_lock(lock_key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _KEY_LOCKS.get(lock_key)
        if lock is None:
            lock = threading.Lock()
            _KEY_LOCKS[lock_key] = lock
        return lock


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


# Text, code, and metadata extensions fsynced on write for durability
_FSYNC_EXTS = {
    ".txt", ".md", ".csv", ".tsv", ".log", ".json", ".jsonl", ".gz", ".etag",
    ".py", ".pyc", ".pyw", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
    ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg", ".yaml", ".yml",
    ".ini", ".cfg", ".toml", ".sh", ".bat", ".cmd", ".ps1", ".sql", ".atlas",
}

_PART_PREFIX = ".ggxpart-"


def _new_part_path(dest: Path) -> Path:
    """Short sibling filename in dest's own folder (same volume for atomic rename)."""
    return dest.with_name(f"{_PART_PREFIX}{os.getpid()}-{threading.get_ident()}-{os.urandom(4).hex()}")


def _should_fsync(dest: Path) -> bool:
    """
    Metadata/text files are fsynced for durability. Large binary media relies on
    close + atomic rename by default to avoid per-file FlushFileBuffers overhead.
    Set GGX_FSYNC_WRITES=all (or 1) for strict fsync of every asset, or none/0 to disable.
    """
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
    Atomically create/replace dest with MD5 deduplication:
      - Identical content -> skipped (no write)
      - New/changed content -> write to a same-folder .ggxpart-* sibling, then os.replace
        directly over dest (no data_old backup; old file is replaced in place)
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
    Atomically copy src to dest with MD5 deduplication using a same-folder in-flight
    sibling file, then os.replace directly over dest (no data_old backup).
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


def _ogg_crc32(page: bytes) -> int:
    crc = 0
    for b in page:
        crc = ((crc << 8) ^ _OGG_CRC_TABLE[((crc >> 24) ^ b) & 0xFF]) & 0xFFFFFFFF
    return crc


def _canonicalize_ogg_serial(raw: bytes, serial: int = 0x56584747) -> bytes:
    """
    Rewrite OggS page bitstream serial numbers to a fixed constant and recompute Ogg CRC32
    so identical audio always produces a 100% deterministic MD5 hash.
    """
    if not raw or not raw.startswith(b"OggS"):
        return raw
    buf = bytearray(raw)
    n = len(buf)
    pos = 0
    while pos + 27 <= n and buf[pos : pos + 4] == b"OggS":
        num_segs = buf[pos + 26]
        hdr_end = pos + 27 + num_segs
        if hdr_end > n:
            break
        body_len = sum(buf[pos + 27 : hdr_end])
        page_end = hdr_end + body_len
        if page_end > n:
            break
        struct.pack_into("<I", buf, pos + 14, serial)
        struct.pack_into("<I", buf, pos + 22, 0)
        crc = _ogg_crc32(bytes(buf[pos:page_end]))
        struct.pack_into("<I", buf, pos + 22, crc)
        pos = page_end
    return bytes(buf)


def _safe_slug(asset_key: str) -> str:
    """Create deterministic, Windows-safe path slug without collisions."""
    clean = re.sub(r"[^A-Za-z0-9._-]+", "_", asset_key).strip("_")
    digest = hashlib.sha1(asset_key.encode("utf-8")).hexdigest()[:8]
    if len(clean) > 80:
        clean = clean[-80:]
    return f"{clean}__{digest}"


_KNOWN_MEDIA_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".dds", ".tga", ".tif", ".tiff",
    ".ogg", ".wav", ".m4a", ".mp3", ".mp4", ".webm", ".json", ".txt", ".atlas", ".skel",
    ".prefab", ".asset", ".bytes", ".mat",
})
_WIN_RESERVED_NAMES = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})


def _mirrored_path(base_dir: Path, asset_key: str, ext: str = "") -> Path:
    """
    Build a mirrored relative path inside base_dir preserving original Addressables
    directory hierarchy and native filename (without hashes).
    """
    raw_parts = PurePosixPath(asset_key.replace("\\", "/")).parts
    clean_parts: List[str] = []
    for seg in raw_parts:
        s = re.sub(r'[\x00-\x1f<>:"|?*]+', "_", seg).strip().rstrip(".")
        if s in ("", ".", "..", "/"):
            continue
        stem_upper = s.split(".", 1)[0].upper()
        if stem_upper in _WIN_RESERVED_NAMES:
            s = f"_{s}"
        clean_parts.append(s)
    if not clean_parts:
        clean_parts = [_safe_slug(asset_key)]
    rel = Path(*clean_parts)
    if ext and rel.suffix.lower() != ext.lower():
        if rel.suffix and rel.suffix.lower() in _KNOWN_MEDIA_EXTS:
            rel = rel.with_suffix(ext)
        else:
            rel = Path(f"{rel.as_posix()}{ext}")
    resolved_base = base_dir.resolve()
    target = (resolved_base / rel).resolve()
    if resolved_base not in target.parents:
        raise PermissionError(f"Unsafe asset path: {asset_key}")
    return target


def native_filename_for_key(asset_key: str, ext: str = ".png") -> str:
    """Return the exact native filename (e.g. 'ICV/102301' -> '102301.png') for downloads."""
    parts = [p for p in PurePosixPath(asset_key.replace("\\", "/")).parts if p not in ("", ".", "..", "/")]
    base = parts[-1] if parts else "asset"
    base = re.sub(r'[<>:"/\\|?*]+', "_", base).strip() or "asset"
    if ext and Path(base).suffix.lower() != ext.lower():
        return f"{Path(base).stem}{ext}" if Path(base).suffix else f"{base}{ext}"
    return base


def _text_asset_bytes(rd: object) -> bytes:
    raw = getattr(rd, "m_Script", b"")
    if isinstance(raw, (bytes, bytearray)):
        return bytes(raw)
    if isinstance(raw, str):
        try:
            return raw.encode("utf-8", "surrogateescape")
        except Exception:
            return raw.encode("latin-1", "replace")
    return b""


def _detect_pma_from_material(obj: object) -> Optional[bool]:
    """
    Inspect Unity Material for Spine premultiplied vs straight alpha.
    Returns True if PMA, False if StraightAlphaInput, None if inconclusive.
    """
    try:
        tree = obj.read_typetree()
    except Exception:
        return None

    keywords = " ".join(str(k) for k in (tree.get("m_ValidKeywords") or []))
    if "_STRAIGHT_ALPHA_INPUT" in keywords:
        return False

    floats_dict = {}
    saved_props = tree.get("m_SavedProperties") or {}
    for pair in saved_props.get("m_Floats") or []:
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            floats_dict[str(pair[0])] = float(pair[1])
        elif isinstance(pair, dict):
            k = pair.get("first") or pair.get("Key") or ""
            v = pair.get("second", pair.get("Value", 0.0))
            if k:
                floats_dict[str(k)] = float(v)

    if floats_dict.get("_StraightAlphaInput", 0.0) >= 0.5:
        return False
    if floats_dict.get("_PMA", 0.0) >= 0.5 or "_PREMULTIPLY_ALPHA" in keywords:
        return True
    return None


def _normalize_atlas_pages(atlas_text: str, png_names: List[str]) -> str:
    """
    Ensure every page header line in Spine .atlas matches one of the extracted PNG filenames
    (basename match, case-insensitive). Preserves all coordinates & headers intact.
    """
    if not png_names:
        return atlas_text
    by_lower = {p.lower(): p for p in png_names}
    by_stem = {Path(p).stem.lower(): p for p in png_names}

    lines = atlas_text.splitlines()
    out_lines: List[str] = []
    expect_page_name = True
    for line in lines:
        stripped = line.strip()
        if not stripped:
            out_lines.append("")
            expect_page_name = True
            continue
        if expect_page_name:
            expect_page_name = False
            base = Path(stripped.replace("\\", "/")).name
            stem = Path(base).stem.lower()
            matched = by_lower.get(base.lower()) or by_stem.get(stem)
            if not matched and len(png_names) == 1:
                matched = png_names[0]
            out_lines.append(matched if matched else base)
        else:
            out_lines.append(line)
    return "\n".join(out_lines) + "\n"


def _pil_to_png_bytes(img: Image.Image) -> bytes:
    bio = io.BytesIO()
    img.save(bio, "PNG")
    return bio.getvalue()


def extract_spine_persistent(
    asset_key: str,
    bundle_path: Path,
    data_dir: Path,
) -> Tuple[dict, Dict[str, str], Dict[str, int]]:
    """
    Extract Spine 4.2 assets from Unity bundle into data/spine/<slug>/ with MD5 dedup.
    Returns (manifest_dict, outputs_md5_map_rel_to_data_dir, status_counts).
    """
    slug = _safe_slug(asset_key)
    out_dir = data_dir / "spine" / slug
    manifest_path = out_dir / "manifest.json"
    counts = {"created": 0, "updated": 0, "skipped": 0}
    outputs: Dict[str, str] = {}

    with _get_lock(f"spine:{slug}"):
        if not bundle_path.is_file():
            raise FileNotFoundError(f"Spine bundle not found: {bundle_path}")
        env = UnityPy.load(str(bundle_path))

        png_blobs: List[Tuple[str, bytes]] = []
        png_files: List[str] = []
        atlas_raw: Optional[Tuple[str, str]] = None
        skeleton_raw: Optional[Tuple[str, bytes, bool, str]] = None
        pma_votes: List[bool] = []

        for obj in env.objects:
            tname = obj.type.name
            if tname == "Texture2D":
                try:
                    rd = obj.read()
                    img = rd.image
                    if img is None or getattr(img, "width", 0) <= 0 or getattr(img, "height", 0) <= 0:
                        continue
                    name = getattr(rd, "m_Name", "") or f"tex_{obj.path_id}"
                    safe_png = re.sub(r'[<>:"/\\|?*]+', "_", name)
                    if not safe_png.lower().endswith(".png"):
                        safe_png += ".png"
                    png_bytes = _pil_to_png_bytes(img)
                    if safe_png not in png_files:
                        png_files.append(safe_png)
                        png_blobs.append((safe_png, png_bytes))
                except Exception:
                    continue

            elif tname == "Material":
                vote = _detect_pma_from_material(obj)
                if vote is not None:
                    pma_votes.append(vote)

            elif tname == "TextAsset":
                try:
                    rd = obj.read()
                except Exception:
                    continue
                name = getattr(rd, "m_Name", "") or f"text_{obj.path_id}"
                raw = _text_asset_bytes(rd)
                if not raw:
                    continue
                lower_name = name.lower()

                head_text = raw[:512].decode("utf-8-sig", "ignore").lstrip()
                if lower_name.endswith(".atlas") or (
                    "size:" in head_text and ("format:" in head_text or "filter:" in head_text)
                ):
                    atlas_text = raw.decode("utf-8-sig", "replace")
                    atlas_name = re.sub(r'[<>:"/\\|?*]+', "_", name)
                    if not atlas_name.lower().endswith(".atlas"):
                        atlas_name += ".atlas"
                    atlas_raw = (atlas_name, atlas_text)
                elif head_text.startswith("{") and '"skeleton"' in head_text:
                    spine_ver = ""
                    try:
                        j_meta = json.loads(raw.decode("utf-8-sig", "replace"))
                        spine_ver = str((j_meta.get("skeleton") or {}).get("spine") or "")
                    except Exception:
                        pass
                    skel_name = re.sub(r'[<>:"/\\|?*]+', "_", name)
                    if not skel_name.lower().endswith(".json"):
                        skel_name += ".json"
                    if skel_name.lower() == "manifest.json":
                        skel_name = "skeleton.json"
                    skeleton_raw = (skel_name, raw, False, spine_ver)
                else:
                    if b"4." in raw[:64] and len(raw) > 128:
                        skel_name = re.sub(r'[<>:"/\\|?*]+', "_", name)
                        if not skel_name.lower().endswith(".skel"):
                            skel_name += ".skel"
                        skeleton_raw = (skel_name, raw, True, "4.x-bin")

        if not atlas_raw or not skeleton_raw:
            # Non-Spine helper bundle (e.g. particle/shader bundle under SBM/) -> skip cleanly without orphan PNGs
            del env
            return None, {}, {"created": 0, "updated": 0, "skipped": 1}

        for safe_png, png_bytes in png_blobs:
            st, digest = write_bytes_if_changed(out_dir / safe_png, png_bytes)
            counts[st] += 1
            outputs[(out_dir / safe_png).relative_to(data_dir).as_posix()] = digest

        atlas_filename, atlas_text = atlas_raw
        atlas_fixed = _normalize_atlas_pages(atlas_text, png_files).encode("utf-8")
        st, digest = write_bytes_if_changed(out_dir / atlas_filename, atlas_fixed)
        counts[st] += 1
        outputs[(out_dir / atlas_filename).relative_to(data_dir).as_posix()] = digest

        skel_filename, skel_bytes, is_binary, spine_ver = skeleton_raw
        st, digest = write_bytes_if_changed(out_dir / skel_filename, skel_bytes)
        counts[st] += 1
        outputs[(out_dir / skel_filename).relative_to(data_dir).as_posix()] = digest

        atlas_pma_true = bool(re.search(r"^\s*pma\s*:\s*true\s*$", atlas_text, re.I | re.M))
        pma = atlas_pma_true
        if pma_votes:
            if False in pma_votes:
                pma = False
            elif True in pma_votes:
                pma = True

        manifest = {
            "key": asset_key,
            "slug": slug,
            "skeletonFile": skel_filename,
            "isBinary": is_binary,
            "atlasFile": atlas_filename,
            "textures": png_files,
            "premultipliedAlpha": pma,
            "spineVersion": spine_ver or "4.2",
        }
        man_bytes = json.dumps(manifest, indent=2).encode("utf-8")
        st, digest = write_bytes_if_changed(manifest_path, man_bytes)
        counts[st] += 1
        outputs[manifest_path.relative_to(data_dir).as_posix()] = digest
        del env
        return manifest, outputs, counts


def _norm_asset_token(name: str) -> str:
    return re.sub(r"[\s_\-./\\]+", "", (name or "")).lower()


def _pick_matching_object(named_objs: List[Tuple[str, object]], asset_key: str) -> Optional[object]:
    """
    Pick the exact Unity object matching asset_key's filename stem/name from a bundle.
    Required because ASA/ASCS/ASCB/ASCM/ASTM/ASS and Local/Ui bundles pack multiple assets per bundle.
    """
    if not named_objs:
        return None
    if len(named_objs) == 1:
        return named_objs[0][1]

    posix = asset_key.replace("\\", "/")
    p = PurePosixPath(posix)
    leaf = p.name
    stem = p.stem
    stem_low = stem.lower()
    leaf_low = leaf.lower()
    subpath_norm = _norm_asset_token(posix.split("/", 1)[1] if "/" in posix else posix)
    stem_norm = _norm_asset_token(stem)

    for name, rd in named_objs:
        if name == stem or name == leaf:
            return rd
    for name, rd in named_objs:
        nl = name.lower()
        if nl == stem_low or nl == leaf_low or PurePosixPath(name).stem.lower() == stem_low:
            return rd
    for name, rd in named_objs:
        nn = _norm_asset_token(name)
        if nn and (nn == stem_norm or nn == subpath_norm):
            return rd
    return None


def _get_raw_audioclip_bytes(rd: object) -> bytes:
    m_audio = getattr(rd, "m_AudioData", None)
    if m_audio:
        return bytes(m_audio)
    m_res = getattr(rd, "m_Resource", None)
    if m_res is not None and getattr(rd, "object_reader", None) is not None:
        from UnityPy.helpers.ResourceReader import get_resource_data

        return bytes(
            get_resource_data(
                m_res.m_Source,
                rd.object_reader.assets_file,
                m_res.m_Offset,
                m_res.m_Size,
            )
        )
    return b""


def _load_fmod_dll_vorbis_headers() -> Dict[int, bytes]:
    """
    Extract CRC32-verified Vorbis setup packets directly from fmod_toolkit's fmod.dll.
    This gives exact, zero-guesswork setup headers for FMOD Studio / Unity Vorbis banks
    (including 22050Hz mono voice banks whose CRC32 isn't in fsb5's 2016 lookup table).
    """
    headers: Dict[int, bytes] = {}
    try:
        import fmod_toolkit

        dll_path = next(Path(fmod_toolkit.__file__).parent.rglob("fmod.dll"), None)
        if not dll_path or not dll_path.is_file():
            return headers
        data = dll_path.read_bytes()
        if len(data) < 0x100 or data[:2] != b"MZ":
            return headers
        pe_off = struct.unpack_from("<I", data, 0x3C)[0]
        if pe_off + 24 > len(data) or data[pe_off : pe_off + 4] != b"PE\x00\x00":
            return headers
        num_sec = struct.unpack_from("<H", data, pe_off + 6)[0]
        opt_sz = struct.unpack_from("<H", data, pe_off + 20)[0]
        magic = struct.unpack_from("<H", data, pe_off + 24)[0]
        if magic != 0x20B:  # PE32+ (x64)
            return headers
        img_base = struct.unpack_from("<Q", data, pe_off + 24 + 24)[0]
        sec_off = pe_off + 24 + opt_sz
        sections: List[Tuple[int, int, int]] = []
        for i in range(num_sec):
            off = sec_off + i * 40
            if off + 40 > len(data):
                break
            vsize, vaddr, rsize, rptr = struct.unpack_from("<IIII", data, off + 8)
            sections.append((vaddr, max(vsize, rsize), rptr))

        v_offsets: List[int] = []
        pos = 0
        while True:
            idx = data.find(b"\x05vorbis", pos)
            if idx < 0:
                break
            v_offsets.append(idx)
            pos = idx + 1

        off_to_va: Dict[int, int] = {}
        for vaddr, span, rptr in sections:
            for fo in v_offsets:
                if rptr <= fo < rptr + span:
                    off_to_va[fo] = img_base + vaddr + (fo - rptr)

        for fo, va in off_to_va.items():
            va_b = struct.pack("<Q", va)
            p = data.find(va_b)
            while p >= 0 and p + 16 <= len(data):
                sz, crc = struct.unpack_from("<II", data, p + 8)
                if 100 <= sz <= 32768 and fo + sz <= len(data):
                    pkt = data[fo : fo + sz]
                    if (zlib.crc32(pkt) & 0xFFFFFFFF) == crc:
                        headers[crc] = pkt
                        break
                p = data.find(va_b, p + 8)
    except Exception:
        pass
    return headers


def _init_fsb5_vorbis() -> bool:
    """Lazy one-time initialization for zero-reencode FSB5 Vorbis bitstream copying."""
    global _FSB5_INIT_DONE, _FSB5_AVAILABLE, _FSB5_MOD, _FSB5_VORBIS_MOD, _FMOD_SETUP_BY_CRC
    if _FSB5_INIT_DONE:
        return _FSB5_AVAILABLE
    with _FSB5_LOCK:
        if _FSB5_INIT_DONE:
            return _FSB5_AVAILABLE
        try:
            import pyogg

            pyogg_dir = Path(pyogg.__file__).parent
            pyogg_dir_s = str(pyogg_dir)
            if pyogg_dir_s not in os.environ.get("PATH", ""):
                os.environ["PATH"] = pyogg_dir_s + os.pathsep + os.environ.get("PATH", "")
            if hasattr(os, "add_dll_directory"):
                try:
                    os.add_dll_directory(pyogg_dir_s)
                except OSError:
                    pass

            import fsb5
            import fsb5.utils

            _orig_load_lib = fsb5.utils.load_lib

            def _patched_load_lib(*names: str):
                for name in names:
                    cand = pyogg_dir / f"lib{name}.dll"
                    if cand.is_file():
                        return ctypes.CDLL(str(cand))
                return _orig_load_lib(*names)

            fsb5.utils.load_lib = _patched_load_lib
            import fsb5.vorbis as fv

            _FSB5_MOD = fsb5
            _FSB5_VORBIS_MOD = fv
            _FMOD_SETUP_BY_CRC = _load_fmod_dll_vorbis_headers()
            _FSB5_AVAILABLE = True
        except Exception:
            _FSB5_AVAILABLE = False
        finally:
            _FSB5_INIT_DONE = True
        return _FSB5_AVAILABLE


def _rebuild_vorbis_packets_locked(
    fv: Any,
    sample: Any,
    bs_short: int,
    bs_long: int,
    setup_packet_buff: bytes,
) -> Tuple[bytes, int]:
    """Mux raw FSB5 Vorbis audio packets into a standard Ogg Vorbis stream with zero re-encoding."""
    info = fv.VorbisInfo()
    comment = fv.VorbisComment()
    state = fv.OggStreamState(1)
    outbuf = io.BytesIO()

    id_header = fv.rebuild_id_header(sample.channels, sample.frequency, bs_short, bs_long)
    comment_header = fv.rebuild_comment_header()
    setup_header = fv.rebuild_setup_header(setup_packet_buff)
    try:
        fv.vorbis.vorbis_synthesis_headerin(info, comment, id_header)
        fv.vorbis.vorbis_synthesis_headerin(info, comment, comment_header)
        fv.vorbis.vorbis_synthesis_headerin(info, comment, setup_header)

        fv.ogg.ogg_stream_packetin(state, id_header)
        fv.write_packets(state, outbuf)
        fv.ogg.ogg_stream_packetin(state, comment_header)
        fv.write_packets(state, outbuf)
        fv.ogg.ogg_stream_packetin(state, setup_header)
        fv.write_packets(state, outbuf)
        fv.write_packets(state, outbuf, func=fv.ogg.ogg_stream_flush)

        target_samples = int(getattr(sample, "samples", 0) or 0)
        packetno = setup_header.packetno
        granulepos = 0
        prev_blocksize = 0
        inbuf = fv.BinaryReader(io.BytesIO(sample.data))
        packet_size = inbuf.read_type("H")
        while packet_size:
            packetno += 1
            packet = fv.OggPacket()
            raw_pkt = inbuf.read(packet_size)
            if len(raw_pkt) != packet_size:
                raise ValueError(f"Truncated Vorbis packet ({len(raw_pkt)} < {packet_size})")
            buf = ctypes.create_string_buffer(raw_pkt, packet_size)
            packet.packet = ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))
            packet.bytes = packet_size
            packet.packetno = packetno
            try:
                packet_size = inbuf.read_type("H")
            except ValueError:
                packet_size = 0
            packet.e_o_s = 1 if not packet_size else 0

            blocksize = fv.vorbis.vorbis_packet_blocksize(info, packet)
            if blocksize <= 0:
                raise ValueError(f"Invalid Vorbis packet blocksize {blocksize}")

            granulepos = int(granulepos + (blocksize + prev_blocksize) / 4) if prev_blocksize else 0
            if packet.e_o_s and target_samples > 0 and granulepos > target_samples:
                packet.granulepos = target_samples
            else:
                packet.granulepos = granulepos
            prev_blocksize = blocksize

            fv.ogg.ogg_stream_packetin(state, packet)
            fv.write_packets(state, outbuf)

        fv.write_packets(state, outbuf, func=fv.ogg.ogg_stream_flush)
        return outbuf.getvalue(), granulepos
    finally:
        try:
            fv.ogg.ogg_packet_clear(comment_header)
        except Exception:
            pass


def _try_extract_fsb5_vorbis_direct(raw: bytes) -> Optional[Tuple[bytes, int, int, float]]:
    """
    Attempt zero-reencode direct-copy extraction of an FMOD FSB5 Vorbis AudioClip into Ogg Vorbis.
    Returns (canonical_ogg_bytes, sample_rate, channels, duration_sec) or None to fall back safely.
    """
    if not raw or raw[:4] != b"FSB5":
        return None
    if not _init_fsb5_vorbis():
        return None

    fsb5 = _FSB5_MOD
    fv = _FSB5_VORBIS_MOD
    with _FSB5_LOCK:
        try:
            bank = fsb5.FSB5(raw)
            if bank.header.mode != fsb5.SoundFormat.VORBIS or not bank.samples:
                return None
            sample = bank.samples[0]
            vdata = sample.metadata.get(fsb5.MetadataChunkType.VORBISDATA)
            if vdata is None:
                return None
            crc32 = int(vdata.crc32) & 0xFFFFFFFF
            ch = int(sample.channels)
            freq = int(sample.frequency)
            target_samples = int(getattr(sample, "samples", 0) or 0)
            cache_key = (crc32, ch, freq)

            cached_hdr = _VORBIS_HEADER_CACHE.get(cache_key)
            if cache_key in _VORBIS_HEADER_CACHE and cached_hdr is None:
                return None

            ogg_raw: Optional[bytes] = None
            if cached_hdr is not None:
                bs_s, bs_l, setup_pkt = cached_hdr
                ogg_raw, _ = _rebuild_vorbis_packets_locked(fv, sample, bs_s, bs_l, setup_pkt)
            else:
                # 1. Exact built-in fsb5 lookup table
                if crc32 in fv.vorbis_header_lookup:
                    q, h_ch, h_rate = fv.vorbis_header_lookup[crc32]
                    bs_s, bs_l, setup_pkt = fv.get_header_info(q, h_ch, h_rate)
                    ogg_raw, _ = _rebuild_vorbis_packets_locked(fv, sample, bs_s, bs_l, setup_pkt)
                    _VORBIS_HEADER_CACHE[cache_key] = (bs_s, bs_l, setup_pkt)

                # 2. Exact CRC32-verified setup packet extracted from fmod.dll (incl. 16-24kHz pairs 512/1024 & 1024/1024)
                if ogg_raw is None and crc32 in _FMOD_SETUP_BY_CRC:
                    setup_pkt = _FMOD_SETUP_BY_CRC[crc32]
                    cand_pairs = (
                        [(512, 1024), (1024, 1024), (128, 1024), (256, 2048), (256, 4096), (512, 4096), (128, 2048), (64, 512)]
                        if freq <= 24000
                        else [(256, 2048), (128, 1024), (512, 1024), (1024, 1024), (256, 4096), (512, 4096), (128, 2048), (64, 512)]
                    )
                    best_match: Optional[Tuple[int, bytes, int, int]] = None
                    for bs_s, bs_l in cand_pairs:
                        try:
                            cand_ogg, gran = _rebuild_vorbis_packets_locked(fv, sample, bs_s, bs_l, setup_pkt)
                        except Exception:
                            continue
                        if target_samples <= 0:
                            best_match = (0, cand_ogg, bs_s, bs_l)
                            break
                        diff = abs(gran - target_samples)
                        if diff <= bs_l * 2 and (best_match is None or diff < best_match[0]):
                            best_match = (diff, cand_ogg, bs_s, bs_l)
                            if diff <= bs_l // 2:
                                break
                    if best_match is not None:
                        _, ogg_raw, bs_s, bs_l = best_match
                        _VORBIS_HEADER_CACHE[cache_key] = (bs_s, bs_l, setup_pkt)

                # 3. Runtime integer-quality (1..100) discovery for custom FMOD rates/qualities (e.g. BGM q=24)
                if ogg_raw is None:
                    rates = [freq] + [r for r in (48000, 44100, 32000, 24000, 22050, 16000, 11025, 8000) if r != freq]
                    priority_q = [63, 70, 50, 80, 24, 30, 40, 60, 75, 90, 100, 20, 10, 1]
                    qualities = priority_q + [q for q in range(1, 101) if q not in priority_q]
                    found_hdr: Optional[Tuple[int, int, bytes]] = None
                    for r in rates:
                        for q in qualities:
                            try:
                                bs_s, bs_l, buf = fv.get_header_info(q, ch, r)
                            except Exception:
                                continue
                            c = zlib.crc32(buf) & 0xFFFFFFFF
                            if c not in fv.vorbis_header_lookup:
                                fv.vorbis_header_lookup[c] = (q, ch, r)
                            if c == crc32:
                                found_hdr = (bs_s, bs_l, buf)
                                break
                        if found_hdr is not None:
                            break
                    if found_hdr is not None:
                        bs_s, bs_l, setup_pkt = found_hdr
                        ogg_raw, _ = _rebuild_vorbis_packets_locked(fv, sample, bs_s, bs_l, setup_pkt)
                        _VORBIS_HEADER_CACHE[cache_key] = found_hdr
                    else:
                        _VORBIS_HEADER_CACHE[cache_key] = None
                        return None

            if not ogg_raw or not ogg_raw.startswith(b"OggS"):
                return None

            canonical = _canonicalize_ogg_serial(ogg_raw)
            dur = round(float(target_samples) / float(freq), 3) if (target_samples > 0 and freq > 0) else 0.0
            return canonical, freq, ch, dur
        except Exception:
            return None


def extract_audioclip_preserve_format(rd: object, asset_key: str) -> Tuple[str, bytes, dict]:
    """
    Extract an AudioClip while preserving its original format:
      - Raw OggS / FSB5 Vorbis -> zero-reencode direct bitstream copy into deterministic .ogg
      - Raw RIFF / Unity PCM (compFmt=0) / .wav keys -> .wav
      - Raw ftyp -> .m4a
      - Fallback for non-Vorbis FSB5 codecs (ADPCM/etc.) -> fmod_toolkit decode + Vorbis q=0.9 (.ogg) / .wav
    Returns (ext, file_bytes, meta_dict).
    """
    import soundfile as sf

    raw = _get_raw_audioclip_bytes(rd)
    meta = {
        "durationSec": round(float(getattr(rd, "m_Length", 0.0) or 0.0), 3),
        "sampleRate": int(getattr(rd, "m_Frequency", 0) or 0),
        "channels": int(getattr(rd, "m_Channels", 0) or 0),
    }

    if raw:
        magic = raw[:8]
        if magic[:4] == b"OggS":
            out_bytes = _canonicalize_ogg_serial(raw)
            return ".ogg", out_bytes, meta
        if magic[:4] == b"RIFF":
            return ".wav", raw, meta
        if len(magic) >= 8 and magic[4:8] == b"ftyp":
            return ".m4a", raw, meta
        if magic[:4] == b"FSB5" and not asset_key.lower().endswith(".wav"):
            direct = _try_extract_fsb5_vorbis_direct(raw)
            if direct is not None:
                out_bytes, d_sr, d_ch, d_dur = direct
                try:
                    info = sf.info(io.BytesIO(out_bytes))
                    if info.samplerate > 0:
                        meta["sampleRate"] = int(info.samplerate)
                        meta["channels"] = int(info.channels)
                        meta["durationSec"] = round(float(info.frames) / float(info.samplerate), 3)
                        return ".ogg", out_bytes, meta
                except Exception:
                    pass
                # If soundfile couldn't parse header, fall through safely to fmod_toolkit decode!

    samples = getattr(rd, "samples", None) or {}
    wav_bytes = b""
    for _, b in samples.items():
        if b:
            wav_bytes = b
            break
    if not wav_bytes:
        raise ValueError(f"No readable AudioClip samples found in {asset_key}")

    comp_fmt = getattr(rd, "m_CompressionFormat", None)
    key_low = asset_key.lower()
    # Keep .wav if source explicitly PCM (comp_fmt == 0) or .wav key; otherwise Vorbis -> .ogg
    want_wav = key_low.endswith(".wav") or comp_fmt == 0

    try:
        info = sf.info(io.BytesIO(wav_bytes))
        if info.samplerate > 0:
            meta["sampleRate"] = int(info.samplerate)
            meta["channels"] = int(info.channels)
            meta["durationSec"] = round(float(info.frames) / float(info.samplerate), 3)
    except Exception:
        pass

    if want_wav:
        return ".wav", wav_bytes, meta

    # Preserve Vorbis/.ogg format at near-transparent quality (0.9 ~320kbps) using chunked libsndfile writes
    # (avoids Windows C stack overflow on long BGM while preventing low-bitrate default q=0.4 degradation)
    data, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=True)
    out_bio = io.BytesIO()
    with sf.SoundFile(
        out_bio,
        mode="w",
        samplerate=sr,
        channels=data.shape[1],
        format="OGG",
        subtype="VORBIS",
    ) as out_f:
        try:
            out_f.compression_level = 0.9
        except Exception:
            pass
        chunk_frames = 16384
        for off in range(0, len(data), chunk_frames):
            out_f.write(data[off : off + chunk_frames])
    ogg_bytes = _canonicalize_ogg_serial(out_bio.getvalue())
    return ".ogg", ogg_bytes, meta


def extract_audio_bundle_batch(
    bundle_path: Path,
    canonical_items: List[Tuple[str, List[str]]],
    data_dir: Path,
) -> Tuple[Dict[str, dict], Dict[str, str], Dict[str, int], List[str]]:
    """
    Load a Unity audio bundle ONCE and extract all canonical audio clips preserving format (.ogg/.wav/.m4a)
    with MD5 deduplication.
    canonical_items: list of (canonical_key, all_alias_keys)
    Returns (registry_entries_by_key, outputs_md5_map, status_counts, errors).
    """
    counts = {"created": 0, "updated": 0, "skipped": 0}
    outputs: Dict[str, str] = {}
    registry: Dict[str, dict] = {}
    errors: List[str] = []

    env = UnityPy.load(str(bundle_path))
    clips: List[Tuple[str, object]] = []
    for obj in env.objects:
        if obj.type.name == "AudioClip":
            rd = obj.read()
            cname = getattr(rd, "m_Name", "") or ""
            clips.append((cname, rd))

    if not clips:
        del env
        counts["skipped"] += len(canonical_items)
        return registry, outputs, counts, errors

    audio_root = data_dir / "audio"
    for canon_key, alias_keys in canonical_items:
        try:
            target_rd = _pick_matching_object(clips, canon_key)
            if target_rd is None:
                for ak in alias_keys:
                    target_rd = _pick_matching_object(clips, ak)
                    if target_rd is not None:
                        break
            if target_rd is None:
                counts["skipped"] += 1
                continue

            ext, audio_bytes, meta = extract_audioclip_preserve_format(target_rd, canon_key)
            out_path = _mirrored_path(audio_root, canon_key, ext)
            st, digest = write_bytes_if_changed(out_path, audio_bytes)
            counts[st] += 1
            rel_out = out_path.relative_to(data_dir).as_posix()
            outputs[rel_out] = digest
            reg_entry = {
                "path": rel_out,
                "ext": ext,
                "mediaType": MIME_BY_EXT.get(ext, "application/octet-stream"),
                "durationSec": meta.get("durationSec", 0.0),
                "sampleRate": meta.get("sampleRate", 0),
                "channels": meta.get("channels", 0),
                "bytes": len(audio_bytes),
            }
            registry[canon_key] = reg_entry
            for ak in alias_keys:
                registry[ak] = reg_entry
        except Exception as exc:
            errors.append(f"{canon_key}: {exc}")

    del clips
    del env
    return registry, outputs, counts, errors


def extract_image_bundle_batch(
    bundle_path: Path,
    asset_keys: List[str],
    data_dir: Path,
) -> Tuple[Dict[str, str], Dict[str, str], Dict[str, int], List[str]]:
    """
    Load a Unity image bundle ONCE and extract all matching Texture2D/Sprite PNGs
    into data/images/<native_path>.png with MD5 deduplication.
    Returns (registry_map_key_to_rel, outputs_md5_map, status_counts, errors).
    """
    counts = {"created": 0, "updated": 0, "skipped": 0}
    outputs: Dict[str, str] = {}
    registry: Dict[str, str] = {}
    errors: List[str] = []

    if not bundle_path.is_file():
        return registry, outputs, counts, [f"Image bundle not found: {bundle_path}"]

    env = UnityPy.load(str(bundle_path))
    tex_objs: List[Tuple[str, object]] = []
    spr_objs: List[Tuple[str, object]] = []
    for obj in env.objects:
        try:
            if obj.type.name == "Texture2D":
                rd = obj.read()
                tex_objs.append((getattr(rd, "m_Name", "") or "", rd))
            elif obj.type.name == "Sprite":
                rd = obj.read()
                spr_objs.append((getattr(rd, "m_Name", "") or "", rd))
        except Exception as exc:
            errors.append(f"{bundle_path.name}#{obj.path_id}: {exc}")

    def _safe_image(rd: object) -> Optional[Image.Image]:
        try:
            im = getattr(rd, "image", None)
            if im is not None and getattr(im, "width", 0) > 0 and getattr(im, "height", 0) > 0:
                return im
        except Exception:
            return None
        return None

    img_root = data_dir / "images"
    for asset_key in asset_keys:
        try:
            best_img = None
            # Prefer cropped Sprite when Sprites exist (prevents single-Texture2D SpriteAtlas from returning full uncropped sheet)
            if spr_objs:
                matched_spr = _pick_matching_object(spr_objs, asset_key)
                if matched_spr is not None:
                    best_img = _safe_image(matched_spr)

            if best_img is None and tex_objs:
                matched_tex = _pick_matching_object(tex_objs, asset_key)
                if matched_tex is not None:
                    best_img = _safe_image(matched_tex)

            if best_img is None and asset_key.startswith("BFA/") and tex_objs:
                for hint in ("fa", "background", "far", "horizon", "ground"):
                    cand = next((rd for name, rd in tex_objs if hint in name.lower()), None)
                    if cand is not None:
                        im = _safe_image(cand)
                        if im is not None:
                            best_img = im
                            break

            if best_img is None:
                best_area = -1
                for _, rd in tex_objs:
                    img = _safe_image(rd)
                    if img is not None:
                        area = img.width * img.height
                        if area > best_area:
                            best_area = area
                            best_img = img

            if best_img is None:
                for _, rd in spr_objs:
                    img = _safe_image(rd)
                    if img is not None:
                        best_img = img
                        break

            if best_img is None:
                counts["skipped"] += 1
                continue

            out_path = _mirrored_path(img_root, asset_key, ".png")
            png_bytes = _pil_to_png_bytes(best_img)
            st, digest = write_bytes_if_changed(out_path, png_bytes)
            counts[st] += 1
            rel_out = out_path.relative_to(data_dir).as_posix()
            outputs[rel_out] = digest
            registry[asset_key] = rel_out
        except Exception as exc:
            errors.append(f"{asset_key}: {exc}")

    del tex_objs
    del spr_objs
    del env
    return registry, outputs, counts, errors


def extract_image(asset_key: str, bundle_path: Path, data_dir: Path) -> Path:
    """
    Single-image extraction helper (used during indexing for nameplate theme color sampling).
    Writes into data/images/<native_path>.png using MD5 deduplication.
    """
    out_path = _mirrored_path(data_dir / "images", asset_key, ".png")
    if out_path.is_file() and out_path.stat().st_size > 100:
        return out_path
    with _get_lock(f"image:{str(out_path).lower()}"):
        if out_path.is_file() and out_path.stat().st_size > 100:
            return out_path
        reg, _, _, errs = extract_image_bundle_batch(bundle_path, [asset_key], data_dir)
        if asset_key not in reg:
            raise ValueError(errs[0] if errs else f"Failed to extract image {asset_key}")
        return data_dir / reg[asset_key]


def import_direct_file_persistent(
    src_path: Path,
    rel_path: str,
    data_dir: Path,
) -> Tuple[dict, str, str, str]:
    """
    Import a file from local_data/DirectCache into data/direct/ with MD5 deduplication.
    Preserves native format for .mp4/.webm/.png/.jpg/.webp/.ogg/.wav/.json/.txt;
    converts browser-incompatible .dds -> .png so browsers can display it directly.
    Returns (registry_entry, rel_out_path, status, md5_hex).
    """
    ext = src_path.suffix.lower()
    direct_root = data_dir / "direct"

    if ext in (".dds", ".bmp", ".tga", ".tif", ".tiff"):
        dest = _mirrored_path(direct_root, rel_path, ".png")
        with Image.open(src_path) as im:
            if im.mode in ("I;16", "I;16L", "I;16B", "I;16N", "I"):
                conv = im.point(lambda v: v * (1.0 / 256.0), mode="L").convert("RGBA")
            else:
                conv = im.convert("RGBA")
            png_bytes = _pil_to_png_bytes(conv)
        st, digest = write_bytes_if_changed(dest, png_bytes)
        rel_out = dest.relative_to(data_dir).as_posix()
        return {"path": rel_out, "ext": ".png", "mediaType": "image/png"}, rel_out, st, digest

    dest = _mirrored_path(direct_root, rel_path, "")
    st, digest = copy_file_if_changed(src_path, dest)
    rel_out = dest.relative_to(data_dir).as_posix()
    return {
        "path": rel_out,
        "ext": ext,
        "mediaType": MIME_BY_EXT.get(ext, "application/octet-stream"),
    }, rel_out, st, digest


def get_audio_info_from_file(asset_key: str, file_path: Path, cached_meta: Optional[dict] = None) -> dict:
    """Read exact duration / sample rate / channels metadata from a persistent audio file (.ogg/.wav/.m4a)."""
    info = {
        "key": asset_key,
        "filename": file_path.name,
        "format": file_path.suffix.lower().lstrip("."),
        "durationSec": float((cached_meta or {}).get("durationSec") or 0.0),
        "sampleRate": int((cached_meta or {}).get("sampleRate") or 0),
        "channels": int((cached_meta or {}).get("channels") or 0),
        "bytes": file_path.stat().st_size if file_path.is_file() else 0,
    }
    if info["durationSec"] > 0 and info["sampleRate"] > 0:
        return info

    try:
        import soundfile as sf

        si = sf.info(str(file_path))
        info["sampleRate"] = int(si.samplerate)
        info["channels"] = int(si.channels)
        if si.samplerate > 0:
            info["durationSec"] = round(float(si.frames) / float(si.samplerate), 3)
        return info
    except Exception:
        pass

    if file_path.suffix.lower() == ".wav":
        try:
            with wave.open(str(file_path), "rb") as wf:
                frames = wf.getnframes()
                rate = wf.getframerate()
                info["sampleRate"] = rate
                info["channels"] = wf.getnchannels()
                if rate > 0:
                    info["durationSec"] = round(frames / float(rate), 3)
            return info
        except Exception:
            pass

    try:
        import mutagen

        mf = mutagen.File(str(file_path))
        if mf is not None and getattr(mf, "info", None) is not None:
            info["durationSec"] = round(float(getattr(mf.info, "length", 0.0) or 0.0), 3)
            info["sampleRate"] = int(getattr(mf.info, "sample_rate", 0) or 0)
            info["channels"] = int(getattr(mf.info, "channels", 0) or 0)
    except Exception:
        pass
    return info
