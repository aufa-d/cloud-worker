"""
Cloud delta extraction & release publishing pipeline for GitHub Actions.
Downloads staged deltas, validates/extracts assets into blobs/<md5>.<ext>,
publishes private sharded release indexes, and updates private state.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import sys
import tempfile
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

SERVER_DIR = Path(__file__).resolve().parent
ROOT_DIR = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from catalog_parser import load_all_catalogs
from cloud_state import (
    CloudState,
    load_cloud_state,
    load_jp_scene_frames,
    save_cloud_state,
    sweep_expired_abuse_profiles,
    update_gc_and_sweep,
)
from github_scenes_sync import DEFAULT_JP_SCENES_DIR, DEFAULT_REPO_URL, publish_jp_locale_to_r2
from extractor import (
    extract_audio_bundle_batch,
    extract_image_bundle_batch,
    extract_spine_persistent,
    import_direct_file_persistent,
    md5_bytes,
    md5_file,
)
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
_ADDR_CATALOG_MAGIC = 0x0DE38942
_ADDR_CATALOG_VERSION = 2
from indexer import GGXIndex, _natural_sort_key
from masterdata_parser import parse_master_and_scenes
from release_builder import SHARD_COUNTS, build_compact_release, build_private_release_shards
from s3_client import S3Storage

UNITY_BUNDLE_MAGICS = (b"UnityFS\x00", b"UnityWeb\x00", b"UnityRaw\x00")
DIRECT_MAGIC_CHECKS: Dict[str, Tuple[bytes, ...]] = {
    ".png": (b"\x89PNG\r\n\x1a\n",),
    ".jpg": (b"\xff\xd8\xff",),
    ".jpeg": (b"\xff\xd8\xff",),
    ".webp": (b"RIFF",),
    ".dds": (b"DDS ",),
    ".bmp": (b"BM",),
    ".tif": (b"II*\x00", b"MM\x00*"),
    ".tiff": (b"II*\x00", b"MM\x00*"),
    ".ogg": (b"OggS",),
    ".wav": (b"RIFF",),
    ".mp3": (b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"),
    ".webm": (b"\x1a\x45\xdf\xa3",),
}
CORE_CATALOG_PREFIXES = ("SCS/", "ICV/", "TAB/")
MAX_CATALOG_KEY_DROP_RATIO = 0.05  # allow up to 5% drop for legitimate retired events


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_job_status(s3: S3Storage, job_id: str, payload: Dict[str, Any]) -> None:
    payload = {**payload, "jobId": job_id, "updatedAt": _now_iso()}
    s3.put_json(s3.private_bucket, f"jobs/{job_id}.json", payload, cache_control="no-cache")


def _compare_versions(new_ver: str, old_ver: str) -> int:
    """Compare version strings using natural numeric sorting (-1 if new < old, 0 if equal, 1 if new > old)."""
    if not old_ver:
        return 1
    if not new_ver:
        return -1
    if new_ver == old_ver:
        return 0
    a = _natural_sort_key(new_ver)
    b = _natural_sort_key(old_ver)
    return 1 if a > b else (-1 if a < b else 0)


def _validate_direct_file_magic(path: Path) -> bool:
    ext = path.suffix.lower()
    if ext == ".json":
        if path.stat().st_size <= 0:
            return False
        try:
            json.loads(path.read_text(encoding="utf-8-sig"))
            return True
        except Exception:
            return False
    if ext == ".txt":
        if path.stat().st_size <= 0:
            return False
        try:
            path.read_bytes().decode("utf-8")
            return True
        except UnicodeDecodeError:
            return False
    if ext in (".mp4", ".m4a"):
        head = path.read_bytes()[:16]
        return len(head) >= 12 and head[4:8] == b"ftyp"
    if ext == ".webp":
        head = path.read_bytes()[:16]
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    if ext == ".wav":
        head = path.read_bytes()[:16]
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE"
    if ext == ".tga":
        return path.stat().st_size >= 18
    magics = DIRECT_MAGIC_CHECKS.get(ext)
    if not magics:
        return False
    head = path.read_bytes()[:16]
    return any(head.startswith(m) for m in magics)


def _validate_catalog_header(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size < 36:
        return False
    head = path.read_bytes()[:8]
    if len(head) < 8:
        return False
    magic, version = struct.unpack("<II", head)
    return magic == _ADDR_CATALOG_MAGIC and version == _ADDR_CATALOG_VERSION


def _validate_staged_files(
    *,
    unity_dir: Path,
    local_dir: Path,
    state: CloudState,
    mtime_overrides: Dict[str, float],
    is_admin: bool,
    skipped_unity_out: Optional[List[Path]] = None,
) -> Tuple[List[Path], List[Tuple[Path, str]]]:
    """
    Run strict binary & monotonic validation against staged delta files.
    Returns (validated_unity_bundles, validated_direct_files).
    Raises ValueError with clear user-facing reason on spoofed/corrupt uploads.
    """
    # 1. Validate Unity bundles: magic bytes + must be referenced by catalog
    unity_bundles: List[Path] = []
    if unity_dir.is_dir():
        for f in sorted(unity_dir.rglob("__data")):
            if not f.is_file() or f.stat().st_size < 32:
                raise ValueError(f"Invalid empty Unity bundle: {f.relative_to(unity_dir).as_posix()}")
            head = f.read_bytes()[:16]
            if not any(head.startswith(m) for m in UNITY_BUNDLE_MAGICS):
                raise ValueError(f"Invalid UnityFS magic header in {f.relative_to(unity_dir).as_posix()}")
            unity_bundles.append(f)

    # 2. Validate Addressables catalog.bin files if uploaded
    aa_dir = local_dir / "com.unity.addressables"
    if aa_dir.is_dir():
        bins = [p for p in aa_dir.rglob("*.bin") if p.is_file()]
        staged_bins = [p for p in bins if "_baseline" not in p.relative_to(aa_dir).parts]
        for bf in staged_bins:
            if not _validate_catalog_header(bf):
                raise ValueError(f"Corrupt or forged Addressables catalog header: {bf.name}")
        if bins:
            locs, _ = load_all_catalogs(
                aa_dir,
                unity_dir,
                ROOT_DIR / "engine_assets" / "StreamingAssets" / "aa",
                virtual_unity_bundles=state.virtual_bundles,
                mtime_overrides=mtime_overrides,
            )
            if not locs:
                raise ValueError("Addressables catalog parsed 0 asset keys.")

            has_main_catalog = any(p.stat().st_size >= 500_000 for p in bins)
            new_key_count = len(locs)
            old_key_count = int(state.baseline_meta.get("catalogRawKeyCount") or state.baseline_meta.get("catalogKeyCount") or 0)
            if staged_bins and has_main_catalog and old_key_count > 0 and not is_admin:
                min_allowed = int(old_key_count * (1.0 - MAX_CATALOG_KEY_DROP_RATIO))
                if new_key_count < min_allowed:
                    raise ValueError(
                        f"Catalog key count dropped too sharply ({new_key_count} < {min_allowed}; baseline {old_key_count})."
                    )
            if staged_bins and has_main_catalog and not is_admin:
                for pref in CORE_CATALOG_PREFIXES:
                    if not any(k.startswith(pref) for k in locs):
                        raise ValueError(f"Catalog missing mandatory core asset prefix: {pref}")

            # Filter uploaded unity bundles against catalog when a full main catalog is available.
            # Unity local cache frequently contains leftover bundles from older patches or non-indexed
            # game categories (shaders/battle prefabs); skip unreferenced bundles instead of failing the job.
            has_staged_main_catalog = any(p.stat().st_size >= 500_000 for p in staged_bins)
            if unity_bundles and has_main_catalog and not is_admin:
                referenced_bundle_names: Set[str] = set()
                for loc in locs.values():
                    if loc.bundle_name:
                        referenced_bundle_names.add(loc.bundle_name)
                    if loc.bundle_hash:
                        referenced_bundle_names.add(loc.bundle_hash)
                kept_bundles: List[Path] = []
                skipped_count = 0
                for ub in unity_bundles:
                    rel_parts = ub.relative_to(unity_dir).parts
                    if len(rel_parts) >= 3:
                        bname, h128 = rel_parts[0], rel_parts[1]
                        if bname not in referenced_bundle_names and h128 not in referenced_bundle_names:
                            skipped_count += 1
                            # ONLY mark unreferenced bundles as known when a NEW main catalog was uploaded in this job!
                            # If user uploaded Unity Data without Local Data, keep them pending so they import once Local Data arrives.
                            if skipped_unity_out is not None and has_staged_main_catalog:
                                skipped_unity_out.append(ub)
                            if skipped_count <= 10:
                                print(f"[validate] Skipping unreferenced Unity bundle: {bname}/{h128}")
                            continue
                    kept_bundles.append(ub)
                if skipped_count > 10:
                    print(f"[validate] ... and {skipped_count - 10} more unreferenced Unity bundles skipped.")
                if skipped_count > 0 and not has_staged_main_catalog:
                    print(
                        f"[validate] Kept {skipped_count} unreferenced Unity bundle(s) pending in diff_state "
                        f"(no new Local Data catalog staged in this job)."
                    )
                unity_bundles = kept_bundles

    # 3. Validate Best.HTTP.v3 MasterData if uploaded
    http_dir = local_dir / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content"
    if http_dir.is_dir() and any(http_dir.rglob("*")):
        md = parse_master_and_scenes(http_dir, mtime_overrides=mtime_overrides)
        new_ver = str(md.get("master_version") or "")
        old_ver = str(state.baseline_meta.get("masterVersion") or "")
        if new_ver:
            if not is_admin and old_ver and _compare_versions(new_ver, old_ver) < 0:
                raise ValueError(
                    f"MasterData version rollback rejected ({new_ver} < {old_ver})."
                )
            if not md.get("characters_base") or not md.get("scenes") or not md.get("episodes"):
                raise ValueError("MasterData missing core tables (characters_base, scenes, or episodes).")

    # 4. Validate DirectCache files (strict magic-byte check; allow safe content-addressed replacement)
    direct_dir = local_dir / "DirectCache"
    valid_direct: List[Tuple[Path, str]] = []
    if direct_dir.is_dir():
        for f in sorted(direct_dir.rglob("*")):
            if not f.is_file() or f.name.endswith(".etag.txt"):
                continue
            rel = f.relative_to(direct_dir).as_posix()
            if not _validate_direct_file_magic(f):
                raise ValueError(f"DirectCache file failed media magic-byte check: {rel}")
            valid_direct.append((f, rel))

    return unity_bundles, valid_direct


def _collect_delta_keys_to_import(
    resolved_keys: Dict[str, str],
    ui_payload: Dict[str, Any],
    unity_dir: Path,
    cloud_reg: Dict[str, Dict[str, Any]],
) -> Tuple[Dict[str, List[str]], Dict[str, List[str]], Dict[str, List[Tuple[str, List[str]]]]]:
    """
    Match local importer.py:_collect_keys_to_import() 1-to-1, scoped to:
      - ALL bundles staged inside unity_dir (new or replaced bundles -> always extract/overwrite), AND
      - StreamingAssets bundles ONLY for keys not yet present in cloud_reg.
    Includes full _walk_ui(ui_payload), STATIC_UI_IMAGE_KEYS, numeric voice keys,
    and ASA/<rest> vs <rest> audio alias deduplication.
    """
    spine_keys: Set[str] = set()
    image_keys: Set[str] = set()
    audio_keys: Set[str] = set()

    # 1. Prefix-based collection from resolved catalog keys
    for k in resolved_keys:
        p = k.split("/", 1)[0] if "/" in k else ""
        if p in SPINE_PREFIXES:
            spine_keys.add(k)
        elif (
            p in AUDIO_PREFIXES
            or k.startswith("Local/SoundEffects/")
            or (p.isdigit() and k.lower().endswith((".ogg", ".wav", ".m4a")))
        ):
            audio_keys.add(k)
        elif p in IMAGE_PREFIXES or k in STATIC_UI_IMAGE_KEYS or k.startswith("Local/Ui Textures/"):
            image_keys.add(k)

    # 2. Walk ui_payload to guarantee EVERY UI-referenced Addressables key is extracted
    def _walk_ui(obj: Any) -> None:
        if isinstance(obj, str):
            if "/" in obj and obj in resolved_keys:
                p = obj.split("/", 1)[0]
                if p in SPINE_PREFIXES:
                    spine_keys.add(obj)
                elif (
                    p in AUDIO_PREFIXES
                    or obj.startswith("Local/SoundEffects/")
                    or obj.lower().endswith((".ogg", ".wav", ".m4a"))
                ):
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

    unity_root = unity_dir.resolve()
    existing_images = cloud_reg.get("images") or {}
    existing_spine = cloud_reg.get("spine") or {}
    existing_audio = cloud_reg.get("audio") or {}

    def _should_extract(key: str, bpath_str: Optional[str], existing_map: Dict[str, Any]) -> Optional[str]:
        if not bpath_str or str(bpath_str).startswith("virtual://"):
            return None
        bp = Path(bpath_str)
        if not bp.is_file():
            return None
        bp_res = bp.resolve()
        try:
            bp_res.relative_to(unity_root)
            return str(bp_res)  # Staged delta bundle -> always extract/replace
        except ValueError:
            # StreamingAssets / engine bundle: extract only if missing from cloud_registry
            if key not in existing_map:
                return str(bp_res)
            return None

    # 3. Group Spine keys by bundle
    spine_by_bundle: Dict[str, List[str]] = {}
    for k in sorted(spine_keys):
        bp = _should_extract(k, resolved_keys.get(k), existing_spine)
        if bp:
            spine_by_bundle.setdefault(bp, []).append(k)

    # 4. Group Image keys by bundle (exclude keys already handled as Spine/Audio)
    image_by_bundle: Dict[str, List[str]] = {}
    for k in sorted(image_keys - spine_keys - audio_keys):
        bp = _should_extract(k, resolved_keys.get(k), existing_images)
        if bp:
            image_by_bundle.setdefault(bp, []).append(k)

    # 5. Deduplicate Audio aliases (ASA/<rest> vs <rest> pointing to same bundle) and group by bundle
    audio_canon_map: Dict[Tuple[str, str], List[str]] = {}
    for k in sorted(audio_keys):
        bp = _should_extract(k, resolved_keys.get(k), existing_audio)
        if not bp:
            continue
        if not k.startswith("ASA/"):
            pref_k = f"ASA/{k}"
            pref_bp = _should_extract(pref_k, resolved_keys.get(pref_k), existing_audio) if pref_k in audio_keys else None
            canon = pref_k if pref_bp == bp else k
        else:
            canon = k
        aliases = audio_canon_map.setdefault((bp, canon), [])
        if k != canon and k not in aliases:
            aliases.append(k)

    audio_by_bundle: Dict[str, List[Tuple[str, List[str]]]] = {}
    for (bp, canon), aliases in audio_canon_map.items():
        audio_by_bundle.setdefault(bp, []).append((canon, aliases))

    return spine_by_bundle, image_by_bundle, audio_by_bundle


def run_delta_job(job_id: str, *, dry_run: bool = False) -> None:
    s3 = S3Storage()
    _write_job_status(s3, job_id, {"status": "running", "phase": "Preparing update"})

    manifest = s3.get_json(s3.private_bucket, f"staging/{job_id}/manifest.json")
    if not manifest or not isinstance(manifest, dict):
        _write_job_status(s3, job_id, {"status": "error", "error": "Staging manifest not found or expired"})
        raise RuntimeError(f"Staging manifest not found: staging/{job_id}/manifest.json")

    is_admin = bool(manifest.get("isAdmin", False))
    files_meta = manifest.get("files") or []
    state = load_cloud_state(s3)

    with tempfile.TemporaryDirectory(prefix=f"ggx_job_{job_id}_") as tmp_s:
        tmp_dir = Path(tmp_s).resolve()
        unity_dir = tmp_dir / "unity_data"
        local_dir = tmp_dir / "local_data"
        work_data_dir = tmp_dir / "data"
        unity_dir.mkdir(parents=True, exist_ok=True)
        local_dir.mkdir(parents=True, exist_ok=True)
        work_data_dir.mkdir(parents=True, exist_ok=True)

        # Download persisted latest catalog(s) & MasterData baseline into isolated _baseline/ folders
        # so no user-staged upload can overwrite or spoof baseline validation!
        aa_base_dir = local_dir / "com.unity.addressables" / "_baseline"
        extra_base_cats = sorted(
            k for k in s3.list_keys(s3.private_bucket, prefix="state/baseline_catalogs/") if k.lower().endswith(".bin")
        )
        for cat_key in extra_base_cats:
            raw_cat = s3.get_bytes(s3.private_bucket, cat_key)
            if raw_cat:
                cat_name = Path(cat_key).name
                p = aa_base_dir / cat_name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(raw_cat)
                os.utime(p, (1000.0, 1000.0))

        for base_rel in ("baseline_catalog.bin", "baseline_masterdata.cache"):
            if base_rel == "baseline_catalog.bin" and extra_base_cats:
                continue
            raw = s3.get_bytes(s3.private_bucket, f"state/{base_rel}")
            if raw:
                if base_rel == "baseline_catalog.bin":
                    p = aa_base_dir / "baseline_catalog.bin"
                else:
                    p = (
                        local_dir
                        / "com.Tivadar.Best.HTTP.v3"
                        / "LocalCache"
                        / "Content"
                        / "_baseline"
                        / "content.cache"
                    )
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(raw)
                os.utime(p, (1000.0, 1000.0))  # older mtime so any newly uploaded catalog/MD wins

        # Download staged delta files and restore browser file.lastModified timestamps
        _write_job_status(
            s3, job_id, {"status": "running", "phase": "Preparing update files"}
        )
        mtime_overrides: Dict[str, float] = {}
        staged_local_rels: List[str] = []
        for item in files_meta:
            rel_path = str(item.get("relPath") or "").replace("\\", "/").lstrip("/")
            parts_check = rel_path.split("/")
            if (
                not rel_path
                or ".." in parts_check
                or "_baseline" in parts_check
                or rel_path.lower().endswith("baseline_catalog.bin")
                or rel_path.lower().endswith(".etag.txt")
            ):
                raise ValueError(f"Illegal or reserved path in manifest: {rel_path}")
            if rel_path.startswith("unity_data/"):
                dest = unity_dir / rel_path[len("unity_data/") :]
            elif rel_path.startswith("local_data/"):
                dest = local_dir / rel_path[len("local_data/") :]
                staged_local_rels.append(rel_path)
            else:
                raise ValueError(f"Unsupported root prefix in manifest: {rel_path}")
            ok = s3.download_file(s3.private_bucket, f"staging/{job_id}/{rel_path}", dest)
            if not ok:
                raise ValueError(f"Missing staged object in S3: {rel_path}")
            lm_ms = float(item.get("lastModified") or 0)
            if lm_ms > 0:
                ts = lm_ms / 1000.0
                os.utime(dest, (ts, ts))
                mtime_overrides[dest.as_posix()] = ts

        # Strict binary & monotonic validation
        _write_job_status(s3, job_id, {"status": "running", "phase": "Verifying file integrity"})
        skipped_unreferenced_unity: List[Path] = []
        unity_bundles, valid_direct = _validate_staged_files(
            unity_dir=unity_dir,
            local_dir=local_dir,
            state=state,
            mtime_overrides=mtime_overrides,
            is_admin=is_admin,
            skipped_unity_out=skipped_unreferenced_unity,
        )

        # Build merged index using virtual_bundles + existing_scene_frames + tcnp_palettes + direct_files
        _write_job_status(s3, job_id, {"status": "running", "phase": "Updating archive index"})
        idx = GGXIndex(ROOT_DIR)
        idx.data_dir = work_data_dir
        idx.meta_dir = work_data_dir / "meta"
        idx.set_source_dirs(unity_dir, local_dir)

        existing_cloud_keys: Set[str] = set()
        for bucket_name in ("images", "spine", "audio"):
            existing_cloud_keys.update((state.cloud_registry.get(bucket_name) or {}).keys())

        jp_scene_frames = load_jp_scene_frames(s3)
        img_reg_map = state.cloud_registry.get("images") or {}

        def _load_r2_img_bytes(asset_key: str) -> Optional[bytes]:
            bname = img_reg_map.get(asset_key)
            return s3.get_bytes(s3.public_bucket, f"blobs/{bname}") if bname else None

        ui_payload = idx.rebuild(
            save_persistent=False,
            virtual_unity_bundles=state.virtual_bundles,
            mtime_overrides=mtime_overrides,
            existing_scene_frames=state.scene_frames,
            jp_scene_frames=jp_scene_frames,
            tcnp_palette_cache=state.tcnp_palettes,
            existing_direct_files=state.direct_files,
            existing_cloud_keys=existing_cloud_keys,
            blob_bytes_loader=_load_r2_img_bytes,
        )
        snap = idx.snapshot

        new_blobs_to_upload: Dict[str, Path] = {}
        cloud_reg = state.cloud_registry
        extract_errors: List[str] = []
        failed_bundle_paths: Set[str] = set()
        extracted_bundle_paths: Set[str] = set()
        extracted_counts = {"direct": 0, "images": 0, "spine": 0, "audio": 0}

        # Collect all keys to extract (1-to-1 parity with local importer.py, incl. _walk_ui & audio aliases)
        spine_by_bundle, image_by_bundle, audio_by_bundle = _collect_delta_keys_to_import(
            snap.resolved_keys, ui_payload, unity_dir, cloud_reg
        )
        print(
            f"[extract] Planned bundles -> direct: {len(valid_direct)}, "
            f"images: {len(image_by_bundle)}, spine: {len(spine_by_bundle)}, audio: {len(audio_by_bundle)}",
            flush=True,
        )

        # Extract DirectCache deltas
        _write_job_status(s3, job_id, {"status": "running", "phase": "Extracting archive assets"})
        failed_direct_rels: Set[str] = set()
        for fpath, rel in valid_direct:
            try:
                entry, rel_out, _, digest = import_direct_file_persistent(fpath, rel, work_data_dir)
                out_file = work_data_dir / rel_out
                ext = entry.get("ext") or out_file.suffix.lower() or ".bin"
                bname = f"{digest}{ext}"
                cloud_reg["direct"][rel] = bname
                new_blobs_to_upload[bname] = out_file
                state.source_md5_index[f"local_data/DirectCache/{rel}"] = md5_file(fpath)
                extracted_counts["direct"] += 1
            except Exception as exc:
                failed_direct_rels.add(f"local_data/DirectCache/{rel}")
                extract_errors.append(f"direct/{rel}: {exc}")

        # Extract Image deltas
        if image_by_bundle:
            _write_job_status(
                s3, job_id, {"status": "running", "phase": "Extracting archive assets"}
            )
            for bpath_str, keys in image_by_bundle.items():
                try:
                    reg_map, out_map, _, errs = extract_image_bundle_batch(Path(bpath_str), keys, work_data_dir)
                    if errs:
                        failed_bundle_paths.add(str(Path(bpath_str).resolve()))
                        extract_errors.extend(errs)
                    else:
                        extracted_bundle_paths.add(str(Path(bpath_str).resolve()))
                except Exception as exc:
                    failed_bundle_paths.add(str(Path(bpath_str).resolve()))
                    extract_errors.append(f"image_bundle({bpath_str}): {exc}")
                    continue
                for k, rel_out in reg_map.items():
                    digest = out_map.get(rel_out)
                    out_file = work_data_dir / rel_out
                    if not digest and out_file.is_file():
                        digest = md5_file(out_file)
                    if digest and out_file.is_file():
                        bname = f"{digest}{out_file.suffix.lower() or '.png'}"
                        cloud_reg["images"][k] = bname
                        new_blobs_to_upload[bname] = out_file
                        extracted_counts["images"] += 1

        # Extract Spine deltas
        if spine_by_bundle:
            _write_job_status(
                s3, job_id, {"status": "running", "phase": "Extracting archive assets"}
            )
            for bpath_str, keys in spine_by_bundle.items():
                b_failed = False
                for k in keys:
                    try:
                        manifest_sp, out_map, _ = extract_spine_persistent(k, Path(bpath_str), work_data_dir)
                    except Exception as exc:
                        b_failed = True
                        extract_errors.append(f"spine/{k}: {exc}")
                        continue
                    if not manifest_sp:
                        continue
                    slug_dir = work_data_dir / "spine" / manifest_sp["slug"]
                    skel_p = slug_dir / manifest_sp["skeletonFile"]
                    atlas_p = slug_dir / manifest_sp["atlasFile"]
                    if not skel_p.is_file() or not atlas_p.is_file():
                        b_failed = True
                        extract_errors.append(f"spine/{k}: missing skeleton/atlas output")
                        continue
                    skel_md5 = md5_file(skel_p)
                    atlas_md5 = md5_file(atlas_p)
                    skel_blob = f"{skel_md5}{skel_p.suffix.lower()}"
                    atlas_blob = f"{atlas_md5}.atlas"
                    new_blobs_to_upload[skel_blob] = skel_p
                    new_blobs_to_upload[atlas_blob] = atlas_p
                    tex_map: Dict[str, str] = {}
                    for tname in manifest_sp.get("textures") or []:
                        tp = slug_dir / tname
                        if tp.is_file():
                            t_blob = f"{md5_file(tp)}{tp.suffix.lower() or '.png'}"
                            tex_map[tname] = t_blob
                            new_blobs_to_upload[t_blob] = tp
                    cloud_reg["spine"][k] = {
                        "s": skel_blob,
                        "a": atlas_blob,
                        "b": 1 if manifest_sp.get("isBinary") else 0,
                        "p": 1 if manifest_sp.get("premultipliedAlpha") else 0,
                        "t": tex_map,
                    }
                    extracted_counts["spine"] += 1
                if b_failed:
                    failed_bundle_paths.add(str(Path(bpath_str).resolve()))
                else:
                    extracted_bundle_paths.add(str(Path(bpath_str).resolve()))

        # Extract Audio deltas (with canonical + alias deduplication matching local importer.py)
        if audio_by_bundle:
            _write_job_status(
                s3, job_id, {"status": "running", "phase": "Extracting archive assets"}
            )
            for bpath_str, canon_items in audio_by_bundle.items():
                try:
                    reg_map, out_map, _, errs = extract_audio_bundle_batch(Path(bpath_str), canon_items, work_data_dir)
                    if errs:
                        failed_bundle_paths.add(str(Path(bpath_str).resolve()))
                        extract_errors.extend(errs)
                    else:
                        extracted_bundle_paths.add(str(Path(bpath_str).resolve()))
                except Exception as exc:
                    failed_bundle_paths.add(str(Path(bpath_str).resolve()))
                    extract_errors.append(f"audio_bundle({bpath_str}): {exc}")
                    continue
                for k, meta in reg_map.items():
                    rel_out = meta.get("path", "")
                    out_file = work_data_dir / rel_out
                    digest = out_map.get(rel_out) or (md5_file(out_file) if out_file.is_file() else "")
                    if digest and out_file.is_file():
                        bname = f"{digest}{out_file.suffix.lower() or '.ogg'}"
                        dur = round(float(meta.get("durationSec") or 0.0), 3)
                        cloud_reg["audio"][k] = [bname, dur]
                        new_blobs_to_upload[bname] = out_file
                        extracted_counts["audio"] += 1

        print(
            f"[extract] Done -> direct: {extracted_counts['direct']}, images: {extracted_counts['images']}, "
            f"spine: {extracted_counts['spine']}, audio: {extracted_counts['audio']}, errors: {len(extract_errors)}",
            flush=True,
        )
        for err_line in extract_errors[:25]:
            print(f"[extract][WARN] {err_line}", flush=True)

        # Capture any newly computed TCNP nameplate & TTE/TTL squad emblem palettes
        for hub in ui_payload.get("characterHubs") or []:
            npk = hub.get("nameplateKey")
            c1 = hub.get("charColor")
            c2 = hub.get("charColorSoft")
            if npk and c1 and c2:
                state.tcnp_palettes[str(npk)] = [str(c1), str(c2)]
        for tm in ((ui_payload.get("namedCategories") or {}).get("teams") or []):
            ek = tm.get("emblemKey")
            tc = tm.get("themeColor")
            if ek and tc and str(tc).lower() != "#0092f8" and str(ek) not in state.tcnp_palettes:
                state.tcnp_palettes[str(ek)] = [str(tc), "#eef6ff"]

        # Update virtual_bundles & source_md5_index ONLY for bundles that were actually resolved & extracted
        # without errors (prevents permanent silent asset loss on out-of-order uploads or transient failures!)
        resolved_real_paths = {
            str(Path(v).resolve())
            for v in snap.resolved_keys.values()
            if v and not str(v).startswith("virtual://")
        }
        for ub in unity_bundles:
            ub_res = str(ub.resolve())
            if ub_res in failed_bundle_paths:
                continue
            if ub_res not in extracted_bundle_paths and ub_res not in resolved_real_paths:
                continue
            parts = ub.relative_to(unity_dir).parts
            if len(parts) >= 3:
                bname, h128 = parts[0], parts[1]
                state.virtual_bundles.setdefault(bname, {})[h128] = f"virtual://{bname}/{h128}"
                state.source_md5_index[f"unity_data/{bname}/{h128}/__data"] = md5_file(ub)
        # Also record MD5 of valid UnityFS bundles skipped as unreferenced (e.g. shaders/3D prefabs)
        # so contributors don't re-upload the same non-indexed bundles on every future import.
        for ub in skipped_unreferenced_unity:
            parts = ub.relative_to(unity_dir).parts
            if len(parts) >= 3:
                bname, h128 = parts[0], parts[1]
                state.source_md5_index[f"unity_data/{bname}/{h128}/__data"] = md5_file(ub)
        for rel_p in staged_local_rels:
            if rel_p in failed_direct_rels:
                continue
            fp = local_dir / rel_p[len("local_data/"):]
            if fp.is_file():
                state.source_md5_index[rel_p] = md5_file(fp)

        # Safety guard: refuse to publish a degraded release if baseline catalog/MasterData/virtual_bundles were missing
        old_key_count = int(state.baseline_meta.get("catalogKeyCount") or 0)
        if old_key_count > 0 and len(snap.resolved_keys) < int(old_key_count * 0.5):
            raise RuntimeError(
                f"Refusing to publish degraded release: resolved keys dropped from {old_key_count} to "
                f"{len(snap.resolved_keys)}. Re-run seed_initial.py with --unity-dir and --local-dir so "
                f"ggx-private/state/baseline_catalog.bin and virtual_bundles.json are populated."
            )
        if not (snap.master_data.get("characters_base") or snap.master_data.get("scenes")):
            raise RuntimeError(
                "Refusing to publish degraded release: MasterData is empty. Ensure "
                "ggx-private/state/baseline_masterdata.cache exists (re-run seed_initial.py with --local-dir)."
            )

        # Merge existing cloud_registry keys into resolved_keys so previously seeded assets never vanish from scenes/talks
        merged_resolved_keys = dict(snap.resolved_keys)
        for bucket_name in ("images", "spine", "audio"):
            for k in (cloud_reg.get(bucket_name) or {}).keys():
                merged_resolved_keys.setdefault(k, f"virtual://{bucket_name}/{k}")

        # Build compact static release & content-addressed scene/talk JSON blobs
        _write_job_status(s3, job_id, {"status": "running", "phase": "Finalizing archive data"})
        release_files, json_blobs, referenced_blobs = build_compact_release(
            ui_payload=ui_payload,
            master_data=snap.master_data,
            resolved_keys=merged_resolved_keys,
            cloud_registry=cloud_reg,
        )

        # Upload only blobs not already present in ggx-public/blobs/
        existing_public_blobs = {
            k[len("blobs/") :] for k in s3.list_keys(s3.public_bucket, prefix="blobs/")
        }
        file_uploads = [
            (f"blobs/{bname}", path)
            for bname, path in new_blobs_to_upload.items()
            if bname not in existing_public_blobs
        ]
        json_blob_uploads = [
            (f"blobs/{bname}", raw)
            for bname, raw in json_blobs.items()
            if bname not in existing_public_blobs
        ]

        release_ver = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + f"_{job_id[:8]}"
        if not dry_run:
            _write_job_status(
                s3,
                job_id,
                {
                    "status": "running",
                    "phase": "Publishing update",
                },
            )
            s3.upload_many_files(s3.public_bucket, file_uploads)
            s3.upload_many_bytes(s3.public_bucket, json_blob_uploads)

            # Publish private release shards and flip release pointer
            private_shards = build_private_release_shards(release_files)
            priv_rel_uploads = [
                (f"releases/{release_ver}/{rel_k}", raw) for rel_k, raw in private_shards.items()
            ]
            s3.upload_many_bytes(s3.private_bucket, priv_rel_uploads)

            latest_pointer = {
                "version": release_ver,
                "masterVersion": snap.master_data.get("master_version", ""),
                "publishedAt": _now_iso(),
                "stats": ui_payload.get("stats", {}),
                "shards": SHARD_COUNTS,
            }
            s3.put_json(
                s3.private_bucket,
                "state/latest_release.json",
                latest_pointer,
                cache_control="no-cache, max-age=0, must-revalidate",
            )

            # Persist newest main catalog.bin & multi-catalog patch set + verified MasterData for future delta runs
            aa_dir = local_dir / "com.unity.addressables"
            if aa_dir.is_dir():
                staged_cats = [
                    p
                    for p in aa_dir.rglob("*.bin")
                    if "_baseline" not in p.relative_to(aa_dir).parts and p.is_file()
                ]
                main_cands = [p for p in staged_cats if p.stat().st_size >= 500_000]
                if main_cands:
                    newest_cat = max(
                        main_cands,
                        key=lambda p: (p.stat().st_size, mtime_overrides.get(p.as_posix(), p.stat().st_mtime)),
                    )
                    s3.put_file(s3.private_bucket, "state/baseline_catalog.bin", newest_cat, cache_control="no-cache")
                    # Persist all catalogs belonging to the newest patch batch (within 120s of newest mtime)
                    max_mt = max(mtime_overrides.get(p.as_posix(), p.stat().st_mtime) for p in staged_cats)
                    batch_cats = [
                        p
                        for p in staged_cats
                        if (max_mt - mtime_overrides.get(p.as_posix(), p.stat().st_mtime)) <= 120.0
                    ]
                    if batch_cats:
                        old_cat_keys = [
                            k
                            for k in s3.list_keys(s3.private_bucket, prefix="state/baseline_catalogs/")
                            if k.lower().endswith(".bin")
                        ]
                        new_cat_names = {p.name for p in batch_cats}
                        stale_keys = [k for k in old_cat_keys if Path(k).name not in new_cat_names]
                        for cp in batch_cats:
                            s3.put_file(
                                s3.private_bucket,
                                f"state/baseline_catalogs/{cp.name}",
                                cp,
                                cache_control="no-cache",
                            )
                        if stale_keys:
                            s3.delete_keys(s3.private_bucket, stale_keys)
            winning_md_path_str = snap.master_data.get("master_path")
            if winning_md_path_str:
                winning_md = Path(winning_md_path_str)
                if winning_md.is_file() and winning_md.parent.name != "_baseline":
                    s3.put_file(s3.private_bucket, "state/baseline_masterdata.cache", winning_md, cache_control="no-cache")

            # Update persistent state & run 24h deferred Auto-GC + stale abuse IP profile sweep
            state.scene_frames = snap.master_data.get("scene_frames", {})
            state.direct_files = ui_payload.get("directCache", [])
            state.baseline_meta = {
                "masterVersion": snap.master_data.get("master_version", ""),
                "catalogKeyCount": len(snap.resolved_keys),
                "catalogRawKeyCount": len(snap.resolved_keys),
                "lastRelease": release_ver,
                "updatedAt": _now_iso(),
            }
            queued_gc, deleted_gc = update_gc_and_sweep(s3, state, referenced_blobs)
            sweep_expired_abuse_profiles(s3, max_age_days=14)
            save_cloud_state(s3, state)

            # Keep isolated `locales/jp/` playable scenes synchronized with newly imported Spine/BG/Audio assets
            if jp_scene_frames:
                try:
                    publish_jp_locale_to_r2(
                        s3,
                        jp_scene_frames,
                        source_release=release_ver,
                        repo_url=DEFAULT_REPO_URL,
                        commit_sha="",
                        jp_scenes_dir=DEFAULT_JP_SCENES_DIR,
                        ui_payload=ui_payload,
                        master_data=snap.master_data,
                        resolved_keys=merged_resolved_keys,
                        dry_run=False,
                    )
                except Exception as jp_exc:
                    print(f"[warn] JP playable refresh skipped: {jp_exc}", flush=True)
        else:
            queued_gc, deleted_gc = 0, 0

        _write_job_status(
            s3,
            job_id,
            {
                "status": "completed",
                "phase": "Published",
                "releaseVersion": release_ver,
                "uploadedAssetBlobs": len(file_uploads),
                "uploadedJsonBlobs": len(json_blob_uploads),
                "gcQueued": queued_gc,
                "gcDeleted": deleted_gc,
            },
        )


def _cleanup_staging_job(s3: S3Storage, job_id: str) -> None:
    """Remove temporary staging/<job_id>/* objects from private bucket after job completion/failure."""
    try:
        prefix = f"staging/{job_id}/"
        keys = s3.list_keys(s3.private_bucket, prefix=prefix)
        if keys:
            s3.delete_keys(s3.private_bucket, keys)
    except Exception:
        pass


def main() -> int:
    ap = argparse.ArgumentParser(description="GGXView Delta Extraction Pipeline")
    ap.add_argument("--job-id", required=True, help="Staging job ID created by Cloudflare Worker")
    ap.add_argument("--dry-run", action="store_true", help="Validate & extract without publishing release")
    args = ap.parse_args()

    try:
        run_delta_job(args.job_id, dry_run=args.dry_run)
        print(f"[OK] Job {args.job_id} completed successfully.")
        return 0
    except Exception as exc:
        err_text = str(exc)
        traceback.print_exc()
        try:
            s3 = S3Storage()
            _write_job_status(s3, args.job_id, {"status": "error", "error": err_text})
        except Exception:
            pass
        return 1
    finally:
        if not args.dry_run:
            try:
                _cleanup_staging_job(S3Storage(), args.job_id)
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())