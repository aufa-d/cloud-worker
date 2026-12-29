"""Team auto-theme resolution, Unified Character Hub scaffolding, character variants, and name maps."""

from __future__ import annotations

import re
from typing import Dict, List, Set

from indexing.constants import SQUAD_THEMES, _natural_sort_key, _unescape_newlines
from indexing.context import BuildContext


def build_teams_and_hubs(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    teams = ctx.teams
    bases = ctx.bases
    md = ctx.md

    # Enrich teams with verified official emblemKey (TTE), logoKey (TTL), and automatic themeColor
    for tid_raw, tinfo in teams.items():
        tid_s = str(tid_raw)
        sq = SQUAD_THEMES.get(tid_s, {})
        e_asset = str(tinfo.get("emblemAssetId") or "")
        e_base = sq.get("emblem") or (f"TTE/{e_asset}" if e_asset else "")
        l_base = sq.get("logo") or (f"TTL/{e_asset}" if e_asset else "")
        e_key = ctx.resolve_tex(e_base)
        l_key = ctx.resolve_tex(l_base)
        t_col = sq.get("color") or ""
        if not t_col:
            ctx.auto_team_ids.add(tid_s)
            # Automatically derive official squad theme color from TTE emblem (fallback TTL logo)
            for tex_k in (e_key, l_key):
                if not tex_k:
                    continue
                auto_acc, _ = ctx.extract_asset_palette(tex_k, "", for_emblem=True)
                if auto_acc and auto_acc.lower() != "#0092f8":
                    t_col = auto_acc
                    break
        if not t_col:
            t_col = "#0092f8"
        tinfo["emblemKey"] = e_key
        tinfo["logoKey"] = l_key
        tinfo["themeColor"] = t_col
        ctx.team_theme_map[tid_s] = {"emblemKey": e_key, "logoKey": l_key, "themeColor": t_col}

    # Build Unified Character Hubs (one hub per Base Character + rich Wiki Infobox fields)
    for bid_str, b in bases.items():
        tid = str(b.get("teamId") or 0)
        tinfo = teams.get(tid, {})
        ttm = ctx.team_theme_map.get(tid, {})
        sq_fb = SQUAD_THEMES.get(tid, {})
        tname = tinfo.get("name") or ("Collab / Extra" if int(bid_str) >= 130 else "General")
        bg_aid_ch = str(b.get("bgAssetId") or "").strip()
        nameplate_key = next(
            (k for k in (f"TCNP/{bid_str}", f"TCNP/{bg_aid_ch}" if bg_aid_ch else "") if k and k in resolved_keys),
            "",
        )
        avatar_cands = [
            f"ICS/{bid_str}301",
            f"ICS/{bid_str}302",
            f"ICS/{bid_str}201",
            f"ICS/{bid_str}101",
            f"ICS/{bid_str}001c",
        ]
        avatar_key = next((k for k in avatar_cands if k in resolved_keys), "")
        if not avatar_key:
            pref_ics = f"ICS/{bid_str}"
            avatar_key = next((k for k in sorted(resolved_keys, key=_natural_sort_key) if k.startswith(pref_ics)), "")
        ctx.hubs_map[bid_str] = {
            "baseId": bid_str,
            "name": b["name"],
            "nameRuby": b.get("nameRuby", ""),
            "teamId": tid,
            "teamName": tname,
            "emblemKey": ttm.get("emblemKey") or ctx.resolve_tex(sq_fb.get("emblem", "")),
            "logoKey": ttm.get("logoKey") or ctx.resolve_tex(sq_fb.get("logo", "")),
            "themeColor": ttm.get("themeColor") or sq_fb.get("color") or "#0092f8",
            "nameplateKey": nameplate_key,
            "avatarKey": avatar_key,
            "schoolName": b.get("schoolName", ""),
            "birthday": b.get("birthday", ""),
            "height": b.get("height", ""),
            "birthPlace": b.get("birthPlace", ""),
            "favorite": b.get("favorite", ""),
            "hobby": b.get("hobby", ""),
            "bio": _unescape_newlines(b.get("bio", "")),
            "coverImage": None,
            "variants": [],
            "memoryCards": [],
            "spines": [],
            "illustrations": [],
            "voiceBanks": [],
            "sfxKeys": [],
            "homeScenarios": [],
            "scenes": [],
            "talks": [],
        }

    for ep in ctx.episodes.values():
        eid_int = int(ep["id"])
        raw_ep = ep.get("raw") or []
        if eid_int // 10000 == 40 and len(raw_ep) > 5 and raw_ep[5] is not None:
            try:
                cid_val = int(raw_ep[5])
                if cid_val not in ctx.char_ep_by_cid:
                    ctx.char_ep_by_cid[cid_val] = ctx.ep_scenes_info(ep)
            except (TypeError, ValueError):
                pass
        if len(raw_ep) > 7 and raw_ep[7] is not None:
            m_ref = str(raw_ep[7])
            if m_ref not in ctx.mc_ep_by_ref:
                ctx.mc_ep_by_ref[m_ref] = ctx.ep_scenes_info(ep)

    for astem, ad_info in ctx.adult_by_asset.items():
        ep_id_ad = ad_info.get("episodeId")
        ep_obj = ctx.episodes.get(str(ep_id_ad)) if ep_id_ad else None
        if ep_obj:
            ctx.adult_ep_by_asset[astem] = ctx.ep_scenes_info(ep_obj)

    # Build exact MasterData tag=183 (adult_cgs) episodeId -> ordered CG assetIds lookup (adult first)
    for ac_obj in sorted(
        md.get("adult_cgs", {}).values(),
        key=lambda x: (0 if x.get("isAdult") else 1, _natural_sort_key(str(x.get("id") or ""))),
    ):
        ep_i = int(ac_obj.get("episodeId") or 0)
        ac_aid = str(ac_obj.get("assetId") or "").strip()
        if ep_i and ac_aid:
            lst = ctx.acg_by_ep.setdefault(ep_i, [])
            if ac_aid not in lst:
                lst.append(ac_aid)

    for ch in md.get("characters", {}).values():
        bid_str = str(ch["baseId"])
        if bid_str not in ctx.hubs_map:
            continue
        aid = str(ch.get("assetId") or "").strip()
        raw_ch = ch.get("raw") or []
        alt_stand = str(raw_ch[9] or "").strip() if len(raw_ch) > 9 else ""
        card_art_key = next((k for k in (f"ICV/{aid}", f"ICS/{aid}") if aid and k in resolved_keys), "")
        key_art_key = f"TMB/{aid}" if aid and f"TMB/{aid}" in resolved_keys else ""
        icon_key = f"ICS/{aid}" if aid and f"ICS/{aid}" in resolved_keys else ""
        portrait_key = f"ICV/{aid}" if aid and f"ICV/{aid}" in resolved_keys else icon_key
        spine_card_key = f"SBC/{aid}" if aid and f"SBC/{aid}" in resolved_keys else ""
        spine_stand_key = next(
            (k for k in (f"SCS/{aid}", f"SCS/{alt_stand}" if alt_stand else "") if k and k in resolved_keys),
            "",
        )
        spine_skill_key = f"SBES/{aid}" if aid and f"SBES/{aid}" in resolved_keys else ""
        spine_cockpit_key = f"SBCV/{aid}" if aid and f"SBCV/{aid}" in resolved_keys else ""
        spine_sd_key = next(
            (k for k in (f"SBM/{aid}_F", f"SSD/{aid}") if aid and k in resolved_keys),
            "",
        )
        ep_match = ctx.char_ep_by_cid.get(int(ch["id"])) or (ctx.adult_ep_by_asset.get(f"c{aid}") if aid else None) or {}
        ep_acg_aids = ctx.acg_by_ep.get(int(ep_match.get("episodeId") or 0), [])
        hcg_spine_keys: List[str] = []
        if aid and f"SBSX/c{aid}" in resolved_keys:
            hcg_spine_keys.append(f"SBSX/c{aid}")
        for ac_a in ep_acg_aids:
            cand_sp = f"SBSX/{ac_a}"
            if cand_sp in resolved_keys and cand_sp not in hcg_spine_keys:
                hcg_spine_keys.append(cand_sp)
        hcg_spine_key = hcg_spine_keys[0] if hcg_spine_keys else ""
        # Only use real full-res 1920x1080 TCBX H-CG stills (never 300x168 TSTX thumbnails)
        adult_cg_key = (
            f"TCBX/c{aid}"
            if aid and f"TCBX/c{aid}" in resolved_keys
            else next((f"TCBX/{ac_a}" for ac_a in ep_acg_aids if f"TCBX/{ac_a}" in resolved_keys), "")
        )
        stats_obj = None
        if len(raw_ch) >= 37 and isinstance(raw_ch[18], (int, float)):
            stats_obj = {
                "hpBase": int(raw_ch[18]),
                "hpMax": int(raw_ch[19]),
                "atkBase": int(raw_ch[20]),
                "atkMax": int(raw_ch[21]),
                "defBase": int(raw_ch[22]),
                "defMax": int(raw_ch[23]),
                "spdBase": int(raw_ch[24]),
                "spdMax": int(raw_ch[25]),
                "powerBase": int(raw_ch[35]),
                "powerMax": int(raw_ch[36]),
            }
        ctx.hubs_map[bid_str]["variants"].append(
            {
                "id": ch["id"],
                "title": ch.get("variantTitle") or "Default",
                "assetId": aid,
                "rarity": ch.get("rarity", ""),
                "attribute": ch.get("attribute", ""),
                "role": ch.get("role", ""),
                "combatType": ch.get("combatType", ""),
                "position": ch.get("position", ""),
                "cardArtKey": card_art_key,
                "keyArtKey": key_art_key,
                "iconKey": icon_key,
                "portraitKey": portrait_key,
                "spineCardKey": spine_card_key,
                "spineStandKey": spine_stand_key,
                "spineSkillKey": spine_skill_key,
                "spineCockpitKey": spine_cockpit_key,
                "spineSdKey": spine_sd_key,
                "hcgSpineKey": hcg_spine_key,
                "hcgSpineKeys": hcg_spine_keys,
                "adultCgKey": adult_cg_key,
                "storySceneId": ep_match.get("storySceneId", ""),
                "cgStorySceneId": ep_match.get("cgStorySceneId", ""),
                "storyTitle": ep_match.get("storyTitle", ""),
                "stats": stats_obj,
            }
        )

    # Build unique name-token -> baseId lookup (unambiguous first names >= 3 chars & surnames >= 4 chars)
    # so both scene SpeakerNames and uncached Memory Card quotes/titles resolve accurately (including 2-heroine cards).
    name_tok_hits: Dict[str, List[str]] = {}
    for bid_k, h_obj in ctx.hubs_map.items():
        ctx.check_cancel()
        nm = (h_obj.get("name") or "").strip()
        if not nm or "&" in nm:
            continue
        parts_nm = [re.sub(r"[^a-z]", "", p.lower()) for p in re.split(r"[\s/()]+", nm) if p.strip()]
        for idx_p, tok in enumerate(parts_nm):
            if (idx_p == 0 and len(tok) >= 3) or (idx_p > 0 and len(tok) >= 4):
                if bid_k not in name_tok_hits.setdefault(tok, []):
                    name_tok_hits[tok].append(bid_k)
    # Filter common English words that could collide with short 3-letter names
    stop_toks = {
        "the", "and", "for", "you", "her", "his", "she", "are", "all",
        "new", "day", "one", "two", "may", "can", "way", "out", "now", "our",
    }
    ctx.unique_name_to_bid = {
        tok: bids[0]
        for tok, bids in name_tok_hits.items()
        if len(bids) == 1 and tok not in stop_toks
    }

    # Build strict NPC name lookup by exact assetId ONLY (e.g. "n10009" -> "Claudia Vagner").
    # NEVER guess NPC ownership by matching random title words against boss/variant names!
    # Also auto-promote any NPC asset whose verified name uniquely matches an existing playable
    # Character Hub (e.g. Claudia Vagner n10009 -> playable Claudia Wagner 165).
    for n_aid, n_obj in (ctx.npc_profiles or {}).items():
        n_nm = str((n_obj or {}).get("name") or "").strip()
        if not n_nm or ":" in n_nm or '"' in n_nm:
            continue
        aid_s = str(n_aid)
        ctx.npc_name_by_asset[aid_s] = n_nm
        matched_bids = {
            ctx.unique_name_to_bid[w]
            for w in re.findall(r"[a-z]{3,}", n_nm.lower())
            if w in ctx.unique_name_to_bid
        }
        if len(matched_bids) == 1:
            ctx.npc_asset_to_bid[aid_s] = next(iter(matched_bids))

    # Auto-learn unique JP speaker names -> playable baseId from JP scene frames & unreleased chars
    jp_name_hits: Dict[str, Set[str]] = {}
    for _d_sid, _d_frs in ctx.all_discovery_scene_items():
        for _fr_u in _d_frs:
            _cfg_u = _fr_u.get("config") or {}
            _ph_u = _cfg_u.get("Phrase") or {}
            _spk_u = re.sub(r"</?(?:color|material|size)[^>]*>", "", str(_ph_u.get("SpeakerName") or ""), flags=re.I).strip()
            if not _spk_u or _spk_u.startswith("%") or _spk_u in ("???", "？？？", "一同", "指揮官"):
                continue
            _spks_u = [s for s in (_ph_u.get("Speakers") or []) if isinstance(s, int) and 1 <= s <= 5]
            _has_jp = bool(re.search(r"[\u3040-\u30ff\u4e00-\u9fff]", _spk_u))
            if _has_jp:
                _log_a = str(_ph_u.get("LogCharacterAssetId") or "").strip()
                if len(_log_a) >= 6 and _log_a[:3].isdigit() and _log_a[:3] in ctx.hubs_map:
                    jp_name_hits.setdefault(_spk_u, set()).add(_log_a[:3])
            if len(_spks_u) == 1:
                _slot_u = _cfg_u.get(f"Character{_spks_u[0]}") or {}
                _aid_u = str(_slot_u.get("AssetId") or "").strip()
                if len(_aid_u) >= 6 and _aid_u[:3].isdigit():
                    if _aid_u[:3] in ctx.hubs_map and _has_jp:
                        jp_name_hits.setdefault(_spk_u, set()).add(_aid_u[:3])
                    elif _aid_u[:3] not in bases:
                        _ubid = _aid_u[:3]
                        _prev_u = ctx.discovered_unreleased_char_names.get(_ubid, "")
                        if not _prev_u or (re.search(r"[A-Za-z]", _spk_u) and not re.search(r"[A-Za-z]", _prev_u)):
                            ctx.discovered_unreleased_char_names[_ubid] = _spk_u
                elif _has_jp and _aid_u in ctx.npc_asset_to_bid:
                    jp_name_hits.setdefault(_spk_u, set()).add(ctx.npc_asset_to_bid[_aid_u])
    ctx.unique_jp_name_to_bid = {
        jp_nm: next(iter(bids))
        for jp_nm, bids in jp_name_hits.items()
        if len(bids) == 1
    }
