"""Episode Catalog builder: Main Story chapters/parts, Event Story parts, Character, Date, and Memory episodes."""

from __future__ import annotations

from typing import Dict, List, Optional, Set

from indexing.constants import _natural_sort_key, _unescape_newlines
from indexing.context import BuildContext
from indexing.episode_owners import resolve_date_card_owner


def build_episode_catalog(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    episodes = ctx.episodes
    chapters = ctx.chapters
    sub_chapters = ctx.sub_chapters
    events = ctx.events
    hubs_map = ctx.hubs_map

    # Enrich SubChapters & Events with episode/scene counts
    sc_count_by_ep: Dict[int, int] = {}
    for s_obj in ctx.scenes_list:
        ep_i = s_obj.get("episodeId") or 0
        if ep_i:
            sc_count_by_ep[ep_i] = sc_count_by_ep.get(ep_i, 0) + 1
    ep_by_sub: Dict[str, List[dict]] = {}
    for ep in episodes.values():
        ep_by_sub.setdefault(str(ep.get("chapterId") or 0), []).append(ep)

    sub_chapters_list: List[dict] = []
    for sc in sorted(sub_chapters.values(), key=lambda x: x["id"]):
        linked_eps = ep_by_sub.get(str(sc["id"]), [])
        linked_scenes = sum(sc_count_by_ep.get(e["id"], 0) for e in linked_eps)
        sub_chapters_list.append({**sc, "episodeCount": len(linked_eps), "sceneCount": linked_scenes})
    ctx.sub_chapters_list = sub_chapters_list

    scenes_by_ep: Dict[int, List[dict]] = {}
    for s_obj in ctx.scenes_list:
        if s_obj.get("episodeId"):
            scenes_by_ep.setdefault(s_obj["episodeId"], []).append(
                {
                    "id": s_obj["id"],
                    "title": s_obj["title"],
                    "hasFullScript": s_obj["hasFullScript"],
                    "hasEnScript": bool(s_obj.get("hasEnScript")),
                    "hasJpScript": bool(s_obj.get("hasJpScript")),
                    "scriptLocale": str(s_obj.get("scriptLocale") or ""),
                    "fullFrameCount": s_obj["fullFrameCount"],
                    "audioCount": s_obj["audioCount"],
                    "isAdult": s_obj["isAdult"],
                    "isFullSpine": s_obj["isFullSpine"],
                    "thumbKey": s_obj["thumbKey"],
                }
            )

    events_list: List[dict] = []
    for ev in sorted(events.values(), key=lambda e: e["id"]):
        intro_ep = ev.get("introEpisodeId") or 0
        banner_aid = ev.get("bannerAssetId") or ""
        banner_key = next(
            (c for c in (f"TMGIB/{banner_aid}", f"TFB/{banner_aid}", f"TQTB/{banner_aid}") if banner_aid and c in resolved_keys),
            "",
        )
        ev_scenes = list(scenes_by_ep.get(intro_ep, [])) if intro_ep else []
        events_list.append({**ev, "bannerKey": banner_key, "linkedScenes": ev_scenes})
    ctx.events_list = events_list

    def _build_ep_entry(ep_obj: dict) -> Optional[dict]:
        eid = int(ep_obj.get("id") or 0)
        linked = sorted(
            scenes_by_ep.get(eid, []),
            key=lambda s: (0 if s["hasFullScript"] else 1, 0 if not s["isAdult"] else 1, _natural_sort_key(s["id"])),
        )
        primary_sc = linked[0] if linked else None
        if not primary_sc:
            return None
        ep_thumb_aid = str(ep_obj.get("thumbAssetId") or "").strip()
        ep_cover = (
            f"TMET/{ep_thumb_aid}"
            if ep_thumb_aid and f"TMET/{ep_thumb_aid}" in resolved_keys
            else (primary_sc.get("thumbKey") or "")
        )
        return {
            "episodeId": eid,
            "sceneId": primary_sc["id"],
            "altSceneIds": [s["id"] for s in linked[1:]],
            "title": ep_obj.get("title") or "",
            "subtitle": ep_obj.get("subtitle") or primary_sc.get("title") or "",
            "order": int(ep_obj.get("order") or 0),
            "thumbKey": ep_cover,
            "hasFullScript": primary_sc["hasFullScript"],
            "hasEnScript": bool(primary_sc.get("hasEnScript")),
            "hasJpScript": bool(primary_sc.get("hasJpScript")),
            "scriptLocale": str(primary_sc.get("scriptLocale") or ""),
            "fullFrameCount": primary_sc["fullFrameCount"],
            "audioCount": primary_sc["audioCount"],
            "isAdult": primary_sc["isAdult"],
            "isFullSpine": primary_sc["isFullSpine"],
        }

    sub_by_ch_group: Dict[int, List[dict]] = {}
    event_sub_chapters: List[dict] = []
    for sc in sorted(sub_chapters.values(), key=lambda x: x["id"]):
        cg_id = int(sc.get("chapterGroupId") or 0)
        sc_num = int(sc.get("id") or 0)
        if cg_id > 0:
            sub_by_ch_group.setdefault(cg_id, []).append(sc)
        elif cg_id == 0 and 200000 <= sc_num < 300000:
            event_sub_chapters.append(sc)

    ep_catalog_chapters: List[dict] = []
    grouped_ep_ids: Set[int] = set()
    for ch_id in sorted(int(k) for k in chapters):
        ch_obj = chapters.get(ch_id) or chapters.get(str(ch_id))
        if not ch_obj:
            continue
        raw_ch = ch_obj.get("raw") or []
        r5 = str(raw_ch[5]) if len(raw_ch) > 5 and raw_ch[5] is not None else ""
        ch_aid = str(ch_obj.get("assetId") or "")
        ch_thumb = next(
            (k for k in (f"TMCT/{r5}" if r5 else "", f"TMCT/{ch_aid}" if ch_aid else "") if k and k in resolved_keys),
            "",
        )
        parts_out: List[dict] = []
        for sc in sub_by_ch_group.get(ch_id, []):
            sc_eps = sorted(ep_by_sub.get(str(sc["id"]), []), key=lambda e: (int(e.get("order") or 0), int(e.get("id") or 0)))
            ep_entries = []
            for e in sc_eps:
                ent = _build_ep_entry(e)
                if ent:
                    ep_entries.append(ent)
                    grouped_ep_ids.add(ent["episodeId"])
            if not ep_entries:
                continue
            sc_aid = str(sc.get("assetId") or "").strip()
            part_cov = next(
                (k for k in (f"TMCB/{sc_aid}" if sc_aid else "", f"TMCT/{sc_aid}" if sc_aid else "") if k and k in resolved_keys),
                "",
            ) or ep_entries[0].get("thumbKey", "")
            parts_out.append(
                {
                    "id": sc["id"],
                    "code": sc.get("code") or "",
                    "title": sc.get("title") or sc.get("code") or f"Part {sc['id']}",
                    "description": _unescape_newlines(sc.get("description") or ""),
                    "coverKey": part_cov,
                    "episodes": ep_entries,
                }
            )
        if parts_out:
            ch_part = int(ch_obj.get("part") or (raw_ch[8] if len(raw_ch) > 8 and raw_ch[8] is not None else 1) or 1)
            ch_order = int(ch_obj.get("order") or (raw_ch[4] if len(raw_ch) > 4 and raw_ch[4] is not None else 0) or 0)
            ep_catalog_chapters.append(
                {
                    "id": ch_id,
                    "part": ch_part,
                    "order": ch_order,
                    "title": ch_obj.get("title") or f"Chapter {ch_id}",
                    "subtitle": ch_obj.get("subtitle") or "",
                    "description": _unescape_newlines(ch_obj.get("description") or ""),
                    "thumbKey": ch_thumb or parts_out[0]["coverKey"],
                    "parts": parts_out,
                }
            )

    ep_catalog_chapters.sort(key=lambda c: (int(c.get("part") or 1), int(c.get("order") or 0), int(c.get("id") or 0)))

    known_sub_ids = {int(sc["id"]) for sc in sub_chapters.values()}
    extra_ev_subs: List[dict] = []
    for sub_k, sub_eps in sorted(ep_by_sub.items(), key=lambda x: int(x[0]) if x[0].isdigit() else 9999999):
        if not sub_k.isdigit():
            continue
        sid_num = int(sub_k)
        if 200000 <= sid_num < 300000 and sid_num not in known_sub_ids:
            aid_guess = str(sid_num - 200000 + 1999)
            ep_first = sub_eps[0] if sub_eps else {}
            ev_title = str(ep_first.get("title") or "").strip()
            extra_ev_subs.append(
                {
                    "id": sid_num,
                    "code": f"EV-{sid_num - 200000}",
                    "title": ev_title or f"Event Story #{sid_num - 200000}",
                    "description": "",
                    "assetId": aid_guess,
                    "chapterGroupId": 0,
                    "releaseTs": 0,
                    "releaseDate": "",
                }
            )

    ep_catalog_events: List[dict] = []
    for sc in event_sub_chapters + extra_ev_subs:
        sc_eps = sorted(ep_by_sub.get(str(sc["id"]), []), key=lambda e: (int(e.get("order") or 0), int(e.get("id") or 0)))
        ep_entries = []
        for e in sc_eps:
            ent = _build_ep_entry(e)
            if ent:
                ep_entries.append(ent)
                grouped_ep_ids.add(ent["episodeId"])
        if not ep_entries:
            continue
        sc_aid = str(sc.get("assetId") or "").strip()
        part_cov = f"TMCB/{sc_aid}" if sc_aid and f"TMCB/{sc_aid}" in resolved_keys else ep_entries[0].get("thumbKey", "")
        ev_name = ep_entries[0].get("title") or sc.get("title") or sc.get("code") or f"Event {sc['id']}"
        ep_catalog_events.append(
            {
                "id": sc["id"],
                "code": sc.get("code") or "",
                "title": sc.get("title") or ev_name,
                "subtitle": ep_entries[0].get("subtitle") or ep_entries[0].get("title") or "",
                "description": _unescape_newlines(sc.get("description") or ""),
                "coverKey": part_cov,
                "releaseTs": int(sc.get("releaseTs") or 0),
                "releaseDate": str(sc.get("releaseDate") or ""),
                "episodes": ep_entries,
            }
        )

    ep_catalog_events.sort(
        key=lambda p: (
            int(p.get("releaseTs") or 0) or 9999999999,
            int(p.get("id") or 0),
        )
    )

    ep_catalog_char: List[dict] = []
    ep_catalog_dates: List[dict] = []
    ep_catalog_mem_cards: List[dict] = []
    ep_catalog_other: List[dict] = []

    for ep in sorted(episodes.values(), key=lambda e: int(e.get("id") or 0)):
        eid = int(ep.get("id") or 0)
        if eid in grouped_ep_ids:
            continue
        ent = _build_ep_entry(ep)
        if not ent:
            continue
        raw_ep = ep.get("raw") or []
        ep_pref = eid // 10000
        if ep_pref == 40:
            cid = raw_ep[5] if len(raw_ep) > 5 else None
            ch_info = ctx.chars_by_id.get(cid, {}) if cid else {}
            bid = str(ch_info.get("baseId") or "")
            aid = str(ch_info.get("assetId") or "")
            hub_info = hubs_map.get(bid, {})
            portrait = next(
                (k for k in (f"ICV/{aid}" if aid else "", f"ICS/{aid}" if aid else "") if k and k in resolved_keys),
                hub_info.get("coverImage") or "",
            )
            ep_sc_pair = ctx.ep_scenes_info(ep)
            ent.update(
                {
                    "category": "character",
                    "charId": cid,
                    "baseId": bid,
                    "charName": ch_info.get("name") or "",
                    "charVariant": ch_info.get("variantTitle") or "",
                    "teamId": hub_info.get("teamId") or "",
                    "teamName": hub_info.get("teamName") or "",
                    "emblemKey": hub_info.get("emblemKey") or "",
                    "charColor": hub_info.get("charColor") or hub_info.get("themeColor") or "#0092f8",
                    "themeColor": hub_info.get("themeColor") or "#0092f8",
                    "portraitKey": portrait,
                    "cgStorySceneId": ep_sc_pair.get("cgStorySceneId") or "",
                }
            )
            ep_catalog_char.append(ent)
        elif ep_pref == 61:
            m_ref = raw_ep[8] if len(raw_ep) > 8 else None
            m_ref_s = str(m_ref).strip() if m_ref is not None else ""
            date_order = int(m_ref_s[6:]) if (len(m_ref_s) > 6 and m_ref_s[6:].isdigit()) else 0
            ch_info, bid, card_aid, char_var = resolve_date_card_owner(ctx, ep, m_ref_s, ent)
            hub_info = hubs_map.get(bid, {})
            char_nm = (ch_info.get("name") if ch_info else "") or hub_info.get("name") or ""
            card_aid_real = (ch_info.get("assetId") if ch_info else "") or (card_aid if len(card_aid) == 6 and card_aid.isdigit() else "")
            card_rar = (ch_info.get("rarity") if ch_info else "") or (
                {"1": "R", "2": "SR", "3": "SSR"}.get(card_aid_real[3], "") if len(card_aid_real) == 6 else ""
            )
            portrait = next(
                (
                    k
                    for k in (
                        f"ICS/{card_aid_real}" if card_aid_real else "",
                        f"ICV/{card_aid_real}" if card_aid_real else "",
                        hub_info.get("avatarKey") or "",
                        hub_info.get("coverImage") or "",
                    )
                    if k and k in resolved_keys
                ),
                "",
            )
            if not ent.get("thumbKey") and card_aid_real:
                ent["thumbKey"] = next(
                    (k for k in (f"TMB/{card_aid_real}", f"ICV/{card_aid_real}", f"ICS/{card_aid_real}") if k in resolved_keys),
                    "",
                )
            ent.update(
                {
                    "category": "date",
                    "baseId": bid,
                    "cardAssetId": card_aid,
                    "dateOrder": date_order,
                    "charName": char_nm,
                    "charVariant": char_var,
                    "rarity": card_rar,
                    "teamId": hub_info.get("teamId") or "",
                    "teamName": hub_info.get("teamName") or "",
                    "emblemKey": hub_info.get("emblemKey") or "",
                    "themeColor": hub_info.get("themeColor") or "#0092f8",
                    "portraitKey": portrait,
                }
            )
            ep_catalog_dates.append(ent)
        elif ep_pref == 50:
            m_ref = raw_ep[7] if len(raw_ep) > 7 else None
            m_ref_s = str(m_ref).strip() if m_ref is not None else ""
            m_rec = ctx.mem_ep_by_eid.get(eid) or ctx.mem_ep_by_asset.get(m_ref_s) or {}
            mc_obj = (
                ctx.unique_mcs.get(m_ref_s)
                or ctx.memories_by_id.get(m_ref_s)
                or ctx.mc_payload_by_asset.get(next((a for a in (m_rec.get("stillAssetIds") or []) if a in ctx.mc_payload_by_asset), ""), None)
                or {}
            )
            m_aid = str(mc_obj.get("assetId") or next((a for a in (m_rec.get("stillAssetIds") or []) if f"TMB/{a}" in resolved_keys), "")).strip()
            if m_aid and not ent.get("thumbKey") and f"TMB/{m_aid}" in resolved_keys:
                ent["thumbKey"] = f"TMB/{m_aid}"
            m_bids = list(m_rec.get("resolvedBaseIds") or m_rec.get("baseIds") or ctx.mc_resolved_bids_by_id.get(m_ref_s, []))
            m_names = [hubs_map[b]["name"] for b in m_bids if b in hubs_map]
            if not m_names:
                m_names = list(m_rec.get("resolvedNpcNames") or m_rec.get("npcNames") or ctx.mc_npc_names_by_id.get(m_ref_s, []))
            rar_n = int(mc_obj.get("rarity") or 1)
            rar_l = "SR" if rar_n == 1 else ("SSR" if rar_n == 3 else "")
            ep_sc_pair = ctx.ep_scenes_info(ep)
            ent.update(
                {
                    "category": "memory_card",
                    "baseId": m_bids[0] if m_bids else "",
                    "baseIds": m_bids,
                    "charName": ", ".join(m_names),
                    "charVariant": mc_obj.get("title") or ent.get("subtitle") or "",
                    "cardAssetId": m_aid,
                    "rarity": rar_l,
                    "cgStorySceneId": ep_sc_pair.get("cgStorySceneId") or "",
                }
            )
            ep_catalog_mem_cards.append(ent)
        else:
            ent["category"] = "other"
            ep_catalog_other.append(ent)

    # Attach per-card 610xxx Date episodes onto each Character Card variant in hubs
    date_eps_by_card_aid: Dict[str, List[dict]] = {}
    for mep in ep_catalog_dates:
        ca = mep.get("cardAssetId") or ""
        if ca and len(ca) == 6 and ca.isdigit():
            date_eps_by_card_aid.setdefault(ca, []).append(
                {
                    "episodeId": mep["episodeId"],
                    "sceneId": mep["sceneId"],
                    "dateOrder": mep.get("dateOrder") or mep.get("order") or 0,
                    "title": mep.get("subtitle") or mep.get("title") or mep["sceneId"],
                }
            )
    for dep_list in date_eps_by_card_aid.values():
        dep_list.sort(key=lambda x: (x["dateOrder"], x["episodeId"]))
    for h_obj in ctx.character_hubs:
        for v_obj in h_obj.get("variants", []):
            va = str(v_obj.get("assetId") or "")
            if va and va in date_eps_by_card_aid:
                v_obj["dateEpisodes"] = date_eps_by_card_aid[va]

    ep_catalog_char.sort(
        key=lambda e: (
            *ctx.char_rank(e.get("baseId")),
            int(e.get("charId") or 0),
            int(e.get("order") or 0),
            int(e.get("episodeId") or 0),
        )
    )
    ep_catalog_dates.sort(
        key=lambda e: (
            *ctx.char_rank(e.get("baseId")),
            str(e.get("cardAssetId") or ""),
            int(e.get("dateOrder") or 0),
            int(e.get("episodeId") or 0),
        )
    )
    ep_catalog_mem_cards.sort(key=lambda e: int(e.get("episodeId") or 0))

    ctx.episode_catalog = {
        "chapters": ep_catalog_chapters,
        "eventParts": ep_catalog_events,
        "characterEpisodes": ep_catalog_char,
        "dateEpisodes": ep_catalog_dates,
        "memoryCardEpisodes": ep_catalog_mem_cards,
        "memoryEpisodes": ep_catalog_dates + ep_catalog_mem_cards,
        "otherEpisodes": ep_catalog_other,
    }
