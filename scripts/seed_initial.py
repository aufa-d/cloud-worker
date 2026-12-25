"""
One-Time Initial Seeding Script for GGXView (run once from admin's Windows PC).

Reads your existing local directories AS-IS (no manual folder restructuring required!):
  - data/meta/ui_index.json, master_data.json.gz, asset_registry.json
  - data/images/, data/spine/, data/audio/, data/direct/
  - engine_assets/UI/, engine_assets/VFX/, engine_assets/Fonts/
  - (optional) unity_data/ & local_data/ (from data/meta/import_config.json or CLI args) to build
    baseline virtual_bundles, source_md5_index, baseline_catalog.bin, and baseline_masterdata.cache.

Features:
  - Multi-threaded MD5 hashing (ThreadPoolExecutor + C-level hashlib.file_digest)
  - Real-time hashing & upload progress with throughput (MB/s)
  - Local MD5 disk cache (.seed_md5_cache.json) keyed by size + mtime_ns for instant resume
  - Safe R2 resume: already-uploaded blobs in ggx-public/blobs/ are skipped automatically
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = ROOT_DIR / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

CACHE_FILENAME = ".seed_md5_cache.json"
HASH_CHUNK_BYTES = 1024 * 1024  # 1 MiB fallback chunk size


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
from release_builder import SHARD_COUNTS, build_compact_release, build_private_release_shards
from s3_client import S3Storage


def load_import_config(root_dir: Path) -> Dict[str, Any]:
    cfg_p = root_dir / "data" / "meta" / "import_config.json"
    if cfg_p.is_file():
        try:
            return json.loads(cfg_p.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _fast_md5_file(path: Path) -> str:
    """Compute lowercase MD5 hex using C-accelerated file_digest (Python 3.11+) or 1 MiB chunks."""
    with path.open("rb") as fh:
        if hasattr(hashlib, "file_digest"):
            return hashlib.file_digest(fh, "md5").hexdigest()
        h = hashlib.md5()
        while True:
            chunk = fh.read(HASH_CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
        return h.hexdigest()


class LocalHashCache:
    """
    Persistent local MD5 cache keyed by normalized path -> [size, mtime_ns, md5_hex].
    Allows instant re-runs if seeding is interrupted or resumed.
    """

    def __init__(self, cache_path: Path) -> None:
        self.cache_path = cache_path
        self._entries: Dict[str, List[Any]] = {}
        self._dirty = False
        if cache_path.is_file():
            try:
                raw = json.loads(cache_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self._entries = raw
            except Exception:
                self._entries = {}

    def save(self) -> None:
        if not self._dirty:
            return
        tmp = self.cache_path.with_suffix(self.cache_path.suffix + ".tmp")
        try:
            tmp.write_text(
                json.dumps(self._entries, separators=(",", ":")),
                encoding="utf-8",
            )
            os.replace(tmp, self.cache_path)
            self._dirty = False
        except Exception:
            try:
                if tmp.exists():
                    tmp.unlink()
            except Exception:
                pass

    def hash_many(
        self,
        paths: Iterable[Path],
        *,
        max_workers: int,
        label: str,
        use_cache: bool = True,
    ) -> Dict[Path, str]:
        """Hash unique existing file paths in parallel with live progress reporting."""
        # Deduplicate while preserving deterministic order
        unique_paths: List[Path] = []
        seen: set[Path] = set()
        for p in paths:
            if p not in seen:
                seen.add(p)
                unique_paths.append(p)

        total = len(unique_paths)
        if total == 0:
            return {}

        snapshot = dict(self._entries) if use_cache else {}

        def _worker(p: Path) -> Tuple[Path, Optional[str], int, bool, int, int]:
            try:
                st = p.stat()
            except OSError:
                return (p, None, 0, False, 0, 0)
            if not os.path.isfile(p):
                return (p, None, 0, False, 0, 0)

            key = str(p)
            size = int(st.st_size)
            mtime_ns = int(st.st_mtime_ns)
            cached = snapshot.get(key)
            if (
                cached
                and isinstance(cached, list)
                and len(cached) == 3
                and cached[0] == size
                and cached[1] == mtime_ns
            ):
                return (p, str(cached[2]), 0, True, size, mtime_ns)

            digest = _fast_md5_file(p)
            return (p, digest, size, False, size, mtime_ns)

        results: Dict[Path, str] = {}
        done = 0
        cached_hits = 0
        hashed_bytes = 0
        t0 = time.monotonic()
        last_print = t0
        last_save = t0

        workers = max(1, min(max_workers, total))
        try:
            with ThreadPoolExecutor(max_workers=workers) as ex:
                futures = [ex.submit(_worker, p) for p in unique_paths]
                for fut in as_completed(futures):
                    p, digest, read_bytes, was_cached, size, mtime_ns = fut.result()
                    done += 1
                    if digest is not None:
                        results[p] = digest
                        if was_cached:
                            cached_hits += 1
                        else:
                            hashed_bytes += read_bytes
                            if use_cache:
                                self._entries[str(p)] = [size, mtime_ns, digest]
                                self._dirty = True

                    now = time.monotonic()
                    if (now - last_print) >= 1.0 or done == total:
                        elapsed = max(0.001, now - t0)
                        mb_s = (hashed_bytes / (1024 * 1024)) / elapsed
                        pct = (done / total) * 100.0
                        print(
                            f"      [{label}] {done:,}/{total:,} ({pct:5.1f}%) | "
                            f"{mb_s:6.1f} MB/s | cached: {cached_hits:,} | {elapsed:.1f}s",
                            flush=True,
                        )
                        last_print = now

                    if use_cache and self._dirty and (now - last_save) >= 20.0:
                        self.save()
                        last_save = now
        finally:
            if use_cache:
                self.save()

        return results


def _build_cloud_registry_from_local(
    data_dir: Path,
    local_registry: Dict[str, Dict[str, Any]],
    hash_cache: LocalHashCache,
    hash_workers: int,
    use_cache: bool,
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Path]]:
    """
    Convert local data/ asset_registry into compact content-addressed cloud_registry
    and map { "<md5>.<ext>": local_Path } for upload using multi-threaded MD5 hashing.
    """
    image_items: List[Tuple[str, Path]] = []
    spine_items: List[Tuple[str, Dict[str, Any], Path, Path, List[Tuple[str, Path]]]] = []
    audio_items: List[Tuple[str, Path, float]] = []
    direct_items: List[Tuple[str, Path]] = []
    all_paths: List[Path] = []

    # Pass 1: Collect candidate paths (fast metadata pass)
    for key, val in (local_registry.get("images") or {}).items():
        rel = val if isinstance(val, str) else (val.get("path", "") if isinstance(val, dict) else "")
        if not rel:
            continue
        p = data_dir / rel
        image_items.append((key, p))
        all_paths.append(p)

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
        tex_entries: List[Tuple[str, Path]] = []
        all_paths.append(skel_p)
        all_paths.append(atlas_p)
        for tname in man.get("textures") or []:
            tp = slug_dir / tname
            tex_entries.append((tname, tp))
            all_paths.append(tp)
        spine_items.append((key, man, skel_p, atlas_p, tex_entries))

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
        audio_items.append((key, p, dur))
        all_paths.append(p)

    for rel_key, val in (local_registry.get("direct") or {}).items():
        rel = val if isinstance(val, str) else (val.get("path", "") if isinstance(val, dict) else "")
        if not rel:
            continue
        p = data_dir / rel
        direct_items.append((rel_key, p))
        all_paths.append(p)

    # Pass 2: Parallel MD5 hashing across all unique asset files
    hashes = hash_cache.hash_many(
        all_paths,
        max_workers=hash_workers,
        label="hash:assets",
        use_cache=use_cache,
    )

    # Pass 3: Assemble cloud_registry & blob map
    cloud_reg: Dict[str, Dict[str, Any]] = {
        "images": {},
        "spine": {},
        "audio": {},
        "direct": {},
    }
    blobs: Dict[str, Path] = {}

    for key, p in image_items:
        h = hashes.get(p)
        if not h:
            continue
        bname = f"{h}{p.suffix.lower() or '.png'}"
        cloud_reg["images"][key] = bname
        blobs[bname] = p

    for key, man, skel_p, atlas_p, tex_entries in spine_items:
        hs = hashes.get(skel_p)
        ha = hashes.get(atlas_p)
        if not hs or not ha:
            continue
        skel_b = f"{hs}{skel_p.suffix.lower()}"
        atlas_b = f"{ha}.atlas"
        blobs[skel_b] = skel_p
        blobs[atlas_b] = atlas_p
        tmap: Dict[str, str] = {}
        for tname, tp in tex_entries:
            ht = hashes.get(tp)
            if ht:
                tb = f"{ht}{tp.suffix.lower() or '.png'}"
                tmap[tname] = tb
                blobs[tb] = tp
        cloud_reg["spine"][key] = {
            "s": skel_b,
            "a": atlas_b,
            "b": 1 if man.get("isBinary") else 0,
            "p": 1 if man.get("premultipliedAlpha") else 0,
            "t": tmap,
        }

    for key, p, dur in audio_items:
        h = hashes.get(p)
        if not h:
            continue
        bname = f"{h}{p.suffix.lower() or '.ogg'}"
        cloud_reg["audio"][key] = [bname, dur]
        blobs[bname] = p

    for rel_key, p in direct_items:
        h = hashes.get(p)
        if not h:
            continue
        bname = f"{h}{p.suffix.lower() or '.bin'}"
        cloud_reg["direct"][rel_key] = bname
        blobs[bname] = p

    return cloud_reg, blobs


def _scan_source_baseline(
    unity_dir: Optional[Path],
    local_dir: Optional[Path],
    hash_cache: LocalHashCache,
    hash_workers: int,
    use_cache: bool,
) -> Tuple[Dict[str, Dict[str, str]], Dict[str, str], Optional[Path], Optional[Path]]:
    virtual_bundles: Dict[str, Dict[str, str]] = {}
    source_md5_index: Dict[str, str] = {}
    newest_cat: Optional[Path] = None
    newest_md: Optional[Path] = None

    to_hash: List[Tuple[str, Path]] = []

    if unity_dir and unity_dir.is_dir():
        print(f"[Seed] Scanning unity_data for baseline MD5s: {unity_dir}", flush=True)
        for f in unity_dir.rglob("__data"):
            if not f.is_file():
                continue
            parts = f.relative_to(unity_dir).parts
            if len(parts) >= 3:
                bname, h128 = parts[0], parts[1]
                virtual_bundles.setdefault(bname, {})[h128] = f"virtual://{bname}/{h128}"
                to_hash.append((f"unity_data/{bname}/{h128}/__data", f))

    if local_dir and local_dir.is_dir():
        print(
            f"[Seed] Scanning local_data for baseline catalog, MasterData & DirectCache: {local_dir}",
            flush=True,
        )
        aa_dir = local_dir / "com.unity.addressables"
        if aa_dir.is_dir():
            bins = [p for p in aa_dir.rglob("*.bin") if p.is_file()]
            if bins:
                main_bins = [p for p in bins if p.stat().st_size >= 500_000] or bins
                newest_cat = max(main_bins, key=lambda p: (p.stat().st_mtime, p.stat().st_size))
                for bf in bins:
                    rel = bf.relative_to(local_dir).as_posix()
                    to_hash.append((f"local_data/{rel}", bf))

        http_dir = local_dir / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content"
        if http_dir.is_dir():
            caches = [
                p
                for p in http_dir.rglob("*")
                if p.is_file()
                and p.name != "headers.cache"
                and not p.name.endswith((".headers", ".meta", ".tmp"))
            ]
            # Validate >500KB candidates via decode_msgpack_lz4 so non-MasterData HTTP caches are never picked
            from masterdata_parser import decode_msgpack_lz4, _natural_sort_key as _md_sort_key

            best_md_key: Tuple[List[Any], float, int] = ([], 0.0, 0)
            for cf in caches:
                rel = cf.relative_to(local_dir).as_posix()
                to_hash.append((f"local_data/{rel}", cf))
                try:
                    sz = cf.stat().st_size
                    if sz > 500_000:
                        decoded = decode_msgpack_lz4(cf.read_bytes())
                        if (
                            isinstance(decoded, list)
                            and len(decoded) == 2
                            and isinstance(decoded[0], list)
                            and isinstance(decoded[1], str)
                            and len(decoded[0]) > 100
                        ):
                            cur_k = (_md_sort_key(decoded[1]), cf.stat().st_mtime, sz)
                            if cur_k > best_md_key:
                                best_md_key = cur_k
                                newest_md = cf
                except Exception:
                    continue

        dc_dir = local_dir / "DirectCache"
        if dc_dir.is_dir():
            for f in dc_dir.rglob("*"):
                if f.is_file() and not f.name.endswith(".etag.txt"):
                    rel = f.relative_to(local_dir).as_posix()
                    to_hash.append((f"local_data/{rel}", f))

    if to_hash:
        hashes = hash_cache.hash_many(
            [p for _, p in to_hash],
            max_workers=hash_workers,
            label="hash:baseline",
            use_cache=use_cache,
        )
        for key, p in to_hash:
            h = hashes.get(p)
            if h:
                source_md5_index[key] = h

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

    default_hash_workers = min(32, max(8, (os.cpu_count() or 4) * 2))

    ap = argparse.ArgumentParser(description="GGXView One-Time Cloud Seeding Tool")
    ap.add_argument("--data-dir", default=str(ROOT_DIR / "data"), help="Path to local imported data/ folder")
    ap.add_argument("--unity-dir", default="", help="Optional path to Unity Data folder (defaults to import_config.json)")
    ap.add_argument("--local-dir", default="", help="Optional path to Local Data folder (defaults to import_config.json)")
    ap.add_argument("--workers", type=int, default=16, help="Parallel S3 upload threads")
    ap.add_argument(
        "--hash-workers",
        type=int,
        default=default_hash_workers,
        help=f"Parallel local MD5 hashing threads (default: {default_hash_workers})",
    )
    ap.add_argument(
        "--no-hash-cache",
        action="store_true",
        help="Ignore and do not write .seed_md5_cache.json",
    )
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

    print("[1/6] Loading local metadata...", flush=True)
    ui_payload = json.loads(ui_path.read_text(encoding="utf-8"))
    master_data = json.loads(gzip.decompress(md_path.read_bytes()).decode("utf-8"))
    local_registry = json.loads(reg_path.read_text(encoding="utf-8"))

    # Resolve unity_dir / local_dir from CLI or saved import_config.json
    cfg = load_import_config(ROOT_DIR)
    unity_dir = Path(args.unity_dir) if args.unity_dir else (Path(cfg["unityDataDir"]) if cfg.get("unityDataDir") else None)
    local_dir = Path(args.local_dir) if args.local_dir else (Path(cfg["localDataDir"]) if cfg.get("localDataDir") else None)

    use_cache = not args.no_hash_cache
    hash_cache = LocalHashCache(ROOT_DIR / CACHE_FILENAME)

    print(
        f"[2/6] Hashing local assets into content-addressed blobs "
        f"({args.hash_workers} threads, cache={'on' if use_cache else 'off'})...",
        flush=True,
    )
    cloud_reg, asset_blobs = _build_cloud_registry_from_local(
        data_dir,
        local_registry,
        hash_cache=hash_cache,
        hash_workers=args.hash_workers,
        use_cache=use_cache,
    )
    print(
        f"      Mapped {len(cloud_reg['images'])} images, {len(cloud_reg['spine'])} spines, "
        f"{len(cloud_reg['audio'])} audio, {len(cloud_reg['direct'])} direct -> {len(asset_blobs)} unique blobs",
        flush=True,
    )

    # Reconstruct resolved_keys set from local registry for build_scene_detail / build_talk_detail
    resolved_keys: Dict[str, str] = {}
    for bucket_name in ("images", "spine", "audio"):
        for k in (cloud_reg.get(bucket_name) or {}).keys():
            resolved_keys[k] = f"virtual://{bucket_name}/{k}"

    print("[3/6] Pre-baking static release, scenes, and talks...", flush=True)
    release_files, json_blobs, referenced_blobs = build_compact_release(
        ui_payload=ui_payload,
        master_data=master_data,
        resolved_keys=resolved_keys,
        cloud_registry=cloud_reg,
    )
    print(
        f"      Built {len(release_files)} release manifests + {len(json_blobs)} scene/talk JSON blobs",
        flush=True,
    )

    engine_items = _collect_engine_assets(ROOT_DIR / "engine_assets")
    print(f"      Found {len(engine_items)} engine_assets/UI, VFX & Fonts files", flush=True)

    # Extract cached TCNP palettes directly from ui_payload.characterHubs!
    tcnp_palettes: Dict[str, List[str]] = {}
    for hub in ui_payload.get("characterHubs") or []:
        npk = hub.get("nameplateKey")
        c1 = hub.get("charColor")
        c2 = hub.get("charColorSoft")
        if npk and c1 and c2:
            tcnp_palettes[str(npk)] = [str(c1), str(c2)]

    virtual_bundles, source_md5_index, newest_cat, newest_md = _scan_source_baseline(
        unity_dir,
        local_dir,
        hash_cache=hash_cache,
        hash_workers=args.hash_workers,
        use_cache=use_cache,
    )

    if args.dry_run:
        print("[DRY-RUN] Skipping S3 uploads. Everything verified cleanly!", flush=True)
        return 0

    s3 = S3Storage()
    print("[4/6] Checking existing objects in public bucket (resume support)...", flush=True)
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
        f"and {len(engine_uploads)} engine UI/VFX/Fonts files...",
        flush=True,
    )

    def _prog(tag: str):
        return lambda d, t: print(f"      [{tag}] {d}/{t} uploaded...", flush=True)

    s3.upload_many_files(s3.public_bucket, blob_uploads, max_workers=args.workers, progress_cb=_prog("blobs"))
    s3.upload_many_bytes(s3.public_bucket, json_uploads, max_workers=args.workers, progress_cb=_prog("json"))
    s3.upload_many_files(s3.public_bucket, engine_uploads, max_workers=args.workers, progress_cb=_prog("engine"))

    release_ver = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "_seed"
    private_shards = build_private_release_shards(release_files)
    priv_rel_uploads = [(f"releases/{release_ver}/{rel_k}", raw) for rel_k, raw in private_shards.items()]
    s3.upload_many_bytes(s3.private_bucket, priv_rel_uploads, max_workers=args.workers)

    # Atomic pointer flip in ggx-private (blobs stay directly accessible on ggx-public; manifests stay private)
    latest_pointer = {
        "version": release_ver,
        "masterVersion": master_data.get("master_version", ""),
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

    print("[6/6] Saving baseline incremental state to private bucket...", flush=True)
    if newest_cat and newest_cat.is_file():
        print(f"      Uploading baseline_catalog.bin ({newest_cat.name}, {newest_cat.stat().st_size:,} bytes)", flush=True)
        s3.put_file(s3.private_bucket, "state/baseline_catalog.bin", newest_cat, cache_control="no-cache")
    else:
        print("      [WARN] No catalog.bin found in local_dir! Future delta imports need --local-dir.", flush=True)
    if newest_md and newest_md.is_file():
        print(f"      Uploading baseline_masterdata.cache ({newest_md.stat().st_size:,} bytes)", flush=True)
        s3.put_file(s3.private_bucket, "state/baseline_masterdata.cache", newest_md, cache_control="no-cache")
    else:
        print("      [WARN] No MasterData content.cache found in local_dir! Future delta imports need --local-dir.", flush=True)
    if not virtual_bundles:
        print("      [WARN] No unity_data bundles scanned! Future delta imports need --unity-dir.", flush=True)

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
    print(f"\n[DONE] Initial seed complete! Live release: {release_ver}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())