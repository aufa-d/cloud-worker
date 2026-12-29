"""Stage 5b: Duo Character Hub splitting (Inia & Cryska) and merging (Olga & Nadja, alt bases)."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Set

from indexing.constants import (
    RARITY_RANK,
    SPINE_PREFIX_ORDER,
    _cover_priority_key,
    _natural_sort_key,
)
from indexing.context import BuildContext


def _merge_list_unique(dst_list: List[Any], src_list: List[Any], key_fn, tag_duo: Optional[str] = None) -> None:
    seen = {key_fn(x) for x in dst_list}
    for item in src_list:
        k = key_fn(item)
        if k in seen:
            continue
        seen.add(k)
        cloned = dict(item) if isinstance(item, dict) else item
        if tag_duo and isinstance(cloned, dict):
            cloned.setdefault("duoLabel", tag_duo)
        dst_list.append(cloned)


def _split_inia_and_cryska(ctx: BuildContext) -> None:
    """Split Inia & Cryska (base 501) into two individual portals mirroring Olga & Nadja."""
    hubs_map = ctx.hubs_map
    if "501" not in hubs_map:
        return
    resolved_keys = ctx.resolved_keys
    duo501 = hubs_map["501"]
    team801_theme = ctx.team_theme_map.get("801", {})
    twins_spec = [
        ("5012", "Inia Sestina", "501302", "501303"),
        ("5013", "Cryska Barchenowa", "501303", "501302"),
    ]
    for new_bid, full_name, own_aid, other_aid in twins_spec:
        own_avatar = f"ICS/{own_aid}" if f"ICS/{own_aid}" in resolved_keys else duo501.get("avatarKey", "")
        own_standing = f"ICV/{own_aid}s" if f"ICV/{own_aid}s" in resolved_keys else ""
        own_card_art = f"ICV/{own_aid}" if f"ICV/{own_aid}" in resolved_keys else (own_standing or own_avatar)
        own_portrait = own_standing or own_card_art
        own_hcg = f"SBSX/c{own_aid}" if f"SBSX/c{own_aid}" in resolved_keys else ""
        own_adult = f"TCBX/c{own_aid}" if f"TCBX/c{own_aid}" in resolved_keys else ""
        own_stand = f"SCS/{own_aid}s" if f"SCS/{own_aid}s" in resolved_keys else ""
        shared_card = {
            "id": int(own_aid),
            "assetId": "501301",
            "name": full_name,
            "title": "Scarlet Twins",
            "variantTitle": "Scarlet Twins",
            "duoLabel": "Inia & Cryska",
            "rarity": "SSR",
            "cardArtKey": own_card_art,
            "keyArtKey": "TMB/501301" if "TMB/501301" in resolved_keys else own_card_art,
            "iconKey": own_avatar,
            "portraitKey": own_portrait,
            "spineCardKey": "SBC/501301" if "SBC/501301" in resolved_keys else "",
            "spineStandKey": own_stand,
            "spineSkillKey": "SBES/501301" if "SBES/501301" in resolved_keys else "",
            "spineCockpitKey": "SBCV/501301" if "SBCV/501301" in resolved_keys else "",
            "spineSdKey": "SBM/501301_F" if "SBM/501301_F" in resolved_keys else "",
            "hcgSpineKey": own_hcg,
            "adultCgKey": own_adult,
            "storySceneId": "",
            "cgStorySceneId": "",
            "storyTitle": "",
        }
        own_spines = []
        for s in duo501.get("spines", []):
            sk_s = str(s.get("key") or "")
            if other_aid in sk_s:
                continue
            sp_c = dict(s)
            if own_aid in sk_s:
                sp_c["label"] = full_name
                sp_c.pop("duoLabel", None)
            else:
                sp_c["label"] = "Inia & Cryska"
                sp_c["duoLabel"] = "Inia & Cryska"
                if str(sp_c.get("subtitle") or "").startswith("Misha · "):
                    sp_c["subtitle"] = "Scarlet Twins · " + str(sp_c["subtitle"])[len("Misha · "):]
            own_spines.append(sp_c)

        own_illus = []
        for im in duo501.get("illustrations", []):
            ik_s = str(im.get("key") or "")
            if other_aid in ik_s:
                continue
            im_c = dict(im)
            if own_aid in ik_s:
                im_c["title"] = str(im_c.get("title") or "").replace("Inia & Cryska", full_name)
                im_c.pop("duoLabel", None)
            else:
                im_c["duoLabel"] = "Inia & Cryska"
            own_illus.append(im_c)

        own_vbs = []
        for vb in duo501.get("voiceBanks", []):
            gid_s = str(vb.get("groupId") or "")
            if other_aid in gid_s:
                continue
            vb_c = dict(vb)
            if own_aid in gid_s:
                vb_c.pop("duoLabel", None)
            else:
                vb_c["duoLabel"] = "Inia & Cryska"
            own_vbs.append(vb_c)

        new_hub = {
            "baseId": new_bid,
            "name": full_name,
            "nameRuby": full_name,
            "teamId": "801",
            "teamName": "Strangers I",
            "emblemKey": team801_theme.get("emblemKey", "") or duo501.get("emblemKey", ""),
            "logoKey": team801_theme.get("logoKey", "") or duo501.get("logoKey", ""),
            "themeColor": team801_theme.get("themeColor", "") or "#dc3545",
            "charColor": duo501.get("charColor") or team801_theme.get("themeColor", "") or "#dc3545",
            "charColorSoft": duo501.get("charColorSoft") or "#eef6ff",
            "nameplateKey": duo501.get("nameplateKey", ""),
            "avatarKey": own_avatar,
            "schoolName": duo501.get("schoolName", ""),
            "birthday": duo501.get("birthday", ""),
            "height": duo501.get("height", ""),
            "birthPlace": duo501.get("birthPlace", ""),
            "favorite": duo501.get("favorite", ""),
            "hobby": duo501.get("hobby", ""),
            "bio": duo501.get("bio", ""),
            "coverImage": own_portrait or duo501.get("coverImage"),
            "variants": [shared_card],
            "memoryCards": [dict(m) for m in duo501.get("memoryCards", [])],
            "spines": own_spines,
            "illustrations": own_illus,
            "voiceBanks": own_vbs,
            "sfxKeys": list(duo501.get("sfxKeys", [])),
            "homeScenarios": [dict(hs) for hs in duo501.get("homeScenarios", [])],
            "scenes": [dict(sc) for sc in duo501.get("scenes", [])],
            "talks": [dict(tk) for tk in duo501.get("talks", [])],
        }
        hubs_map[new_bid] = new_hub
        ctx.character_hubs.append(new_hub)

    for ts_item in ctx.talks_summary:
        if "501" in ts_item.get("baseIds", []):
            ts_item["baseIds"] = [b for b in ts_item["baseIds"] if b != "501"] + ["5012", "5013"]
    for sp_item in ctx.spines:
        sk_s = str(sp_item.get("key") or "")
        if "501302" in sk_s:
            sp_item["baseId"] = "5012"
            sp_item["label"] = "Inia Sestina"
            sp_item["teamName"] = "Strangers I"
        elif "501303" in sk_s:
            sp_item["baseId"] = "5013"
            sp_item["label"] = "Cryska Barchenowa"
            sp_item["teamName"] = "Strangers I"
        elif "501301" in sk_s:
            sp_item["teamName"] = "Strangers I"
            if str(sp_item.get("subtitle") or "").startswith("Misha · "):
                sp_item["subtitle"] = "Scarlet Twins · " + str(sp_item["subtitle"])[len("Misha · "):]
    for ill_item in ctx.illustrations:
        ik_s = str(ill_item.get("key") or "")
        if "501302" in ik_s:
            ill_item["baseId"] = "5012"
            ill_item["teamName"] = "Strangers I"
            ill_item["title"] = str(ill_item.get("title") or "").replace("Inia & Cryska", "Inia Sestina")
        elif "501303" in ik_s:
            ill_item["baseId"] = "5013"
            ill_item["teamName"] = "Strangers I"
            ill_item["title"] = str(ill_item.get("title") or "").replace("Inia & Cryska", "Cryska Barchenowa")
        elif "501301" in ik_s:
            ill_item["teamName"] = "Strangers I"


def merge_and_split_duo_hubs(ctx: BuildContext) -> None:
    _split_inia_and_cryska(ctx)

    hubs_map = ctx.hubs_map
    resolved_keys = ctx.resolved_keys
    merged_duo_sources: Set[str] = set()
    if "5012" in hubs_map and "5013" in hubs_map:
        merged_duo_sources.add("501")

    name_to_single_bid = {
        h["name"].strip().lower(): bid_k
        for bid_k, h in hubs_map.items()
        if "&" not in h["name"]
    }
    first_name_to_bid = {
        h["name"].strip().split()[0].lower(): bid_k
        for bid_k, h in hubs_map.items()
        if "&" not in h["name"] and h["name"].strip()
    }
    duo_solo_aid_map = {
        "500": {"143": ("500302", "500303"), "144": ("500303", "500302")},
    }
    duo_explicit = {"500": ["143", "144"], "155": ["147"]}

    for duo_bid, duo_hub in list(hubs_map.items()):
        if duo_bid in merged_duo_sources:
            continue
        targets: List[str] = []
        if duo_bid in duo_explicit:
            targets = [t for t in duo_explicit[duo_bid] if t in hubs_map]
        elif "&" in (duo_hub.get("name") or ""):
            parts = [p.strip().lower() for p in duo_hub["name"].split("&") if p.strip()]
            matched = [name_to_single_bid.get(p) or first_name_to_bid.get(p.split()[0]) for p in parts]
            if len(matched) >= 2 and all(m and m in hubs_map for m in matched):
                targets = list(dict.fromkeys(matched))  # type: ignore[arg-type]
        if not targets:
            continue

        duo_label = duo_hub["name"]
        solo_map = duo_solo_aid_map.get(duo_bid, {})
        for tbid in targets:
            thub = hubs_map[tbid]
            own_solo_aid, other_solo_aid = solo_map.get(tbid, ("", ""))
            var_cloned = []
            for v_orig in duo_hub["variants"]:
                vc = dict(v_orig)
                if own_solo_aid and not vc.get("spineStandKey") and f"SCS/{own_solo_aid}s" in resolved_keys:
                    vc["spineStandKey"] = f"SCS/{own_solo_aid}s"
                var_cloned.append(vc)
            _merge_list_unique(thub["variants"], var_cloned, lambda v: v.get("id"), duo_label)
            _merge_list_unique(thub["memoryCards"], duo_hub["memoryCards"], lambda m: m.get("assetId") or m.get("id"), duo_label)

            sp_filtered = []
            for sp in duo_hub["spines"]:
                sk = str(sp.get("key") or "")
                if other_solo_aid and sp.get("prefix") == "SCS" and other_solo_aid in sk:
                    continue
                sp_c = dict(sp)
                if own_solo_aid and sp.get("prefix") == "SCS" and own_solo_aid in sk:
                    sp_c["label"] = thub["name"]
                    sp_c.pop("duoLabel", None)
                    sp_filtered.append((sp_c, None))
                else:
                    sp_filtered.append((sp_c, duo_label))
            for sp_c, tag_l in sp_filtered:
                _merge_list_unique(thub["spines"], [sp_c], lambda s: s.get("key"), tag_l)

            il_filtered = []
            for im in duo_hub["illustrations"]:
                ik = str(im.get("key") or "")
                if other_solo_aid and im.get("prefix") == "ICV" and other_solo_aid in ik:
                    continue
                im_c = dict(im)
                if own_solo_aid and im.get("prefix") == "ICV" and own_solo_aid in ik:
                    im_c["title"] = str(im_c.get("title") or "").replace(duo_label, thub["name"])
                    im_c.pop("duoLabel", None)
                    il_filtered.append((im_c, None))
                else:
                    il_filtered.append((im_c, duo_label))
            for im_c, tag_l in il_filtered:
                _merge_list_unique(thub["illustrations"], [im_c], lambda i: i.get("key"), tag_l)

            vb_filtered = []
            for vb in duo_hub["voiceBanks"]:
                gid = str(vb.get("groupId") or "")
                if other_solo_aid and other_solo_aid in gid:
                    continue
                vb_c = dict(vb)
                if own_solo_aid and own_solo_aid in gid:
                    vb_c.pop("duoLabel", None)
                    vb_filtered.append((vb_c, None))
                else:
                    vb_filtered.append((vb_c, duo_label))
            for vb_c, tag_l in vb_filtered:
                _merge_list_unique(thub["voiceBanks"], [vb_c], lambda b: f"{b.get('bucket')}:{b.get('groupId')}", tag_l)

            _merge_list_unique(thub["scenes"], duo_hub["scenes"], lambda s: s.get("id"), duo_label)
            _merge_list_unique(thub["homeScenarios"], duo_hub["homeScenarios"], lambda h: h.get("id"), duo_label)
            _merge_list_unique(thub["talks"], duo_hub["talks"], lambda t: t.get("id"), duo_label)
            _merge_list_unique(thub["sfxKeys"], duo_hub["sfxKeys"], lambda x: x)

        if duo_bid == "500":
            h143 = hubs_map.get("143")
            h144 = hubs_map.get("144")
            for sp_item in ctx.spines:
                sk_s = str(sp_item.get("key") or "")
                if sp_item.get("prefix") == "SCS" and "500302" in sk_s and h143:
                    sp_item["baseId"] = "143"
                    sp_item["label"] = h143["name"]
                elif sp_item.get("prefix") == "SCS" and "500303" in sk_s and h144:
                    sp_item["baseId"] = "144"
                    sp_item["label"] = h144["name"]
            for ill_item in ctx.illustrations:
                ik_s = str(ill_item.get("key") or "")
                if ill_item.get("prefix") == "ICV" and "500302" in ik_s and h143:
                    ill_item["baseId"] = "143"
                    ill_item["title"] = str(ill_item.get("title") or "").replace(duo_label, h143["name"])
                elif ill_item.get("prefix") == "ICV" and "500303" in ik_s and h144:
                    ill_item["baseId"] = "144"
                    ill_item["title"] = str(ill_item.get("title") or "").replace(duo_label, h144["name"])
        merged_duo_sources.add(duo_bid)

    if merged_duo_sources:
        _cleanup_merged_duo_references(ctx, merged_duo_sources)

    for hub in ctx.character_hubs:
        hub["talks"].sort(key=lambda x: _natural_sort_key(x["id"]))


def _cleanup_merged_duo_references(ctx: BuildContext, merged_duo_sources: Set[str]) -> None:
    for tbid, thub in ctx.hubs_map.items():
        if tbid in merged_duo_sources:
            continue
        thub["illustrations"].sort(key=_cover_priority_key)
        thub["variants"].sort(key=lambda v: (RARITY_RANK.get(v.get("rarity"), 9), v["id"]))
        thub["memoryCards"].sort(key=lambda m: _natural_sort_key(str(m.get("id") or "")))
        thub["spines"].sort(key=lambda s: (SPINE_PREFIX_ORDER.get(s["prefix"], 9), _natural_sort_key(s["key"])))
        thub["voiceBanks"].sort(key=lambda b: (b["bucket"], _natural_sort_key(b["groupId"])))

    ctx.character_hubs = [h for h in ctx.character_hubs if h["baseId"] not in merged_duo_sources]
    ctx.character_hubs.sort(
        key=lambda h: (
            int(h["teamId"]) if str(h.get("teamId") or "").isascii() and str(h.get("teamId") or "").isdigit() else 999999,
            int(h["baseId"]) if str(h.get("baseId") or "").isascii() and str(h.get("baseId") or "").isdigit() else 999999,
            h.get("name") or "",
        )
    )

    live_hub_by_bid = {str(h["baseId"]): h for h in ctx.character_hubs}
    merged_remap: Dict[str, List[str]] = {}
    if "500" in merged_duo_sources:
        merged_remap["500"] = [b for b in ("143", "144") if b in live_hub_by_bid]
    if "501" in merged_duo_sources:
        merged_remap["501"] = [b for b in ("5012", "5013") if b in live_hub_by_bid]
    if "155" in merged_duo_sources:
        merged_remap["155"] = [b for b in ("147",) if b in live_hub_by_bid]
    merged_duo_labels = {"500": "Olga & Nadja", "501": "Inia & Cryska"}

    def _remap_bid_list(raw_bids: List[str], hint_str: str = "") -> List[str]:
        if "500302" in hint_str and "143" in live_hub_by_bid:
            return ["143"]
        if "500303" in hint_str and "144" in live_hub_by_bid:
            return ["144"]
        if "501302" in hint_str and "5012" in live_hub_by_bid:
            return ["5012"]
        if "501303" in hint_str and "5013" in live_hub_by_bid:
            return ["5013"]
        out_b: List[str] = []
        for b in raw_bids:
            bs = str(b)
            for rb in merged_remap.get(bs, [bs]):
                if rb in live_hub_by_bid and rb not in out_b:
                    out_b.append(rb)
        return out_b

    for mc_item in ctx.all_memory_cards:
        orig_bids = [str(b) for b in (mc_item.get("baseIds") or [])]
        if any(b in merged_remap for b in orig_bids):
            for mb in orig_bids:
                if mb in merged_duo_labels and not mc_item.get("isGroupCard") and not mc_item.get("duoLabel"):
                    mc_item["duoLabel"] = merged_duo_labels[mb]
            mc_item["baseIds"] = _remap_bid_list(orig_bids, str(mc_item.get("assetId") or ""))

    for h_item in ctx.character_hubs:
        for mc_item in h_item.get("memoryCards") or []:
            orig_bids = [str(b) for b in (mc_item.get("baseIds") or [])]
            if any(b in merged_remap for b in orig_bids):
                for mb in orig_bids:
                    if mb in merged_duo_labels and not mc_item.get("isGroupCard") and not mc_item.get("duoLabel"):
                        mc_item["duoLabel"] = merged_duo_labels[mb]
                mc_item["baseIds"] = _remap_bid_list(orig_bids, str(mc_item.get("assetId") or ""))

    for ill_item in ctx.illustrations:
        ik_s = str(ill_item.get("key") or "")
        orig_bids = [str(b) for b in (ill_item.get("baseIds") or [])]
        orig_bid = str(ill_item.get("baseId") or "")
        if any(b in merged_remap for b in orig_bids) or orig_bid in merged_remap:
            new_bids = _remap_bid_list(orig_bids or ([orig_bid] if orig_bid else []), ik_s)
            ill_item["baseIds"] = new_bids
            ill_item["charNames"] = [live_hub_by_bid[b]["name"] for b in new_bids if b in live_hub_by_bid]
            if orig_bid in merged_remap or (new_bids and orig_bid not in live_hub_by_bid and orig_bid):
                ill_item["baseId"] = new_bids[0] if new_bids else ""

    for sp_item in ctx.spines:
        sk_s = str(sp_item.get("key") or "")
        orig_bid = str(sp_item.get("baseId") or "")
        if orig_bid in merged_remap:
            new_bids = _remap_bid_list([orig_bid], sk_s)
            sp_item["baseId"] = new_bids[0] if new_bids else ""
            if orig_bid == "155" and sp_item["baseId"] in live_hub_by_bid:
                sp_item["label"] = live_hub_by_bid[sp_item["baseId"]]["name"]

    for vg_item in ctx.voice_groups:
        gid_s = str(vg_item.get("groupId") or "")
        orig_bid = str(vg_item.get("baseId") or "")
        if orig_bid in merged_remap:
            new_bids = _remap_bid_list([orig_bid], gid_s)
            vg_item["baseId"] = new_bids[0] if new_bids else ""
