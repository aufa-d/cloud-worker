"""
Unified index & categorization facade for GGXView.
Combines Addressables catalogs, unity_data/__data presence, Best.HTTP.v3 MasterData,
SceneFrameMaster, and DirectCache through modular pipeline stages in server/indexing/.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Set, Tuple

from catalog_parser import AssetLocation, load_all_catalogs
from indexing.bgm_and_collectibles import build_bgm_direct_and_collectibles
from indexing.constants import (
    GALLERY_PREFIXES,
    RE_ADV_CHAR_STEM,
    RE_CG_CHAR_STEM,
    RE_DIGIT_CHAR_STEM,
    RE_ENEMY_STEM,
    RE_MEMORY_STEM,
    RE_MINIGAME_NPC,
    RE_NPC_STEM,
    SPINE_ROLES,
    SQUAD_THEMES,
    IndexSnapshot,
    _basic_cover_priority_key,
    _cover_priority_key,
    _empty_asset_registry,
    _extract_char_digits,
    _infer_base_id,
    _is_redundant_locale,
    _natural_sort_key,
    _unescape_newlines,
)
from indexing.context import init_build_context
from indexing.duos import merge_and_split_duo_hubs
from indexing.episodes import build_episode_catalog
from indexing.gallery import build_illustrations_and_finalize_hubs
from indexing.lobby import build_lobby_and_assemble_payload
from indexing.memory_cards import build_memory_cards
from indexing.persistence import (
    build_empty_payload,
    load_persistent_files,
    resolve_persistent_audio as _resolve_persistent_audio,
    resolve_persistent_direct as _resolve_persistent_direct,
    resolve_persistent_image as _resolve_persistent_image,
    resolve_persistent_spine as _resolve_persistent_spine,
    save_persistent_metadata_files,
)
from indexing.scene_discovery import discover_scene_casts_and_stills
from indexing.scenes import build_home_scenarios, build_scenes
from indexing.spines import attach_spine_matched_audio, build_spines_and_voice_banks
from indexing.talks import build_voice_subtitles_and_talks
from indexing.teams_and_hubs import build_teams_and_hubs
from indexing.themes import _sample_png_palette
from masterdata_parser import parse_master_and_scenes

logger = logging.getLogger(__name__)


class GGXIndex:
    SCHEMA_VERSION = 35

    def __init__(self, root_dir: Path) -> None:
        self.root_dir = root_dir
        self.data_dir = root_dir / "data"
        self.meta_dir = self.data_dir / "meta"
        self.streaming_aa_dir = root_dir / "engine_assets" / "StreamingAssets" / "aa"

        self.unity_data_dir = root_dir / "unity_data"
        self.local_data_dir = root_dir / "local_data"
        self._sync_source_subdirs()

        self._publish_lock = threading.RLock()
        self._publish_listeners: List[Callable[[IndexSnapshot], None]] = []
        self._snapshot = IndexSnapshot(
            generation=0,
            ui_payload=self._empty_payload(),
            master_data={},
            resolved_keys={},
            asset_registry=_empty_asset_registry(),
            has_imported_data=False,
        )

    @property
    def snapshot(self) -> IndexSnapshot:
        return self._snapshot

    @property
    def ui_payload(self) -> Dict[str, Any]:
        return self._snapshot.ui_payload

    @property
    def master_data(self) -> Dict[str, Any]:
        return self._snapshot.master_data

    @property
    def resolved_keys(self) -> Dict[str, str]:
        return self._snapshot.resolved_keys

    @property
    def asset_registry(self) -> Dict[str, Dict[str, Any]]:
        return self._snapshot.asset_registry

    @property
    def has_imported_data(self) -> bool:
        return self._snapshot.has_imported_data

    def add_publish_listener(self, listener: Callable[[IndexSnapshot], None]) -> None:
        with self._publish_lock:
            if listener not in self._publish_listeners:
                self._publish_listeners.append(listener)

    def publish(
        self,
        *,
        ui_payload: Dict[str, Any],
        master_data: Dict[str, Any],
        resolved_keys: Dict[str, str],
        asset_registry: Dict[str, Dict[str, Any]],
        has_imported_data: bool,
    ) -> IndexSnapshot:
        """Atomically publish a fully built snapshot and notify listeners."""
        with self._publish_lock:
            snapshot = IndexSnapshot(
                generation=self._snapshot.generation + 1,
                ui_payload=ui_payload,
                master_data=master_data,
                resolved_keys=resolved_keys,
                asset_registry=asset_registry,
                has_imported_data=has_imported_data,
            )
            self._snapshot = snapshot
            listeners = list(self._publish_listeners)
        for listener in listeners:
            try:
                listener(snapshot)
            except Exception:
                pass
        return snapshot

    def update_ui_payload(
        self, updater: Callable[[Dict[str, Any]], Dict[str, Any]]
    ) -> IndexSnapshot:
        """Atomically derive and publish a new UI payload from the current generation."""
        with self._publish_lock:
            current = self._snapshot
            new_payload = updater(current.ui_payload)
            if new_payload is current.ui_payload:
                return current
            snapshot = IndexSnapshot(
                generation=current.generation + 1,
                ui_payload=new_payload,
                master_data=current.master_data,
                resolved_keys=current.resolved_keys,
                asset_registry=current.asset_registry,
                has_imported_data=current.has_imported_data,
            )
            self._snapshot = snapshot
            listeners = list(self._publish_listeners)
        for listener in listeners:
            try:
                listener(snapshot)
            except Exception:
                pass
        return snapshot

    def publish_ui_payload(self, ui_payload: Dict[str, Any]) -> IndexSnapshot:
        """Publish a new generation with a replaced UI payload, reusing other state."""
        return self.update_ui_payload(lambda _current: ui_payload)

    def commit_snapshot(
        self,
        *,
        ui_payload: Dict[str, Any],
        master_data: Dict[str, Any],
        resolved_keys: Dict[str, str],
        asset_registry: Dict[str, Dict[str, Any]],
        save_persistent: bool = True,
    ) -> IndexSnapshot:
        """Persist candidate metadata first, then publish it as one new generation."""
        if save_persistent:
            self.save_persistent_metadata(
                ui_payload=ui_payload,
                master_data=master_data,
                asset_registry=asset_registry,
            )
        return self.publish(
            ui_payload=ui_payload,
            master_data=master_data,
            resolved_keys=resolved_keys,
            asset_registry=asset_registry,
            has_imported_data=True,
        )

    def new_builder(self, unity_data_dir: Path, local_data_dir: Path) -> "GGXIndex":
        """Create an isolated index builder so a running import never mutates live state."""
        builder = GGXIndex(self.root_dir)
        builder.set_source_dirs(unity_data_dir, local_data_dir)
        return builder

    def _sync_source_subdirs(self) -> None:
        self.addressables_dir = self.local_data_dir / "com.unity.addressables"
        self.http_content_dir = (
            self.local_data_dir / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content"
        )
        self.direct_cache_dir = self.local_data_dir / "DirectCache"

    def set_source_dirs(self, unity_data_dir: Path, local_data_dir: Path) -> None:
        self.unity_data_dir = Path(unity_data_dir)
        self.local_data_dir = Path(local_data_dir)
        self._sync_source_subdirs()

    def _empty_payload(self) -> Dict[str, Any]:
        return build_empty_payload(self.SCHEMA_VERSION, self.data_dir)

    def rebuild(
        self,
        save_persistent: bool = True,
        cancel_check: Optional[Callable[[], bool]] = None,
        *,
        virtual_unity_bundles: Optional[Dict[str, Dict[str, str]]] = None,
        mtime_overrides: Optional[Dict[str, float]] = None,
        existing_scene_frames: Optional[Dict[str, List[dict]]] = None,
        jp_scene_frames: Optional[Dict[str, List[dict]]] = None,
        tcnp_palette_cache: Optional[Dict[str, List[str]]] = None,
        existing_direct_files: Optional[List[dict]] = None,
        existing_cloud_keys: Optional[Set[str]] = None,
        blob_bytes_loader: Optional[Callable[[str], Optional[bytes]]] = None,
    ) -> Dict[str, Any]:
        ctx = init_build_context(
            addressables_dir=self.addressables_dir,
            unity_data_dir=self.unity_data_dir,
            streaming_aa_dir=self.streaming_aa_dir,
            http_content_dir=self.http_content_dir,
            data_dir=self.data_dir,
            direct_cache_dir=self.direct_cache_dir,
            cancel_check=cancel_check,
            virtual_unity_bundles=virtual_unity_bundles,
            mtime_overrides=mtime_overrides,
            existing_scene_frames=existing_scene_frames,
            jp_scene_frames=jp_scene_frames,
            tcnp_palette_cache=tcnp_palette_cache,
            existing_direct_files=existing_direct_files,
            existing_cloud_keys=existing_cloud_keys,
            blob_bytes_loader=blob_bytes_loader,
            load_all_catalogs_fn=load_all_catalogs,
            parse_master_and_scenes_fn=parse_master_and_scenes,
        )
        build_teams_and_hubs(ctx)
        discover_scene_casts_and_stills(ctx)
        build_memory_cards(ctx)
        build_spines_and_voice_banks(ctx)
        build_scenes(ctx)
        attach_spine_matched_audio(ctx)
        build_home_scenarios(ctx)
        build_illustrations_and_finalize_hubs(ctx)
        build_voice_subtitles_and_talks(ctx)
        merge_and_split_duo_hubs(ctx)
        build_episode_catalog(ctx)
        build_bgm_direct_and_collectibles(ctx)
        payload = build_lobby_and_assemble_payload(
            ctx,
            schema_version=self.SCHEMA_VERSION,
            data_dir=self.data_dir,
        )

        # Publish the fully built generation once (no early live-state mutation).
        registry = self.snapshot.asset_registry
        if save_persistent:
            self.save_persistent_metadata(
                ui_payload=payload,
                master_data=ctx.md,
                asset_registry=registry,
            )
        self.publish(
            ui_payload=payload,
            master_data=ctx.md,
            resolved_keys=ctx.resolved_keys,
            asset_registry=registry,
            has_imported_data=True,
        )
        return payload

    def save_persistent_metadata(
        self,
        *,
        ui_payload: Optional[Dict[str, Any]] = None,
        master_data: Optional[Dict[str, Any]] = None,
        asset_registry: Optional[Dict[str, Dict[str, Any]]] = None,
    ) -> None:
        snap = self.snapshot
        save_persistent_metadata_files(
            self.meta_dir,
            ui_payload=snap.ui_payload if ui_payload is None else ui_payload,
            master_data=snap.master_data if master_data is None else master_data,
            asset_registry=snap.asset_registry if asset_registry is None else asset_registry,
        )

    def load_persistent(self) -> Dict[str, Any]:
        """Load strictly from persistent GGXView/data/meta/ without touching unity_data/ or local_data/."""
        loaded = load_persistent_files(self.meta_dir, self.data_dir)
        if loaded is not None:
            payload, md, rkeys, registry = loaded
            self.publish(
                ui_payload=payload,
                master_data=md,
                resolved_keys=rkeys,
                asset_registry=registry,
                has_imported_data=True,
            )
            return payload

        payload = self._empty_payload()
        self.publish(
            ui_payload=payload,
            master_data={},
            resolved_keys={},
            asset_registry=_empty_asset_registry(),
            has_imported_data=False,
        )
        return payload

    def get_bundle_path(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Path]:
        snap = snapshot or self.snapshot
        p = snap.resolved_keys.get(key)
        if not p:
            return None
        path_obj = Path(p)
        return path_obj if path_obj.is_file() else None

    def resolve_persistent_spine(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[dict]:
        return _resolve_persistent_spine(self.data_dir, key, snapshot or self.snapshot)

    def resolve_persistent_image(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Path]:
        return _resolve_persistent_image(self.data_dir, key, snapshot or self.snapshot)

    def resolve_persistent_audio(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Tuple[str, Path, dict]]:
        return _resolve_persistent_audio(self.data_dir, key, snapshot or self.snapshot)

    def resolve_persistent_direct(
        self, rel_path: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Tuple[Path, str]]:
        return _resolve_persistent_direct(self.data_dir, rel_path, snapshot or self.snapshot)
