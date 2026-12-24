"""
Persistent Data Importer & Native Folder Picker for GGXView.
Imports game assets from user-selected Unity Data and Local Data folders directly into
GGXView/data/ with:
  - Full upfront persistent extraction (no runtime lazy cache dependency)
  - Format preservation (.ogg Vorbis, .wav PCM, .m4a, .png, .mp4, Spine .json/.skel/.atlas)
  - MD5 deduplication (identical MD5 -> skip, different MD5 -> overwrite, new -> create)
  - Multi-core bundle-grouped extraction with live progress reporting & graceful cancellation
"""

from __future__ import annotations

import concurrent.futures
from concurrent.futures.process import BrokenProcessPool
from dataclasses import dataclass, field
import hashlib
import inspect
import json
import logging
import os
import re
import struct
import subprocess
import sys
import threading
import time
import uuid
import warnings
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

import extractor as _extractor_mod
from extractor import (
    cleanup_part_files,
    extract_audio_bundle_batch,
    extract_image_bundle_batch,
    extract_spine_persistent,
    import_direct_file_persistent,
    md5_file,
    write_bytes_if_changed,
)

EXTRACTOR_VERSION = _extractor_mod.EXTRACTOR_VERSION
_DEFAULT_EXTRACTOR_VERSION = EXTRACTOR_VERSION

SPINE_PREFIXES = {"SCS", "SBCV", "SBC", "SBSX", "SCBS", "SBM", "SBES", "SSD", "SAS"}
AUDIO_PREFIXES = {"ASA", "ASBM", "ASCS", "ASCB", "ASCM", "ASTM", "ASS", "ASASE", "SE"}
IMAGE_PREFIXES = {
    "TCBX", "TSTX", "TSTTX", "TMCB", "TMCT", "TMGIB", "TMB", "TAB", "BFA", "TFB", "TQTB",
    "ICV", "ICS", "TTE", "TTL", "TCNP", "TIBI", "TEII", "TI", "TCC", "TAIT", "TMET",
    "TRI", "IRS", "TPIF", "TTT", "TZRT",
    "TII", "TMI", "TZBI", "TCI", "TTF", "TAI", "TSI", "TSDI", "TTEI", "TCIF",
    "TSL", "TSBI", "TTS", "TBRE", "TBRL",
}
STATIC_UI_IMAGE_KEYS = {
    "Local/Ui Textures/bt_adv_close.png",
    "Local/Ui Textures/bt_adv_menu.png",
    "Local/Ui Textures/icon_adv_auto.png",
    "Local/Ui Textures/icon_adv_log.png",
    "Local/Ui Textures/icon_adv_skip.png",
    "Local/Ui Textures/icon_adv_uioff.png",
    "Local/Ui Textures/icon_sound.png",
    "Local/Ui Textures/attribute_aggressive.png",
    "Local/Ui Textures/attribute_smart.png",
    "Local/Ui Textures/attribute_shy.png",
    "Local/Ui Textures/attribute_cute.png",
    "Local/Ui Textures/attribute_comical.png",
    "Local/Ui Textures/attribute_clever.png",
}
MANIFEST_VERSION = 4
BUNDLE_FINGERPRINT_VERSION = 2
MAX_BUNDLE_RETRIES = 2
MANIFEST_CHECKPOINT_BUNDLES = 150
MANIFEST_CHECKPOINT_SECONDS = 5.0
_BUNDLE_STATUSES = {"complete", "empty", "failed"}

logger = logging.getLogger(__name__)


def _effective_extractor_version() -> Any:
    """Resolve EXTRACTOR_VERSION while honoring monkeypatches on either module."""
    if EXTRACTOR_VERSION != _DEFAULT_EXTRACTOR_VERSION:
        return EXTRACTOR_VERSION
    return getattr(_extractor_mod, "EXTRACTOR_VERSION", _DEFAULT_EXTRACTOR_VERSION)


def _bundle_request_fingerprint(kind: str, src_tag: str, req_keys: List[str]) -> str:
    """Stable SHA-256 over everything that can change a bundle's extracted outputs."""
    parts = [
        f"ggx-bundle-fingerprint-v{BUNDLE_FINGERPRINT_VERSION}",
        f"kind={kind}",
        f"source={src_tag}",
        f"extractor={_effective_extractor_version()}",
    ]
    parts.extend(sorted({str(k) for k in req_keys}))
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def _make_bundle_manifest_entry(
    status: str,
    bundle_md5: str,
    request_sha256: str,
    registry: Dict[str, Any],
    outputs: Dict[str, str],
    attempts: int,
    error: str = "",
) -> Dict[str, Any]:
    entry: Dict[str, Any] = {
        "bundle_md5": bundle_md5,
        "request_sha256": request_sha256,
        "status": status,
        "attempts": max(1, int(attempts)),
        "registry": dict(registry) if status == "complete" else {},
        "outputs": dict(outputs) if status == "complete" else {},
    }
    if status == "failed":
        entry["error"] = (error or "Unknown extraction error")[:2000]
    return entry


@dataclass
class _BundleWorkItem:
    bp_str: str
    payload: Any
    mkey: str
    b_md5: str
    request_sha256: str
    label: str
    attempt: int = 0
    acc_registry: Dict[str, Any] = field(default_factory=dict)
    acc_outputs: Dict[str, str] = field(default_factory=dict)


# ==================== TOP-LEVEL MULTIPROCESSING WORKERS ====================

def _worker_extract_image_bundle(
    bundle_path_str: str,
    keys: List[str],
    data_dir_str: str,
) -> Tuple[str, Dict[str, str], Dict[str, str], Dict[str, int], List[str]]:
    warnings.filterwarnings("ignore")
    bp = Path(bundle_path_str)
    data_dir = Path(data_dir_str)
    reg, outputs, counts, errs = extract_image_bundle_batch(bp, keys, data_dir)
    return bundle_path_str, reg, outputs, counts, errs


def _worker_extract_spine_bundle(
    bundle_path_str: str,
    keys: List[str],
    data_dir_str: str,
) -> Tuple[str, Dict[str, dict], Dict[str, str], Dict[str, int], List[str]]:
    warnings.filterwarnings("ignore")
    bp = Path(bundle_path_str)
    data_dir = Path(data_dir_str)
    counts = {"created": 0, "updated": 0, "skipped": 0}
    outputs: Dict[str, str] = {}
    reg: Dict[str, dict] = {}
    errs: List[str] = []
    for k in keys:
        try:
            manifest, out_map, c = extract_spine_persistent(k, bp, data_dir)
            if manifest is not None:
                slug = manifest["slug"]
                reg[k] = {"slug": slug, "manifest": f"spine/{slug}/manifest.json"}
                outputs.update(out_map)
            for sk in counts:
                counts[sk] += c.get(sk, 0)
        except Exception as exc:
            errs.append(f"{k}: {exc}")
    return bundle_path_str, reg, outputs, counts, errs


def _worker_extract_audio_bundle(
    bundle_path_str: str,
    canonical_items: List[Tuple[str, List[str]]],
    data_dir_str: str,
) -> Tuple[str, Dict[str, dict], Dict[str, str], Dict[str, int], List[str]]:
    warnings.filterwarnings("ignore")
    bp = Path(bundle_path_str)
    data_dir = Path(data_dir_str)
    reg, outputs, counts, errs = extract_audio_bundle_batch(bp, canonical_items, data_dir)
    return bundle_path_str, reg, outputs, counts, errs


# ==================== NATIVE OS FOLDER PICKER ====================

def open_folder_dialog(title: str = "Select Folder", initial_dir: str = "") -> Dict[str, Any]:
    """
    Launch a native Windows File Explorer folder picker in an isolated subprocess
    so FastAPI/Uvicorn remains completely thread-safe and non-blocking.
    """
    init_clean = ""
    if initial_dir:
        p = Path(initial_dir)
        if p.is_dir():
            init_clean = str(p)
        elif p.parent.is_dir():
            init_clean = str(p.parent)

    script = (
        "import json, sys, tkinter as tk\n"
        "from tkinter import filedialog\n"
        "title = sys.argv[1]\n"
        "init_dir = sys.argv[2] if len(sys.argv) > 2 else ''\n"
        "root = tk.Tk()\n"
        "root.withdraw()\n"
        "try:\n"
        "    root.attributes('-topmost', True)\n"
        "except Exception:\n"
        "    pass\n"
        "root.update()\n"
        "kw = {'title': title, 'mustexist': True}\n"
        "if init_dir:\n"
        "    kw['initialdir'] = init_dir\n"
        "chosen = filedialog.askdirectory(**kw)\n"
        "root.destroy()\n"
        "print(json.dumps({'path': chosen or '', 'cancelled': not bool(chosen)}))\n"
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-c", script, title, init_clean],
            capture_output=True,
            text=True,
            timeout=300,
        )
        out = (proc.stdout or "").strip().splitlines()
        if out:
            res = json.loads(out[-1])
            if res.get("path"):
                res["path"] = str(Path(res["path"]))
            return res
        return {"path": "", "cancelled": True, "error": (proc.stderr or "").strip()}
    except Exception as exc:
        return {"path": "", "cancelled": True, "error": str(exc)}


# ==================== CONFIG & VALIDATION ====================

def _default_source_dirs() -> Tuple[str, str]:
    """Resolve dynamic OS user LocalLow default directories for Unity Data and Local Data."""
    user_home = Path(os.environ.get("USERPROFILE") or str(Path.home()))
    local_low = user_home / "AppData" / "LocalLow"
    default_unity = local_low / "Unity" / "KMS_マブラヴ・ガールズガーデン"
    default_local = local_low / "KMS" / "マブラヴ・ガールズガーデン"
    return str(default_unity), str(default_local)


def load_import_config(root_dir: Path) -> Dict[str, Any]:
    data_dir = root_dir / "data"
    cfg_path = data_dir / "meta" / "import_config.json"
    saved: Dict[str, Any] = {}
    if cfg_path.is_file():
        try:
            saved = json.loads(cfg_path.read_text(encoding="utf-8"))
        except Exception:
            saved = {}

    default_unity, default_local = _default_source_dirs()

    return {
        "unityDataDir": saved.get("unityDataDir") or default_unity,
        "localDataDir": saved.get("localDataDir") or default_local,
        "dataDir": str(data_dir),
        "lastImportAt": saved.get("lastImportAt") or "",
        "lastStats": saved.get("lastStats") or None,
    }


def save_import_config(root_dir: Path, config: Dict[str, Any]) -> None:
    meta_dir = root_dir / "data" / "meta"
    meta_dir.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(config, indent=2, ensure_ascii=False).encode("utf-8")
    write_bytes_if_changed(meta_dir / "import_config.json", raw)


# Unity Addressables on-disk cache / catalog signatures used for strict source folder validation.
_ADDR_HASH_DIR_RE = re.compile(r"^[0-9a-f]{32}$")
_ADDR_CATALOG_MAGIC = 0x0DE38942
_ADDR_CATALOG_VERSION = 2
_UNITY_BUNDLE_SIG_SAMPLE = 64
_MIN_HTTP_CONTENT_CACHE_BYTES = 16


def _is_valid_unity_bundle_dir(bundle_dir: str) -> bool:
    """A real Unity Addressables cache bundle folder contains <32-hex contentHash>/__data."""
    try:
        with os.scandir(bundle_dir) as it:
            for sub in it:
                if not sub.is_dir(follow_symlinks=False):
                    continue
                if not _ADDR_HASH_DIR_RE.match(sub.name):
                    continue
                data_path = os.path.join(sub.path, "__data")
                try:
                    if os.path.isfile(data_path) and os.path.getsize(data_path) > 0:
                        return True
                except OSError:
                    continue
    except OSError:
        return False
    return False


def _is_valid_addressables_catalog(bin_path: Path) -> bool:
    """Check the binary ContentCatalogData header (magic + version) produced by Addressables 2.x."""
    try:
        if not bin_path.is_file() or bin_path.stat().st_size < 36:
            return False
        with bin_path.open("rb") as fh:
            head = fh.read(8)
        if len(head) < 8:
            return False
        magic, version = struct.unpack("<II", head)
        return magic == _ADDR_CATALOG_MAGIC and version == _ADDR_CATALOG_VERSION
    except OSError:
        return False


def validate_source_dirs(unity_dir_str: str, local_dir_str: str) -> Dict[str, Any]:
    """Read-only strict inspection of user-chosen Unity Data & Local Data folders.

    The game uses a very specific two-folder layout. Extra unrelated files/folders
    beside the real data folders (account config, logs, *_monoscripts, etc.) are
    ignored, but at least one valid Unity bundle payload and the Local Data core
    folders (com.unity.addressables, com.Tivadar.Best.HTTP.v3, DirectCache) must
    exist and be valid. Completely unrelated trees are still rejected.
    """
    unity_info: Dict[str, Any] = {
        "path": unity_dir_str.strip(),
        "valid": False,
        "bundleCount": 0,
        "message": "Select Unity Data directory",
    }
    if unity_info["path"]:
        up = Path(unity_info["path"])
        if not up.is_dir():
            unity_info["message"] = "Directory does not exist"
        else:
            b_cnt = 0
            sampled = 0
            sampled_valid = 0
            legacy_valid = 0
            try:
                with os.scandir(up) as it:
                    for entry in it:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                        if _ADDR_HASH_DIR_RE.match(entry.name):
                            b_cnt += 1
                            if sampled < _UNITY_BUNDLE_SIG_SAMPLE or (sampled_valid == 0 and sampled < 512):
                                sampled += 1
                                if _is_valid_unity_bundle_dir(entry.path):
                                    sampled_valid += 1
                        else:
                            # Ignore unrelated siblings (account config, *_monoscripts, ...)
                            # while still recognizing legacy non-hash bundle folder names.
                            if _is_valid_unity_bundle_dir(entry.path):
                                legacy_valid += 1
            except OSError as exc:
                unity_info["message"] = f"Cannot read directory: {exc}"
            if unity_info["message"] == "Select Unity Data directory":
                total_valid = sampled_valid + legacy_valid
                if b_cnt == 0 and legacy_valid == 0:
                    unity_info["message"] = "Not a Unity Addressables cache folder (expected <bundle>/<32-hex>/__data)"
                elif total_valid == 0:
                    unity_info["message"] = "No Unity AssetBundle payloads (*/<hash>/__data) found"
                else:
                    unity_info["valid"] = True
                    unity_info["bundleCount"] = b_cnt + legacy_valid
                    unity_info["message"] = f"{b_cnt + legacy_valid:,} Unity bundles detected"

    local_info: Dict[str, Any] = {
        "path": local_dir_str.strip(),
        "valid": False,
        "catalogCount": 0,
        "hasMasterData": False,
        "directFileCount": 0,
        "message": "Select Local Data directory",
    }
    if local_info["path"]:
        lp = Path(local_info["path"])
        if not lp.is_dir():
            local_info["message"] = "Directory does not exist"
        else:
            aa_dir = lp / "com.unity.addressables"
            http_dir = lp / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content"
            dc_dir = lp / "DirectCache"
            bin_files: List[Path] = []
            if aa_dir.is_dir():
                try:
                    bin_files = sorted(p for p in aa_dir.rglob("*.bin") if p.is_file())
                except OSError:
                    bin_files = []
            valid_cats = sum(1 for p in bin_files if _is_valid_addressables_catalog(p))
            cat_cnt = len(bin_files)
            has_md = False
            if http_dir.is_dir():
                try:
                    for cache_file in http_dir.rglob("content.cache"):
                        if not cache_file.is_file():
                            continue
                        if not _ADDR_HASH_DIR_RE.match(cache_file.parent.name):
                            continue
                        try:
                            if cache_file.stat().st_size >= _MIN_HTTP_CONTENT_CACHE_BYTES:
                                has_md = True
                                break
                        except OSError:
                            continue
                except OSError:
                    has_md = False
            dc_ok = dc_dir.is_dir()
            dc_cnt = 0
            if dc_ok:
                dc_cnt = sum(
                    1
                    for f in dc_dir.rglob("*")
                    if f.is_file() and not f.name.endswith(".etag.txt")
                )
            local_info["catalogCount"] = cat_cnt
            local_info["hasMasterData"] = has_md
            local_info["directFileCount"] = dc_cnt
            cat_ok = cat_cnt > 0 and valid_cats > 0
            if cat_ok and has_md and dc_ok:
                local_info["valid"] = True
                parts = [f"{cat_cnt} catalogs", "MasterData OK"]
                if dc_cnt > 0:
                    parts.append(f"{dc_cnt} direct media")
                local_info["message"] = " · ".join(parts)
            elif cat_cnt == 0 and not has_md:
                local_info["message"] = "Missing com.unity.addressables (*.bin) & Best.HTTP.v3 MasterData"
            elif cat_cnt == 0:
                local_info["message"] = "Missing com.unity.addressables (*.bin) catalog files"
            elif not cat_ok:
                local_info["message"] = "com.unity.addressables (*.bin) has no valid Addressables catalog"
            elif not has_md:
                local_info["message"] = "Missing com.Tivadar.Best.HTTP.v3/LocalCache/Content MasterData"
            elif dc_dir.exists() and not dc_ok:
                local_info["message"] = "DirectCache exists but is not a directory"
            else:
                local_info["message"] = "Missing DirectCache folder"

    return {
        "unity": unity_info,
        "local": local_info,
        "ready": bool(unity_info["valid"] and local_info["valid"]),
    }


# ==================== PERSISTENT IMPORTER ENGINE ====================

class GGXImporter:
    def __init__(self, root_dir: Path) -> None:
        self.root_dir = root_dir
        self.data_dir = root_dir / "data"
        self.meta_dir = self.data_dir / "meta"
        self._lock = threading.Lock()
        self._cancel_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._state: Dict[str, Any] = self._idle_state()

    def _idle_state(self) -> Dict[str, Any]:
        return {
            "jobId": "",
            "running": False,
            "finished": False,
            "cancelled": False,
            "cancelling": False,
            "phase": "Idle",
            "phaseIndex": 0,
            "totalPhases": 5,
            "currentItem": "",
            "doneUnits": 0,
            "totalUnits": 0,
            "percent": 0.0,
            "elapsedSec": 0.0,
            "etaSec": None,
            "error": "",
            "stats": {
                "created": 0,
                "updated": 0,
                "skipped": 0,
                "errors": 0,
                "bundlesProcessed": 0,
                "bundlesSkipped": 0,
            },
            "recentErrors": [],
        }

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            snap = json.loads(json.dumps(self._state))
        if snap["running"] and self._started_at > 0:
            elapsed = max(0.0, time.monotonic() - self._started_at)
            snap["elapsedSec"] = round(elapsed, 1)
            done = snap["doneUnits"]
            total = snap["totalUnits"]
            if done > 2 and total > done and elapsed > 1.0:
                rate = done / elapsed
                snap["etaSec"] = round((total - done) / rate, 1)
        return snap

    _started_at: float = 0.0

    def is_running(self) -> bool:
        with self._lock:
            return bool(self._state["running"])

    def cancel(self) -> bool:
        """Request cancellation. Idempotent while the job is still finalizing."""
        with self._lock:
            if not self._state["running"]:
                return False
            self._cancel_event.set()
            self._state["cancelling"] = True
            self._state["phase"] = "Cancelling & saving progress..."
            return True

    def _check_cancel(self) -> None:
        if self._cancel_event.is_set():
            raise InterruptedError("Cancelled by user")

    def _elapsed_seconds(self) -> float:
        if self._started_at <= 0:
            return 0.0
        return round(max(0.0, time.monotonic() - self._started_at), 1)

    def start_import(
        self,
        unity_dir_str: str,
        local_dir_str: str,
        ggx_index: Any,
        on_complete: Optional[Callable[[], None]] = None,
    ) -> Dict[str, Any]:
        val = validate_source_dirs(unity_dir_str, local_dir_str)
        if not val["ready"]:
            raise ValueError(
                f"Invalid source directories: Unity=({val['unity']['message']}), Local=({val['local']['message']})"
            )
        with self._lock:
            if self._state["running"]:
                raise RuntimeError("An import job is already running")
            self._cancel_event.clear()
            self._started_at = time.monotonic()
            self._state = self._idle_state()
            self._state["jobId"] = uuid.uuid4().hex
            self._state["running"] = True
            self._state["phase"] = "1/5 Indexing Catalogs & MasterData..."
            self._state["phaseIndex"] = 1

        unity_dir = Path(unity_dir_str.strip())
        local_dir = Path(local_dir_str.strip())
        self._thread = threading.Thread(
            target=self._run_job,
            args=(unity_dir, local_dir, ggx_index, on_complete),
            daemon=True,
            name="GGXImporterThread",
        )
        self._thread.start()
        return self.get_status()

    def _update(self, **kwargs: Any) -> None:
        with self._lock:
            for k, v in kwargs.items():
                self._state[k] = v
            done = self._state["doneUnits"]
            total = self._state["totalUnits"]
            self._state["percent"] = round((done / total) * 100.0, 1) if total > 0 else 0.0

    def _add_stats(
        self,
        created: int = 0,
        updated: int = 0,
        skipped: int = 0,
        errors: Optional[List[str]] = None,
        bundles_processed: int = 0,
        bundles_skipped: int = 0,
        units_delta: int = 0,
        current_item: Optional[str] = None,
    ) -> None:
        with self._lock:
            st = self._state["stats"]
            st["created"] += created
            st["updated"] += updated
            st["skipped"] += skipped
            st["bundlesProcessed"] += bundles_processed
            st["bundlesSkipped"] += bundles_skipped
            if errors:
                st["errors"] += len(errors)
                rec = self._state["recentErrors"]
                for e in errors:
                    if len(rec) < 40:
                        rec.append(e)
            if units_delta:
                self._state["doneUnits"] += units_delta
            if current_item is not None:
                self._state["currentItem"] = current_item
            done = self._state["doneUnits"]
            total = self._state["totalUnits"]
            self._state["percent"] = round((done / total) * 100.0, 1) if total > 0 else 0.0

    def _load_manifest(self) -> Dict[str, Any]:
        mp = self.meta_dir / "import_manifest.json"
        if mp.is_file():
            try:
                data = json.loads(mp.read_text(encoding="utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("manifest root must be an object")
                ver = data.get("version", 1)
                if ver != MANIFEST_VERSION:
                    # Pre-v4 entries carry only a truncated request signature and an
                    # untrusted "empty" flag. Ignore them for one verification pass.
                    return {"version": MANIFEST_VERSION, "bundles": {}}
                bundles = data.get("bundles")
                if not isinstance(bundles, dict):
                    bundles = {}
                clean: Dict[str, Any] = {}
                for key, entry in bundles.items():
                    if (
                        isinstance(key, str)
                        and isinstance(entry, dict)
                        and entry.get("status") in _BUNDLE_STATUSES
                        and isinstance(entry.get("bundle_md5"), str)
                        and isinstance(entry.get("request_sha256"), str)
                    ):
                        clean[key] = entry
                data["version"] = MANIFEST_VERSION
                data["bundles"] = clean
                return data
            except Exception:
                pass
        return {"version": MANIFEST_VERSION, "bundles": {}}

    def _save_manifest(self, manifest: Dict[str, Any]) -> None:
        self.meta_dir.mkdir(parents=True, exist_ok=True)
        manifest["version"] = MANIFEST_VERSION
        raw = json.dumps(manifest, ensure_ascii=False).encode("utf-8")
        write_bytes_if_changed(self.meta_dir / "import_manifest.json", raw)

    def _read_manifest_raw(self) -> Optional[bytes]:
        mp = self.meta_dir / "import_manifest.json"
        try:
            return mp.read_bytes() if mp.is_file() else None
        except OSError:
            return None

    def _restore_manifest_raw(self, raw: Optional[bytes]) -> None:
        mp = self.meta_dir / "import_manifest.json"
        try:
            if raw is None:
                if mp.is_file():
                    mp.unlink()
            else:
                self.meta_dir.mkdir(parents=True, exist_ok=True)
                write_bytes_if_changed(mp, raw)
        except Exception:
            logger.exception("Failed to restore the previous import manifest")

    def _collect_keys_to_import(
        self,
        resolved_keys: Dict[str, str],
        ui_payload: Dict[str, Any],
        master_data: Dict[str, Any],
    ) -> Tuple[Dict[str, List[str]], Dict[str, List[str]], Dict[str, List[Tuple[str, List[str]]]]]:
        """
        Group all required Spine, Image, and Audio keys by unique source bundle path
        so every Unity bundle is loaded ONCE. Deduplicates audio aliases (e.g. ASA/x vs x).
        """
        spine_keys: Set[str] = set()
        image_keys: Set[str] = set()
        audio_keys: Set[str] = set()

        # 1. Prefix-based collection from resolved catalog keys
        for k in resolved_keys:
            p = k.split("/", 1)[0] if "/" in k else ""
            if p in SPINE_PREFIXES:
                spine_keys.add(k)
            elif p in AUDIO_PREFIXES or k.startswith("Local/SoundEffects/") or (p.isdigit() and k.lower().endswith((".ogg", ".wav"))):
                audio_keys.add(k)
            elif p in IMAGE_PREFIXES or k in STATIC_UI_IMAGE_KEYS:
                image_keys.add(k)

        # 2. Walk ui_payload to guarantee EVERY UI-referenced Addressables key (must contain '/') is extracted
        def _walk_ui(obj: Any) -> None:
            if isinstance(obj, str):
                if "/" in obj and obj in resolved_keys:
                    p = obj.split("/", 1)[0]
                    if p in SPINE_PREFIXES:
                        spine_keys.add(obj)
                    elif p in AUDIO_PREFIXES or obj.startswith("Local/SoundEffects/") or obj.lower().endswith((".ogg", ".wav")):
                        audio_keys.add(obj)
                    else:
                        image_keys.add(obj)
            elif isinstance(obj, dict):
                for v in obj.values():
                    _walk_ui(v)
            elif isinstance(obj, list):
                for v in obj:
                    _walk_ui(v)

        _walk_ui(ui_payload)

        # 3. Group Spine keys by bundle
        spine_by_bundle: Dict[str, List[str]] = {}
        for k in sorted(spine_keys):
            bp = resolved_keys.get(k)
            if bp and os.path.isfile(bp):
                spine_by_bundle.setdefault(bp, []).append(k)

        # 4. Group Image keys by bundle (exclude keys already handled as Spine/Audio)
        image_by_bundle: Dict[str, List[str]] = {}
        for k in sorted(image_keys - spine_keys - audio_keys):
            bp = resolved_keys.get(k)
            if bp and os.path.isfile(bp):
                image_by_bundle.setdefault(bp, []).append(k)

        # 5. Deduplicate Audio aliases (ASA/<rest> vs <rest> pointing to same bundle) and group by bundle
        audio_canon_map: Dict[Tuple[str, str], List[str]] = {}
        for k in sorted(audio_keys):
            bp = resolved_keys.get(k)
            if not bp or not os.path.isfile(bp):
                continue
            if not k.startswith("ASA/"):
                pref_k = f"ASA/{k}"
                if pref_k in audio_keys and resolved_keys.get(pref_k) == bp:
                    canon = pref_k
                else:
                    canon = k
            else:
                canon = k
            aliases = audio_canon_map.setdefault((bp, canon), [])
            if k != canon and k not in aliases:
                aliases.append(k)

        audio_by_bundle: Dict[str, List[Tuple[str, List[str]]]] = {}
        for (bp, canon), aliases in audio_canon_map.items():
            audio_by_bundle.setdefault(bp, []).append((canon, aliases))

        return spine_by_bundle, image_by_bundle, audio_by_bundle

    def _can_fast_skip_bundle(
        self,
        manifest_entry: Optional[dict],
        bundle_md5: str,
        request_sha256: str,
    ) -> bool:
        if not isinstance(manifest_entry, dict):
            return False
        if manifest_entry.get("bundle_md5") != bundle_md5:
            return False
        if manifest_entry.get("request_sha256") != request_sha256:
            return False
        status = manifest_entry.get("status")
        if status == "empty":
            return True
        if status != "complete":
            # Missing/legacy/failed states are never trusted as a fast skip.
            return False
        reg = manifest_entry.get("registry")
        outputs = manifest_entry.get("outputs")
        if not isinstance(reg, dict) or not reg:
            return False
        if not isinstance(outputs, dict) or not outputs:
            return False
        for rel_p in outputs:
            if not isinstance(rel_p, str) or not (self.data_dir / rel_p).is_file():
                return False
        return True

    @staticmethod
    def _candidate_consistent(candidate: Any, registry: Dict[str, Any]) -> bool:
        """Validate the in-memory candidate before persisting partial progress."""
        if candidate is None:
            return False
        try:
            ui_payload = candidate.ui_payload
            master_data = candidate.master_data
            resolved_keys = candidate.resolved_keys
        except Exception:
            return False
        if not isinstance(ui_payload, dict) or not isinstance(master_data, dict) or not isinstance(resolved_keys, dict):
            return False
        if "stats" not in ui_payload or "scenes" not in ui_payload:
            return False
        if not isinstance(registry, dict):
            return False
        for key in ("spine", "images", "audio", "direct"):
            if not isinstance(registry.get(key), dict):
                return False
        return True

    def _run_job(
        self,
        unity_dir: Path,
        local_dir: Path,
        ggx_index: Any,
        on_complete: Optional[Callable[[], None]],
    ) -> None:
        manifest = self._load_manifest()
        bundles_manifest = manifest.setdefault("bundles", {})
        if not isinstance(bundles_manifest, dict):
            bundles_manifest = {}
            manifest["bundles"] = bundles_manifest

        live_snapshot = ggx_index.snapshot
        new_registry: Dict[str, Dict[str, Any]] = {
            "spine": dict(live_snapshot.asset_registry.get("spine") or {}),
            "images": dict(live_snapshot.asset_registry.get("images") or {}),
            "audio": dict(live_snapshot.asset_registry.get("audio") or {}),
            "direct": dict(live_snapshot.asset_registry.get("direct") or {}),
        }
        candidate: Any = None
        cfg: Optional[Dict[str, Any]] = None
        outcome = "completed"
        error_exc: Optional[BaseException] = None

        # Manifest checkpoints are written only from this main job thread.
        checkpoint_state = {"last": time.monotonic(), "terminal": 0}

        def _checkpoint(force: bool = False) -> None:
            now = time.monotonic()
            if (
                not force
                and checkpoint_state["terminal"] < MANIFEST_CHECKPOINT_BUNDLES
                and (now - checkpoint_state["last"]) < MANIFEST_CHECKPOINT_SECONDS
            ):
                return
            checkpoint_state["terminal"] = 0
            checkpoint_state["last"] = now
            try:
                self._save_manifest(manifest)
            except Exception:
                logger.warning("Import manifest checkpoint failed", exc_info=True)

        def _note_terminal() -> None:
            checkpoint_state["terminal"] += 1
            _checkpoint(False)

        self._checkpoint_fn = _checkpoint
        self._note_terminal_fn = _note_terminal

        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self.meta_dir.mkdir(parents=True, exist_ok=True)
            # Remove leftover in-flight files from any previously interrupted run.
            cleanup_part_files(self.data_dir, recursive=True)

            # Save chosen paths immediately so they persist even if cancelled.
            cfg = load_import_config(self.root_dir)
            cfg["unityDataDir"] = str(unity_dir)
            cfg["localDataDir"] = str(local_dir)
            save_import_config(self.root_dir, cfg)

            self._check_cancel()

            # Phase 1: Index Catalogs & MasterData into an isolated candidate index.
            # The live snapshot stays readable and unchanged until the final commit.
            self._update(
                phase="1/5 Indexing Catalogs & MasterData...",
                phaseIndex=1,
                currentItem="Scanning Addressables & MasterData",
            )
            builder = ggx_index.new_builder(unity_dir, local_dir)
            try:
                params = inspect.signature(builder.rebuild).parameters
                supports_cancel = "cancel_check" in params or any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
                )
            except (TypeError, ValueError):
                supports_cancel = False
            if supports_cancel:
                builder.rebuild(save_persistent=False, cancel_check=self._cancel_event.is_set)
            else:
                # Compatibility with test doubles / older builders.
                builder.rebuild(save_persistent=False)
            candidate = builder.snapshot
            self._check_cancel()
            ui_payload = candidate.ui_payload
            resolved_keys = candidate.resolved_keys

            spine_by_bundle, image_by_bundle, audio_by_bundle = self._collect_keys_to_import(
                resolved_keys, ui_payload, candidate.master_data
            )

            direct_dir = local_dir / "DirectCache"
            direct_sources: List[Tuple[Path, str]] = []
            if direct_dir.is_dir():
                for f in sorted(direct_dir.rglob("*")):
                    if f.is_file() and not f.name.endswith(".etag.txt"):
                        direct_sources.append((f, f.relative_to(direct_dir).as_posix()))

            total_units = (
                len(direct_sources)
                + len(image_by_bundle)
                + len(spine_by_bundle)
                + len(audio_by_bundle)
            )
            self._update(totalUnits=max(1, total_units), doneUnits=0)

            # Phase 2: Direct Media Import (Multi-threaded MD5 dedup, format preserved)
            self._update(phase=f"2/5 Importing Direct Media ({len(direct_sources)} files)...", phaseIndex=2)
            self._run_direct_media_phase(direct_sources, new_registry["direct"])
            _checkpoint(force=True)

            max_workers = min(8, max(2, (os.cpu_count() or 4) - 2))
            data_dir_str = str(self.data_dir)

            # Phase 3: Images (Parallel MD5 pre-scan + multi-core ProcessPool with max_tasks_per_child)
            self._update(phase=f"3/5 Extracting Images ({len(image_by_bundle)} bundles)...", phaseIndex=3)
            self._process_bundle_phase(
                max_workers=max_workers,
                tasks_per_child=150,
                kind="image",
                items_by_bundle=image_by_bundle,
                bundles_manifest=bundles_manifest,
                target_registry=new_registry["images"],
                worker_fn=_worker_extract_image_bundle,
                data_dir_str=data_dir_str,
            )
            _checkpoint(force=True)

            # Phase 4: Spine Models
            self._update(phase=f"4/5 Extracting Spine Models ({len(spine_by_bundle)} bundles)...", phaseIndex=4)
            self._process_bundle_phase(
                max_workers=max_workers,
                tasks_per_child=90,
                kind="spine",
                items_by_bundle=spine_by_bundle,
                bundles_manifest=bundles_manifest,
                target_registry=new_registry["spine"],
                worker_fn=_worker_extract_spine_bundle,
                data_dir_str=data_dir_str,
            )
            _checkpoint(force=True)

            # Phase 5: Audio Clips (Format-preserving .ogg/.wav/.m4a)
            self._update(phase=f"5/5 Extracting Audio ({len(audio_by_bundle)} bundles)...", phaseIndex=5)
            self._process_bundle_phase(
                max_workers=max_workers,
                tasks_per_child=60,
                kind="audio",
                items_by_bundle=audio_by_bundle,
                bundles_manifest=bundles_manifest,
                target_registry=new_registry["audio"],
                worker_fn=_worker_extract_audio_bundle,
                data_dir_str=data_dir_str,
            )
            _checkpoint(force=True)

        except InterruptedError:
            outcome = "cancelled"
        except Exception as exc:
            outcome = "error"
            error_exc = exc
            logger.exception("Import job failed: %s", exc)

        try:
            self._finalize_import(
                outcome=outcome,
                manifest=manifest,
                candidate=candidate,
                new_registry=new_registry,
                ggx_index=ggx_index,
                on_complete=on_complete,
                cfg=cfg,
                error_exc=error_exc,
            )
        except Exception as exc:
            logger.exception("Import finalization failed")
            elapsed = self._elapsed_seconds()
            self._update(
                running=False,
                finished=False,
                cancelled=(outcome == "cancelled"),
                cancelling=False,
                phase=("Import Cancelled" if outcome == "cancelled" else "Import Failed"),
                error=str(exc),
                currentItem="",
                elapsedSec=elapsed,
                etaSec=None,
            )

    def _run_direct_media_phase(
        self,
        direct_sources: List[Tuple[Path, str]],
        target_registry: Dict[str, Any],
    ) -> None:
        if not direct_sources:
            self._check_cancel()
            return

        def _do_direct(pair: Tuple[Path, str]) -> Tuple[str, Optional[dict], str, Optional[str]]:
            src_p, rel = pair
            try:
                reg_entry, _, st, _ = import_direct_file_persistent(src_p, rel, self.data_dir)
                return rel, reg_entry, st, None
            except Exception as exc:
                return rel, None, "error", f"direct/{rel}: {exc}"

        max_workers = min(8, max(2, os.cpu_count() or 4))
        max_in_flight = max(2, max_workers * 2)
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=max_workers)
        in_flight: Dict[concurrent.futures.Future, Tuple[Path, str]] = {}
        idx = 0
        cancelled = False
        try:
            while True:
                if self._cancel_event.is_set():
                    cancelled = True
                while (
                    idx < len(direct_sources)
                    and not cancelled
                    and len(in_flight) < max_in_flight
                ):
                    fut = pool.submit(_do_direct, direct_sources[idx])
                    in_flight[fut] = direct_sources[idx]
                    idx += 1
                if cancelled:
                    for fut in list(in_flight):
                        if fut.cancel():
                            in_flight.pop(fut, None)
                if not in_flight:
                    break
                done_set, _ = concurrent.futures.wait(
                    list(in_flight.keys()),
                    timeout=0.25,
                    return_when=concurrent.futures.FIRST_COMPLETED,
                )
                for df in done_set:
                    pair = in_flight.pop(df, None)
                    if pair is None or df.cancelled():
                        continue
                    try:
                        rel, reg_entry, st, err_msg = df.result()
                    except Exception as exc:
                        rel = pair[1]
                        reg_entry, st, err_msg = None, "error", f"direct/{rel}: {exc}"
                    if reg_entry is not None:
                        target_registry[rel] = reg_entry
                        self._add_stats(
                            created=1 if st == "created" else 0,
                            updated=1 if st == "updated" else 0,
                            skipped=1 if st == "skipped" else 0,
                            units_delta=1,
                            current_item=rel,
                        )
                    else:
                        self._add_stats(
                            errors=[err_msg] if err_msg else None,
                            units_delta=1,
                            current_item=rel,
                        )
                if cancelled and not in_flight:
                    break
                if idx >= len(direct_sources) and not in_flight:
                    break
        finally:
            for fut in list(in_flight):
                fut.cancel()
            try:
                pool.shutdown(wait=True, cancel_futures=True)
            except Exception:
                pass
        if cancelled or self._cancel_event.is_set():
            raise InterruptedError("Cancelled by user")

    def _process_bundle_phase(
        self,
        max_workers: int,
        tasks_per_child: int,
        kind: str,
        items_by_bundle: Dict[str, Any],
        bundles_manifest: Dict[str, Any],
        target_registry: Dict[str, Any],
        worker_fn: Callable[..., Any],
        data_dir_str: str,
    ) -> None:
        checkpoint = getattr(self, "_checkpoint_fn", None) or (lambda force=False: None)
        note_terminal = getattr(self, "_note_terminal_fn", None) or (lambda: None)
        raw_items = list(items_by_bundle.items())
        if not raw_items:
            self._check_cancel()
            return

        def _prescan_one(pair: Tuple[str, Any]) -> Tuple[str, Any, str, str, str, str, Optional[str], Optional[dict]]:
            bp_str, payload = pair
            bp = Path(bp_str)
            is_hard = "StreamingAssets" in bp_str
            src_tag = "hard" if is_hard else "soft"
            try:
                b_label = f"{bp.parent.parent.name}/{bp.parent.name}" if bp.name == "__data" else bp.name
            except Exception:
                b_label = bp.name
            mkey = f"{kind}:{src_tag}:{b_label}"

            if kind == "audio":
                req_keys = [canon for canon, _ in payload]
                for _, aliases in payload:
                    req_keys.extend(aliases)
                display_lbl = payload[0][0] if payload else b_label
            else:
                req_keys = list(payload)
                display_lbl = payload[0] if payload else b_label

            request_sha256 = _bundle_request_fingerprint(kind, src_tag, req_keys)
            if self._cancel_event.is_set():
                return bp_str, payload, mkey, "", "", display_lbl, "cancelled", None

            try:
                b_md5 = md5_file(bp)
            except OSError:
                return bp_str, payload, mkey, "", request_sha256, display_lbl, None, None

            prev = bundles_manifest.get(mkey)
            if self._can_fast_skip_bundle(prev, b_md5, request_sha256):
                return bp_str, payload, mkey, b_md5, request_sha256, display_lbl, "skip", prev
            return bp_str, payload, mkey, b_md5, request_sha256, display_lbl, "extract", None

        pending_work: List[_BundleWorkItem] = []
        scan_workers = min(12, max(4, os.cpu_count() or 4))
        max_scan_in_flight = max(2, scan_workers * 2)
        scan_pool = concurrent.futures.ThreadPoolExecutor(max_workers=scan_workers)
        scan_in_flight: Dict[concurrent.futures.Future, Any] = {}
        scan_idx = 0
        scan_cancelled = False
        try:
            while True:
                if self._cancel_event.is_set():
                    scan_cancelled = True
                while (
                    scan_idx < len(raw_items)
                    and not scan_cancelled
                    and len(scan_in_flight) < max_scan_in_flight
                ):
                    fut = scan_pool.submit(_prescan_one, raw_items[scan_idx])
                    scan_in_flight[fut] = raw_items[scan_idx]
                    scan_idx += 1
                if scan_cancelled:
                    for fut in list(scan_in_flight):
                        if fut.cancel():
                            scan_in_flight.pop(fut, None)
                if not scan_in_flight:
                    break
                done_set, _ = concurrent.futures.wait(
                    list(scan_in_flight.keys()),
                    timeout=0.25,
                    return_when=concurrent.futures.FIRST_COMPLETED,
                )
                for df in done_set:
                    scan_in_flight.pop(df, None)
                    if scan_cancelled or self._cancel_event.is_set():
                        scan_cancelled = True
                        continue
                    if df.cancelled():
                        continue
                    res = df.result()
                    bp_str, payload, mkey, b_md5, request_sha256, display_lbl, action, prev = res
                    if action == "cancelled":
                        scan_cancelled = True
                        continue
                    if action is None:
                        self._add_stats(
                            skipped=1,
                            bundles_skipped=1,
                            units_delta=1,
                            current_item=display_lbl,
                        )
                        note_terminal()
                    elif action == "skip" and prev is not None:
                        if prev.get("status") == "complete":
                            target_registry.update(prev.get("registry") or {})
                        self._add_stats(
                            skipped=max(1, len(prev.get("outputs") or {})),
                            bundles_skipped=1,
                            units_delta=1,
                            current_item=display_lbl,
                        )
                        note_terminal()
                    else:
                        pending_work.append(
                            _BundleWorkItem(
                                bp_str=bp_str,
                                payload=payload,
                                mkey=mkey,
                                b_md5=b_md5,
                                request_sha256=request_sha256,
                                label=display_lbl,
                            )
                        )
                if scan_cancelled and not scan_in_flight:
                    break
                if scan_idx >= len(raw_items) and not scan_in_flight:
                    break
        finally:
            for fut in list(scan_in_flight):
                fut.cancel()
            try:
                scan_pool.shutdown(wait=True, cancel_futures=True)
            except Exception:
                pass

        if scan_cancelled or self._cancel_event.is_set():
            raise InterruptedError("Cancelled by user")
        if not pending_work:
            return

        def _count_value(counts: Dict[str, Any], key: str) -> int:
            try:
                return max(0, int(counts.get(key, 0) or 0))
            except (TypeError, ValueError):
                return 0

        def _make_failed_entry(item: _BundleWorkItem, error_text: str) -> None:
            bundles_manifest[item.mkey] = _make_bundle_manifest_entry(
                status="failed",
                bundle_md5=item.b_md5,
                request_sha256=item.request_sha256,
                registry={},
                outputs={},
                attempts=item.attempt + 1,
                error=error_text,
            )

        def _record_terminal(
            item: _BundleWorkItem,
            reg: Any,
            outputs: Any,
            counts: Any,
            errs: Any,
            *,
            force_terminal: bool = False,
        ) -> None:
            reg = reg if isinstance(reg, dict) else {}
            outputs = outputs if isinstance(outputs, dict) else {}
            counts = counts if isinstance(counts, dict) else {}
            err_list = [str(e) for e in (errs or []) if str(e)]

            if err_list and not force_terminal and item.attempt < MAX_BUNDLE_RETRIES:
                # Keep retry results in job memory only. Nothing partial reaches the
                # manifest or target registry until the bundle reaches terminal success.
                item.acc_registry.update(reg)
                item.acc_outputs.update(outputs)
                item.attempt += 1
                self._update(currentItem=f"Retrying ({item.attempt}/{MAX_BUNDLE_RETRIES}) {item.label}")
                pending_work.append(item)
                return

            attempts = item.attempt + 1
            if err_list:
                error_text = "; ".join(err_list)
                _make_failed_entry(item, error_text)
                self._add_stats(
                    created=_count_value(counts, "created"),
                    updated=_count_value(counts, "updated"),
                    skipped=_count_value(counts, "skipped"),
                    errors=err_list,
                    bundles_processed=1,
                    units_delta=1,
                    current_item=item.label,
                )
            else:
                merged_reg = dict(item.acc_registry)
                merged_reg.update(reg)
                merged_out = dict(item.acc_outputs)
                merged_out.update(outputs)
                if merged_reg or merged_out:
                    bundles_manifest[item.mkey] = _make_bundle_manifest_entry(
                        status="complete",
                        bundle_md5=item.b_md5,
                        request_sha256=item.request_sha256,
                        registry=merged_reg,
                        outputs=merged_out,
                        attempts=attempts,
                    )
                    if merged_reg:
                        target_registry.update(merged_reg)
                else:
                    bundles_manifest[item.mkey] = _make_bundle_manifest_entry(
                        status="empty",
                        bundle_md5=item.b_md5,
                        request_sha256=item.request_sha256,
                        registry={},
                        outputs={},
                        attempts=attempts,
                    )
                self._add_stats(
                    created=_count_value(counts, "created"),
                    updated=_count_value(counts, "updated"),
                    skipped=_count_value(counts, "skipped"),
                    bundles_processed=1,
                    units_delta=1,
                    current_item=item.label,
                )
            note_terminal()

        def _handle_worker_exception(
            item: _BundleWorkItem,
            exc: BaseException,
            *,
            force_terminal: bool = False,
        ) -> None:
            _record_terminal(
                item,
                {},
                {},
                {},
                [f"{item.label}: {exc}"],
                force_terminal=force_terminal,
            )

        def _dispatch_result(
            item: _BundleWorkItem,
            res: Any,
            *,
            force_terminal: bool = False,
        ) -> None:
            try:
                _, reg, outputs, counts, errs = res
            except Exception as exc:
                _handle_worker_exception(item, exc, force_terminal=force_terminal)
                return
            _record_terminal(item, reg, outputs, counts, errs, force_terminal=force_terminal)

        def _run_isolated_fallback(items: List[_BundleWorkItem]) -> None:
            """Retry interrupted items one-by-one in fresh single-worker pools so a single crashing bundle is safely skipped."""
            for item in items:
                if self._cancel_event.is_set():
                    break
                solo = concurrent.futures.ProcessPoolExecutor(max_workers=1, max_tasks_per_child=1)
                try:
                    if self._cancel_event.is_set():
                        break
                    fut = solo.submit(worker_fn, item.bp_str, item.payload, data_dir_str)
                    try:
                        res = fut.result()
                    except (BrokenProcessPool, ChildProcessError, OSError) as exc:
                        if self._cancel_event.is_set():
                            break
                        if item.attempt < MAX_BUNDLE_RETRIES:
                            item.attempt += 1
                            self._update(
                                currentItem=f"Retrying ({item.attempt}/{MAX_BUNDLE_RETRIES}) {item.label}"
                            )
                            pending_work.append(item)
                        else:
                            err_txt = f"Bundle process crashed after {item.attempt + 1} attempts: {exc}"
                            _make_failed_entry(item, err_txt)
                            self._add_stats(
                                errors=[f"{item.label}: {err_txt}"],
                                bundles_processed=1,
                                units_delta=1,
                                current_item=item.label,
                            )
                            note_terminal()
                    except Exception as exc:
                        _handle_worker_exception(
                            item, exc, force_terminal=self._cancel_event.is_set()
                        )
                    else:
                        _dispatch_result(
                            item, res, force_terminal=self._cancel_event.is_set()
                        )
                finally:
                    try:
                        solo.shutdown(wait=True, cancel_futures=True)
                    except Exception:
                        pass
                if self._cancel_event.is_set():
                    break

        def _make_pool(workers: int) -> concurrent.futures.ProcessPoolExecutor:
            return concurrent.futures.ProcessPoolExecutor(
                max_workers=workers,
                max_tasks_per_child=tasks_per_child,
            )

        idx = 0
        # Keep queued work near the worker count so cancellation never leaves a
        # large backlog of bundles waiting in the process pool queue.
        max_in_flight = max(1, max_workers)

        while idx < len(pending_work) and not self._cancel_event.is_set():
            pool = _make_pool(max_workers)
            in_flight: Dict[concurrent.futures.Future, _BundleWorkItem] = {}
            pool_broken = False
            retry_batch: List[_BundleWorkItem] = []
            try:
                while idx < len(pending_work) or in_flight:
                    if self._cancel_event.is_set():
                        break
                    while idx < len(pending_work) and len(in_flight) < max_in_flight:
                        if self._cancel_event.is_set():
                            break
                        item = pending_work[idx]
                        try:
                            fut = pool.submit(worker_fn, item.bp_str, item.payload, data_dir_str)
                        except BrokenProcessPool:
                            idx += 1
                            retry_batch = [item] + list(in_flight.values())
                            in_flight.clear()
                            pool_broken = True
                            break
                        in_flight[fut] = item
                        idx += 1
                    if pool_broken or not in_flight:
                        break
                    done_set, _ = concurrent.futures.wait(
                        list(in_flight.keys()),
                        timeout=0.25,
                        return_when=concurrent.futures.FIRST_COMPLETED,
                    )
                    cancel_now = self._cancel_event.is_set()
                    for df in done_set:
                        item = in_flight.pop(df, None)
                        if item is None:
                            continue
                        try:
                            res = df.result()
                        except BrokenProcessPool:
                            retry_batch = [item] + list(in_flight.values())
                            in_flight.clear()
                            pool_broken = True
                            break
                        except Exception as exc:
                            _handle_worker_exception(item, exc, force_terminal=cancel_now)
                        else:
                            _dispatch_result(item, res, force_terminal=cancel_now)
                    if pool_broken or cancel_now:
                        break

                if pool_broken:
                    for fut in list(in_flight):
                        fut.cancel()
                    in_flight.clear()
                    try:
                        pool.shutdown(wait=True, cancel_futures=True)
                    except Exception:
                        pass
                    if not self._cancel_event.is_set():
                        _run_isolated_fallback(retry_batch)
                elif self._cancel_event.is_set() and in_flight:
                    # Stop submitting, cancel queued work, then wait only for bundles
                    # already running. Never schedule retries during cancellation.
                    for fut in list(in_flight):
                        if fut.cancel():
                            in_flight.pop(fut, None)
                    while in_flight:
                        done_set, _ = concurrent.futures.wait(
                            list(in_flight.keys()),
                            return_when=concurrent.futures.FIRST_COMPLETED,
                        )
                        for df in done_set:
                            item = in_flight.pop(df, None)
                            if item is None or df.cancelled():
                                continue
                            try:
                                res = df.result()
                            except BrokenProcessPool:
                                err_txt = "Bundle process crashed during cancellation"
                                _make_failed_entry(item, err_txt)
                                self._add_stats(
                                    errors=[f"{item.label}: {err_txt}"],
                                    bundles_processed=1,
                                    units_delta=1,
                                    current_item=item.label,
                                )
                                note_terminal()
                            except Exception as exc:
                                _handle_worker_exception(item, exc, force_terminal=True)
                            else:
                                _dispatch_result(item, res, force_terminal=True)
            finally:
                for fut in list(in_flight):
                    fut.cancel()
                try:
                    pool.shutdown(wait=True, cancel_futures=True)
                except Exception:
                    pass
            if self._cancel_event.is_set():
                break

        if self._cancel_event.is_set():
            raise InterruptedError("Cancelled by user")

    def _finalize_import(
        self,
        *,
        outcome: str,
        manifest: Dict[str, Any],
        candidate: Any,
        new_registry: Dict[str, Dict[str, Any]],
        ggx_index: Any,
        on_complete: Optional[Callable[[], None]],
        cfg: Optional[Dict[str, Any]],
        error_exc: Optional[BaseException] = None,
    ) -> None:
        persist_error: Optional[BaseException] = None
        committed = False
        error_message = str(error_exc) if error_exc is not None else ""

        if outcome == "completed":
            self._update(
                phase="Finalizing persistent archive metadata...",
                currentItem="Writing ui_index & registry",
            )
            previous_manifest = self._read_manifest_raw()
            try:
                if candidate is None:
                    raise RuntimeError("Import candidate index was not built")
                if not self._candidate_consistent(candidate, new_registry):
                    raise RuntimeError("Import candidate state failed consistency check")
                self._save_manifest(manifest)
                ggx_index.commit_snapshot(
                    ui_payload=candidate.ui_payload,
                    master_data=candidate.master_data,
                    resolved_keys=candidate.resolved_keys,
                    asset_registry=new_registry,
                )
                committed = True
            except Exception as exc:
                persist_error = exc
                logger.exception("Failed to persist completed import")
                if not committed:
                    self._restore_manifest_raw(previous_manifest)

            if persist_error is None:
                if cfg is not None:
                    try:
                        final_stats = self.get_status()["stats"]
                        cfg["lastImportAt"] = datetime.now(timezone.utc).isoformat()
                        cfg["lastStats"] = final_stats
                        save_import_config(self.root_dir, cfg)
                    except Exception:
                        logger.exception("Failed to save import config timestamps")
                if on_complete:
                    try:
                        on_complete()
                    except Exception:
                        logger.warning("on_complete callback failed", exc_info=True)
                self._update(
                    running=False,
                    finished=True,
                    cancelled=False,
                    cancelling=False,
                    phase="Import Complete",
                    currentItem="",
                    percent=100.0,
                    elapsedSec=self._elapsed_seconds(),
                    etaSec=0.0,
                    error="",
                )
                return

            outcome = "error"
            error_exc = persist_error
            error_message = str(persist_error)

        if outcome == "cancelled":
            previous_manifest = self._read_manifest_raw()
            try:
                self._save_manifest(manifest)
            except Exception as exc:
                persist_error = exc
                logger.exception("Failed to save import manifest during cancellation")
                self._restore_manifest_raw(previous_manifest)

            if persist_error is None and candidate is not None:
                if self._candidate_consistent(candidate, new_registry):
                    try:
                        ggx_index.commit_snapshot(
                            ui_payload=candidate.ui_payload,
                            master_data=candidate.master_data,
                            resolved_keys=candidate.resolved_keys,
                            asset_registry=new_registry,
                        )
                        committed = True
                    except Exception as exc:
                        persist_error = exc
                        logger.exception(
                            "Failed to persist partial import progress during cancellation"
                        )
                else:
                    logger.warning(
                        "Skipping partial import commit: candidate failed consistency check"
                    )

            if on_complete:
                try:
                    on_complete()
                except Exception:
                    logger.warning("on_complete callback failed", exc_info=True)
            self._update(
                running=False,
                finished=False,
                cancelled=True,
                cancelling=False,
                phase=(
                    "Import Cancelled (progress saved)"
                    if committed
                    else "Import Cancelled"
                ),
                currentItem="",
                elapsedSec=self._elapsed_seconds(),
                etaSec=None,
                error=(str(persist_error) if persist_error else ""),
            )
            return

        # Exception path: persist verified partial progress exactly like cancellation,
        # but leave the live snapshot and metadata untouched if the candidate is not
        # consistent or persistence fails.
        if candidate is not None and self._candidate_consistent(candidate, new_registry):
            previous_manifest = self._read_manifest_raw()
            try:
                self._save_manifest(manifest)
                ggx_index.commit_snapshot(
                    ui_payload=candidate.ui_payload,
                    master_data=candidate.master_data,
                    resolved_keys=candidate.resolved_keys,
                    asset_registry=new_registry,
                )
                committed = True
            except Exception as exc:
                persist_error = exc
                logger.exception("Failed to persist partial import progress after error")
                self._restore_manifest_raw(previous_manifest)
        elif candidate is not None:
            logger.warning(
                "Skipping partial import commit after error: candidate failed consistency check"
            )

        if persist_error is not None:
            persist_note = f"Failed to persist partial progress: {persist_error}"
            error_message = f"{error_message}; {persist_note}" if error_message else persist_note

        if committed and on_complete:
            try:
                on_complete()
            except Exception:
                logger.warning("on_complete callback failed", exc_info=True)
        self._update(
            running=False,
            finished=False,
            cancelled=False,
            cancelling=False,
            phase="Import Failed",
            error=error_message or "Import failed",
            currentItem="",
            elapsedSec=self._elapsed_seconds(),
            etaSec=None,
        )
