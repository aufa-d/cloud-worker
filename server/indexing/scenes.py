"""Stage 2 & 3: Master Scenes, orphan/JP-only scenes, and Home Scenarios indexing."""

from __future__ import annotations

import re
from typing import Dict, List, Optional

from indexing.constants import _extract_char_digits, _infer_base_id, _natural_sort_key
from indexing.context import BuildContext


def _extract_scene_frame_assets(ctx: BuildContext, sc_frames: List[dict]) -> List[str]:
    resolved_keys = ctx.resolved_keys
    found: List[str] = []
    for fr in sc_frames:
        cfg = fr.get("config") or {}
        bg = cfg.get("Background") or {}
        bg_type = bg.get("Type")
        bg_aid = str(bg.get("AssetId") or "").strip()
        if bg_aid and bg_aid not in ("#REF!", "#VALUE!"):
            bg_cands: List[str] = []
            if bg_type == 2:
                bg_cands = [f"SBSX/{bg_aid}"]
            elif bg_type == 1:
                bg_cands = [f"SBC/{bg_aid}", f"SBSX/{bg_aid}", f"SCS/{bg_aid}"]
            for cand in bg_cands:
                if cand in resolved_keys and cand not in found:
                    found.append(cand)
                    break
        for slot_pref in ("Character", "Cockpit"):
            for i in range(1, 6):
                slot = cfg.get(f"{slot_pref}{i}")
                if not isinstance(slot, dict):
                    continue
                aid = str(slot.get("AssetId") or "").strip()
                if not aid or aid == "0":
                    continue
                order = (
                    [f"SCS/{aid}", f"SCS/{aid}s", f"SCBS/{aid}", f"SBSX/c{aid}"]
                    if slot_pref == "Character"
                    else [f"SCBS/{aid}", f"SCS/{aid}", f"SCS/{aid}s", f"SBC/{aid}"]
                )
                for cand in order:
                    if cand in resolved_keys:
                        if cand not in found:
                            found.append(cand)
                        break
    return found


def _resolve_scene_frame_voice_keys(ctx: BuildContext, sc_frames: List[dict], sid_val: str) -> List[str]:
    """Extract and resolve playable voice keys from SceneFrameMaster frames when folder lookup misses."""
    resolved_keys = ctx.resolved_keys
    out_keys: List[str] = []
    for fr in sc_frames:
        cfg = fr.get("config") or {}
        phrase = cfg.get("Phrase") or {}
        bg = cfg.get("Background") or {}
        sp_char_id = ""
        for sp_num in phrase.get("Speakers") or []:
            if isinstance(sp_num, int) and sp_num > 0:
                slot_name = f"Character{sp_num}" if sp_num <= 5 else f"Cockpit{sp_num - 5}"
                slot = cfg.get(slot_name) or {}
                m_dig = re.search(r"(\d{6})", str(slot.get("AssetId") or ""))
                if m_dig:
                    sp_char_id = m_dig.group(1)
                    break
        if not sp_char_id:
            for cand_aid in (
                str(phrase.get("LogCharacterAssetId") or ""),
                str((cfg.get("HiddenCharacter") or {}).get("AssetId") or ""),
                str((cfg.get("Character1") or {}).get("AssetId") or ""),
                str((cfg.get("Cockpit1") or {}).get("AssetId") or ""),
            ):
                m_dig = re.search(r"(\d{6})", cand_aid)
                if m_dig:
                    sp_char_id = m_dig.group(1)
                    break

        raw_vids = list(phrase.get("VoiceAssetIds") or [])
        if bg.get("VoiceAssetId"):
            raw_vids.append(str(bg["VoiceAssetId"]))
        expanded: List[str] = []
        for vid in raw_vids:
            v = str(vid).strip()
            if not v or v in ("#REF!", "#VALUE!") or v.endswith("/") or v.endswith("/0"):
                continue
            if "." in v and not v.lower().endswith((".ogg", ".wav")):
                expanded.extend(p.strip() for p in re.split(r"\.(?=\d+/)", v) if p.strip())
            else:
                expanded.append(v)

        for v in expanded:
            if not v or v.endswith("/") or v.endswith("/0"):
                continue
            cands: List[str] = []
            if v.startswith("/") and sp_char_id:
                cands.extend([f"ASCM/{sp_char_id}{v}.ogg", f"ASCM/{sp_char_id}{v}"])
            if v.startswith("c") and "/" in v:
                cands.extend([f"ASCM/{v[1:]}.ogg", f"ASCM/{v[1:]}"])
            cands.extend(
                [
                    v, f"{v}.ogg", f"ASA/{v}", f"ASA/{v}.ogg",
                    f"{sid_val}/{v}", f"{sid_val}/{v}.ogg",
                    f"ASA/{sid_val}/{v}", f"ASA/{sid_val}/{v}.ogg",
                    f"ASCM/{v}", f"ASCM/{v}.ogg",
                ]
            )
            hit = next((ck for ck in cands if ck in resolved_keys), None)
            if hit and hit not in out_keys:
                out_keys.append(hit)
    return out_keys


def build_scenes(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    md = ctx.md
    episodes = ctx.episodes
    chapters = ctx.chapters
    sub_chapters = ctx.sub_chapters
    chars_by_asset = ctx.chars_by_asset
    chars_by_id = ctx.chars_by_id
    bases = ctx.bases
    hubs_map = ctx.hubs_map
    jp_frames_map = ctx.jp_frames_map

    heroine_by_episode: Dict[int, str] = {}
    for hs in md.get("home_scenarios", {}).values():
        ep_id = hs.get("episodeId")
        ch_info = chars_by_id.get(hs.get("charId", 0), {})
        if ep_id and ch_info.get("assetId"):
            heroine_by_episode[ep_id] = ch_info["assetId"]

    scenes_list: List[dict] = []
    known_scene_ids = set()
    for sid, sc in md.get("scenes", {}).items():
        ctx.check_cancel()
        known_scene_ids.add(sid)
        ep = episodes.get(str(sc["episodeId"]), {})
        sub_ch = sub_chapters.get(str(ep.get("chapterId", 0)), {})
        ch = (
            chapters.get(str(sub_ch.get("chapterGroupId", 0)), {})
            or chapters.get(str(sub_ch.get("assetId", "")), {})
            or chapters.get(str(ep.get("chapterId", 0)), {})
        )
        sub_aid = str(sub_ch.get("assetId") or "").strip()
        part_cover_key = f"TMCB/{sub_aid}" if sub_aid and f"TMCB/{sub_aid}" in resolved_keys else ""
        audio_tracks = list(ctx.scene_audio_map.get(sid, []))
        en_frames = md.get("scene_frames", {}).get(sid)
        jp_frames = jp_frames_map.get(sid)
        full_frames = en_frames or jp_frames
        script_locale = "en" if en_frames else ("jp" if jp_frames else "")
        if full_frames:
            for vk in _resolve_scene_frame_voice_keys(ctx, full_frames, sid):
                if vk not in audio_tracks:
                    audio_tracks.append(vk)

        suggested_spines: List[str] = _extract_scene_frame_assets(ctx, full_frames) if full_frames else []

        linked_bid: Optional[str] = None
        for acg in ctx.adult_by_asset.values():
            if acg.get("episodeId") == sc["episodeId"]:
                linked_bid = _infer_base_id(acg["assetId"], chars_by_asset, bases, prefix="SBSX")
                acg_d = _extract_char_digits(acg["assetId"], prefix="SBSX")
                for cg_key in (f"SBSX/{acg['assetId']}", f"SCS/{acg_d}" if acg_d else ""):
                    if cg_key and cg_key in resolved_keys and cg_key not in suggested_spines:
                        suggested_spines.append(cg_key)
        h_aid = heroine_by_episode.get(sc["episodeId"]) or ep.get("charMasterId") or ep.get("assetId", "")
        if h_aid:
            if not linked_bid:
                linked_bid = _infer_base_id(h_aid, chars_by_asset, bases)
            if h_aid in ctx.spine_by_char:
                for sk in ctx.spine_by_char[h_aid]:
                    if sk.startswith(("SCS/", "SCBS/", "SBSX/")) and sk not in suggested_spines:
                        suggested_spines.append(sk)

        is_full_spine = bool(
            full_frames
            and any(((fr.get("config") or {}).get("Background") or {}).get("Type") in (1, 2) for fr in full_frames)
        )
        thumb_key = ""
        ep_thumb = str(ep.get("thumbAssetId") or "").strip()
        if ep_thumb and f"TMET/{ep_thumb}" in resolved_keys:
            thumb_key = f"TMET/{ep_thumb}"
        if not thumb_key and full_frames:
            for fr in full_frames:
                bg_aid = str(((fr.get("config") or {}).get("Background") or {}).get("AssetId") or "").strip()
                if not bg_aid or bg_aid in ("#REF!", "#VALUE!"):
                    continue
                bg_hit = next(
                    (bk for bk in (f"TAB/{bg_aid}", f"TMB/{bg_aid}", f"TCBX/{bg_aid}", f"TSTX/{bg_aid}") if bk in resolved_keys),
                    None,
                )
                if bg_hit:
                    thumb_key = bg_hit
                    break
        if not thumb_key and linked_bid and linked_bid in hubs_map:
            thumb_key = hubs_map[linked_bid].get("coverImage") or ""

        sc_obj = {
            "id": sid,
            "title": sc.get("title") or ep.get("subtitle") or ep.get("title") or f"Scene {sid}",
            "episodeId": sc["episodeId"],
            "episodeTitle": ep.get("title", ""),
            "episodeSubtitle": ep.get("subtitle", ""),
            "chapterTitle": (
                f"{ch.get('title')} — {ch.get('subtitle')}"
                if ch.get("subtitle") and ch.get("subtitle") != ch.get("title")
                else ch.get("title", "")
            ),
            "chapterGroupId": int(sub_ch.get("chapterGroupId") or 0) if sub_ch else 0,
            "subChapterId": int(sub_ch.get("id") or 0) if sub_ch else 0,
            "subChapterCode": sub_ch.get("code", "") if sub_ch else "",
            "subChapterTitle": sub_ch.get("title", "") if sub_ch else "",
            "partCoverKey": part_cover_key,
            "order": sc.get("order", 0),
            "isAdult": sc.get("isAdult", False),
            "hasFullScript": bool(full_frames),
            "hasEnScript": bool(en_frames),
            "hasJpScript": bool(jp_frames),
            "scriptLocale": script_locale,
            "isFullSpine": is_full_spine,
            "fullFrameCount": len(full_frames) if full_frames else 0,
            "audioCount": len(audio_tracks),
            "audioTracks": audio_tracks,
            "suggestedSpines": suggested_spines[:8],
            "baseId": linked_bid or "",
            "thumbKey": thumb_key,
        }
        scenes_list.append(sc_obj)
        if linked_bid and linked_bid in hubs_map and (sc_obj["audioCount"] > 0 or sc_obj["hasFullScript"]):
            hubs_map[linked_bid]["scenes"].append(
                {
                    "id": sid,
                    "title": sc_obj["title"],
                    "audioCount": sc_obj["audioCount"],
                    "isAdult": sc_obj["isAdult"],
                    "hasFullScript": sc_obj["hasFullScript"],
                    "isFullSpine": is_full_spine,
                }
            )

    home_scen_ids = set(md.get("home_scenarios", {}).keys())
    for sid, audio_tracks in ctx.scene_audio_map.items():
        if sid in known_scene_ids:
            continue
        known_scene_ids.add(sid)
        orphan_en = md.get("scene_frames", {}).get(sid, [])
        orphan_jp = jp_frames_map.get(sid, [])
        orphan_frames = orphan_en or orphan_jp
        orphan_loc = "en" if orphan_en else ("jp" if orphan_jp else "")
        scenes_list.append(
            {
                "id": sid,
                "title": md["home_scenarios"][sid]["title"] if sid in home_scen_ids else f"Voice Scene {sid}",
                "episodeId": int(sid[:-2]) if (sid.isdigit() and len(sid) == 8 and sid.startswith("50")) else 0,
                "episodeTitle": "Home Scenario" if sid in home_scen_ids else "Voice Archive",
                "episodeSubtitle": "",
                "chapterTitle": "",
                "order": 9999,
                "isAdult": sid.endswith("02") and sid.startswith(("40", "50")),
                "hasFullScript": bool(orphan_frames),
                "hasEnScript": bool(orphan_en),
                "hasJpScript": bool(orphan_jp),
                "scriptLocale": orphan_loc,
                "isFullSpine": any(((fr.get("config") or {}).get("Background") or {}).get("Type") in (1, 2) for fr in orphan_frames),
                "fullFrameCount": len(orphan_frames),
                "audioCount": len(audio_tracks),
                "audioTracks": audio_tracks,
                "suggestedSpines": _extract_scene_frame_assets(ctx, orphan_frames)[:8] if orphan_frames else [],
                "baseId": "",
                "thumbKey": "",
            }
        )

    # Also include any brand-new JP-only scene not yet present in EN MasterData or EN audio map
    for jsid_new, jfrs_new in sorted(jp_frames_map.items()):
        if jsid_new in known_scene_ids:
            continue
        known_scene_ids.add(jsid_new)
        j_eid = int(jsid_new[:-2]) if (jsid_new.isdigit() and len(jsid_new) == 8 and jsid_new.startswith(("10", "20", "40", "50", "61"))) else 0
        j_ep = episodes.get(str(j_eid), {}) if j_eid else {}
        j_audio = _resolve_scene_frame_voice_keys(ctx, jfrs_new, jsid_new)
        scenes_list.append(
            {
                "id": jsid_new,
                "title": j_ep.get("subtitle") or j_ep.get("title") or f"Scene {jsid_new}",
                "episodeId": j_eid,
                "episodeTitle": j_ep.get("title", ""),
                "episodeSubtitle": j_ep.get("subtitle", ""),
                "chapterTitle": "",
                "order": 2 if jsid_new.endswith("02") else 1,
                "isAdult": bool(
                    (jsid_new.endswith("02") and jsid_new.startswith(("40", "50")))
                    or any(((fr.get("config") or {}).get("Background") or {}).get("Type") == 2 for fr in jfrs_new)
                ),
                "hasFullScript": True,
                "hasEnScript": False,
                "hasJpScript": True,
                "scriptLocale": "jp",
                "isFullSpine": any(((fr.get("config") or {}).get("Background") or {}).get("Type") in (1, 2) for fr in jfrs_new),
                "fullFrameCount": len(jfrs_new),
                "audioCount": len(j_audio),
                "audioTracks": j_audio,
                "suggestedSpines": _extract_scene_frame_assets(ctx, jfrs_new)[:8],
                "baseId": "",
                "thumbKey": "",
            }
        )

    scenes_list.sort(
        key=lambda x: (
            0 if x["hasFullScript"] else (1 if x["audioCount"] > 0 else 2),
            _natural_sort_key(x["id"]),
        )
    )
    ctx.scenes_list = scenes_list


def build_home_scenarios(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    md = ctx.md
    hubs_map = ctx.hubs_map
    bases = ctx.bases

    home_scenarios_list: List[dict] = []
    for hsid, hs in md.get("home_scenarios", {}).items():
        cid_raw = str(hs.get("charId") or "").strip()
        ch_info = ctx.chars_by_id.get(hs.get("charId", 0), {})
        asset_id = ch_info.get("assetId", "")
        if not asset_id and len(cid_raw) == 6 and cid_raw.isdigit():
            asset_id = cid_raw
        bid = str(ch_info["baseId"]) if ch_info else _infer_base_id(hsid, ctx.chars_by_asset, bases)
        if not bid and len(cid_raw) >= 3 and cid_raw[:3] in hubs_map:
            bid = cid_raw[:3]
        if not bid and len(cid_raw) >= 3 and cid_raw[:3] in bases:
            bid = cid_raw[:3]
        ep_id_str = str(hs.get("episodeId", ""))
        lines = md.get("home_scenario_lines", {}).get(hsid, [])
        matched_lines = []
        for ln in lines:
            af = ln.get("audioFile", "")
            found_audio = None
            if af:
                for cand in (
                    f"ASTM/{hsid}/{af}",
                    f"{hsid}/{af}",
                    f"ASA/{hsid}/{af}",
                    f"{ep_id_str}01/{af}" if ep_id_str else "",
                    f"ASA/{ep_id_str}01/{af}" if ep_id_str else "",
                    f"ASCS/{asset_id}/{af}" if asset_id else "",
                    f"ASCM/{asset_id}/{af}" if asset_id else "",
                ):
                    if cand and cand in resolved_keys:
                        found_audio = cand
                        break
            matched_lines.append({**ln, "audioKey": found_audio})

        hub_info = hubs_map.get(bid or "", {})
        resolved_char_name = (
            ch_info.get("name")
            or hub_info.get("name")
            or (bases.get(bid or "") or {}).get("name")
            or ""
        )
        portrait_key = next(
            (
                k
                for k in (
                    f"ICS/{asset_id}" if asset_id else "",
                    f"ICS/{asset_id}s" if asset_id else "",
                    f"ICS/{asset_id[:4]}01" if len(asset_id) == 6 else "",
                    hub_info.get("avatarKey") or "",
                    f"ICV/{asset_id}" if asset_id else "",
                    f"ICV/{asset_id}s" if asset_id else "",
                    f"TMB/{asset_id}" if asset_id else "",
                    f"ICV/{asset_id[:4]}01" if len(asset_id) == 6 else "",
                )
                if k and k in resolved_keys
            ),
            hub_info.get("coverImage") or "",
        )
        receive_call_audio = ""
        if asset_id:
            for alt_a in (asset_id, asset_id[:4] + "01" if len(asset_id) == 6 else ""):
                if not alt_a:
                    continue
                hit = next(
                    (k for k in (f"ASCS/{alt_a}/ReceiveCall.ogg", f"ASCS/{alt_a}/ReceiveCall") if k in resolved_keys),
                    "",
                )
                if hit:
                    receive_call_audio = hit
                    break

        hs_obj = {
            "id": hsid,
            "title": hs.get("title", f"Scenario {hsid}"),
            "charId": hs.get("charId"),
            "baseId": bid or "",
            "charName": resolved_char_name,
            "charVariant": ch_info.get("variantTitle", ""),
            "charAssetId": asset_id,
            "teamName": hub_info.get("teamName", ""),
            "themeColor": hub_info.get("themeColor", "#0092f8"),
            "portraitKey": portrait_key,
            "receiveCallAudioKey": receive_call_audio,
            "episodeId": hs.get("episodeId"),
            "lineCount": len(matched_lines),
            "lines": matched_lines,
            "suggestedSpines": ctx.spine_by_char.get(asset_id, []),
        }
        home_scenarios_list.append(hs_obj)
        if bid and bid in hubs_map:
            hubs_map[bid]["homeScenarios"].append({"id": hsid, "title": hs_obj["title"], "lineCount": hs_obj["lineCount"]})
    home_scenarios_list.sort(key=lambda x: _natural_sort_key(x["id"]))
    ctx.home_scenarios_list = home_scenarios_list
