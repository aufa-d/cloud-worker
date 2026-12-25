"""
Sync release manifests into private sharded indexes and clean legacy public manifests.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import Dict

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = ROOT_DIR / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from release_builder import SHARD_COUNTS, build_private_release_shards
from s3_client import S3Storage

RELEASE_FILENAMES = (
    "ui_index.json",
    "reg_images.json",
    "reg_spine.json",
    "reg_audio.json",
    "reg_direct.json",
    "reg_scenes.json",
    "reg_talks.json",
)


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


def main() -> int:
    _load_dotenv(ROOT_DIR / ".env.cloud")

    ap = argparse.ArgumentParser(description="Sync live R2 manifests to private sharded micro-indexes")
    ap.add_argument("--workers", type=int, default=16, help="Parallel S3 upload threads")
    ap.add_argument(
        "--cleanup-public-manifests",
        action="store_true",
        help="Remove legacy manifest files from public bucket",
    )
    ap.add_argument(
        "--reset-abuse-state",
        action="store_true",
        help="Clear private rate/telemetry records",
    )
    args = ap.parse_args()

    s3 = S3Storage()

    if args.reset_abuse_state:
        abuse_keys = sorted(s3.list_keys(s3.private_bucket, prefix="abuse/"))
        if not abuse_keys:
            print("[OK] No abuse/* objects to clear.")
            return 0
        deleted, failed = s3.delete_keys_detailed(s3.private_bucket, abuse_keys)
        print(f"[OK] Cleared {deleted} abuse/* objects from {s3.private_bucket} (failed: {len(failed)}).")
        return 0 if not failed else 1

    if args.cleanup_public_manifests:
        priv_latest = s3.get_json(s3.private_bucket, "state/latest_release.json")
        if not priv_latest or not priv_latest.get("version"):
            print("[ERROR] ggx-private/state/latest_release.json not found! Run sync without cleanup first.")
            return 1
        ver = str(priv_latest["version"])
        probe = s3.get_bytes(s3.private_bucket, f"releases/{ver}/ui_index.json.gz")
        if not probe:
            print(f"[ERROR] Missing private ui_index.json.gz for release {ver}; aborting cleanup.")
            return 1
        pub_rel_keys = sorted(s3.list_keys(s3.public_bucket, prefix="releases/"))
        to_delete = list(pub_rel_keys)
        if s3.get_bytes(s3.public_bucket, "latest.json") is not None:
            to_delete.append("latest.json")
        if not to_delete:
            print("[OK] No public manifests remaining in ggx-public.")
            return 0
        deleted, failed = s3.delete_keys_detailed(s3.public_bucket, to_delete)
        print(f"[OK] Removed {deleted} public manifest objects from {s3.public_bucket} (failed: {len(failed)}).")
        return 0 if not failed else 1

    print("[1/3] Reading live latest.json from public bucket...", flush=True)
    latest = s3.get_json(s3.public_bucket, "latest.json")
    if not latest or not latest.get("version"):
        print("[ERROR] Public latest.json not found or missing version.")
        return 1
    ver = str(latest["version"])
    print(f"      Live release version: {ver}", flush=True)

    print("[2/3] Downloading current release JSONs & building private sharded micro-indexes...", flush=True)
    release_files: Dict[str, bytes] = {}
    for fname in RELEASE_FILENAMES:
        raw = s3.get_bytes(s3.public_bucket, f"releases/{ver}/{fname}")
        if raw is None:
            print(f"[ERROR] Missing releases/{ver}/{fname} in {s3.public_bucket}")
            return 1
        release_files[fname] = raw
        print(f"      Loaded {fname:18} ({len(raw):10,} bytes)", flush=True)

    shards = build_private_release_shards(release_files)
    gz_sz = len(shards.get("ui_index.json.gz", b""))
    print(f"      Built {len(shards)} private objects (ui_index.json.gz = {gz_sz:,} bytes)", flush=True)

    print("[3/3] Uploading sharded micro-indexes & state/latest_release.json to private bucket...", flush=True)
    uploads = [(f"releases/{ver}/{rel_k}", raw) for rel_k, raw in shards.items()]
    s3.upload_many_bytes(
        s3.private_bucket,
        uploads,
        max_workers=args.workers,
        progress_cb=lambda d, t: print(f"      [private_shards] {d}/{t} uploaded...", flush=True),
    )

    priv_pointer = {
        **latest,
        "shards": SHARD_COUNTS,
    }
    s3.put_json(
        s3.private_bucket,
        "state/latest_release.json",
        priv_pointer,
        cache_control="no-cache, max-age=0, must-revalidate",
    )
    print(f"\n[DONE] Private sharded release {ver} synced cleanly to {s3.private_bucket}!", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
