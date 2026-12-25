"""
GGXView Hybrid Manual Translation CLI.

Usage (from e:\\Multi\\GGXHost\\GGXView):
  python scripts/locale_tool.py pull
  python scripts/locale_tool.py extract
  python scripts/locale_tool.py stats
  python scripts/locale_tool.py validate
  python scripts/locale_tool.py pack
  python scripts/locale_tool.py push --dry-run
  python scripts/locale_tool.py push
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = ROOT_DIR / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from locale_pipeline import (
    compute_stats,
    extract_work_files,
    pack_to_dist,
    pull_from_r2,
    push_dist_to_r2,
    validate_work_files,
)
from s3_client import S3Storage

DEFAULT_LOCALE_BASE = ROOT_DIR.parent / "GGXLocale"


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

    ap = argparse.ArgumentParser(description="GGXView Hybrid Local-First Localization Engine")
    ap.add_argument("--lang", default="id", help="Target locale code (default: id)")
    ap.add_argument(
        "--dir",
        default="",
        help=f"Custom locale workspace directory (default: {DEFAULT_LOCALE_BASE / '<lang>'})",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_pull = sub.add_parser("pull", help="Pull full EN dataset from R2 (read-only)")
    p_pull.add_argument("--workers", type=int, default=16)
    p_pull.add_argument("--force", action="store_true", help="Re-download all blobs even if cached")

    sub.add_parser("extract", help="Convert 01_raw_r2 -> smartly grouped JSON files in 02_work")
    sub.add_parser("stats", help="Show translation completion progress per group")
    sub.add_parser("validate", help="Run automated linguistic & technical constraint checks")

    p_pack = sub.add_parser("pack", help="Compile 02_work -> database-ready overlay in 03_dist")
    p_pack.add_argument("--skip-validation", action="store_true")

    p_push = sub.add_parser("push", help="Atomically upload 03_dist to R2 locales/<lang>/")
    p_push.add_argument("--dry-run", action="store_true", help="Preview upload counts without writing to R2")
    p_push.add_argument("--workers", type=int, default=16)

    args = ap.parse_args()
    lang = str(args.lang or "id").strip().lower()
    work_root = Path(args.dir).resolve() if args.dir else (DEFAULT_LOCALE_BASE / lang).resolve()

    if args.cmd == "pull":
        s3 = S3Storage()
        meta = pull_from_r2(s3, work_root, max_workers=args.workers, force=args.force)
        print(
            f"[OK] Pulled release {meta['version']} -> {work_root / '01_raw_r2'}\n"
            f"     Scenes: {meta['sceneCount']:,} | Talks: {meta['talkCount']:,} | "
            f"Downloaded: {meta['downloaded']:,} | Cached: {meta['cachedSkipped']:,} | Failed: {len(meta['failed'])}"
        )
        return 0 if not meta["failed"] else 1

    if args.cmd == "extract":
        man = extract_work_files(work_root, lang=lang)
        t = man["totals"]
        print(
            f"[OK] Extracted -> {work_root / '02_work'}\n"
            f"     Files: {t['documents']:,} | Entries: {t['entries']:,} | "
            f"Non-HCG Scenes: {t['nonHcgScenes']:,} | H-CG Isolated: {t['hcgScenes']:,} | "
            f"Talks: {t['talks']:,} | Catalog: {t['catalogFiles']:,}"
        )
        print(f"     Summary: {work_root / 'reports' / 'extraction_summary.md'}")
        return 0

    if args.cmd == "stats":
        st = compute_stats(work_root)
        tot = st["totals"]
        pct = (tot["done"] / tot["total"] * 100.0) if tot["total"] else 0.0
        print(
            f"=== Progress [{lang}] ({work_root / '02_work'}) ===\n"
            f"Total: {tot['done']:,} / {tot['total']:,} ({pct:.1f}%) | "
            f"Reviewed: {tot['reviewed']:,} | Stale: {tot['stale']:,} | Files: {tot['files']:,}\n"
        )
        for grp, g in sorted(st["byGroup"].items()):
            gp = (g["done"] / g["total"] * 100.0) if g["total"] else 0.0
            print(f"  {grp:<36} {g['done']:>7,} / {g['total']:<7,} ({gp:5.1f}%)  [{g['files']} files]")
        return 0

    if args.cmd == "validate":
        rep = validate_work_files(work_root)
        print(
            f"[{'OK' if rep['ok'] else 'FAIL'}] Validation complete: "
            f"{rep['errorCount']} hard error(s), {rep['warningCount']} soft warning(s)\n"
            f"     Report: {work_root / 'reports' / 'validation_report.md'}"
        )
        return 0 if rep["ok"] else 1

    if args.cmd == "pack":
        man = pack_to_dist(work_root, lang=lang, skip_validation=args.skip_validation)
        c = man["coverage"]
        print(
            f"[OK] Packed database-ready overlay -> {work_root / '03_dist'}\n"
            f"     Version: {man['translationVersion']}\n"
            f"     Catalog entries: {c['catalogEntries']:,} ({c['indexOverlayGzBytes']:,} B gz)\n"
            f"     Scenes: {c['scenesPacked']:,} (H-CG: {c['hcgScenesPacked']:,}, {c['sceneEntries']:,} entries) | "
            f"Talks: {c['talksPacked']:,} ({c['talkEntries']:,} entries) | Blobs: {c['totalBlobs']:,}"
        )
        return 0

    if args.cmd == "push":
        s3 = S3Storage()
        res = push_dist_to_r2(s3, work_root, lang=lang, dry_run=args.dry_run, max_workers=args.workers)
        mode = "DRY-RUN" if res["dryRun"] else "LIVE PUSH"
        print(
            f"[OK] [{mode}] locales/{lang}/ ({res['translationVersion']})\n"
            f"     Local blobs: {res['totalLocalBlobs']:,} | New to upload: {res['newBlobsToUpload']:,} | "
            f"Already on R2: {res['skippedExistingBlobs']:,}"
        )
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
