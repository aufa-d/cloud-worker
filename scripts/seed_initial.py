"""
One-Time Initial Seeding Script for GGXView (run once from admin's Windows PC).

Reads your existing local directories AS-IS (no manual folder restructuring required!):
  - data/meta/ui_index.json, master_data.json.gz, asset_registry.json
  - data/images/, data/spine/, data/audio/, data/direct/
  - engine_assets/UI/ and engine_assets/VFX/
  - (optional) unity_data/ & local_data/ (from data/meta/import_config.json or CLI args) to build
    baseline virtual_bundles, source_md5_index, baseline_catalog.bin, and baseline_masterdata.cache.

Supports safe resume: already-uploaded blobs in ggx-public/blobs/ are skipped automatically.
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = ROOT_DIR / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))


def _load_dotenv(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


from cloud_state import CloudState, save_cloud_state
from extractor import md5_file
def load_import_config(root_dir: Path) -> Dict[str, Any]:
    cfg_p = root_dir / "data" / "meta" / "import_config.json"
    if cfg_p.is_file():
        try:
            return json.loads(cfg_p.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}
from release_builder import build_compact_release
from s3_client import S3Storage


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _build_cloud_registry_from_local(
    data_dir: Path,
    local_registry: Dict[str, Dict[str, Any]],
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Path]]:
    """
    Convert local data/ asset_registry into compact content-addressed cloud_registry
    and map { "<md5>.<ext>": local_Path } for upload.
    """
    cloud_reg: Dict[str, Dict[str, Any]] = {
        "images": {},
        "spine": {},
        "audio": {},
        "direct": {},
    }
    blobs: Dict[str, Path] = {}

    # 1. Images
    for key, val in (local_registry.get("images") or {}).items():
        rel = val if isinstance(val, str) else (val.get("path", "") if isinstance(val, dict) else "")
        if not rel:
            continue
        p = data_dir / rel
        if not p.is_file():
            continue
        bname = f"{md5_file(p)}{p.suffix.lower() or '.png'}"
        cloud_reg["images"][key] = bname
        blobs[bname] = p

    # 2. Spine
    for key, val in (local_registry.get("spine") or {}).items():
        rel_m = val if isinstance(val, str) else (val.get("manifest", "") if isinstance(val, dict) else "")
        if not rel_m:
            continue
        mp = data_dir / rel_m
        if not mp.is_file():
            continue
        try:
            man = json.loads(mp.read_text(encoding="utf-8"))
        except Exception:
            continue
        slug_dir = mp.parent
        skel_p = slug_dir / str(man.get("skeletonFile") or "")
        atlas_p = slug_dir / str(man.get("atlasFile") or "")
        if not skel_p.is_file() or not atlas_p.is_file():
            continue
        skel_b = f"{md5_file(skel_p)}{skel_p.suffix.lower()}"
        atlas_b = f"{md5_file(atlas_p)}.atlas"
        blobs[skel_b] = skel_p
        blobs[atlas_b] = atlas_p
        tmap: Dict[str, str] = {}
        for tname in man.get("textures") or []:
            tp = slug_dir / tname
            if tp.is_file():
                tb = f"{md5_file(tp)}{tp.suffix.lower() or '.png'}"
                tmap[tname] = tb
                blobs[tb] = tp
        cloud_reg["spine"][key] = {
            "s": skel_b,
            "a": atlas_b,
            "b": 1 if man.get("isBinary") else 0,
            "p": 1 if man.get("premultipliedAlpha") else 0,
            "t": tmap,
        }

    # 3. Audio
    for key, val in (local_registry.get("audio") or {}).items():
        if isinstance(val, str):
            rel, dur = val, 0.0
        elif isinstance(val, dict):
            rel = val.get("path", "")
            dur = round(float(val.get("durationSec") or 0.0), 3)
        else:
            continue
        if not rel:
            continue
        p = data_dir / rel
        if not p.is_file():
            continue
        bname = f"{md5_file(p)}{p.suffix.lower() or '.ogg'}"
        cloud_reg["audio"][key] = [bname, dur]
        blobs[bname] = p

    # 4. DirectCache
    for rel_key, val in (local_registry.get("direct") or {}).items():
        rel = val if isinstance(val, str) else (val.get("path", "") if isinstance(val, dict) else "")
        if not rel:
            continue
        p = data_dir / rel
        if not p.is_file():
            continue
        bname = f"{md5_file(p)}{p.suffix.lower() or '.bin'}"
        cloud_reg["direct"][rel_key] = bname
        blobs[bname] = p

    return cloud_reg, blobs


def _scan_source_baseline(
    unity_dir: Optional[Path],
    local_dir: Optional[Path],
) -> Tuple[Dict[str, Dict[str, str]], Dict[str, str], Optional[Path], Optional[Path]]:
    virtual_bundles: Dict[str, Dict[str, str]] = {}
    source_md5_index: Dict[str, str] = {}
    newest_cat: Optional[Path] = None
    newest_md: Optional[Path] = None

    if unity_dir and unity_dir.is_dir():
        print(f"[Seed] Scanning unity_data for baseline MD5s: {unity_dir}")
        for f in unity_dir.rglob("__data"):
            if not f.is_file():
                continue
            parts = f.relative_to(unity_dir).parts
            if len(parts) >= 3:
                bname, h128 = parts[0], parts[1]
                virtual_bundles.setdefault(bname, {})[h128] = f"virtual://{bname}/{h128}"
                source_md5_index[f"unity_data/{bname}/{h128}/__data"] = md5_file(f)

    if local_dir and local_dir.is_dir():
        print(f"[Seed] Scanning local_data for baseline catalog, MasterData & DirectCache: {local_dir}")
        aa_dir = local_dir / "com.unity.addressables"
        if aa_dir.is_dir():
            bins = [p for p in aa_dir.rglob("*.bin") if p.is_file()]
            if bins:
                newest_cat = max(bins, key=lambda p: (p.stat().st_mtime, p.stat().st_size))
                for bf in bins:
                    rel = bf.relative_to(local_dir).as_posix()
                    source_md5_index[f"local_data/{rel}"] = md5_file(bf)

        http_dir = local_dir / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content"
        if http_dir.is_dir():
            caches = [p for p in http_dir.rglob("content.cache") if p.is_file()]
            big_caches = [p for p in caches if p.stat().st_size > 500_000]
            if big_caches:
                newest_md = max(big_caches, key=lambda p: (p.stat().st_mtime, p.stat().st_size))
            for cf in caches:
                rel = cf.relative_to(local_dir).as_posix()
                source_md5_index[f"local_data/{rel}"] = md5_file(cf)

        dc_dir = local_dir / "DirectCache"
        if dc_dir.is_dir():
            for f in dc_dir.rglob("*"):
                if f.is_file() and not f.name.endswith(".etag.txt"):
                    rel = f.relative_to(local_dir).as_posix()
                    source_md5_index[f"local_data/{rel}"] = md5_file(f)

    return virtual_bundles, source_md5_index, newest_cat, newest_md


def _collect_engine_assets(engine_dir: Path) -> List[Tuple[str, Path]]:
    items: List[Tuple[str, Path]] = []
    for sub in ("UI", "VFX", "Fonts"):
        base = engine_dir / sub
        if not base.is_dir():
            continue
        for f in sorted(base.rglob("*")):
            if f.is_file():
                rel = f.relative_to(engine_dir).as_posix()
                items.append((f"engine/{rel}", f))
    return items


def main() -> int:
    _load_dotenv(ROOT_DIR / ".env.cloud")

    ap = argparse.ArgumentParser(description="GGXView One-Time Cloud Seeding Tool")
    ap.add_argument("--data-dir", default=str(ROOT_DIR / "data"), help="Path to local imported data/ folder")
    ap.add_argument("--unity-dir", default="", help="Optional path to Unity Data folder (defaults to import_config.json)")
    ap.add_argument("--local-dir", default="", help="Optional path to Local Data folder (defaults to import_config.json)")
    ap.add_argument("--workers", type=int, default=16, help="Parallel S3 upload threads")
    ap.add_argument("--dry-run", action="store_true", help="Compute hashes & plan uploads without writing to S3")
    args = ap.parse_args()

    data_dir = Path(args.data_dir).resolve()
    meta_dir = data_dir / "meta"
    ui_path = meta_dir / "ui_index.json"
    md_path = meta_dir / "master_data.json.gz"
    reg_path = meta_dir / "asset_registry.json"

    for req in (ui_path, md_path, reg_path):
        if not req.is_file():
            print(f"[ERROR] Required local metadata not found: {req}")
            print("        Ensure you copied your existing local data/ folder into this directory first.")
            return 1

    print("[1/6] Loading local metadata...")
    ui_payload = json.loads(ui_path.read_text(encoding="utf-8"))
    master_data = json.loads(gzip.decompress(md_path.read_bytes()).decode("utf-8"))
    local_registry = json.loads(reg_path.read_text(encoding="utf-8"))

    # Resolve unity_dir / local_dir from CLI or saved import_config.json
    cfg = load_import_config(ROOT_DIR)
    unity_dir = Path(args.unity_dir) if args.unity_dir else (Path(cfg["unityDataDir"]) if cfg.get("unityDataDir") else None)
    local_dir = Path(args.local_dir) if args.local_dir else (Path(cfg["localDataDir"]) if cfg.get("localDataDir") else None)

    print("[2/6] Hashing local assets into content-addressed blobs...")
    cloud_reg, asset_blobs = _build_cloud_registry_from_local(data_dir, local_registry)
    print(
        f"      Mapped {len(cloud_reg['images'])} images, {len(cloud_reg['spine'])} spines, "
        f"{len(cloud_reg['audio'])} audio, {len(cloud_reg['direct'])} direct -> {len(asset_blobs)} unique blobs"
    )

    # Reconstruct resolved_keys set from local registry for build_scene_detail / build_talk_detail
    resolved_keys: Dict[str, str] = {}
    for bucket_name in ("images", "spine", "audio"):
        for k in (cloud_reg.get(bucket_name) or {}).keys():
            resolved_keys[k] = f"virtual://{bucket_name}/{k}"

    print("[3/6] Pre-baking static release, scenes, and talks...")
    release_files, json_blobs, referenced_blobs = build_compact_release(
        ui_payload=ui_payload,
        master_data=master_data,
        resolved_keys=resolved_keys,
        cloud_registry=cloud_reg,
    )
    print(
        f"      Built {len(release_files)} release manifests + {len(json_blobs)} scene/talk JSON blobs"
    )

    engine_items = _collect_engine_assets(ROOT_DIR / "engine_assets")
    print(f"      Found {len(engine_items)} engine_assets/UI & VFX files")

    # Extract cached TCNP palettes directly from ui_payload.characterHubs!
    tcnp_palettes: Dict[str, List[str]] = {}
    for hub in ui_payload.get("characterHubs") or []:
        npk = hub.get("nameplateKey")
        c1 = hub.get("charColor")
        c2 = hub.get("charColorSoft")
        if npk and c1 and c2:
            tcnp_palettes[str(npk)] = [str(c1), str(c2)]

    virtual_bundles, source_md5_index, newest_cat, newest_md = _scan_source_baseline(unity_dir, local_dir)

    if args.dry_run:
        print("[DRY-RUN] Skipping S3 uploads. Everything verified cleanly!")
        return 0

    s3 = S3Storage()
    print("[4/6] Checking existing objects in public bucket (resume support)...")
    existing_public = s3.list_keys(s3.public_bucket, prefix="blobs/")
    existing_engine = s3.list_keys(s3.public_bucket, prefix="engine/")

    blob_uploads = [
        (f"blobs/{bname}", path)
        for bname, path in asset_blobs.items()
        if f"blobs/{bname}" not in existing_public
    ]
    json_uploads = [
        (f"blobs/{bname}", raw)
        for bname, raw in json_blobs.items()
        if f"blobs/{bname}" not in existing_public
    ]
    engine_uploads = [
        (k, p) for k, p in engine_items if k not in existing_engine
    ]

    print(
        f"[5/6] Uploading {len(blob_uploads)} new asset blobs, {len(json_uploads)} JSON blobs, "
        f"and {len(engine_uploads)} engine UI/VFX files..."
    )
    def _prog(tag: str):
        return lambda d, t: print(f"      [{tag}] {d}/{t} uploaded...")

    s3.upload_many_files(s3.public_bucket, blob_uploads, max_workers=args.workers, progress_cb=_prog("blobs"))
    s3.upload_many_bytes(s3.public_bucket, json_uploads, max_workers=args.workers, progress_cb=_prog("json"))
    s3.upload_many_files(s3.public_bucket, engine_uploads, max_workers=args.workers, progress_cb=_prog("engine"))

    release_ver = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "_seed"
    rel_uploads = [(f"releases/{release_ver}/{fname}", raw) for fname, raw in release_files.items()]
    s3.upload_many_bytes(s3.public_bucket, rel_uploads, max_workers=args.workers)

    # Atomic pointer flip
    latest_pointer = {
        "version": release_ver,
        "masterVersion": master_data.get("master_version", ""),
        "publishedAt": _now_iso(),
        "stats": ui_payload.get("stats", {}),
    }
    s3.put_json(
        s3.public_bucket,
        "latest.json",
        latest_pointer,
        cache_control="no-cache, max-age=0, must-revalidate",
    )

    print("[6/6] Saving baseline incremental state to private bucket...")
    if newest_cat and newest_cat.is_file():
        s3.put_file(s3.private_bucket, "state/baseline_catalog.bin", newest_cat, cache_control="no-cache")
    if newest_md and newest_md.is_file():
        s3.put_file(s3.private_bucket, "state/baseline_masterdata.cache", newest_md, cache_control="no-cache")

    st = CloudState(
        virtual_bundles=virtual_bundles,
        source_md5_index=source_md5_index,
        scene_frames=master_data.get("scene_frames", {}),
        tcnp_palettes=tcnp_palettes,
        direct_files=ui_payload.get("directCache", []),
        cloud_registry=cloud_reg,
        baseline_meta={
            "masterVersion": master_data.get("master_version", ""),
            "catalogKeyCount": len(resolved_keys),
            "lastRelease": release_ver,
            "updatedAt": _now_iso(),
        },
        active_blobs=set(referenced_blobs),
        gc_queue={},
    )
    save_cloud_state(s3, st)
    print(f"\n[DONE] Initial seed complete! Live release: {release_ver}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
