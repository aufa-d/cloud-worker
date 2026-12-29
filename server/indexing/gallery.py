"""Stage 4: Strict Gallery illustration categorization, Character Hub finalization, and rank sorting."""

from __future__ import annotations

import re
from typing import Dict, List, Set

from indexing.constants import (
    GALLERY_PREFIXES,
    RARITY_RANK,
    RE_ENEMY_STEM,
    RE_MEMORY_STEM,
    RE_NPC_STEM,
    SPINE_PREFIX_ORDER,
    _basic_cover_priority_key,
    _cover_priority_key,
    _extract_char_digits,
    _infer_base_id,
    _is_redundant_locale,
    _natural_sort_key,
)
from indexing.context import BuildContext
from indexing.scene_discovery import infer_story_subgroup_from_ep
from media_utils import native_filename_for_key


def build_illustrations_and_finalize_hubs(ctx: BuildContext) -> None:
    ctx.check_cancel()
    resolved_keys = ctx.resolved_keys
    bases = ctx.bases
    chars_by_asset = ctx.chars_by_asset
    hubs_map = ctx.hubs_map
    sub_by_asset = {str(sc.get("assetId") or ""): sc for sc in ctx.sub_chapters.values() if sc.get("assetId")}
    hub_ill_seen: Dict[str, Set[str]] = {}

    illustrations: List[dict] = []
    npc_assets: List[dict] = []
    enemy_assets: List[dict] = []

    for key in sorted(resolved_keys, key=_natural_sort_key):
        ctx.check_cancel()
        if "/" not in key or _is_redundant_locale(key):
            continue
        prefix, rest = key.split("/", 1)
        if prefix not in GALLERY_PREFIXES:
            continue
        cat_title, group = GALLERY_PREFIXES[prefix]
        stem = rest.rsplit(".", 1)[0]
        # FieldLegend bundles under BFA are RectTransform/GameObject layout templates with no textures
        if prefix == "BFA" and "fieldlegend" in re.sub(r"[\s_]+", "", stem.lower()):
            continue
        base_digits = _extract_char_digits(stem, prefix=prefix)
        bid = _infer_base_id(stem, chars_by_asset, bases, prefix=prefix)
        resolved_bids: List[str] = [bid] if bid and bid in bases else []
        title = stem
        subtitle = cat_title
        sub_group = ""
        sub_label = cat_title
        story_sub_group = ""
        is_adult = prefix == "TCBX" or (prefix == "TSTX" and bool(re.match(r"^[cs]\d+", stem, re.I)))
        native_name = native_filename_for_key(key, ".png")

        if prefix == "ICV" and RE_ENEMY_STEM.match(stem):
            group = "enemy"
            cat_title = "Enemy Sprites"
            sub_group = "enemy_sprite"
            sub_label = "Enemy Sprite"
            title = f"Enemy · {stem}"
            subtitle = f"Enemy Sprite · {key}"
            bid = None
            resolved_bids = []
            enemy_assets.append({"key": key, "stem": stem, "title": title, "nativeName": native_name})
        elif prefix == "ICV" and RE_NPC_STEM.match(stem):
            group = "portrait"
            sub_group = "npc_portrait"
            sub_label = "NPC Portrait"
            npc = ctx.npc_profiles.get(stem)
            alt = ctx.alt_forms.get(stem)
            bid = None
            resolved_bids = []
            if npc:
                title = npc["name"]
            elif alt and str(alt["baseId"]) in bases:
                title = f"{bases[str(alt['baseId'])]['name']} (NPC)"
            else:
                title = f"NPC · {stem}"
            subtitle = f"NPC Portrait · {key}"
            npc_assets.append({"key": key, "stem": stem, "title": title, "nativeName": native_name})
        elif prefix in ("TAB", "BFA"):
            bg_meta = ctx.bgs_by_asset.get(stem) or ctx.locs_by_asset.get(stem)
            title = (bg_meta.get("title") or bg_meta.get("name")) if bg_meta else stem
            sub_group = "adventure_bg" if prefix == "TAB" else "battle_bg"
            sub_label = "Adventure BG" if prefix == "TAB" else "Battle Stage"
            subtitle = f"{cat_title} · {key}"
            bid = None
            resolved_bids = []
        elif prefix in ("TMB", "ICV"):
            if prefix == "TMB" and RE_MEMORY_STEM.match(stem):
                # 5-digit TMB = Memory / Event CG Illustration; match strictly by assetId
                group = "memory"
                cat_title = "Memory Illustrations"
                card = ctx.memory_cards_by_asset.get(stem)
                still_meta = ctx.bg_still_meta_by_aid.get(stem)
                story_sub_group = (still_meta or {}).get("storySubGroup") or ""
                resolved_bids = []
                if card:
                    sb = str(card.get("singleBaseId") or 0)
                    if sb in bases and sb not in resolved_bids:
                        resolved_bids.append(sb)
                    for rb in ctx.mc_resolved_bids_by_id.get(str(card.get("id") or ""), []):
                        if rb in bases and rb not in resolved_bids:
                            resolved_bids.append(rb)
                for rb in ctx.mc_resolved_bids_by_asset.get(stem, []):
                    if rb in bases and rb not in resolved_bids:
                        resolved_bids.append(rb)
                if not card:
                    for rb in (still_meta or {}).get("baseIds", []):
                        if rb in bases and rb not in resolved_bids:
                            resolved_bids.append(rb)
                bid = resolved_bids[0] if resolved_bids else None
                sq_info = ctx.mc_group_by_asset.get(stem)
                npc_names_mc = (
                    ctx.mc_npc_names_by_id.get(str(card.get("id") or ""), [])
                    if card
                    else []
                ) or ctx.mc_npc_names_by_asset.get(stem, [])
                char_names_list = [bases[b]["name"] for b in resolved_bids[:2] if b in bases]
                if not char_names_list and npc_names_mc:
                    char_names_list = list(npc_names_mc[:2])
                char_names_lbl = ", ".join(char_names_list)
                ep_lbl = "" if card else ((still_meta or {}).get("episodeTitle") or "")
                if ep_lbl and char_names_lbl and ep_lbl.lower() in char_names_lbl.lower():
                    ep_lbl = ""
                rar_n = int(card.get("rarity") or 1) if card else 0
                if sq_info:
                    sub_group, sub_label = "squad_memory", "Squad Memory"
                    bid = None
                elif rar_n == 3:
                    sub_group, sub_label = "ssr_memory", "SSR Memory"
                elif rar_n == 2:
                    sub_group, sub_label = "bond_memory", "Bond Memory"
                elif rar_n == 1:
                    sub_group, sub_label = "sr_memory", "SR Memory"
                elif story_sub_group == "event_story":
                    sub_group, sub_label = "event_story", "Event Still"
                elif story_sub_group == "main_story":
                    sub_group, sub_label = "main_story", "Story Still"
                else:
                    # Unmatched 5-digit TMB without verified card or story link -> keep strictly uncategorized
                    sub_group, sub_label = "other_memory", "Uncategorized"
                if card:
                    title = card["title"] or f"Memory {stem}"
                elif ep_lbl:
                    title = ep_lbl
                else:
                    title = f"Memory {stem}"
                owner_lbl = sq_info[1] if sq_info else char_names_lbl
                sub_parts = [p for p in (owner_lbl, ep_lbl if ep_lbl and ep_lbl != title else "", sub_label, key) if p]
                subtitle = " · ".join(sub_parts)
            else:
                ch = chars_by_asset.get(base_digits) if base_digits else None
                sub_group = "card_art" if prefix == "TMB" else "standing_portrait"
                sub_label = "Card Key Art" if prefix == "TMB" else "Standing Portrait"
                if ch:
                    title = ch["name"]
                    subtitle = f"{ch.get('variantTitle') or cat_title} · {key}"
                elif bid and bid in bases:
                    title = bases[bid]["name"]
                    subtitle = f"{cat_title} · {key}"
        elif prefix == "TMCB":
            bid = None
            resolved_bids = []
            group = "episode_cover"
            cat_title = "Episode Chapter Covers"
            sc_info = sub_by_asset.get(stem)
            if sc_info:
                code_s = sc_info.get("code") or ""
                tit_s = sc_info.get("title") or ""
                title = f"{code_s} · {tit_s}" if code_s and tit_s and code_s != tit_s else (tit_s or code_s or f"Chapter Cover {stem}")
                sc_id_i = int(sc_info.get("id") or 0)
                if sc_info.get("chapterGroupId"):
                    sub_group, sub_label, story_sub_group = "main_story", "Main Story Cover", "main_story"
                elif 200000 <= sc_id_i < 300000:
                    sub_group, sub_label, story_sub_group = "event_story", "Event Story Cover", "event_story"
                else:
                    sub_group, sub_label = "other_cover", "Chapter Cover"
            else:
                title = f"Episode Cover · {stem}"
                sub_group, sub_label = "other_cover", "Chapter Cover"
            subtitle = f"{sub_label} · {key}"
        elif prefix == "TMGIB":
            bid = None
            resolved_bids = []
            group = "bg"
            sub_group = "stage_banner"
            sub_label = "Stage Banner"
            is_adult = False
            sb = ctx.stage_banners.get(stem)
            title = f"Stage Banner · Ch.{sb['chapterIdx']}-{sb['stageIdx']}" if sb else f"Story Banner · {stem}"
            subtitle = f"Stage Banner · {key}" if sb else f"Story Banner · {key}"
        elif prefix == "TFB":
            bid = None
            resolved_bids = []
            group = "bg"
            sub_group = "feature_banner"
            sub_label = "Feature Banner"
            title = stem.replace("/", " · ").replace("_", " ").title()
            subtitle = f"Feature Visual · {key}"
        elif prefix == "TQTB":
            bid = None
            resolved_bids = []
            group = "episode_cover"
            sub_group = "event_banner"
            sub_label = "Event Banner"
            story_sub_group = "event_story"
            title = f"Event Visual · {stem}"
            subtitle = f"Event Banner · {key}"
        elif prefix in ("TCBX", "TSTX"):
            acg = ctx.adult_by_asset.get(stem)
            ep_info = ctx.episodes.get(str(acg["episodeId"])) if acg and acg.get("episodeId") else None
            ch = chars_by_asset.get(base_digits) if base_digits else None
            mc_hcg_link = ctx.hcg_spine_to_mc.get(f"SBSX/{stem}")
            if not resolved_bids and mc_hcg_link and mc_hcg_link[0]:
                resolved_bids = [b for b in mc_hcg_link[0] if b in bases]
            if not resolved_bids and ep_info:
                ep_m_rec = ctx.mem_ep_by_eid.get(int(ep_info.get("id") or 0))
                if ep_m_rec:
                    ep_r_bids = ep_m_rec.get("resolvedBaseIds") or ep_m_rec.get("baseIds") or []
                    resolved_bids = [b for b in ep_r_bids if b in bases]
            if not bid and resolved_bids:
                bid = resolved_bids[0]
            bname = bases[bid]["name"] if bid and bid in bases else (ch["name"] if ch else "")
            if not is_adult and not acg:
                group = "char"
                cat_title = "Story Event CG"
            if is_adult:
                ep_id_i = int(ep_info.get("id") or 0) if ep_info else 0
                if ep_id_i // 10000 == 50 or stem.lower().startswith("s"):
                    sub_group, sub_label = "memory_hcg", "Memory H-CG"
                else:
                    sub_group, sub_label = "char_hcg", "Character H-CG"
            else:
                sg_cg = infer_story_subgroup_from_ep(ep_info)
                if sg_cg == "event_story":
                    sub_group, sub_label, story_sub_group = "event_story", "Event CG", "event_story"
                elif sg_cg == "main_story":
                    sub_group, sub_label, story_sub_group = "main_story", "Main Story CG", "main_story"
                else:
                    sub_group, sub_label, story_sub_group = "story_cg", "Story CG", "main_story"
            if ep_info:
                title = ep_info.get("subtitle") or ep_info.get("title") or stem
                subtitle = f"{bname + ' · ' if bname else ''}{sub_label} · {key}"
            elif bname:
                title = f"{bname} CG Still" if prefix == "TSTX" else f"{bname} H-CG"
                subtitle = f"{sub_label} · {key}"
            else:
                title = f"CG Still · {stem}" if prefix == "TSTX" else f"Event CG · {stem}"
                subtitle = f"{sub_label} · {key}"

        char_names_list = [bases[b]["name"] for b in resolved_bids if b in bases]
        if not char_names_list and prefix == "TMB" and stem in ctx.mc_npc_names_by_asset:
            char_names_list = list(ctx.mc_npc_names_by_asset[stem])
        elif not char_names_list and prefix in ("TCBX", "TSTX"):
            mc_hl_npc = ctx.hcg_spine_to_mc.get(f"SBSX/{stem}")
            if mc_hl_npc and mc_hl_npc[1] and mc_hl_npc[1].get("npcNames"):
                char_names_list = list(mc_hl_npc[1]["npcNames"])
        linked_mc_id = ""
        linked_char_aid = ""
        if prefix == "TMB" and stem in ctx.mc_payload_by_asset:
            linked_mc_id = str(ctx.mc_payload_by_asset[stem].get("id") or "")
        elif prefix in ("TCBX", "TSTX"):
            mc_hl = ctx.hcg_spine_to_mc.get(f"SBSX/{stem}")
            if mc_hl and mc_hl[1]:
                linked_mc_id = str(mc_hl[1].get("id") or "")
        if base_digits and base_digits in chars_by_asset and prefix in ("TMB", "ICV", "TCBX", "TSTX"):
            linked_char_aid = base_digits

        ill_obj = {
            "key": key,
            "prefix": prefix,
            "group": group,
            "subGroup": sub_group,
            "subLabel": sub_label,
            "storySubGroup": story_sub_group,
            "category": cat_title,
            "stem": stem,
            "nativeName": native_name,
            "baseId": bid or "",
            "baseIds": resolved_bids,
            "charNames": char_names_list,
            "memoryCardId": linked_mc_id,
            "charCardAssetId": linked_char_aid,
            "title": title,
            "subtitle": subtitle,
            "isAdult": is_adult,
        }
        illustrations.append(ill_obj)

        if group != "enemy":
            for rb in resolved_bids:
                if rb in hubs_map:
                    seen_ik = hub_ill_seen.setdefault(rb, set())
                    if key in seen_ik:
                        continue
                    seen_ik.add(key)
                    hubs_map[rb]["illustrations"].append(
                        {
                            "key": key,
                            "prefix": prefix,
                            "group": group,
                            "subGroup": sub_group,
                            "subLabel": sub_label,
                            "stem": stem,
                            "nativeName": native_name,
                            "title": title,
                            "isAdult": is_adult,
                        }
                    )

    illustrations.sort(key=lambda i: (i["group"], i["prefix"], _natural_sort_key(i["stem"])))
    ctx.illustrations = illustrations
    ctx.npc_assets = npc_assets
    ctx.enemy_assets = enemy_assets

    _finalize_character_hubs_and_ranks(ctx)


def _finalize_character_hubs_and_ranks(ctx: BuildContext) -> None:
    character_hubs: List[dict] = []
    for hub in ctx.hubs_map.values():
        ctx.check_cancel()
        c_acc, c_soft = ctx.extract_asset_palette(
            hub.get("nameplateKey", ""),
            hub.get("themeColor", "#0092f8"),
            for_emblem=False,
        )
        hub["charColor"] = c_acc
        hub["charColorSoft"] = c_soft
        cover_cands = [i for i in hub["illustrations"] if i["prefix"] in ("ICV", "TMB") and i["group"] in ("char", "portrait")]
        if cover_cands:
            best_cov = min(cover_cands, key=_basic_cover_priority_key)
            hub["coverImage"] = best_cov["key"]
        elif hub["illustrations"]:
            hub["coverImage"] = hub["illustrations"][0]["key"]
        hub["illustrations"].sort(key=_cover_priority_key)
        hub["variants"].sort(key=lambda v: (RARITY_RANK.get(v.get("rarity"), 9), v["id"]))
        hub["memoryCards"].sort(key=lambda m: _natural_sort_key(str(m.get("id") or "")))
        hub["spines"].sort(key=lambda s: (SPINE_PREFIX_ORDER.get(s["prefix"], 9), _natural_sort_key(s["key"])))
        hub["voiceBanks"].sort(key=lambda b: (b["bucket"], _natural_sort_key(b["groupId"])))
        if (
            hub["spines"]
            or hub["illustrations"]
            or hub["voiceBanks"]
            or hub["homeScenarios"]
            or hub["scenes"]
            or hub["talks"]
        ):
            character_hubs.append(hub)

    # Fallback for brand-new squads without TTE/TTL PNG yet: adopt leader/first member's extracted charColor
    for tid_auto in ctx.auto_team_ids:
        tinfo_a = ctx.teams.get(tid_auto)
        if not tinfo_a or str(tinfo_a.get("themeColor") or "").lower() != "#0092f8":
            continue
        member_col = next(
            (
                h.get("charColor")
                for h in character_hubs
                if str(h.get("teamId") or "") == tid_auto
                and h.get("charColor")
                and str(h.get("charColor")).lower() != "#0092f8"
            ),
            "",
        )
        if member_col:
            tinfo_a["themeColor"] = member_col
            if tid_auto in ctx.team_theme_map:
                ctx.team_theme_map[tid_auto]["themeColor"] = member_col
            for h in character_hubs:
                if str(h.get("teamId") or "") == tid_auto:
                    h["themeColor"] = member_col

    character_hubs.sort(
        key=lambda h: (
            int(h["teamId"]) if str(h.get("teamId") or "").isdigit() else 999999,
            int(h["baseId"]) if str(h.get("baseId") or "").isdigit() else 999999,
            h.get("name") or "",
        )
    )
    ctx.character_hubs = character_hubs

    team_rank_map = {
        str(t["id"]): i
        for i, t in enumerate(sorted(ctx.teams.values(), key=lambda x: int(x["id"]) if str(x["id"]).isdigit() else 999999))
    }
    ctx.char_rank_map = {
        str(h["baseId"]): (team_rank_map.get(str(h.get("teamId") or ""), 999), idx)
        for idx, h in enumerate(character_hubs)
    }

    ctx.spines.sort(
        key=lambda s: (
            SPINE_PREFIX_ORDER.get(s["prefix"], 99),
            0 if not (s.get("isEnemy") or s.get("isNpc")) else 1,
            *ctx.char_rank(s.get("baseId")),
            _natural_sort_key(s["stem"]),
        )
    )
    ctx.voice_groups.sort(key=lambda g: (g["bucket"], *ctx.char_rank(g.get("baseId")), _natural_sort_key(g["groupId"])))
    ctx.home_scenarios_list.sort(key=lambda x: (*ctx.char_rank(x.get("baseId")), _natural_sort_key(x["id"])))
    ctx.illustrations.sort(key=lambda i: (i["group"], i["prefix"], *ctx.char_rank(i.get("baseId")), _natural_sort_key(i["stem"])))

    for bid_s, hub in ctx.hubs_map.items():
        ctx.check_cancel()
        cov = hub.get("coverImage") or ""
        if cov:
            for hs_sp in hub["spines"]:
                if not hs_sp.get("thumbKey"):
                    hs_sp["thumbKey"] = cov
            for sp in ctx.spines:
                if sp.get("baseId") == bid_s and not sp.get("thumbKey"):
                    sp["thumbKey"] = cov
