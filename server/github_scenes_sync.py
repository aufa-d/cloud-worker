"""
Anonymous ephemeral GitHub/Git scene repository sync & 2-layer crosscheck pipeline.
Clones only into a temporary directory with scrubbed credentials (never touches any GitHub
account), decodes .bin SceneFrameMaster files, crosschecks canonical JSON frames against
ggx-private/state/scene_frames_archive.json.gz, and publishes to R2 ONLY when scenes are
genuinely added or updated.
"""
from __future__ import annotations

import argparse
import gzip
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

from cloud_state import (
    load_cloud_state,
    load_jp_scene_frames,
    save_cloud_state,
    save_jp_scene_frames,
    sweep_expired_abuse_profiles,
    update_gc_and_sweep,
)
from indexer import GGXIndex
from masterdata_parser import parse_scene_bin_bytes
from release_builder import SHARD_COUNTS, build_compact_release, build_private_release_shards, build_scene_detail
from s3_client import S3Storage

SYNC_STATE_KEY = "state/github_scenes_sync.json"
SCENES_PARSER_VERSION = 11
DEFAULT_REPO_URL = "https://github.com/takoyune/GardenSandbox-Scenes"
DEFAULT_REPO_BRANCH = "main"
DEFAULT_SCENES_DIR = "scenes"
DEFAULT_JP_SCENES_DIR = "scenes-jp"
DEFAULT_TRANSLATED_MANIFEST = "TRANSLATED_SCENES.md"
JP_LOCALE_CODE = "jp"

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


_TRANSLATED_ROW_RE = re.compile(r"^\|\s*`?(\d{5,12})`?\s*\|")
_UNITY_RICH_TAG_RE = re.compile(r"</?(?:color|material|size)[^>]*>", re.I)


def parse_translated_scenes_manifest(manifest_path: Path) -> Set[str]:
    """
    Parse TRANSLATED_SCENES.md (markdown table of fan-translated JP->EN scenes inside `scenes/`)
    and return the set of scene IDs that MUST be excluded from official EN import.
    """
    if not manifest_path.is_file():
        return set()
    try:
        text = manifest_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return set()
    excluded: Set[str] = set()
    for line in text.splitlines():
        m = _TRANSLATED_ROW_RE.match(line.strip())
        if m:
            excluded.add(m.group(1).strip())
    return excluded


def _clean_raw_jp_text(text: Any) -> str:
    if not isinstance(text, str) or not text:
        return ""
    s = text.replace("%usernameusernameuserna%", "指揮官").replace("%username%", "指揮官")
    s = _UNITY_RICH_TAG_RE.sub("", s)
    s = re.sub(r"^(?:[ \t\u3000]*\r?\n)+", "", s)
    s = re.sub(r"(?:\r?\n[ \t\u3000]*)+$", "", s)
    return s


def build_raw_jp_scene_payload(sid: str, raw_frames: List[dict]) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Convert raw decoded JP SceneFrameMaster frames into:
      1. `raw_doc`: structured raw JP scene JSON for `locales/jp/releases/<ver>/idx/raw_scenes.json`
         (used by GGXLocale pull to extract raw JP lines directly without mixing with EN).
      2. `overlay_doc`: compact locale overlay JSON for `locales/jp/releases/<ver>/idx/scenes.json`
         (compatible with `/api/locale/jp/scene/:id`).
    """
    frames_list: List[Dict[str, Any]] = []
    frames_ov: Dict[str, Dict[str, Any]] = {}
    discovered_spines: List[str] = []
    discovered_bgs: List[str] = []

    for idx, fr in enumerate(raw_frames or []):
        if not isinstance(fr, dict):
            continue
        order = fr.get("order")
        if order is None:
            order = idx + 1
        cfg = fr.get("config") or {}
        phrase = cfg.get("Phrase") or {}
        bg = cfg.get("Background") or {}

        text = _clean_raw_jp_text(phrase.get("Text"))
        speaker = _clean_raw_jp_text(phrase.get("SpeakerName")).strip()
        team = _clean_raw_jp_text(phrase.get("TeamName")).strip()
        vids = [str(v).strip() for v in (phrase.get("VoiceAssetIds") or []) if str(v or "").strip()]

        bg_asset = str(bg.get("AssetId") or "").strip()
        if bg_asset:
            if int(bg.get("Type") or 0) == 2 and f"SBSX/{bg_asset}" not in discovered_spines:
                discovered_spines.append(f"SBSX/{bg_asset}")
            elif f"TCBX/{bg_asset}" not in discovered_bgs and bg_asset.startswith("TCBX/"):
                discovered_bgs.append(bg_asset)

        row: Dict[str, Any] = {
            "order": order,
            "branchId": int(fr.get("branchId") or 0),
            "branchSelectionId": int(fr.get("branchSelectionId") or 0),
            "speaker": speaker,
            "team": team,
            "text": text,
        }
        if vids:
            row["voiceAssetIds"] = vids
        frames_list.append(row)

        ov_rec: Dict[str, Any] = {}
        if text:
            ov_rec["text"] = text
        if speaker:
            ov_rec["speaker"] = speaker
        if team:
            ov_rec["team"] = team
        if ov_rec:
            frames_ov[str(order)] = ov_rec

    raw_doc: Dict[str, Any] = {
        "v": 1,
        "id": str(sid),
        "lang": JP_LOCALE_CODE,
        "source": "raw_jp_bin",
        "frameCount": len(frames_list),
        "frames": frames_list,
    }
    if discovered_spines:
        raw_doc["discoveredSpines"] = discovered_spines
    if discovered_bgs:
        raw_doc["discoveredBgs"] = discovered_bgs

    overlay_doc: Dict[str, Any] = {
        "v": 1,
        "id": str(sid),
        "frames": frames_ov,
    }
    return raw_doc, overlay_doc


def publish_jp_locale_to_r2(
    storage: Any,
    jp_frames: Dict[str, List[dict]],
    *,
    source_release: str,
    repo_url: str,
    commit_sha: str,
    jp_scenes_dir: str,
    ui_payload: Optional[Dict[str, Any]] = None,
    master_data: Optional[Dict[str, Any]] = None,
    resolved_keys: Optional[Dict[str, Any]] = None,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """
    Publish isolated raw JP scenes under R2 `locales/jp/` (strictly isolated from EN releases
    and immune to EN Auto-GC), with deterministic SHA-256 & MD5 blob deduplication.
    Emits:
      - `idx/raw_scenes.json`: compact raw JP text frames for GGXLocale pull
      - `idx/scenes.json`: locale text overlay for `/api/locale/jp/scene/:id`
      - `idx/playable_scenes.json`: full baked playable JP scene detail (Spines, BGs, voices, VFX)
        for Worker `/api/media/scene/:id` fallback on JP-only scenes!
    """
    priv_prefix = f"locales/{JP_LOCALE_CODE}/"
    pub_blob_prefix = f"locales/{JP_LOCALE_CODE}/blobs/"

    idx_scenes: Dict[str, str] = {}
    idx_raw_scenes: Dict[str, str] = {}
    idx_playable_scenes: Dict[str, str] = {}
    blobs_to_write: Dict[str, bytes] = {}
    hash_entries: Dict[str, Dict[str, str]] = {}

    can_bake_playable = isinstance(ui_payload, dict) and isinstance(master_data, dict) and isinstance(resolved_keys, dict)

    for sid in sorted(jp_frames.keys()):
        frames = jp_frames.get(sid) or []
        if not frames:
            continue
        raw_doc, ov_doc = build_raw_jp_scene_payload(sid, frames)
        raw_bytes = json.dumps(raw_doc, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        raw_bname = f"raw_{hashlib.md5(raw_bytes).hexdigest()}.json"
        idx_raw_scenes[sid] = raw_bname
        blobs_to_write[raw_bname] = raw_bytes

        ov_bytes = json.dumps(ov_doc, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ov_bname = f"{hashlib.md5(ov_bytes).hexdigest()}.json"
        idx_scenes[sid] = ov_bname
        blobs_to_write[ov_bname] = ov_bytes

        if can_bake_playable:
            try:
                play_doc = build_scene_detail(
                    sid,
                    ui_payload,
                    master_data,
                    resolved_keys,
                    raw_frames_override=frames,
                    source_locale=JP_LOCALE_CODE,
                )
            except Exception:
                play_doc = raw_doc
        else:
            play_doc = raw_doc
        play_bytes = json.dumps(play_doc, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        play_bname = f"play_{hashlib.md5(play_bytes).hexdigest()}.json"
        idx_playable_scenes[sid] = play_bname
        blobs_to_write[play_bname] = play_bytes

        hash_entries[sid] = {"raw": raw_bname, "overlay": ov_bname, "playable": play_bname}

    content_sha = hashlib.sha256(
        json.dumps(hash_entries, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).hexdigest()

    remote_latest = storage.get_json(storage.private_bucket, f"{priv_prefix}latest.json") or {}
    remote_sha = str(remote_latest.get("contentSha256") or "")
    if remote_sha and remote_sha == content_sha:
        return {
            "changed": False,
            "translationVersion": str(remote_latest.get("translationVersion") or ""),
            "contentSha256": content_sha,
            "sceneCount": len(idx_raw_scenes),
            "uploadedBlobs": 0,
        }

    tver = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + f"_{JP_LOCALE_CODE}_{content_sha[:8]}"
    existing_jp_blobs = {
        k[len(pub_blob_prefix) :]
        for k in storage.list_keys(storage.public_bucket, prefix=pub_blob_prefix)
        if k.startswith(pub_blob_prefix)
    }
    blob_uploads = [
        (f"{pub_blob_prefix}{bname}", raw)
        for bname, raw in blobs_to_write.items()
        if bname not in existing_jp_blobs
    ]

    index_overlay = {
        "version": 1,
        "lang": JP_LOCALE_CODE,
        "kind": "raw_jp_scenes",
        "domains": {},
        "speakerMap": {},
    }
    index_overlay_gz = gzip.compress(
        json.dumps(index_overlay, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8"),
        compresslevel=6,
    )
    latest_payload = {
        "lang": JP_LOCALE_CODE,
        "kind": "raw_jp_scenes",
        "translationVersion": tver,
        "sourceRelease": source_release,
        "repoUrl": repo_url,
        "repoCommitSha": commit_sha,
        "jpScenesDir": jp_scenes_dir,
        "contentSha256": content_sha,
        "publishedAt": _now_iso(),
        "coverage": {
            "scenesPacked": len(idx_scenes),
            "rawJpScenes": len(idx_raw_scenes),
            "playableJpScenes": len(idx_playable_scenes),
            "talksPacked": 0,
            "totalBlobs": len(blobs_to_write),
            "catalogEntries": 0,
            "skippedIncompleteCatalogFiles": 0,
        },
    }

    if not dry_run:
        if blob_uploads:
            storage.upload_many_bytes(storage.public_bucket, blob_uploads)
        rel_prefix = f"{priv_prefix}releases/{tver}/"
        storage.put_bytes(
            storage.private_bucket,
            f"{rel_prefix}index_overlay.json.gz",
            index_overlay_gz,
            content_type="application/gzip",
            cache_control="public, max-age=31536000, immutable",
        )
        storage.put_json(
            storage.private_bucket,
            f"{rel_prefix}idx/scenes.json",
            idx_scenes,
            cache_control="public, max-age=31536000, immutable",
        )
        storage.put_json(
            storage.private_bucket,
            f"{rel_prefix}idx/raw_scenes.json",
            idx_raw_scenes,
            cache_control="public, max-age=31536000, immutable",
        )
        storage.put_json(
            storage.private_bucket,
            f"{rel_prefix}idx/playable_scenes.json",
            idx_playable_scenes,
            cache_control="public, max-age=31536000, immutable",
        )
        storage.put_json(
            storage.private_bucket,
            f"{rel_prefix}idx/talks.json",
            {},
            cache_control="public, max-age=31536000, immutable",
        )
        storage.put_json(
            storage.private_bucket,
            f"{priv_prefix}latest.json",
            latest_payload,
            cache_control="no-cache, max-age=0, must-revalidate",
        )

    return {
        "changed": True,
        "translationVersion": tver,
        "contentSha256": content_sha,
        "sceneCount": len(idx_raw_scenes),
        "uploadedBlobs": len(blob_uploads),
    }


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
    jp_scenes_dir: str = DEFAULT_JP_SCENES_DIR,
    translated_manifest: str = DEFAULT_TRANSLATED_MANIFEST,
    expected_commit: str = "",
    dry_run: bool = False,
    s3: Optional[Any] = None,
) -> Dict[str, Any]:
    clean_url = validate_public_git_url(repo_url)
    clean_branch = validate_branch_name(branch)
    clean_dir = validate_scenes_dir(scenes_dir)
    clean_jp_dir = validate_scenes_dir(jp_scenes_dir) if str(jp_scenes_dir or "").strip() else ""
    clean_manifest = validate_scenes_dir(translated_manifest) if str(translated_manifest or "").strip() else ""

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

            # 1. Read TRANSLATED_SCENES.md exclusion list so fan-translated JP->EN files are NEVER imported into EN
            fan_translated_ids: Set[str] = set()
            if clean_manifest and clean_manifest != ".":
                fan_translated_ids = parse_translated_scenes_manifest(clone_dir / clean_manifest)

            bin_files = sorted(p for p in target_dir.rglob("*.bin") if p.is_file())
            if not bin_files:
                raise ValueError(f"No .bin scene files found under '{clean_dir}' in repository.")

            incoming_scenes: Dict[str, List[dict]] = {}
            fan_translated_hashes: Dict[str, str] = {}
            skipped_fan_translated = 0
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
                if sid in fan_translated_ids:
                    skipped_fan_translated += 1
                    fan_translated_hashes[sid] = canonical_frames_hash(frames)
                    continue
                # Prefer longer frame list if duplicate scene ID exists in repo
                prev = incoming_scenes.get(sid)
                if not prev or len(frames) >= len(prev):
                    incoming_scenes[sid] = frames

            if not incoming_scenes and skipped_fan_translated == 0:
                raise ValueError(f"Repository contained {len(bin_files)} .bin files, but 0 valid SceneFrameMaster payloads.")

            state = load_cloud_state(storage)

            # Remove any previously-imported fan-translated copy ONLY when its canonical hash matches the fan-translated .bin
            cleaned_existing_en: Dict[str, List[dict]] = dict(state.scene_frames or {})
            removed_fan_translated = 0
            for f_sid, f_hash in fan_translated_hashes.items():
                old_fr = cleaned_existing_en.get(f_sid)
                if old_fr and canonical_frames_hash(old_fr) == f_hash:
                    cleaned_existing_en.pop(f_sid, None)
                    removed_fan_translated += 1

            merged_frames, diff = merge_scene_frames_with_crosscheck(cleaned_existing_en, incoming_scenes)
            print(
                f"[github-sync] EN decoded={len(incoming_scenes)} invalid={invalid_files} "
                f"skipped_fan_translated={skipped_fan_translated} removed_fan_translated={removed_fan_translated} "
                f"added={diff['added']} updated={diff['updated']} unchanged={diff['unchanged']} "
                f"skipped_shorter={diff['skipped_shorter']} local_only={diff['preserved_local_only']}",
                flush=True,
            )

            # 2. Decode raw JP scenes from `scenes-jp/` into isolated JP archive & `locales/jp/` (NEVER mixed with EN!)
            incoming_jp_scenes: Dict[str, List[dict]] = {}
            jp_invalid_files = 0
            jp_target_dir = (clone_dir / clean_jp_dir) if (clean_jp_dir and clean_jp_dir != ".") else None
            if jp_target_dir is not None and jp_target_dir.is_dir():
                for jbf in sorted(p for p in jp_target_dir.rglob("*.bin") if p.is_file()):
                    jstem = jbf.stem.strip()
                    j_fallback = jstem if jstem.isdigit() else ""
                    try:
                        jraw = jbf.read_bytes()
                    except OSError:
                        jp_invalid_files += 1
                        continue
                    jparsed = parse_scene_bin_bytes(jraw, fallback_scene_id=j_fallback)
                    if not jparsed:
                        jp_invalid_files += 1
                        continue
                    jsid, jframes = jparsed
                    prev_j = incoming_jp_scenes.get(jsid)
                    if not prev_j or len(jframes) >= len(prev_j):
                        incoming_jp_scenes[jsid] = jframes

            existing_jp_frames = load_jp_scene_frames(storage)
            merged_jp_frames, jp_diff = merge_scene_frames_with_crosscheck(existing_jp_frames, incoming_jp_scenes)
            existing_jp_locale = storage.get_json(storage.private_bucket, f"locales/{JP_LOCALE_CODE}/latest.json")
            jp_archive_changed = (jp_diff["added"] > 0) or (jp_diff["updated"] > 0)
            jp_locale_missing = bool(merged_jp_frames) and not isinstance(existing_jp_locale, dict)
            jp_has_changes = jp_archive_changed or jp_locale_missing
            if incoming_jp_scenes or existing_jp_frames:
                print(
                    f"[github-sync] JP raw decoded={len(incoming_jp_scenes)} invalid={jp_invalid_files} "
                    f"added={jp_diff['added']} updated={jp_diff['updated']} unchanged={jp_diff['unchanged']} "
                    f"total_jp={len(merged_jp_frames)}",
                    flush=True,
                )

            now_iso = _now_iso()
            prev_sync_state = _load_sync_state(storage)
            parser_upgraded = bool(prev_sync_state.get("lastSyncedCommitSha")) and (
                int(prev_sync_state.get("parserVersion") or 1) < SCENES_PARSER_VERSION
            )
            jp_has_changes = jp_archive_changed or jp_locale_missing or (parser_upgraded and bool(merged_jp_frames))
            en_has_changes = (
                (diff["added"] > 0)
                or (diff["updated"] > 0)
                or (removed_fan_translated > 0)
                or parser_upgraded
            )
            has_any_changes = en_has_changes or jp_has_changes

            # Layer 2 zero-change short-circuit: do NOT touch R2 release/blobs when neither EN nor JP changed
            if not has_any_changes:
                state_updates_on_exit = {
                    "repoUrl": clean_url,
                    "branch": clean_branch,
                    "scenesDir": clean_dir,
                    "jpScenesDir": clean_jp_dir,
                    "parserVersion": SCENES_PARSER_VERSION,
                    "lastCheckedCommitSha": actual_sha,
                    "lastCheckedAt": now_iso,
                    "sceneCount": len(merged_frames),
                    "jpSceneCount": len(merged_jp_frames),
                    "skippedFanTranslated": skipped_fan_translated,
                }
                result = {
                    "status": "completed",
                    "phase": "Up to date",
                    "changed": False,
                    "added": 0,
                    "updated": 0,
                    "unchanged": diff["unchanged"],
                    "skippedFanTranslated": skipped_fan_translated,
                    "removedFanTranslated": 0,
                    "jpAdded": 0,
                    "jpUpdated": 0,
                    "jpTotalScenes": len(merged_jp_frames),
                    "invalidFiles": invalid_files,
                    "totalScenes": len(merged_frames),
                    "commitSha": actual_sha,
                }
                _release_sync_lock(storage, job_id, state_updates_on_exit)
                lock_released = True
                _write_job_status(storage, job_id, result)
                return result

            release_ver = str(state.baseline_meta.get("lastRelease") or "")
            json_blob_uploads: List[Tuple[str, bytes]] = []
            queued_gc = 0
            deleted_gc = 0
            rebuilt_ui_payload: Optional[Dict[str, Any]] = None
            rebuilt_master_data: Optional[Dict[str, Any]] = None
            rebuilt_resolved_keys: Optional[Dict[str, Any]] = None

            # 3A. Rebuild archive index when EN changed OR when JP changed and baselines exist (so ui_index discovers
            #     new JP-only Memory Cards, NPC cast like Claudia Vagner, and playable JP scene metadata!).
            has_baselines = bool(
                storage.get_bytes(storage.private_bucket, "state/baseline_catalog.bin")
                and storage.get_bytes(storage.private_bucket, "state/baseline_masterdata.cache")
            )
            need_index_rebuild = en_has_changes or (jp_has_changes and has_baselines)
            if need_index_rebuild:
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

                extra_base_cats = sorted(
                    k
                    for k in storage.list_keys(storage.private_bucket, prefix="state/baseline_catalogs/")
                    if k.lower().endswith(".bin")
                )
                for cat_key in extra_base_cats:
                    raw_c = storage.get_bytes(storage.private_bucket, cat_key)
                    if raw_c:
                        cp = local_dir / "com.unity.addressables" / "_baseline" / Path(cat_key).name
                        cp.parent.mkdir(parents=True, exist_ok=True)
                        cp.write_bytes(raw_c)

                for base_rel in ("baseline_catalog.bin", "baseline_masterdata.cache"):
                    if base_rel == "baseline_catalog.bin" and extra_base_cats:
                        continue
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

                img_reg_map = state.cloud_registry.get("images") or {}

                def _load_r2_img_bytes(asset_key: str) -> Optional[bytes]:
                    bname = img_reg_map.get(asset_key)
                    return storage.get_bytes(storage.public_bucket, f"blobs/{bname}") if bname else None

                ui_payload = idx.rebuild(
                    save_persistent=False,
                    virtual_unity_bundles=state.virtual_bundles,
                    existing_scene_frames=merged_frames,
                    jp_scene_frames=merged_jp_frames,
                    tcnp_palette_cache=state.tcnp_palettes,
                    existing_direct_files=state.direct_files,
                    existing_cloud_keys=existing_cloud_keys,
                    blob_bytes_loader=_load_r2_img_bytes,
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

                rebuilt_ui_payload = ui_payload
                rebuilt_master_data = snap.master_data
                rebuilt_resolved_keys = merged_resolved_keys

                if en_has_changes or jp_has_changes:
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

            # 3B. Publish isolated raw + playable JP archive under `locales/jp/` whenever JP changed OR parser/assets rebuilt
            jp_pub: Dict[str, Any] = {
                "changed": False,
                "translationVersion": str((existing_jp_locale or {}).get("translationVersion") or ""),
                "sceneCount": len(merged_jp_frames),
                "uploadedBlobs": 0,
            }
            if merged_jp_frames and (jp_has_changes or parser_upgraded or en_has_changes):
                _write_job_status(
                    storage,
                    job_id,
                    {"status": "running", "phase": "Publishing raw JP scenes", "commitSha": actual_sha},
                )
                if not dry_run and jp_archive_changed:
                    save_jp_scene_frames(storage, merged_jp_frames)
                jp_pub = publish_jp_locale_to_r2(
                    storage,
                    merged_jp_frames,
                    source_release=release_ver,
                    repo_url=clean_url,
                    commit_sha=actual_sha,
                    jp_scenes_dir=clean_jp_dir,
                    ui_payload=rebuilt_ui_payload,
                    master_data=rebuilt_master_data,
                    resolved_keys=rebuilt_resolved_keys,
                    dry_run=dry_run,
                )

            if not dry_run:
                state_updates_on_exit = {
                    "repoUrl": clean_url,
                    "branch": clean_branch,
                    "scenesDir": clean_dir,
                    "jpScenesDir": clean_jp_dir,
                    "parserVersion": SCENES_PARSER_VERSION,
                    "lastCheckedCommitSha": actual_sha,
                    "lastSyncedCommitSha": actual_sha,
                    "lastCheckedAt": _now_iso(),
                    "lastSyncedAt": _now_iso(),
                    "sceneCount": len(state.scene_frames if en_has_changes else merged_frames),
                    "jpSceneCount": len(merged_jp_frames),
                    "skippedFanTranslated": skipped_fan_translated,
                    "lastRelease": release_ver,
                    "jpLocaleVersion": jp_pub.get("translationVersion", ""),
                }

            result = {
                "status": "completed",
                "phase": "Published",
                "changed": True,
                "enChanged": en_has_changes,
                "jpChanged": bool(jp_pub.get("changed") or jp_archive_changed),
                "added": diff["added"],
                "updated": diff["updated"],
                "unchanged": diff["unchanged"],
                "skippedFanTranslated": skipped_fan_translated,
                "removedFanTranslated": removed_fan_translated,
                "jpAdded": jp_diff["added"],
                "jpUpdated": jp_diff["updated"],
                "jpUnchanged": jp_diff["unchanged"],
                "jpTotalScenes": len(merged_jp_frames),
                "jpLocaleVersion": jp_pub.get("translationVersion", ""),
                "jpUploadedBlobs": jp_pub.get("uploadedBlobs", 0),
                "invalidFiles": invalid_files,
                "jpInvalidFiles": jp_invalid_files,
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
    ap.add_argument("--scenes-dir", default=DEFAULT_SCENES_DIR, help="Relative directory containing official EN .bin scene files")
    ap.add_argument("--jp-scenes-dir", default=DEFAULT_JP_SCENES_DIR, help="Relative directory containing raw JP .bin scene files (empty to disable)")
    ap.add_argument("--translated-manifest", default=DEFAULT_TRANSLATED_MANIFEST, help="Markdown manifest of fan-translated scene IDs to exclude from EN")
    ap.add_argument("--expected-commit", default="", help="Optional commit SHA seen during Worker pre-check")
    ap.add_argument("--dry-run", action="store_true", help="Decode & crosscheck without publishing to R2")
    args = ap.parse_args()

    try:
        res = run_github_scenes_sync(
            args.job_id,
            args.repo_url,
            args.branch,
            args.scenes_dir,
            jp_scenes_dir=args.jp_scenes_dir,
            translated_manifest=args.translated_manifest,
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
