"""Strict Memory Card attribution, Squad Memory matching, and unlinked 50xxxx synthesis."""

from __future__ import annotations

import re
from typing import Dict, List, Optional, Set, Tuple

from indexing.constants import _unescape_newlines
from indexing.context import BuildContext

_VERIFIED_SOLO_MC_BID = {
    "10012": "104",  # See You Anew (TMB/10015) -> Shirona Ichijo
    "10016": "141",  # Bumbling Chairwoman (TMB/10019) -> Carina Gentile
    "10026": "147",  # Keep It a Secret from Gina (TMB/10028) -> Nina Mishina
    "10029": "117",  # From the Child I Used to Be (TMB/10031) -> Evi Leenhardt
}


def build_memory_cards(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    hubs_map = ctx.hubs_map
    teams = ctx.teams
    chars_by_asset = ctx.chars_by_asset
    unique_mcs = ctx.unique_mcs

    # Exact MasterData tag=37 category/rarity mapping (verified against tag=183 & tag=53):
    #   r[1]==1 (10xxx, s200xxx) => SR Memory
    #   r[1]==2 (20xxx, c<charAssetId>) => Character Bond Memory (inherits SSR from parent Character Card)
    #   r[1]==3 (30xxx, s300xxx) => SSR Memory
    team_members_by_tid: Dict[str, List[str]] = {}
    for bid_k, h_obj in hubs_map.items():
        if bid_k in ("155", "500", "501") or "&" in str(h_obj.get("name") or ""):
            continue
        tid_k = str(h_obj.get("teamId") or "")
        if tid_k and tid_k != "0":
            team_members_by_tid.setdefault(tid_k, []).append(bid_k)

    team_match_entries: List[Tuple[str, str, str, List[str]]] = []
    for tid_k, t_obj in teams.items():
        t_nm = (t_obj.get("name") or "").strip()
        t_mems = team_members_by_tid.get(str(tid_k), [])
        if t_nm and t_mems:
            team_match_entries.append((t_nm.lower(), str(tid_k), t_nm, t_mems))
            if t_nm.lower() == "strangers i":
                team_match_entries.append(("strangers", str(tid_k), t_nm, t_mems))
    team_match_entries.sort(key=lambda x: -len(x[0]))

    def _match_squad_memory(title_l: str, quote_l: str) -> Optional[Tuple[str, str, List[str]]]:
        for pat_l, g_tid, g_tnm, g_mems in team_match_entries:
            if re.search(rf"\b{re.escape(pat_l)}\b", title_l):
                return g_tid, g_tnm, g_mems
        if quote_l:
            for pat_l, g_tid, g_tnm, g_mems in team_match_entries:
                if pat_l != "strangers" and re.search(rf"\b{re.escape(pat_l)}\b", quote_l):
                    return g_tid, g_tnm, g_mems
        return None

    seen_mc_per_bid: Dict[str, Set[str]] = {}

    for mc in unique_mcs.values():
        ctx.check_cancel()
        mc_id_s = str(mc.get("id") or "")
        mc_aid = str(mc.get("assetId") or "").strip()
        art_key = f"TMB/{mc_aid}" if mc_aid and f"TMB/{mc_aid}" in resolved_keys else ""
        if not art_key:
            continue
        rar_num = int(mc.get("rarity") or 1)
        is_char_bond_mem = rar_num == 2
        if rar_num == 1:
            rar_lbl = "SR"
        elif rar_num == 3:
            rar_lbl = "SSR"
        else:
            parent_ch = chars_by_asset.get(mc_aid)
            rar_lbl = (parent_ch.get("rarity") if parent_ch else "") or "SSR"

        mep_match = None if is_char_bond_mem else (
            ctx.mem_ep_by_asset.get(mc_id_s)
            or (ctx.mem_ep_by_asset.get(mc_aid) if mc_aid not in unique_mcs else None)
        )
        still_match = None if is_char_bond_mem else ctx.bg_still_meta_by_aid.get(mc_aid)

        # Resolve linked Episode & H-CG assets first so we know accurately whether this card has H-CG
        if is_char_bond_mem:
            mc_ep = (
                (ctx.char_ep_by_cid.get(int(mc_aid)) if mc_aid.isdigit() else None)
                or (ctx.adult_ep_by_asset.get(f"c{mc_aid}") if mc_aid else None)
                or {}
            )
            mc_ep_acg_aids = ctx.acg_by_ep.get(int(mc_ep.get("episodeId") or 0), [])
            mc_hcg_spines: List[str] = []
            if mc_aid and f"SBSX/c{mc_aid}" in resolved_keys:
                mc_hcg_spines.append(f"SBSX/c{mc_aid}")
            for ac_a in mc_ep_acg_aids:
                cand_sp = f"SBSX/{ac_a}"
                if cand_sp in resolved_keys and cand_sp not in mc_hcg_spines:
                    mc_hcg_spines.append(cand_sp)
            mc_hcg_spine = mc_hcg_spines[0] if mc_hcg_spines else ""
            mc_adult_cg = (
                f"TCBX/c{mc_aid}"
                if mc_aid and f"TCBX/c{mc_aid}" in resolved_keys
                else next((f"TCBX/{ac_a}" for ac_a in mc_ep_acg_aids if f"TCBX/{ac_a}" in resolved_keys), "")
            )
            mc_spine_card = f"SBC/{mc_aid}" if mc_aid and f"SBC/{mc_aid}" in resolved_keys else ""
        else:
            mc_ep = (
                (mep_match["ep"] if mep_match else None)
                or ctx.mc_ep_by_ref.get(mc_id_s)
                or (
                    {
                        "storySceneId": still_match.get("sceneId", ""),
                        "cgStorySceneId": "",
                        "storyTitle": still_match.get("episodeTitle", ""),
                    }
                    if still_match and still_match.get("sceneId")
                    else {}
                )
            )
            acg_aids = mep_match["acgAssetIds"] if mep_match else []
            mc_hcg_spines = [f"SBSX/{a}" for a in acg_aids if f"SBSX/{a}" in resolved_keys]
            mc_hcg_spine = mc_hcg_spines[0] if mc_hcg_spines else ""
            mc_adult_cg = next((f"TCBX/{a}" for a in acg_aids if f"TCBX/{a}" in resolved_keys), "")
            mc_spine_card = ""

        has_mc_hcg = bool(mc_hcg_spines or mc_adult_cg)

        # Collect all character baseIds owning this memory card
        target_bids: List[str] = []
        for b_int in mc.get("baseIds") or []:
            bs = str(b_int)
            if bs in hubs_map and bs not in target_bids:
                target_bids.append(bs)
        sb_raw = str(mc.get("singleBaseId") or 0)
        if sb_raw in hubs_map and sb_raw not in target_bids:
            target_bids.append(sb_raw)
        if not target_bids and is_char_bond_mem and mc_aid.isdigit() and len(mc_aid) == 6 and mc_aid[:3] in hubs_map:
            target_bids.append(mc_aid[:3])

        is_group_card = False
        group_team_id = ""
        group_team_name = ""
        title_low = (mc.get("title") or "").lower()
        quote_low = (mc.get("quote") or "").lower()

        if not is_char_bond_mem and not has_mc_hcg and not target_bids:
            sq_hit = _match_squad_memory(title_low, quote_low)
            if sq_hit:
                group_team_id, group_team_name, g_mems = sq_hit
                is_group_card = True
                target_bids.extend(g_mems)

        if not target_bids and mep_match and mep_match["baseIds"]:
            target_bids.extend(mep_match["baseIds"])
        # Only trust Event/Story background-still cast when it is strictly a 1-heroine solo scene.
        if not target_bids and still_match and len(still_match.get("baseIds") or []) == 1:
            target_bids.extend(still_match["baseIds"])
        if not target_bids and not is_char_bond_mem and not is_group_card:
            ep_sub_low = ((mep_match or {}).get("ep", {}).get("storyTitle") or "").lower()
            clean_title = re.sub(
                r"\b(?:from|is|for|with|about)\s+[a-z]+(?:'s|’s)?\b",
                "",
                f"{title_low} {ep_sub_low}",
            )
            for tok, b_hit in ctx.unique_name_to_bid.items():
                if re.search(rf"\b{re.escape(tok)}(?:'s|’s|s)?\b", clean_title) and b_hit not in target_bids:
                    target_bids.append(b_hit)
            if not target_bids and quote_low and not re.search(r"\b(i|i'm|i'll|i've|my|me|we|we're|you|your)\b", quote_low):
                for tok, b_hit in ctx.unique_name_to_bid.items():
                    if re.search(rf"\b{re.escape(tok)}(?:'s|’s|s)?\b", quote_low) and b_hit not in target_bids:
                        target_bids.append(b_hit)

        # Resolve NPC starring cast STRICTLY from verified episode script asset IDs.
        # Auto-promote any verified NPC name whose token uniquely matches a playable hub (e.g. Claudia Vagner -> 165).
        target_npcs: List[str] = []
        if not target_bids and not is_char_bond_mem and not is_group_card:
            for nm_n in (mep_match or {}).get("npcNames") or []:
                if not nm_n or ":" in nm_n or '"' in nm_n:
                    continue
                promo_hits = {
                    ctx.unique_name_to_bid[w]
                    for w in re.findall(r"[a-z]{3,}", nm_n.lower())
                    if w in ctx.unique_name_to_bid
                }
                if len(promo_hits) == 1:
                    pb = next(iter(promo_hits))
                    if pb not in target_bids:
                        target_bids.append(pb)
                elif nm_n not in target_npcs:
                    target_npcs.append(nm_n)

        # Minimal verified solo-owner fallback ONLY when all other sources lack a match.
        if not target_bids and not target_npcs and not is_char_bond_mem and not is_group_card:
            verified_bid = _VERIFIED_SOLO_MC_BID.get(mc_id_s)
            if verified_bid and verified_bid in hubs_map:
                target_bids.append(verified_bid)

        if target_bids:
            ctx.mc_resolved_bids_by_id[mc_id_s] = list(target_bids)
            if mc_aid:
                ctx.mc_resolved_bids_by_asset[mc_aid] = list(target_bids)
            if mep_match:
                mep_match["resolvedBaseIds"] = list(target_bids)
        if target_npcs:
            ctx.mc_npc_names_by_id[mc_id_s] = list(target_npcs)
            if mc_aid:
                ctx.mc_npc_names_by_asset[mc_aid] = list(target_npcs)
            if mep_match:
                mep_match["resolvedNpcNames"] = list(target_npcs)
        if is_group_card and mc_aid:
            ctx.mc_group_by_asset[mc_aid] = (group_team_id, group_team_name)

        mc_payload = {
            "id": mc.get("id"),
            "assetId": mc_aid,
            "rarity": rar_num,
            "rarityLabel": rar_lbl,
            "isCharBondMemory": is_char_bond_mem,
            "isGroupCard": is_group_card,
            "groupTeamId": group_team_id,
            "groupTeamName": group_team_name,
            "title": mc.get("title") or f"Memory {mc_aid}",
            "quote": _unescape_newlines(mc.get("quote") or ""),
            "artKey": art_key,
            "keyArtKey": art_key,
            "spineCardKey": mc_spine_card,
            "hcgSpineKey": mc_hcg_spine,
            "hcgSpineKeys": mc_hcg_spines,
            "adultCgKey": mc_adult_cg,
            "episodeSceneId": mc_ep.get("storySceneId", ""),
            "storySceneId": mc_ep.get("storySceneId", ""),
            "cgStorySceneId": mc_ep.get("cgStorySceneId", ""),
            "storyTitle": mc_ep.get("storyTitle", ""),
            "baseIds": list(target_bids),
            "npcNames": list(target_npcs),
            "skills": list(mc.get("skills") or []),
            "traits": list(mc.get("traits") or []),
        }
        ctx.all_memory_cards.append(dict(mc_payload))
        if mc_aid:
            ctx.mc_payload_by_asset[mc_aid] = mc_payload
        for sp_k_mc in mc_hcg_spines:
            if sp_k_mc not in ctx.hcg_spine_to_mc:
                ctx.hcg_spine_to_mc[sp_k_mc] = (list(target_bids), dict(mc_payload))
        if not target_bids:
            continue
        for sb in target_bids:
            seen = seen_mc_per_bid.setdefault(sb, set())
            dedup_k = mc_id_s or mc_aid
            if dedup_k in seen:
                continue
            seen.add(dedup_k)
            hubs_map[sb]["memoryCards"].append(dict(mc_payload))

    _synthesize_unlinked_memory_cards(ctx, seen_mc_per_bid)


def _synthesize_unlinked_memory_cards(
    ctx: BuildContext, seen_mc_per_bid: Dict[str, Set[str]]
) -> None:
    """Auto-synthesize Memory Cards for unlinked 50xxxx Memory Episodes present in R2 / scenes-jp."""
    resolved_keys = ctx.resolved_keys
    hubs_map = ctx.hubs_map

    linked_mem_scene_ids: Set[str] = set()
    for existing_mc in ctx.all_memory_cards:
        for s_k in ("storySceneId", "cgStorySceneId", "episodeSceneId"):
            sv = str(existing_mc.get(s_k) or "").strip()
            if sv:
                linked_mem_scene_ids.add(sv)

    for eid_u, mrec_u in sorted(ctx.mem_ep_by_eid.items()):
        ep_u = mrec_u.get("ep") or {}
        st_sid = str(ep_u.get("storySceneId") or "").strip()
        cg_sid = str(ep_u.get("cgStorySceneId") or "").strip()
        if (st_sid and st_sid in linked_mem_scene_ids) or (cg_sid and cg_sid in linked_mem_scene_ids):
            continue
        still_aids_u = [a for a in (mrec_u.get("stillAssetIds") or []) if f"TMB/{a}" in resolved_keys]
        acg_aids_u = list(mrec_u.get("acgAssetIds") or [])
        hcg_spines_u = [f"SBSX/{a}" for a in acg_aids_u if f"SBSX/{a}" in resolved_keys]
        adult_cg_u = next((f"TCBX/{a}" for a in acg_aids_u if f"TCBX/{a}" in resolved_keys), "")
        has_script_u = bool(ctx.frames_for_discovery(st_sid) or ctx.frames_for_discovery(cg_sid))
        mc_aid_u = still_aids_u[0] if still_aids_u else ""
        art_key_u = f"TMB/{mc_aid_u}" if mc_aid_u else (adult_cg_u or "")
        if not (art_key_u or hcg_spines_u or has_script_u):
            continue

        synth_id = f"ep_{eid_u}"
        is_ssr_u = any(sp.startswith("SBSX/s3") for sp in hcg_spines_u)
        rar_num_u = 3 if is_ssr_u else 1
        rar_lbl_u = "SSR" if is_ssr_u else "SR"
        bids_u = [b for b in (mrec_u.get("baseIds") or []) if b in hubs_map]
        npcs_u = list(mrec_u.get("npcNames") or []) if not bids_u else []
        title_u = str(ep_u.get("storyTitle") or "").strip() or f"Memory {eid_u}"

        synth_mc = {
            "id": synth_id,
            "assetId": mc_aid_u or str(eid_u),
            "rarity": rar_num_u,
            "rarityLabel": rar_lbl_u,
            "isCharBondMemory": False,
            "isGroupCard": False,
            "groupTeamId": "",
            "groupTeamName": "",
            "isSynthesized": True,
            "title": title_u,
            "quote": "",
            "artKey": art_key_u,
            "keyArtKey": art_key_u,
            "spineCardKey": "",
            "hcgSpineKey": hcg_spines_u[0] if hcg_spines_u else "",
            "hcgSpineKeys": hcg_spines_u,
            "adultCgKey": adult_cg_u,
            "episodeSceneId": st_sid,
            "storySceneId": st_sid,
            "cgStorySceneId": cg_sid,
            "storyTitle": title_u,
            "baseIds": bids_u,
            "npcNames": npcs_u,
            "skills": [],
            "traits": [],
        }
        ctx.all_memory_cards.append(dict(synth_mc))
        if mc_aid_u:
            ctx.mc_payload_by_asset.setdefault(mc_aid_u, synth_mc)
            ctx.memory_cards_by_asset.setdefault(
                mc_aid_u,
                {"id": synth_id, "assetId": mc_aid_u, "rarity": rar_num_u, "title": title_u, "singleBaseId": 0},
            )
            if bids_u:
                ctx.mc_resolved_bids_by_asset[mc_aid_u] = list(bids_u)
            if npcs_u:
                ctx.mc_npc_names_by_asset[mc_aid_u] = list(npcs_u)
        if bids_u:
            ctx.mc_resolved_bids_by_id[synth_id] = list(bids_u)
            mrec_u["resolvedBaseIds"] = list(bids_u)
        if npcs_u:
            ctx.mc_npc_names_by_id[synth_id] = list(npcs_u)
            mrec_u["resolvedNpcNames"] = list(npcs_u)
        for sp_k_u in hcg_spines_u:
            if sp_k_u not in ctx.hcg_spine_to_mc:
                ctx.hcg_spine_to_mc[sp_k_u] = (list(bids_u), dict(synth_mc))
        for sb_u in bids_u:
            seen_u = seen_mc_per_bid.setdefault(sb_u, set())
            if synth_id not in seen_u:
                seen_u.add(synth_id)
                hubs_map[sb_u]["memoryCards"].append(dict(synth_mc))
