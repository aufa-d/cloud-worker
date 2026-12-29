"""Shared BuildContext dataclass and stage-0 catalog / MasterData initialization."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
import re
from typing import Any, Callable, Dict, Iterable, List, Optional, Set, Tuple

from catalog_parser import AssetLocation, load_all_catalogs
from indexing.constants import _extract_char_digits, _infer_base_id, _natural_sort_key
from indexing.themes import extract_asset_palette as _extract_asset_palette
from masterdata_parser import parse_master_and_scenes


@dataclass
class BuildContext:
    """Mutable pipeline state threaded cleanly across all indexing stages."""

    data_dir: Path
    direct_cache_dir: Path
    cancel_check: Optional[Callable[[], bool]] = None
    tcnp_palette_cache: Optional[Dict[str, List[str]]] = None
    existing_direct_files: Optional[List[dict]] = None
    blob_bytes_loader: Optional[Callable[[str], Optional[bytes]]] = None

    cat_stats: Dict[str, Any] = field(default_factory=dict)
    md: Dict[str, Any] = field(default_factory=dict)
    resolved_keys: Dict[str, str] = field(default_factory=dict)
    unique_keys: Dict[str, AssetLocation] = field(default_factory=dict)

    teams: Dict[str, dict] = field(default_factory=dict)
    bases: Dict[str, dict] = field(default_factory=dict)
    memories_by_asset: Dict[str, dict] = field(default_factory=dict)
    memories_by_id: Dict[str, dict] = field(default_factory=dict)
    memory_cards: Dict[str, dict] = field(default_factory=dict)
    memory_cards_by_asset: Dict[str, dict] = field(default_factory=dict)
    memory_cg_map: Dict[str, Any] = field(default_factory=dict)
    stage_banners: Dict[str, dict] = field(default_factory=dict)
    npc_profiles: Dict[str, dict] = field(default_factory=dict)
    alt_forms: Dict[str, dict] = field(default_factory=dict)
    minigame_chars: Dict[str, dict] = field(default_factory=dict)
    episodes: Dict[str, dict] = field(default_factory=dict)
    chapters: Dict[str, dict] = field(default_factory=dict)
    sub_chapters: Dict[str, dict] = field(default_factory=dict)
    events: Dict[str, dict] = field(default_factory=dict)
    jp_frames_map: Dict[str, List[dict]] = field(default_factory=dict)

    chars_by_asset: Dict[str, dict] = field(default_factory=dict)
    chars_by_id: Dict[int, dict] = field(default_factory=dict)
    bgs_by_asset: Dict[str, dict] = field(default_factory=dict)
    locs_by_asset: Dict[str, dict] = field(default_factory=dict)
    adult_by_asset: Dict[str, dict] = field(default_factory=dict)

    scene_audio_map: Dict[str, List[str]] = field(default_factory=dict)
    episode_scene_ids: Dict[int, List[str]] = field(default_factory=dict)
    se_by_digits: Dict[str, List[str]] = field(default_factory=dict)
    voice_groups: List[dict] = field(default_factory=list)
    voice_by_char_asset: Dict[str, Dict[str, List[str]]] = field(default_factory=dict)

    # Populated by teams_and_hubs
    team_theme_map: Dict[str, Dict[str, str]] = field(default_factory=dict)
    auto_team_ids: Set[str] = field(default_factory=set)
    hubs_map: Dict[str, dict] = field(default_factory=dict)
    char_ep_by_cid: Dict[int, dict] = field(default_factory=dict)
    mc_ep_by_ref: Dict[str, dict] = field(default_factory=dict)
    adult_ep_by_asset: Dict[str, dict] = field(default_factory=dict)
    acg_by_ep: Dict[int, List[str]] = field(default_factory=dict)
    unique_name_to_bid: Dict[str, str] = field(default_factory=dict)
    unique_jp_name_to_bid: Dict[str, str] = field(default_factory=dict)
    npc_name_by_asset: Dict[str, str] = field(default_factory=dict)
    npc_asset_to_bid: Dict[str, str] = field(default_factory=dict)
    discovered_unreleased_char_names: Dict[str, str] = field(default_factory=dict)

    # Populated by scene_discovery
    mem_ep_by_asset: Dict[str, dict] = field(default_factory=dict)
    mem_ep_by_eid: Dict[int, dict] = field(default_factory=dict)
    ep_by_scene_id: Dict[str, dict] = field(default_factory=dict)
    ep_by_thumb_mem: Dict[str, dict] = field(default_factory=dict)
    bg_still_meta_by_aid: Dict[str, dict] = field(default_factory=dict)
    unique_mcs: Dict[str, dict] = field(default_factory=dict)

    # Populated by memory_cards
    all_memory_cards: List[dict] = field(default_factory=list)
    mc_payload_by_asset: Dict[str, dict] = field(default_factory=dict)
    mc_group_by_asset: Dict[str, Tuple[str, str]] = field(default_factory=dict)
    hcg_spine_to_mc: Dict[str, Tuple[List[str], dict]] = field(default_factory=dict)
    mc_resolved_bids_by_id: Dict[str, List[str]] = field(default_factory=dict)
    mc_resolved_bids_by_asset: Dict[str, List[str]] = field(default_factory=dict)
    mc_npc_names_by_id: Dict[str, List[str]] = field(default_factory=dict)
    mc_npc_names_by_asset: Dict[str, List[str]] = field(default_factory=dict)

    # Populated by spines, scenes, gallery, talks, duos, episodes, bgm, lobby
    spines: List[dict] = field(default_factory=list)
    spine_by_char: Dict[str, List[str]] = field(default_factory=dict)
    scenes_list: List[dict] = field(default_factory=list)
    home_scenarios_list: List[dict] = field(default_factory=list)
    illustrations: List[dict] = field(default_factory=list)
    npc_assets: List[dict] = field(default_factory=list)
    enemy_assets: List[dict] = field(default_factory=list)
    character_hubs: List[dict] = field(default_factory=list)
    char_rank_map: Dict[str, Tuple[int, int]] = field(default_factory=dict)
    voice_subtitles: Dict[str, dict] = field(default_factory=dict)
    talks_summary: List[dict] = field(default_factory=list)
    sub_chapters_list: List[dict] = field(default_factory=list)
    events_list: List[dict] = field(default_factory=list)
    episode_catalog: Dict[str, Any] = field(default_factory=dict)
    bgm_list: List[dict] = field(default_factory=list)
    direct_files: List[dict] = field(default_factory=list)
    npcs_list: List[dict] = field(default_factory=list)
    collectibles: List[dict] = field(default_factory=list)

    def check_cancel(self) -> None:
        if self.cancel_check is not None and self.cancel_check():
            raise InterruptedError("Rebuild cancelled")

    def frames_for_discovery(self, sid_val: str) -> List[dict]:
        """Read-only EN-first frame lookup with JP fallback for cast/asset discovery (never contaminates EN archive)."""
        if not sid_val:
            return []
        return self.md.get("scene_frames", {}).get(sid_val) or self.jp_frames_map.get(sid_val) or []

    def all_discovery_scene_items(self) -> Iterable[Tuple[str, List[dict]]]:
        seen_d: Set[str] = set()
        for sid_d, frs_d in (self.md.get("scene_frames") or {}).items():
            if sid_d and frs_d:
                seen_d.add(sid_d)
                yield sid_d, frs_d
        for sid_d, frs_d in self.jp_frames_map.items():
            if sid_d and frs_d and sid_d not in seen_d:
                seen_d.add(sid_d)
                yield sid_d, frs_d

    def resolve_tex(self, base_key: str) -> str:
        if not base_key:
            return ""
        for cand in (f"{base_key}_en", base_key):
            if cand in self.resolved_keys:
                return cand
        return ""

    def extract_asset_palette(self, asset_key: str, fallback_color: str, *, for_emblem: bool = False) -> Tuple[str, str]:
        return _extract_asset_palette(
            asset_key,
            fallback_color,
            resolved_keys=self.resolved_keys,
            data_dir=self.data_dir,
            tcnp_palette_cache=self.tcnp_palette_cache,
            blob_bytes_loader=self.blob_bytes_loader,
            for_emblem=for_emblem,
        )

    def ep_scenes_info(self, ep_obj: dict) -> dict:
        eid_int = int(ep_obj["id"])
        sc_ids = sorted(self.episode_scene_ids.get(eid_int, []), key=_natural_sort_key)
        scenes_md = self.md.get("scenes", {})

        def _is_adult_scene(sid_v: str) -> bool:
            sc_m = scenes_md.get(sid_v)
            if isinstance(sc_m, dict) and sc_m.get("isAdult") is not None:
                return bool(sc_m.get("isAdult"))
            return sid_v.endswith("02")

        story_sid = next((s for s in sc_ids if not _is_adult_scene(s)), sc_ids[0] if sc_ids else "")
        cg_story_sid = next((s for s in sc_ids if _is_adult_scene(s)), "")
        return {
            "episodeId": eid_int,
            "storySceneId": story_sid,
            "cgStorySceneId": cg_story_sid,
            "storyTitle": ep_obj.get("subtitle") or ep_obj.get("title") or "",
        }

    def char_rank(self, bid: Any) -> Tuple[int, int]:
        return self.char_rank_map.get(str(bid or ""), (9999, 9999))


def init_build_context(
    *,
    addressables_dir: Path,
    unity_data_dir: Path,
    streaming_aa_dir: Path,
    http_content_dir: Path,
    data_dir: Path,
    direct_cache_dir: Path,
    cancel_check: Optional[Callable[[], bool]] = None,
    virtual_unity_bundles: Optional[Dict[str, Dict[str, str]]] = None,
    mtime_overrides: Optional[Dict[str, float]] = None,
    existing_scene_frames: Optional[Dict[str, List[dict]]] = None,
    jp_scene_frames: Optional[Dict[str, List[dict]]] = None,
    tcnp_palette_cache: Optional[Dict[str, List[str]]] = None,
    existing_direct_files: Optional[List[dict]] = None,
    existing_cloud_keys: Optional[Set[str]] = None,
    blob_bytes_loader: Optional[Callable[[str], Optional[bytes]]] = None,
    load_all_catalogs_fn: Callable[..., Any] = load_all_catalogs,
    parse_master_and_scenes_fn: Callable[..., Any] = parse_master_and_scenes,
) -> BuildContext:
    ctx = BuildContext(
        data_dir=data_dir,
        direct_cache_dir=direct_cache_dir,
        cancel_check=cancel_check,
        tcnp_palette_cache=tcnp_palette_cache,
        existing_direct_files=existing_direct_files,
        blob_bytes_loader=blob_bytes_loader,
    )
    ctx.check_cancel()
    locs, cat_stats = load_all_catalogs_fn(
        addressables_dir,
        unity_data_dir,
        streaming_aa_dir,
        virtual_unity_bundles=virtual_unity_bundles,
        mtime_overrides=mtime_overrides,
    )
    ctx.check_cancel()
    md = parse_master_and_scenes_fn(
        http_content_dir,
        existing_scene_frames=existing_scene_frames,
        mtime_overrides=mtime_overrides,
    )
    ctx.check_cancel()
    ctx.cat_stats = cat_stats
    ctx.md = md

    for key, loc in locs.items():
        ctx.check_cancel()
        if loc.bundle_path:
            ctx.resolved_keys[key] = loc.bundle_path
            ctx.unique_keys[key] = loc
    if existing_cloud_keys:
        for ck in existing_cloud_keys:
            if ck and ck not in ctx.resolved_keys:
                vpath = f"virtual://cloud/{ck}"
                ctx.resolved_keys[ck] = vpath
                ctx.unique_keys[ck] = AssetLocation(
                    key=ck,
                    primary_key=ck,
                    internal_id=ck,
                    provider="cloud",
                    bundle_name="",
                    bundle_hash="",
                    dependency_hash=0,
                    catalog_name="cloud_registry",
                    catalog_mtime=0.0,
                    bundle_path=vpath,
                )
    ctx.check_cancel()

    ctx.teams = md.get("teams", {})
    ctx.bases = md.get("characters_base", {})
    ctx.memories_by_asset = {m["assetId"]: m for m in md.get("memories", {}).values() if m.get("assetId")}
    ctx.memories_by_id = md.get("memories", {})
    ctx.memory_cards = md.get("memory_cards", {})
    ctx.memory_cards_by_asset = {str(mc.get("assetId")): mc for mc in ctx.memory_cards.values() if mc.get("assetId")}
    ctx.memory_cg_map = md.get("memory_cg_map", {})
    ctx.stage_banners = md.get("stage_banners", {})
    ctx.npc_profiles = md.get("npc_profiles", {})
    ctx.alt_forms = md.get("alt_forms", {})
    ctx.minigame_chars = md.get("minigame_chars", {})
    ctx.episodes = dict(md.get("episodes", {}))
    ctx.chapters = md.get("chapters", {})
    ctx.sub_chapters = md.get("sub_chapters", {})
    ctx.events = md.get("events", {})
    ctx.jp_frames_map = {
        str(k): v for k, v in (jp_scene_frames or {}).items() if k and isinstance(v, list) and v
    }

    # Synthesize missing 50xxxx Memory Episode entries from md["scenes"] & JP scenes when MasterData `episodes`
    # omits an unlinked/JP-only card episode (e.g. 500024 "Unforgettable", 500025, 500038, 500039, 500054, 500055).
    for sid_sc_m, sc_m in (md.get("scenes") or {}).items():
        eid_m = int(sc_m.get("episodeId") or 0)
        if not eid_m and str(sid_sc_m).isdigit() and len(str(sid_sc_m)) == 8 and str(sid_sc_m).startswith("50"):
            eid_m = int(str(sid_sc_m)[:-2])
        if eid_m // 10000 == 50 and str(eid_m) not in ctx.episodes:
            sc_tit_m = str(sc_m.get("title") or "").strip()
            if sc_tit_m and not re.match(r"^(?:Voice Scene|Scene)\s+\d+$", sc_tit_m, re.I):
                ctx.episodes[str(eid_m)] = {
                    "id": eid_m,
                    "title": sc_tit_m,
                    "subtitle": sc_tit_m,
                    "order": eid_m % 10000,
                    "chapterId": 0,
                    "assetId": "",
                    "thumbAssetId": "",
                    "raw": [],
                    "isSynthesized": True,
                }
    for jsid_m in ctx.jp_frames_map.keys():
        if str(jsid_m).isdigit() and len(str(jsid_m)) == 8 and str(jsid_m).startswith("50"):
            eid_m = int(str(jsid_m)[:-2])
            if str(eid_m) not in ctx.episodes:
                sc_tit_m = str((md.get("scenes") or {}).get(str(jsid_m), {}).get("title") or f"Memory Episode {eid_m}")
                ctx.episodes[str(eid_m)] = {
                    "id": eid_m,
                    "title": sc_tit_m,
                    "subtitle": sc_tit_m,
                    "order": eid_m % 10000,
                    "chapterId": 0,
                    "assetId": "",
                    "thumbAssetId": "",
                    "raw": [],
                    "isSynthesized": True,
                }

    for ch in md.get("characters", {}).values():
        ctx.check_cancel()
        aid = ch.get("assetId") or ""
        ctx.chars_by_id[ch["id"]] = ch
        if aid and aid not in ctx.chars_by_asset:
            ctx.chars_by_asset[aid] = ch

    ctx.bgs_by_asset = {b["assetId"]: b for b in md.get("backgrounds", {}).values() if b.get("assetId")}
    ctx.locs_by_asset = {l["assetId"]: l for l in md.get("locations", {}).values() if l.get("assetId")}
    ctx.adult_by_asset = {a["assetId"]: a for a in md.get("adult_cgs", {}).values() if a.get("assetId")}

    _populate_audio_and_voice_groups(ctx)
    return ctx


def _populate_audio_and_voice_groups(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    md = ctx.md

    # Map episodeId -> adult CG scene IDs & voice assets (ASA, including single-file ASA/<id>)
    for key in resolved_keys:
        ctx.check_cancel()
        if key.startswith("ASA/"):
            sub = key[4:]
            if "/" in sub:
                sc_id, _ = sub.split("/", 1)
                norm_key = sub if sub in resolved_keys else key
                ctx.scene_audio_map.setdefault(sc_id, []).append(norm_key)
            elif sub:
                ctx.scene_audio_map.setdefault("General", []).append(key)
        elif "/" in key:
            parts = key.split("/", 1)
            if parts[0].isdigit() and (parts[1].endswith(".ogg") or parts[1].endswith(".wav")):
                if f"ASA/{key}" not in resolved_keys:
                    ctx.scene_audio_map.setdefault(parts[0], []).append(key)
    for sc_id, tracks in ctx.scene_audio_map.items():
        ctx.check_cancel()
        ctx.scene_audio_map[sc_id] = sorted(set(tracks), key=_natural_sort_key)

    for sid, sc in md.get("scenes", {}).items():
        ctx.check_cancel()
        ep = sc.get("episodeId", 0)
        if not ep and str(sid).isdigit() and len(str(sid)) == 8 and str(sid).startswith("50"):
            ep = int(str(sid)[:-2])
        if ep:
            ctx.episode_scene_ids.setdefault(ep, []).append(sid)
    for jsid_e in ctx.jp_frames_map.keys():
        if str(jsid_e).isdigit() and len(str(jsid_e)) == 8 and str(jsid_e).startswith("50"):
            ep_e = int(str(jsid_e)[:-2])
            lst_e = ctx.episode_scene_ids.setdefault(ep_e, [])
            if str(jsid_e) not in lst_e:
                lst_e.append(str(jsid_e))

    # Collect SE keys indexed ONLY by playable heroine 6-digit ID (e.g. SE/100301A -> 100301)
    for key in resolved_keys:
        ctx.check_cancel()
        if key.startswith("SE/"):
            dig = _extract_char_digits(key[3:], prefix="SE")
            if dig:
                ctx.se_by_digits.setdefault(dig, []).append(key)

    # Collect Voice Groups (ASCS, ASS, ASCB, ASCM, ASTM, ASASE, SE, LocalSFX)
    for bucket in ("ASCS", "ASS", "ASCB", "ASCM", "ASTM", "ASASE", "SE", "LocalSFX"):
        ctx.check_cancel()
        grouped: Dict[str, List[str]] = {}
        if bucket == "LocalSFX":
            for key in resolved_keys:
                if key.startswith("Local/SoundEffects/"):
                    grouped.setdefault("UI & Gacha", []).append(key)
        elif bucket == "ASASE":
            for key in resolved_keys:
                if key.startswith("ASASE/"):
                    rest = key[6:]
                    gid = rest.split("/", 1)[0] if "/" in rest else "Scenario SFX"
                    grouped.setdefault(gid, []).append(key)
        else:
            for key in resolved_keys:
                if key.startswith(f"{bucket}/"):
                    rest = key[len(bucket) + 1 :]
                    gid = rest.split("/", 1)[0] if "/" in rest else bucket
                    grouped.setdefault(gid, []).append(key)
        for gid, keys in grouped.items():
            ctx.check_cancel()
            sorted_keys = sorted(keys, key=_natural_sort_key)
            hs_bid = ""
            if bucket == "ASTM" and gid.isdigit() and len(gid) >= 6:
                hs_bid = _infer_base_id(gid[:6], ctx.chars_by_asset, ctx.bases, prefix="ASCS") or ""
            bid = hs_bid or (_infer_base_id(gid, ctx.chars_by_asset, ctx.bases, prefix=bucket) or "")
            ch_aid = _extract_char_digits(gid, prefix=bucket) or (gid[:6] if bucket == "ASTM" and gid.isdigit() else "")
            ch = ctx.chars_by_asset.get(ch_aid)
            npc = ctx.npc_profiles.get(gid) or ctx.npc_profiles.get(gid.lstrip("c"))
            bname = ctx.bases[bid]["name"] if bid and bid in ctx.bases else None
            if bucket == "ASASE":
                label = f"Adventure SFX · {gid}"
            elif bucket == "LocalSFX":
                label = f"System & UI SFX · {gid}"
            elif ch:
                label = f"{ch['name']} ({ch['variantTitle']})" if ch.get("variantTitle") else ch["name"]
            elif npc:
                label = f"{npc['name']} (NPC · {gid})"
            elif bname:
                label = bname
            else:
                label = f"{bucket} / {gid}"

            ctx.voice_groups.append(
                {
                    "bucket": bucket,
                    "groupId": gid,
                    "baseId": bid or "",
                    "label": label,
                    "count": len(sorted_keys),
                    "tracks": sorted_keys,
                }
            )
            ctx.voice_by_char_asset.setdefault(gid, {}).setdefault(bucket, []).extend(sorted_keys)

    ctx.voice_groups.sort(key=lambda g: (g["bucket"], _natural_sort_key(g["groupId"])))
