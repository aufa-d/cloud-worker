"""Stage 1: Spine model indexing, character voice-bank attachment, and matched audio wiring."""

from __future__ import annotations

from typing import List, Optional

from indexing.constants import (
    RE_ENEMY_STEM,
    RE_NPC_STEM,
    SPINE_ROLES,
    _extract_char_digits,
    _infer_base_id,
    _natural_sort_key,
)
from indexing.context import BuildContext

_VOICE_BUCKET_NAMES = {
    "ASCS": "Home & Lounge",
    "ASS": "Special",
    "ASCB": "Battle",
    "ASCM": "Expressions",
    "ASTM": "Talk",
}


def _resolve_spine_thumb_key(
    ctx: BuildContext, pref: str, stem_s: str, char_aid_s: str, bid_s: Optional[str]
) -> str:
    resolved_keys = ctx.resolved_keys
    cands: List[str] = []
    if pref == "SBSX":
        cands.extend([f"TSTTX/{stem_s}", f"TSTX/{stem_s}", f"TCBX/{stem_s}"])
    if char_aid_s:
        cands.extend([f"TMB/{char_aid_s}", f"ICV/{char_aid_s}", f"ICS/{char_aid_s}"])
        if len(char_aid_s) >= 6:
            cands.extend([f"ICV/{char_aid_s[:4]}01", f"ICS/{char_aid_s[:4]}01"])
    cands.extend([f"TMB/{stem_s}", f"ICV/{stem_s}", f"ICS/{stem_s}", f"TSTX/{stem_s}", f"TCBX/{stem_s}"])
    for c in cands:
        if c and c in resolved_keys:
            return c
    if bid_s and bid_s in ctx.hubs_map:
        for ck in (f"TMB/{bid_s}301", f"ICV/{bid_s}301", f"ICV/{bid_s}201", f"ICV/{bid_s}101"):
            if ck in resolved_keys:
                return ck
    return ""


def build_spines_and_voice_banks(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    unique_keys = ctx.unique_keys
    chars_by_asset = ctx.chars_by_asset
    bases = ctx.bases
    teams = ctx.teams
    hubs_map = ctx.hubs_map

    spines: List[dict] = []
    for key, loc in unique_keys.items():
        ctx.check_cancel()
        if "/" not in key:
            continue
        prefix, rest = key.split("/", 1)
        if prefix not in SPINE_ROLES:
            continue
        if key != loc.key and loc.key in unique_keys and "/" in loc.key:
            continue

        role = SPINE_ROLES[prefix]
        stem = rest.rsplit(".", 1)[0]
        is_enemy = bool(RE_ENEMY_STEM.match(stem) or stem.startswith("BMEC"))
        is_npc = bool(RE_NPC_STEM.match(stem))
        base_digits = _extract_char_digits(stem, prefix=prefix)
        char_info = chars_by_asset.get(base_digits) if base_digits else None
        bid = _infer_base_id(stem, chars_by_asset, bases, prefix=prefix)
        mem_info = ctx.memories_by_asset.get(base_digits) if base_digits else None
        adult_info = ctx.adult_by_asset.get(stem)
        ep_info = ctx.episodes.get(str(adult_info["episodeId"])) if adult_info else None
        mg_info = ctx.minigame_chars.get(stem)
        npc_info = ctx.npc_profiles.get(stem) if is_npc else None
        alt_info = ctx.alt_forms.get(stem) if is_npc else None
        mc_link = ctx.hcg_spine_to_mc.get(key)
        mc_owner_bids: List[str] = mc_link[0] if mc_link else []
        mc_link_obj: Optional[dict] = mc_link[1] if mc_link else None
        if not bid and mc_owner_bids:
            bid = mc_owner_bids[0]
        binfo = bases.get(bid, {}) if bid else {}
        tid = str(binfo.get("teamId") or 0)
        tname = teams.get(tid, {}).get("name", "") if tid != "0" else ""

        label = stem
        category_out = role["category"]
        role_label_out = role["roleLabel"]
        audio_mode_out = role["audioMode"]
        native_banks_out = list(role["banks"])
        subtitle = f"{role['category']} · {key}"
        team_out = tname

        if is_enemy:
            category_out = "Enemy Units"
            role_label_out = "Enemy / Shadow Unit"
            audio_mode_out = "enemy" if prefix in ("SBM", "SBES") else role["audioMode"]
            label = f"Enemy · {stem}"
            subtitle = f"Enemy Unit · {key}"
            team_out = "Enemies & Bosses"
            bid = None
        elif is_npc:
            category_out = "NPC"
            team_out = "NPCs"
            bid = None
            if npc_info:
                label = npc_info["name"]
                subtitle = f"NPC · {key}"
            elif alt_info and str(alt_info["baseId"]) in bases:
                label = f"{bases[str(alt_info['baseId'])]['name']} (NPC Form)"
                subtitle = f"NPC · {key}"
            else:
                label = f"NPC · {stem}"
                subtitle = f"NPC · {key}"
        elif mc_link_obj and prefix == "SBSX" and not stem.startswith("c"):
            mc_t = mc_link_obj.get("title") or (ep_info.get("subtitle") if ep_info else "") or stem
            mc_r = mc_link_obj.get("rarityLabel") or ("SR" if stem.startswith("s2") else "SSR")
            mc_npc_lbl = ", ".join(mc_link_obj.get("npcNames") or [])
            if binfo:
                label = f"{binfo['name']} — {mc_t}"
            elif mc_npc_lbl:
                label = f"{mc_npc_lbl} — {mc_t}"
                team_out = "NPCs"
            else:
                label = mc_t
            subtitle = f"{mc_r} Memory H-CG · {key}"
            if not team_out:
                team_out = "Memory H-CG"
        elif char_info:
            label = char_info["name"]
            if char_info.get("variantTitle"):
                subtitle = f"{char_info['variantTitle']} · {key}"
        elif binfo:
            label = binfo["name"]
            if mem_info and mem_info.get("title"):
                subtitle = f"{mem_info['title']} · {key}"
        elif base_digits and len(base_digits) >= 3 and base_digits[:3] in ctx.discovered_unreleased_char_names:
            label = ctx.discovered_unreleased_char_names[base_digits[:3]]
            subtitle = f"{role['category']} · {key}"
            team_out = "New / Unreleased"
        elif mg_info:
            label = f"{mg_info['name']} (Minigame)"
        elif ep_info:
            label = ep_info.get("subtitle") or ep_info.get("title") or stem
            if prefix in ("SBSX",) and not stem.startswith("c"):
                mc_r = "SR" if stem.startswith("s2") else "SSR"
                subtitle = f"{mc_r} Memory H-CG · {key}"
                team_out = "Memory H-CG"
        elif prefix == "SAS":
            team_out = "Ambient / Title"
        else:
            team_out = "Extra / Archive"

        linked_scene_ids: List[str] = []
        if adult_info and adult_info.get("episodeId"):
            for sid in ctx.episode_scene_ids.get(adult_info["episodeId"], []):
                if sid in ctx.scene_audio_map:
                    linked_scene_ids.append(sid)

        sfx_keys: List[str] = []
        if bid and base_digits and prefix not in ("SCS", "SSD", "SAS"):
            sfx_keys = list(ctx.se_by_digits.get(base_digits, []))
            if not sfx_keys and base_digits.isdigit() and len(base_digits) >= 6:
                sfx_keys = list(ctx.se_by_digits.get(base_digits[:4] + "01", []))

        spine_thumb_key = (
            (mc_link_obj.get("artKey") if (mc_link_obj and mc_link_obj.get("artKey") in resolved_keys) else "")
            or _resolve_spine_thumb_key(
                ctx,
                prefix,
                stem,
                base_digits if (bid and base_digits.isdigit()) else "",
                bid,
            )
        )

        sp_entry = {
            "key": key,
            "prefix": prefix,
            "category": category_out,
            "roleLabel": role_label_out,
            "audioMode": audio_mode_out,
            "allowEyes": role["allowEyes"] and not is_enemy,
            "allowLipSync": "no" if is_enemy else role["allowLipSync"],
            "nativeBanks": ["SE", "ASBM"] if is_enemy else native_banks_out,
            "stem": stem,
            "charAssetId": base_digits if (bid and base_digits.isdigit()) else "",
            "baseId": bid or "",
            "isEnemy": is_enemy,
            "isNpc": is_npc,
            "teamName": team_out or "Extra / Archive",
            "label": label,
            "subtitle": subtitle,
            "isAdult": prefix == "SBSX" or stem.startswith("c"),
            "linkedSceneIds": linked_scene_ids,
            "sfxKeys": sfx_keys,
            "thumbKey": spine_thumb_key,
        }
        spines.append(sp_entry)

        hub_spine_targets = list(mc_owner_bids) if mc_owner_bids else ([bid] if bid else [])
        for target_hb in hub_spine_targets:
            if target_hb and target_hb in hubs_map:
                if not any(existing.get("key") == key for existing in hubs_map[target_hb]["spines"]):
                    hubs_map[target_hb]["spines"].append(
                        {
                            "key": key,
                            "prefix": prefix,
                            "category": role["category"],
                            "label": label,
                            "subtitle": subtitle,
                            "isAdult": sp_entry["isAdult"],
                            "thumbKey": spine_thumb_key,
                        }
                    )
                for sk in sfx_keys:
                    if sk not in hubs_map[target_hb]["sfxKeys"]:
                        hubs_map[target_hb]["sfxKeys"].append(sk)

    spines.sort(key=lambda s: (s["prefix"], _natural_sort_key(s["stem"])))
    ctx.spines = spines

    for sp in spines:
        cid = sp["charAssetId"]
        if cid:
            ctx.spine_by_char.setdefault(cid, []).append(sp["key"])

    # Attach Voice Groups to Character Hubs
    for vg in ctx.voice_groups:
        bid = vg.get("baseId")
        if bid and bid in hubs_map:
            bkt_lbl = _VOICE_BUCKET_NAMES.get(vg["bucket"], vg["bucket"])
            var_title = next(
                (
                    v.get("title")
                    for v in hubs_map[bid]["variants"]
                    if str(v.get("assetId")) == str(vg["groupId"]) and v.get("title")
                ),
                "",
            )
            vb_label = f"{bkt_lbl} — {var_title}" if var_title else bkt_lbl
            hubs_map[bid]["voiceBanks"].append(
                {
                    "bucket": vg["bucket"],
                    "groupId": vg["groupId"],
                    "label": vb_label,
                    "count": vg["count"],
                    "tracks": vg["tracks"],
                }
            )


def attach_spine_matched_audio(ctx: BuildContext) -> None:
    resolved_keys = ctx.resolved_keys
    for sp in ctx.spines:
        pref = sp["prefix"]
        if pref in ("SSD", "SAS", "SBSX") or sp.get("isEnemy") or sp.get("isNpc"):
            sp["matchedAudio"] = None
            continue
        aid = sp.get("charAssetId") or ""
        bid = sp.get("baseId") or ""
        aid_base = (aid[:4] + "01") if len(aid) >= 6 else ""
        matched_sfx = list(sp.get("sfxKeys") or [])
        matched_voice = ""
        def_anim = ""
        if pref == "SBES":
            def_anim = "SequenceIn"
            matched_sfx = []
            cands = [
                f"ASCB/{aid}/EXSkill.ogg" if aid else "",
                f"ASCB/{aid_base}/EXSkill.ogg" if aid_base else "",
                f"ASCB/{bid}301/EXSkill.ogg" if bid else "",
            ]
            matched_voice = next((c for c in cands if c and c in resolved_keys), "")
        elif pref == "SBC":
            def_anim = "SequenceIn"
            cands = [
                f"ASCS/{aid}/Get.ogg" if aid else "",
                f"ASCS/{aid}/HomeMotion1.ogg" if aid else "",
                f"ASCB/{aid}/EXSkill.ogg" if aid else "",
                f"ASCB/{aid}/Victory.ogg" if aid else "",
            ]
            matched_voice = next((c for c in cands if c and c in resolved_keys), "")
        elif pref == "SCS":
            cands = [
                f"ASCS/{aid}/HomeMotion1.ogg" if aid else "",
                f"ASCS/{aid}/Greeting.ogg" if aid else "",
                f"ASCS/{aid_base}/HomeMotion1.ogg" if aid_base else "",
            ]
            matched_voice = next((c for c in cands if c and c in resolved_keys), "")
        else:
            cands = [
                f"ASCB/{aid}/ActiveSkill1.ogg" if aid else "",
                f"ASCB/{aid}/EXSkill.ogg" if aid else "",
                f"ASCB/{aid}/BattleStart.ogg" if aid else "",
                f"ASCS/{aid}/HomeMotion1.ogg" if aid else "",
            ]
            matched_voice = next((c for c in cands if c and c in resolved_keys), "")

        if matched_voice or matched_sfx:
            sp["matchedAudio"] = {
                "voiceKey": matched_voice,
                "sfxKeys": matched_sfx,
                "defaultAnim": def_anim,
            }
        else:
            sp["matchedAudio"] = None
