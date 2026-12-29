"""Scene cast extraction, 50xxxx memory episode linking, and background-still metadata discovery."""

from __future__ import annotations

import re
from typing import Dict, List, Optional

from indexing.context import BuildContext

_CHAR_SLOTS = (
    "Character1", "Character2", "Character3", "Character4", "Character5",
    "Cockpit1", "Cockpit2", "Cockpit3", "Cockpit4", "Cockpit5",
    "HiddenCharacter",
)


def extract_scene_npc_names(ctx: BuildContext, sid_val: str) -> List[str]:
    """Extract starring NPC names (e.g. Claudia Vagner from n10009) from EN or JP scene frames."""
    if not sid_val:
        return []
    frs = ctx.frames_for_discovery(sid_val)
    if not frs:
        return []
    counts: Dict[str, int] = {}
    order_seen: List[str] = []
    for fr_m in frs:
        cfg_m = fr_m.get("config") or {}
        for ck_m in _CHAR_SLOTS:
            ca_m = str((cfg_m.get(ck_m) or {}).get("AssetId") or "").strip()
            if ca_m in ctx.npc_asset_to_bid:
                continue
            if ca_m in ctx.npc_name_by_asset:
                nm_n = ctx.npc_name_by_asset[ca_m]
                if nm_n not in counts:
                    order_seen.append(nm_n)
                counts[nm_n] = counts.get(nm_n, 0) + 1
    if not counts:
        return []
    return sorted(order_seen, key=lambda n: (-counts[n], order_seen.index(n)))


def extract_scene_cast_bids(ctx: BuildContext, sid_val: str) -> List[str]:
    """Extract starring character baseIds from EN or JP scene frames (prioritizing speaker frequency & non-NPC assets)."""
    if not sid_val:
        return []
    frs = ctx.frames_for_discovery(sid_val)
    if not frs:
        return []
    counts: Dict[str, int] = {}
    order_seen: List[str] = []

    def _add_bid(b_str: str, weight: int = 1) -> None:
        if b_str and b_str in ctx.hubs_map:
            if b_str not in counts:
                order_seen.append(b_str)
            counts[b_str] = counts.get(b_str, 0) + weight

    for fr_m in frs:
        cfg_m = fr_m.get("config") or {}
        ph_m = cfg_m.get("Phrase") or {}
        log_aid = str(ph_m.get("LogCharacterAssetId") or "").strip()
        if len(log_aid) >= 6 and log_aid[:3].isdigit():
            _add_bid(log_aid[:3], 3)
        spk_raw = str(ph_m.get("SpeakerName") or "").strip()
        if spk_raw and not spk_raw.startswith("%"):
            for w_s in re.findall(r"[a-zA-Z]{3,}", spk_raw.lower()):
                if w_s in ctx.unique_name_to_bid:
                    _add_bid(ctx.unique_name_to_bid[w_s], 2)
            if spk_raw in ctx.unique_jp_name_to_bid:
                _add_bid(ctx.unique_jp_name_to_bid[spk_raw], 2)
        for ck_m in _CHAR_SLOTS:
            cv_m = cfg_m.get(ck_m) or {}
            ca_m = str(cv_m.get("AssetId") or "").strip()
            if len(ca_m) >= 6 and ca_m[:3].isdigit():
                _add_bid(ca_m[:3], 1)
            elif ca_m in ctx.npc_asset_to_bid:
                _add_bid(ctx.npc_asset_to_bid[ca_m], 2)
    if not counts:
        return []
    max_w = max(counts.values())
    if len(order_seen) <= 4:
        return sorted(order_seen, key=lambda b: (-counts[b], order_seen.index(b)))
    keep = [b for b in order_seen if counts[b] >= max(2, int(max_w * 0.25))]
    return sorted(keep or order_seen[:2], key=lambda b: (-counts[b], order_seen.index(b)))


def extract_frames_cast_bids(ctx: BuildContext, frs_list: List[dict]) -> List[str]:
    counts: Dict[str, int] = {}
    order_seen: List[str] = []

    def _add(b_str: str, w: int) -> None:
        if b_str and b_str in ctx.hubs_map:
            if b_str not in counts:
                order_seen.append(b_str)
            counts[b_str] = counts.get(b_str, 0) + w

    for fr_m in frs_list:
        cfg_m = fr_m.get("config") or {}
        ph_m = cfg_m.get("Phrase") or {}
        log_aid = str(ph_m.get("LogCharacterAssetId") or "").strip()
        if len(log_aid) >= 6 and log_aid[:3].isdigit():
            _add(log_aid[:3], 4)
        spk_raw = str(ph_m.get("SpeakerName") or "").strip()
        if spk_raw and not spk_raw.startswith("%"):
            for w_s in re.findall(r"[a-zA-Z]{3,}", spk_raw.lower()):
                if w_s in ctx.unique_name_to_bid:
                    _add(ctx.unique_name_to_bid[w_s], 3)
            if spk_raw in ctx.unique_jp_name_to_bid:
                _add(ctx.unique_jp_name_to_bid[spk_raw], 3)
        for ck_m in _CHAR_SLOTS:
            cv_m = cfg_m.get(ck_m) or {}
            ca_m = str(cv_m.get("AssetId") or "").strip()
            if len(ca_m) >= 6 and ca_m[:3].isdigit():
                _add(ca_m[:3], 1)
            elif ca_m in ctx.npc_asset_to_bid:
                _add(ctx.npc_asset_to_bid[ca_m], 2)
    if not counts:
        return []
    max_w = max(counts.values())
    keep = [b for b in order_seen if counts[b] >= max(3, int(max_w * 0.35))]
    return sorted(keep or order_seen[:2], key=lambda b: (-counts[b], order_seen.index(b)))


def infer_story_subgroup_from_ep(ep_obj: Optional[dict], sid_val: str = "") -> str:
    if ep_obj:
        ch_i = int(ep_obj.get("chapterId") or 0)
        ep_i = int(ep_obj.get("id") or 0)
        if 200000 <= ch_i < 300000 or ep_i // 10000 == 20:
            return "event_story"
        if (0 < ch_i < 200000) or ep_i // 10000 == 10:
            return "main_story"
    if sid_val.isdigit() and len(sid_val) >= 8:
        if sid_val.startswith("20"):
            return "event_story"
        if sid_val.startswith("10"):
            return "main_story"
    return ""


def discover_scene_casts_and_stills(ctx: BuildContext) -> None:
    episodes = ctx.episodes
    sub_chapters = ctx.sub_chapters

    # Build 500xxx memory episode -> starring baseIds + NPC cast + TMB stills + exact tag=183/frame HCG lookup
    for ep in episodes.values():
        eid_int = int(ep["id"])
        if eid_int // 10000 != 50:
            continue
        ep_aid = str(ep.get("assetId") or "").strip()
        ep_info = ctx.ep_scenes_info(ep)
        ep_acg_aids: List[str] = list(ctx.acg_by_ep.get(eid_int, []))
        ep_still_aids: List[str] = []
        for sid_m in (ep_info.get("storySceneId"), ep_info.get("cgStorySceneId")):
            if not sid_m:
                continue
            for fr_m in ctx.frames_for_discovery(sid_m):
                bg_m = (fr_m.get("config") or {}).get("Background") or {}
                bg_t = bg_m.get("Type")
                ba_m = str(bg_m.get("AssetId") or "").strip()
                if not ba_m:
                    continue
                if bg_t == 2 and ba_m not in ep_acg_aids:
                    ep_acg_aids.append(ba_m)
                elif bg_t == 4 and ba_m not in ep_still_aids:
                    ep_still_aids.append(ba_m)
        # Prioritize adult H-CG scene (cgStorySceneId, e.g. 50000902) because it stars the exact 1-2 heroines
        # featured in the Memory Card, rather than group cameos in the intro scene (50000901).
        ep_bids = extract_scene_cast_bids(ctx, ep_info.get("cgStorySceneId") or "")
        if not ep_bids:
            ep_bids = extract_scene_cast_bids(ctx, ep_info.get("storySceneId") or "")
        ep_npcs = extract_scene_npc_names(ctx, ep_info.get("cgStorySceneId") or "")
        if not ep_npcs:
            ep_npcs = extract_scene_npc_names(ctx, ep_info.get("storySceneId") or "")
        rec_m = {
            "epId": eid_int,
            "ep": ep_info,
            "acgAssetIds": ep_acg_aids,
            "stillAssetIds": ep_still_aids,
            "baseIds": ep_bids,
            "npcNames": ep_npcs,
        }
        ctx.mem_ep_by_eid[eid_int] = rec_m
        if ep_aid:
            ctx.mem_ep_by_asset[ep_aid] = rec_m

    for mc in ctx.md.get("memory_cards", {}).values():
        mc_id_s = str(mc.get("id") or "")
        if mc_id_s and mc_id_s not in ctx.unique_mcs:
            ctx.unique_mcs[mc_id_s] = mc

    # Scan all scenes for in-scene Memory/Event CG stills (Background.Type == 4, e.g. TMB/10039)
    # and episodes referencing thumbAssetId='m<aid>' so every event/story still resolves its starring
    # heroine(s), episode title, and Main/Event Story sub-category automatically without hardcoding.
    for ep in episodes.values():
        ep_i_s = str(ep.get("id") or "")
        for s_cand in (
            str(ep.get("storySceneId") or ""),
            str(ep.get("cgStorySceneId") or ""),
            f"{ep_i_s}01" if ep_i_s else "",
        ):
            if s_cand and s_cand not in ctx.ep_by_scene_id:
                ctx.ep_by_scene_id[s_cand] = ep
        th_raw = str(ep.get("thumbAssetId") or "").strip()
        if th_raw.startswith("m") and th_raw[1:].isdigit():
            ctx.ep_by_thumb_mem.setdefault(th_raw[1:], ep)

    for sid_sc, frs_sc in ctx.all_discovery_scene_items():
        # Skip Chapter Recap / Digest scenes (710xxxxx, e.g. 71000004..06) which flash unrelated
        # Memory Card stills while narrating an entire chapter's 5-7 character cast.
        if sid_sc.isdigit() and sid_sc.startswith("71"):
            continue
        still_groups: Dict[str, List[dict]] = {}
        for fr_sc in frs_sc:
            bg_sc = (fr_sc.get("config") or {}).get("Background") or {}
            if bg_sc.get("Type") == 4 and bg_sc.get("AssetId"):
                aid_sc = str(bg_sc["AssetId"]).strip()
                if aid_sc:
                    still_groups.setdefault(aid_sc, []).append(fr_sc)
        if not still_groups:
            continue
        ep_sc = ctx.ep_by_scene_id.get(sid_sc)
        if not ep_sc and sid_sc.isdigit() and len(sid_sc) >= 8:
            ep_sc = episodes.get(sid_sc[:-2])
        for aid_sc, aid_frs in still_groups.items():
            ep_use = ep_sc or ctx.ep_by_thumb_mem.get(aid_sc)
            bids_sc = extract_frames_cast_bids(ctx, aid_frs)
            if not bids_sc:
                cand_scene_bids = extract_scene_cast_bids(ctx, sid_sc)
                if len(cand_scene_bids) <= 2:
                    bids_sc = cand_scene_bids
            sg_sc = infer_story_subgroup_from_ep(ep_use, sid_sc)
            ch_id_sc = int((ep_use or {}).get("chapterId") or 0)
            sub_sc = sub_chapters.get(str(ch_id_sc)) if ch_id_sc else None
            ep_tit_sc = (ep_use.get("subtitle") or ep_use.get("title") or "") if ep_use else ""
            prev_m = ctx.bg_still_meta_by_aid.get(aid_sc)
            if not prev_m or (sg_sc and not prev_m.get("storySubGroup")) or (bids_sc and not prev_m.get("baseIds")):
                ctx.bg_still_meta_by_aid[aid_sc] = {
                    "assetId": aid_sc,
                    "sceneId": sid_sc,
                    "episodeId": int((ep_use or {}).get("id") or 0),
                    "episodeTitle": ep_tit_sc,
                    "chapterId": ch_id_sc,
                    "chapterTitle": (sub_sc.get("title") or "") if sub_sc else "",
                    "storySubGroup": sg_sc,
                    "baseIds": bids_sc,
                }

    for aid_th, ep_th in ctx.ep_by_thumb_mem.items():
        if aid_th in ctx.bg_still_meta_by_aid:
            continue
        ep_th_info = ctx.ep_scenes_info(ep_th)
        sid_th = ep_th_info.get("storySceneId") or ""
        if sid_th.isdigit() and sid_th.startswith("71"):
            continue
        cand_th_bids = extract_scene_cast_bids(ctx, sid_th) if sid_th else []
        bids_th = cand_th_bids if len(cand_th_bids) <= 2 else []
        ch_id_th = int(ep_th.get("chapterId") or 0)
        sub_th = sub_chapters.get(str(ch_id_th)) if ch_id_th else None
        ctx.bg_still_meta_by_aid[aid_th] = {
            "assetId": aid_th,
            "sceneId": sid_th,
            "episodeId": int(ep_th.get("id") or 0),
            "episodeTitle": ep_th.get("subtitle") or ep_th.get("title") or "",
            "chapterId": ch_id_th,
            "chapterTitle": (sub_th.get("title") or "") if sub_th else "",
            "storySubGroup": infer_story_subgroup_from_ep(ep_th, sid_th),
            "baseIds": bids_th,
        }
