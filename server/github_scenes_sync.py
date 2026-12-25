"""
Anonymous ephemeral GitHub/Git scene repository sync & 2-layer crosscheck pipeline.
Clones only into a temporary directory with scrubbed credentials (never touches any GitHub
account), decodes .bin SceneFrameMaster files, crosschecks canonical JSON frames against
ggx-private/state/scene_frames_archive.json.gz, and publishes to R2 ONLY when scenes are
genuinely added or updated.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import traceback
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import urlparse

SERVER_DIR = Path(__file__).resolve().parent
ROOT_DIR = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from cloud_state import load_cloud_state, save_cloud_state, sweep_expired_abuse_profiles, update_gc_and_sweep
from indexer import GGXIndex
from masterdata_parser import parse_scene_bin_bytes
from release_builder import SHARD_COUNTS, build_compact_release, build_private_release_shards
from s3_client import S3Storage

SYNC_STATE_KEY = "state/github_scenes_sync.json"
SCENES_PARSER_VERSION = 4
DEFAULT_REPO_URL = "https://github.com/takoyune/GardenSandbox-Scenes"
DEFAULT_REPO_BRANCH = "main"
DEFAULT_SCENES_DIR = "scenes"

_SCRUBBED_ENV_KEYS = (
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CREDENTIALS",
)
_SAFE_BRANCH_RE = re.compile(r"^[A-Za-z0-9._/-]{1,120}$")


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_public_git_url(raw_url: str) -> str:
    """Validate and normalize an anonymous HTTPS public Git repository URL."""
    s = str(raw_url or "").strip()
    if not s or s.startswith("-") or any(ch.isspace() for ch in s):
        raise ValueError(f"Invalid Git repository URL: {raw_url!r}")
    parsed = urlparse(s)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password or "@" in parsed.netloc:
        raise ValueError(f"Only anonymous https:// public Git URLs are allowed: {raw_url!r}")
    if parsed.query or parsed.fragment:
        raise ValueError(f"Query/fragment not allowed in Git URL: {raw_url!r}")
    path = parsed.path.rstrip("/")
    if path.endswith(".git"):
        path = path[:-4]
    segs = [p for p in path.split("/") if p]
    if len(segs) < 2 or any(p in (".", "..") for p in segs):
        raise ValueError(f"Invalid Git repository path: {raw_url!r}")
    return f"https://{parsed.netloc}/{'/'.join(segs)}"


def validate_branch_name(branch: str) -> str:
    b = str(branch or "").strip()
    if not b or b.startswith("-") or ".." in b or b.startswith("/") or b.endswith("/") or not _SAFE_BRANCH_RE.match(b):
        raise ValueError(f"Invalid Git branch name: {branch!r}")
    return b


def validate_scenes_dir(rel_dir: str) -> str:
    """Validate a safe relative directory path inside the cloned repository."""
    raw = str(rel_dir if rel_dir is not None else "").strip()
    if "\\" in raw:
        raise ValueError(f"Backslashes not allowed in scenes_dir: {rel_dir!r}")
    if raw in ("", "."):
        return "."
    if raw.startswith("/"):
        raise ValueError(f"Absolute path not allowed in scenes_dir: {rel_dir!r}")
    norm = raw.strip("/")
    parts = PurePosixPath(norm).parts
    if not parts or any(p in ("..", "") for p in parts):
        raise ValueError(f"Illegal path traversal in scenes_dir: {rel_dir!r}")
    return "/".join(parts)


def build_anonymous_git_env() -> Dict[str, str]:
    """Return a clean subprocess environment with all Git/GitHub credentials scrubbed."""
    env = dict(os.environ)
    for k in _SCRUBBED_ENV_KEYS:
        env.pop(k, None)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    return env


def clone_repo_anonymously(repo_url: str, branch: str, dest_dir: Path) -> str:
    """
    Shallow-clone a public Git repository anonymously into dest_dir and return its HEAD commit SHA.
    Uses zero credentials and never modifies any GitHub account or persistent repo.
    """
    clean_url = validate_public_git_url(repo_url)
    clean_branch = validate_branch_name(branch)
    env = build_anonymous_git_env()

    clone_cmd = [
        "git",
        "-c",
        "credential.helper=",
        "-c",
        "http.extraHeader=",
        "clone",
        "--depth=1",
        "--single-branch",
        "--branch",
        clean_branch,
        "--no-tags",
        "--",
        f"{clean_url}.git",
        str(dest_dir),
    ]
    res = subprocess.run(clone_cmd, env=env, capture_output=True, text=True, timeout=180)
    if res.returncode != 0:
        raise RuntimeError(f"Anonymous git clone failed ({res.returncode}): {(res.stderr or res.stdout).strip()[:400]}")

    sha_res = subprocess.run(
        ["git", "-C", str(dest_dir), "rev-parse", "HEAD"],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if sha_res.returncode != 0:
        raise RuntimeError(f"Failed to read cloned HEAD SHA: {(sha_res.stderr or sha_res.stdout).strip()[:200]}")
    return sha_res.stdout.strip().lower()


def canonical_frames_hash(frames: List[dict]) -> str:
    payload = json.dumps(frames, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.md5(payload).hexdigest()


def merge_scene_frames_with_crosscheck(
    existing: Dict[str, List[dict]],
    incoming: Dict[str, List[dict]],
) -> Tuple[Dict[str, List[dict]], Dict[str, int]]:
    """
    Deep-crosscheck decoded incoming scene frames against existing archive:
      - New scene ID -> add
      - Identical canonical JSON -> unchanged
      - Changed AND len(new) >= len(old) -> update
      - Changed AND len(new) < len(old) -> skip (anti-truncation guard)
      - Existing scene absent from incoming -> always preserved
    """
    merged: Dict[str, List[dict]] = dict(existing or {})
    added = 0
    updated = 0
    unchanged = 0
    skipped_shorter = 0

    for sid, new_frames in sorted((incoming or {}).items()):
        if not sid or not new_frames:
            continue
        old_frames = existing.get(sid) if existing else None
        if not old_frames:
            merged[sid] = new_frames
            added += 1
            continue
        if canonical_frames_hash(old_frames) == canonical_frames_hash(new_frames):
            unchanged += 1
            continue
        if len(new_frames) >= len(old_frames):
            merged[sid] = new_frames
            updated += 1
        else:
            skipped_shorter += 1

    preserved_local_only = len(set((existing or {}).keys()) - set((incoming or {}).keys()))
    summary = {
        "added": added,
        "updated": updated,
        "unchanged": unchanged,
        "skipped_shorter": skipped_shorter,
        "preserved_local_only": preserved_local_only,
    }
    return merged, summary


def _write_job_status(s3: Any, job_id: str, payload: Dict[str, Any]) -> None:
    payload = {**payload, "jobId": job_id, "source": "github_scenes", "updatedAt": _now_iso()}
    s3.put_json(s3.private_bucket, f"jobs/{job_id}.json", payload, cache_control="no-cache")


def _load_sync_state(s3: Any) -> Dict[str, Any]:
    raw = s3.get_json(s3.private_bucket, SYNC_STATE_KEY)
    return raw if isinstance(raw, dict) else {}


def _release_sync_lock(s3: Any, job_id: str, updates: Optional[Dict[str, Any]] = None) -> None:
    cur = _load_sync_state(s3)
    if updates:
        cur.update(updates)
    if not cur.get("activeJobId") or cur.get("activeJobId") == job_id:
        cur["activeJobId"] = ""
        cur["activeJobStartedAt"] = ""
    s3.put_json(s3.private_bucket, SYNC_STATE_KEY, cur, cache_control="no-cache")


def run_github_scenes_sync(
    job_id: str,
    repo_url: str,
    branch: str,
    scenes_dir: str,
    *,
    expected_commit: str = "",
    dry_run: bool = False,
    s3: Optional[Any] = None,
) -> Dict[str, Any]:
    clean_url = validate_public_git_url(repo_url)
    clean_branch = validate_branch_name(branch)
    clean_dir = validate_scenes_dir(scenes_dir)

    storage = s3 if s3 is not None else S3Storage()
    _write_job_status(
        storage,
        job_id,
        {"status": "running", "phase": "Fetching repository", "repoUrl": clean_url, "branch": clean_branch},
    )

    state_updates_on_exit: Optional[Dict[str, Any]] = None
    lock_released = False

    try:
        # Everything cloned lives strictly inside TemporaryDirectory and is deleted unconditionally on exit
        with tempfile.TemporaryDirectory(prefix=f"ggx_gh_sync_{job_id[:8]}_") as tmp_s:
            tmp_dir = Path(tmp_s).resolve()
            clone_dir = tmp_dir / "repo"
            unity_dir = tmp_dir / "unity_data"
            local_dir = tmp_dir / "local_data"
            work_data_dir = tmp_dir / "data"
            unity_dir.mkdir(parents=True, exist_ok=True)
            local_dir.mkdir(parents=True, exist_ok=True)
            work_data_dir.mkdir(parents=True, exist_ok=True)

            actual_sha = clone_repo_anonymously(clean_url, clean_branch, clone_dir)
            print(f"[github-sync] Cloned {clean_url}@{clean_branch} -> {actual_sha[:12]}", flush=True)

            target_dir = clone_dir if clean_dir == "." else (clone_dir / clean_dir)
            if not target_dir.is_dir():
                raise ValueError(f"Scenes directory not found in repository: {clean_dir}")

            _write_job_status(
                storage,
                job_id,
                {"status": "running", "phase": "Crosschecking scenes", "commitSha": actual_sha},
            )

            bin_files = sorted(p for p in target_dir.rglob("*.bin") if p.is_file())
            if not bin_files:
                raise ValueError(f"No .bin scene files found under '{clean_dir}' in repository.")

            incoming_scenes: Dict[str, List[dict]] = {}
            invalid_files = 0
            for bf in bin_files:
                stem = bf.stem.strip()
                fallback_id = stem if stem.isdigit() else ""
                try:
                    raw = bf.read_bytes()
                except OSError:
                    invalid_files += 1
                    continue
                parsed = parse_scene_bin_bytes(raw, fallback_scene_id=fallback_id)
                if not parsed:
                    invalid_files += 1
                    continue
                sid, frames = parsed
                # Prefer longer frame list if duplicate scene ID exists in repo
                prev = incoming_scenes.get(sid)
                if not prev or len(frames) >= len(prev):
                    incoming_scenes[sid] = frames

            if not incoming_scenes:
                raise ValueError(f"Repository contained {len(bin_files)} .bin files, but 0 valid SceneFrameMaster payloads.")

            state = load_cloud_state(storage)
            merged_frames, diff = merge_scene_frames_with_crosscheck(state.scene_frames, incoming_scenes)
            print(
                f"[github-sync] Decoded={len(incoming_scenes)} invalid={invalid_files} "
                f"added={diff['added']} updated={diff['updated']} unchanged={diff['unchanged']} "
                f"skipped_shorter={diff['skipped_shorter']} local_only={diff['preserved_local_only']}",
                flush=True,
            )

            now_iso = _now_iso()
            prev_sync_state = _load_sync_state(storage)
            parser_upgraded = bool(prev_sync_state.get("lastSyncedCommitSha")) and (
                int(prev_sync_state.get("parserVersion") or 1) < SCENES_PARSER_VERSION
            )
            has_changes = (diff["added"] > 0) or (diff["updated"] > 0) or parser_upgraded

            # Layer 2 zero-change short-circuit: do NOT touch R2 release/blobs when nothing changed
            if not has_changes:
                state_updates_on_exit = {
                    "repoUrl": clean_url,
                    "branch": clean_branch,
                    "scenesDir": clean_dir,
                    "parserVersion": SCENES_PARSER_VERSION,
                    "lastCheckedCommitSha": actual_sha,
                    "lastCheckedAt": now_iso,
                    "sceneCount": len(merged_frames),
                }
                result = {
                    "status": "completed",
                    "phase": "Up to date",
                    "changed": False,
                    "added": 0,
                    "updated": 0,
                    "unchanged": diff["unchanged"],
                    "invalidFiles": invalid_files,
                    "totalScenes": len(merged_frames),
                    "commitSha": actual_sha,
                }
                _release_sync_lock(storage, job_id, state_updates_on_exit)
                lock_released = True
                _write_job_status(storage, job_id, result)
                return result

            # Changes detected -> rebuild archive index & publish only new/changed scene blobs + private shards
            _write_job_status(
                storage,
                job_id,
                {
                    "status": "running",
                    "phase": "Updating archive index",
                    "added": diff["added"],
                    "updated": diff["updated"],
                    "commitSha": actual_sha,
                },
            )

            for base_rel in ("baseline_catalog.bin", "baseline_masterdata.cache"):
                raw_b = storage.get_bytes(storage.private_bucket, f"state/{base_rel}")
                if not raw_b:
                    raise RuntimeError(f"Missing required baseline state/{base_rel} in ggx-private.")
                if base_rel == "baseline_catalog.bin":
                    bp = local_dir / "com.unity.addressables" / "_baseline" / "baseline_catalog.bin"
                else:
                    bp = local_dir / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content" / "_baseline" / "content.cache"
                bp.parent.mkdir(parents=True, exist_ok=True)
                bp.write_bytes(raw_b)

            idx = GGXIndex(ROOT_DIR)
            idx.data_dir = work_data_dir
            idx.meta_dir = work_data_dir / "meta"
            idx.set_source_dirs(unity_dir, local_dir)

            existing_cloud_keys: Set[str] = set()
            for bucket_name in ("images", "spine", "audio"):
                existing_cloud_keys.update((state.cloud_registry.get(bucket_name) or {}).keys())

            ui_payload = idx.rebuild(
                save_persistent=False,
                virtual_unity_bundles=state.virtual_bundles,
                existing_scene_frames=merged_frames,
                tcnp_palette_cache=state.tcnp_palettes,
                existing_direct_files=state.direct_files,
                existing_cloud_keys=existing_cloud_keys,
            )
            snap = idx.snapshot

            old_key_count = int(state.baseline_meta.get("catalogKeyCount") or 0)
            if old_key_count > 0 and len(snap.resolved_keys) < int(old_key_count * 0.5):
                raise RuntimeError(
                    f"Refusing to publish degraded release: resolved keys dropped from {old_key_count} to {len(snap.resolved_keys)}."
                )
            if not (snap.master_data.get("characters_base") or snap.master_data.get("scenes")):
                raise RuntimeError("Refusing to publish degraded release: MasterData is empty.")

            merged_resolved_keys = dict(snap.resolved_keys)
            for bucket_name in ("images", "spine", "audio"):
                for k in (state.cloud_registry.get(bucket_name) or {}).keys():
                    merged_resolved_keys.setdefault(k, f"virtual://{bucket_name}/{k}")

            _write_job_status(storage, job_id, {"status": "running", "phase": "Finalizing archive data"})
            release_files, json_blobs, referenced_blobs = build_compact_release(
                ui_payload=ui_payload,
                master_data=snap.master_data,
                resolved_keys=merged_resolved_keys,
                cloud_registry=state.cloud_registry,
            )

            existing_public_blobs = {
                k[len("blobs/") :] for k in storage.list_keys(storage.public_bucket, prefix="blobs/")
            }
            json_blob_uploads = [
                (f"blobs/{bname}", raw)
                for bname, raw in json_blobs.items()
                if bname not in existing_public_blobs
            ]

            release_ver = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + f"_gh{job_id[:6]}"
            queued_gc = 0
            deleted_gc = 0
            if not dry_run:
                _write_job_status(storage, job_id, {"status": "running", "phase": "Publishing update"})
                if json_blob_uploads:
                    storage.upload_many_bytes(storage.public_bucket, json_blob_uploads)

                private_shards = build_private_release_shards(release_files)
                priv_rel_uploads = [
                    (f"releases/{release_ver}/{rel_k}", raw) for rel_k, raw in private_shards.items()
                ]
                storage.upload_many_bytes(storage.private_bucket, priv_rel_uploads)

                latest_pointer = {
                    "version": release_ver,
                    "masterVersion": snap.master_data.get("master_version", ""),
                    "publishedAt": _now_iso(),
                    "stats": ui_payload.get("stats", {}),
                    "shards": SHARD_COUNTS,
                }
                storage.put_json(
                    storage.private_bucket,
                    "state/latest_release.json",
                    latest_pointer,
                    cache_control="no-cache, max-age=0, must-revalidate",
                )

                state.scene_frames = snap.master_data.get("scene_frames", merged_frames)
                state.direct_files = ui_payload.get("directCache", state.direct_files)
                state.baseline_meta = {
                    "masterVersion": snap.master_data.get("master_version", state.baseline_meta.get("masterVersion", "")),
                    "catalogKeyCount": max(len(snap.resolved_keys), old_key_count),
                    "catalogRawKeyCount": max(len(snap.resolved_keys), int(state.baseline_meta.get("catalogRawKeyCount") or 0)),
                    "lastRelease": release_ver,
                    "updatedAt": _now_iso(),
                }
                queued_gc, deleted_gc = update_gc_and_sweep(storage, state, referenced_blobs)
                sweep_expired_abuse_profiles(storage, max_age_days=14)
                save_cloud_state(storage, state)

                state_updates_on_exit = {
                    "repoUrl": clean_url,
                    "branch": clean_branch,
                    "scenesDir": clean_dir,
                    "parserVersion": SCENES_PARSER_VERSION,
                    "lastCheckedCommitSha": actual_sha,
                    "lastSyncedCommitSha": actual_sha,
                    "lastCheckedAt": _now_iso(),
                    "lastSyncedAt": _now_iso(),
                    "sceneCount": len(state.scene_frames),
                    "lastRelease": release_ver,
                }

            result = {
                "status": "completed",
                "phase": "Published",
                "changed": True,
                "added": diff["added"],
                "updated": diff["updated"],
                "unchanged": diff["unchanged"],
                "invalidFiles": invalid_files,
                "totalScenes": len(merged_frames),
                "uploadedJsonBlobs": len(json_blob_uploads),
                "releaseVersion": release_ver,
                "commitSha": actual_sha,
                "gcQueued": queued_gc,
                "gcDeleted": deleted_gc,
            }
            _release_sync_lock(storage, job_id, state_updates_on_exit)
            lock_released = True
            _write_job_status(storage, job_id, result)
            return result
    except Exception as exc:
        try:
            _release_sync_lock(storage, job_id, None)
            lock_released = True
        except Exception:
            pass
        try:
            _write_job_status(storage, job_id, {"status": "error", "error": str(exc)})
        except Exception:
            pass
        raise
    finally:
        if not lock_released:
            try:
                _release_sync_lock(storage, job_id, state_updates_on_exit)
            except Exception:
                pass


def main() -> int:
    ap = argparse.ArgumentParser(description="GGXView Anonymous GitHub Scenes Sync Pipeline")
    ap.add_argument("--job-id", required=True, help="Job ID created by Cloudflare Worker")
    ap.add_argument("--repo-url", default=DEFAULT_REPO_URL, help="Public HTTPS Git repository URL")
    ap.add_argument("--branch", default=DEFAULT_REPO_BRANCH, help="Repository branch to clone")
    ap.add_argument("--scenes-dir", default=DEFAULT_SCENES_DIR, help="Relative directory containing .bin scene files")
    ap.add_argument("--expected-commit", default="", help="Optional commit SHA seen during Worker pre-check")
    ap.add_argument("--dry-run", action="store_true", help="Decode & crosscheck without publishing to R2")
    args = ap.parse_args()

    try:
        res = run_github_scenes_sync(
            args.job_id,
            args.repo_url,
            args.branch,
            args.scenes_dir,
            expected_commit=args.expected_commit,
            dry_run=args.dry_run,
        )
        print(f"[OK] GitHub Scenes Sync job {args.job_id} completed: {json.dumps(res)}", flush=True)
        return 0
    except Exception:
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
