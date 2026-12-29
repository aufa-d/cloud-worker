"""
Incremental cloud state persistence in ggx-private/state/ for delta runs and safe 24h deferred Auto-GC.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Set, Tuple

from s3_client import S3Storage

STATE_PREFIX = "state/"
JP_SCENE_FRAMES_ARCHIVE_KEY = f"{STATE_PREFIX}scene_frames_archive_jp.json.gz"
GC_GRACE_SECONDS = 24 * 3600  # 24h grace period before deleting orphaned blobs


@dataclass
class CloudState:
    # { bundle_name: { hash128: "virtual://<bundle_name>/<hash128>" } }
    virtual_bundles: Dict[str, Dict[str, str]] = field(default_factory=dict)
    # { "<bundle_name>/<hash128>": "<md5>" } + { "local_data/...": "<md5>" } for browser delta diffing
    source_md5_index: Dict[str, str] = field(default_factory=dict)
    # Cumulative MasterData scene_frames archive across all patches
    scene_frames: Dict[str, List[dict]] = field(default_factory=dict)
    # Cached TCNP nameplate palettes: { "TCNP/<id>": [accent_hex, soft_hex] }
    tcnp_palettes: Dict[str, List[str]] = field(default_factory=dict)
    # Cumulative DirectCache file metadata list for ui_index.directCache
    direct_files: List[dict] = field(default_factory=list)
    # Cumulative compact cloud_registry (images, spine, audio, direct)
    cloud_registry: Dict[str, Dict[str, Any]] = field(
        default_factory=lambda: {"images": {}, "spine": {}, "audio": {}, "direct": {}}
    )
    # Baseline validation metadata (master_version, catalog_key_count, last_release)
    baseline_meta: Dict[str, Any] = field(default_factory=dict)
    # Active blob set & deferred GC queue: { "<md5>.<ext>": orphaned_unix_ts }
    active_blobs: Set[str] = field(default_factory=set)
    gc_queue: Dict[str, float] = field(default_factory=dict)


def load_cloud_state(s3: S3Storage) -> CloudState:
    b = s3.private_bucket
    st = CloudState()
    st.virtual_bundles = s3.get_json(b, f"{STATE_PREFIX}virtual_bundles.json") or {}
    st.source_md5_index = s3.get_json(b, f"{STATE_PREFIX}source_md5_index.json") or {}
    st.scene_frames = s3.get_json(b, f"{STATE_PREFIX}scene_frames_archive.json.gz", gzipped=True) or {}
    st.tcnp_palettes = s3.get_json(b, f"{STATE_PREFIX}tcnp_palettes.json") or {}
    st.direct_files = s3.get_json(b, f"{STATE_PREFIX}direct_files.json") or []
    st.cloud_registry = s3.get_json(b, f"{STATE_PREFIX}cloud_registry.json") or {
        "images": {},
        "spine": {},
        "audio": {},
        "direct": {},
    }
    for k in ("images", "spine", "audio", "direct"):
        st.cloud_registry.setdefault(k, {})
    st.baseline_meta = s3.get_json(b, f"{STATE_PREFIX}baseline_meta.json") or {}
    st.active_blobs = set(s3.get_json(b, f"{STATE_PREFIX}active_blobs.json") or [])
    st.gc_queue = s3.get_json(b, f"{STATE_PREFIX}gc_queue.json") or {}
    return st


def save_cloud_state(s3: S3Storage, st: CloudState) -> None:
    b = s3.private_bucket
    s3.put_json(b, f"{STATE_PREFIX}virtual_bundles.json", st.virtual_bundles, cache_control="no-cache")
    s3.put_json(b, f"{STATE_PREFIX}source_md5_index.json", st.source_md5_index, cache_control="no-cache")
    s3.put_json(
        b,
        f"{STATE_PREFIX}scene_frames_archive.json.gz",
        st.scene_frames,
        gzipped=True,
        cache_control="no-cache",
    )
    s3.put_json(b, f"{STATE_PREFIX}tcnp_palettes.json", st.tcnp_palettes, cache_control="no-cache")
    s3.put_json(b, f"{STATE_PREFIX}direct_files.json", st.direct_files, cache_control="no-cache")
    s3.put_json(b, f"{STATE_PREFIX}cloud_registry.json", st.cloud_registry, cache_control="no-cache")
    s3.put_json(b, f"{STATE_PREFIX}baseline_meta.json", st.baseline_meta, cache_control="no-cache")
    s3.put_json(b, f"{STATE_PREFIX}active_blobs.json", sorted(st.active_blobs), cache_control="no-cache")
    s3.put_json(b, f"{STATE_PREFIX}gc_queue.json", st.gc_queue, cache_control="no-cache")

    # Compact public-safe diff payload read by Worker GET /api/import/state
    diff_payload = {
        "masterVersion": st.baseline_meta.get("masterVersion", ""),
        "lastRelease": st.baseline_meta.get("lastRelease", ""),
        "catalogKeyCount": st.baseline_meta.get("catalogKeyCount", 0),
        "updatedAt": st.baseline_meta.get("updatedAt", ""),
        "knownHashes": st.source_md5_index,
    }
    s3.put_json(b, f"{STATE_PREFIX}diff_state.json", diff_payload, cache_control="no-cache")


def load_jp_scene_frames(s3: S3Storage) -> Dict[str, List[dict]]:
    """Load isolated raw JP scene_frames archive (strictly separated from EN scene_frames_archive.json.gz)."""
    raw = s3.get_json(s3.private_bucket, JP_SCENE_FRAMES_ARCHIVE_KEY, gzipped=True)
    return raw if isinstance(raw, dict) else {}


def save_jp_scene_frames(s3: S3Storage, jp_frames: Dict[str, List[dict]]) -> None:
    """Persist isolated raw JP scene_frames archive in ggx-private/state/scene_frames_archive_jp.json.gz."""
    s3.put_json(
        s3.private_bucket,
        JP_SCENE_FRAMES_ARCHIVE_KEY,
        jp_frames,
        gzipped=True,
        cache_control="no-cache",
    )


def update_gc_and_sweep(
    s3: S3Storage,
    st: CloudState,
    new_active_blobs: Set[str],
    *,
    now_ts: float | None = None,
    grace_seconds: int = GC_GRACE_SECONDS,
) -> Tuple[int, int]:
    """
    Reconcile active_blobs vs gc_queue and delete blobs that have been orphaned > grace_seconds.
    Returns (newly_queued_count, deleted_count).
    """
    now = time.time() if now_ts is None else now_ts

    # Revive any blob referenced again in the new release
    for blob in new_active_blobs:
        st.gc_queue.pop(blob, None)

    # Queue newly orphaned blobs
    newly_orphaned = st.active_blobs - new_active_blobs
    for blob in newly_orphaned:
        st.gc_queue.setdefault(blob, now)

    # Sweep blobs older than grace period; retain any blob whose delete_objects call returned an Error
    expired = [blob for blob, ts in st.gc_queue.items() if (now - float(ts)) >= grace_seconds]
    deleted = 0
    if expired:
        s3_keys = [f"blobs/{b}" for b in expired]
        if hasattr(s3, "delete_keys_detailed"):
            deleted, failed_s3_keys = s3.delete_keys_detailed(s3.public_bucket, s3_keys)
            failed_blobs = {
                fk[len("blobs/") :] if fk.startswith("blobs/") else fk
                for fk in failed_s3_keys
            }
        else:
            deleted = s3.delete_keys(s3.public_bucket, s3_keys)
            failed_blobs = set()
        for blob in expired:
            if blob not in failed_blobs:
                st.gc_queue.pop(blob, None)

    st.active_blobs = set(new_active_blobs)
    return len(newly_orphaned), deleted


def sweep_expired_abuse_profiles(
    s3: S3Storage,
    *,
    max_age_days: int = 14,
    now_ts: float | None = None,
) -> int:
    """
    Prune stale per-IP telemetry profiles under ggx-private/abuse/ip/ older than max_age_days
    while keeping abuse/flagged/ records intact for admin audit.
    """
    now = time.time() if now_ts is None else now_ts
    cutoff_ts = now - max(1, int(max_age_days)) * 86400
    expired_keys: List[str] = []
    try:
        paginator = s3.client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=s3.private_bucket, Prefix="abuse/ip/"):
            for obj in page.get("Contents") or []:
                k = obj.get("Key")
                lm = obj.get("LastModified")
                if k and lm is not None and lm.timestamp() < cutoff_ts:
                    expired_keys.append(k)
        if expired_keys:
            return s3.delete_keys(s3.private_bucket, expired_keys)
    except Exception:
        return 0
    return 0
