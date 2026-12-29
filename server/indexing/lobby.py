"""Stage 8: Interactive Home Lobby units, static lobby art, and final ui_payload assembly."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any, Dict, List, Optional, Set

from indexing.constants import _natural_sort_key
from indexing.context import BuildContext

_MOTION_ANIM_MAP = {2: "FirstCameraIn", 3: "SecondCameraIn", 4: "ThirdCameraIn"}
_MOTION_LABEL_MAP = {
    "HomeMotion1": "Motion 1",
    "HomeMotion3": "Motion 2",
    "HomeMotion5": "Motion 3",
    "HomeSpecial1": "Special 1",
    "HomeSpecial3": "Special 2",
    "HomeSpecial5": "Special 3",
    "UserBirthday": "Commander Birthday",
    "LeaveAlone": "Idle",
}
_KIND_ORDER = {
    "SBC": 0,
    "CHARACTER": 1,
    "COSTUME": 2,
    "SBSX": 3,
    "SAS": 4,
    "MEMORY_ART": 6,
    "HCG_ART": 7,
    "STORY_ART": 8,
}


def _clean_speech_text(raw_t: str) -> str:
    t = re.sub(r"\[[0-9]+\]", "", raw_t or "")
    t = re.sub(r"\s*\|\s*", "\n", t)
    return t.strip()


def _resolve_voice_clip(resolved_keys: Dict[str, str], char_aid: str, motion_key: str) -> Optional[str]:
    if not motion_key:
        return None
    norm_mk = motion_key.translate(str.maketrans("０１２３４５６７８９", "0123456789"))
    cands = []
    for m in (motion_key, norm_mk) if norm_mk != motion_key else (motion_key,):
        for bkt in ("ASCS", "ASCM", "ASS"):
            cands.append(f"{bkt}/{char_aid}/{m}.ogg")
            cands.append(f"{bkt}/{char_aid}/{m}")
    return next((c for c in cands if c in resolved_keys), None)


def build_lobby_and_assemble_payload(
    ctx: BuildContext, *, schema_version: int, data_dir: Path
) -> Dict[str, Any]:
    ctx.check_cancel()
    resolved_keys = ctx.resolved_keys
    md = ctx.md
    hubs_map = ctx.hubs_map
    voice_labels = md.get("voice_labels", {})

    home_bgs: List[dict] = []
    seen_bg_assets: Set[str] = set()
    for b in sorted(md.get("backgrounds", {}).values(), key=lambda x: x["id"]):
        ctx.check_cancel()
        aid = b.get("assetId") or ""
        bg_key = f"TAB/{aid}" if aid else ""
        if bg_key and bg_key in resolved_keys and aid not in seen_bg_assets:
            seen_bg_assets.add(aid)
            home_bgs.append({"id": b["id"], "assetId": aid, "key": bg_key, "title": b["title"]})

    outfit_counts: Dict[str, int] = {}
    sas_seq = 0
    lobby_units: List[dict] = []

    for sp in ctx.spines:
        ctx.check_cancel()
        pref = sp["prefix"]
        if pref not in ("SBC", "SCS", "SBSX", "SAS") or sp.get("isEnemy") or sp.get("isNpc"):
            continue
        char_aid = sp.get("charAssetId") or ""
        raw_speeches = []
        if char_aid:
            raw_speeches = list(md.get("home_speeches", {}).get(char_aid, []))
            if not raw_speeches and len(char_aid) == 6:
                raw_speeches = list(md.get("home_speeches", {}).get(char_aid[:4] + "01", []))

        built_speeches: List[dict] = []
        for ent in raw_speeches:
            sp_type = ent.get("speechType", 1)
            mk = ent.get("motionKey") or ""
            mks = ent.get("motionKeys") or ([mk] if mk else [])
            audio_keys = [ak for ak in (_resolve_voice_clip(resolved_keys, char_aid, m) for m in mks) if ak]
            if not audio_keys and len(char_aid) == 6:
                alt_aid = char_aid[:4] + "01"
                audio_keys = [ak for ak in (_resolve_voice_clip(resolved_keys, alt_aid, m) for m in mks) if ak]

            cat = (
                "motion"
                if sp_type in (2, 3, 4)
                else ("idle" if sp_type == 5 else ("birthday" if sp_type == 6 else ("seasonal" if sp_type == 7 else "normal")))
            )
            lbl = _MOTION_LABEL_MAP.get(mk) or (voice_labels.get(mk) or {}).get("label") or mk or "Home"
            raw_txt = ent.get("text") or ""
            txt = _clean_speech_text(raw_txt)
            if "|" in raw_txt:
                phrases = [_clean_speech_text(p) for p in raw_txt.split("|") if _clean_speech_text(p)]
            else:
                parens = re.findall(r"\([^)]+\)|（[^）]+）", txt) if len(audio_keys) >= 2 else []
                phrases = [p.strip() for p in parens if p.strip()] if len(parens) >= 2 else ([txt] if txt else [])
            if not txt and not audio_keys:
                continue
            built_speeches.append(
                {
                    "id": ent["id"],
                    "category": cat,
                    "speechType": sp_type,
                    "label": lbl,
                    "text": txt,
                    "phrases": phrases,
                    "anim": _MOTION_ANIM_MAP.get(sp_type, ""),
                    "audioKeys": audio_keys,
                }
            )
        built_speeches.sort(key=lambda s: (0 if s["category"] == "motion" else (1 if s["category"] == "normal" else 2), s["id"]))

        ch_info = ctx.chars_by_asset.get(char_aid) if char_aid else None
        var_title = (ch_info or {}).get("variantTitle") or ""
        bid_s = sp.get("baseId") or ""
        hub = hubs_map.get(bid_s) if bid_s else None

        if pref == "SBSX":
            thumb_cands = (
                f"TSTTX/{sp['stem']}",
                f"TSTX/{sp['stem']}",
                f"TCBX/{sp['stem']}",
                f"ICS/{char_aid}" if char_aid else "",
                (hub or {}).get("coverImage") or "",
            )
        elif pref == "SAS":
            thumb_cands = ((hub or {}).get("coverImage") or "",)
        else:
            thumb_cands = (
                f"ICS/{char_aid}" if char_aid else "",
                f"ICS/{sp['stem']}",
                f"ICV/{char_aid}" if char_aid else "",
                f"ICV/{sp['stem']}",
                (hub or {}).get("coverImage") or "",
            )
        thumb_k = next((tc for tc in thumb_cands if tc and tc in resolved_keys), "")

        bg_aid = (ctx.bases.get(bid_s) or {}).get("bgAssetId") or ""
        default_bg = f"TAB/{bg_aid}" if bg_aid and f"TAB/{bg_aid}" in resolved_keys else (home_bgs[0]["key"] if home_bgs else "")

        title_str = f"{sp['label']} [{var_title}]" if var_title and var_title not in sp["label"] else sp["label"]
        if pref == "SCS":
            if built_speeches:
                kind_val, cat_lbl = "character", "Character"
            else:
                kind_val, cat_lbl = "costume", "Outfit"
                outfit_counts[sp["label"]] = outfit_counts.get(sp["label"], 0) + 1
                ord_n = outfit_counts[sp["label"]]
                if not var_title:
                    var_title = f"Outfit {ord_n}"
                    title_str = f"{sp['label']} · {var_title}"
        elif pref == "SAS":
            kind_val, cat_lbl = "sas", "Title Screen"
            sas_seq += 1
            if title_str == sp["stem"]:
                title_str = f"Title Screen {sas_seq}"
        elif pref == "SBSX":
            kind_val, cat_lbl = "sbsx", "Event CG"
            if title_str == sp["stem"]:
                title_str = f"Event Scene {sp['stem']}"
        else:
            kind_val, cat_lbl = "sbc", "Animated Card"

        lobby_units.append(
            {
                "id": sp["key"],
                "spineKey": sp["key"],
                "kind": kind_val,
                "categoryLabel": cat_lbl,
                "title": title_str,
                "speaker": sp["label"],
                "variantTitle": var_title,
                "teamId": (hub or {}).get("teamId") or "",
                "teamName": sp.get("teamName") or "",
                "emblemKey": (hub or {}).get("emblemKey") or "",
                "baseId": bid_s,
                "charAssetId": char_aid,
                "thumbKey": thumb_k,
                "defaultBgKey": default_bg if pref == "SCS" else "",
                "speeches": built_speeches,
                "isStaticArt": False,
            }
        )

    # Static Lobby Artwork (Memory Cards, H-CG Stills, Story/Scenario Art)
    seen_static_lobby: Set[str] = set()
    excluded_groups = ("enemy", "portrait", "bg", "collectible")
    excluded_subs = (
        "enemy_sprite", "npc_portrait", "standing_portrait",
        "battle_bg", "adventure_bg", "stage_banner", "feature_banner",
    )
    for ill in ctx.illustrations:
        ctx.check_cancel()
        ikey = ill.get("key") or ""
        ipref = ill.get("prefix") or ""
        igrp = ill.get("group") or ""
        isub = ill.get("subGroup") or ""
        if not ikey or ikey in seen_static_lobby:
            continue
        if igrp in excluded_groups or isub in excluded_subs:
            continue
        if igrp == "memory" and ipref == "TMB":
            s_kind, s_cat = "memory_art", "Memory Art"
        elif igrp == "cg" and ipref == "TCBX":
            s_kind, s_cat = "hcg_art", "H-CG Still"
        elif ipref in ("TSTX", "TMCB") or (ipref == "TMB" and isub == "card_art"):
            s_kind, s_cat = "story_art", "Story Art"
        else:
            continue
        seen_static_lobby.add(ikey)
        ill_bid = str(ill.get("baseId") or "")
        ill_hub = hubs_map.get(ill_bid) if ill_bid else None
        ill_sq = ctx.mc_group_by_asset.get(ill.get("stem") or "") if ipref == "TMB" else None
        s_team_id = ill_sq[0] if ill_sq else ((ill_hub or {}).get("teamId") or "")
        s_team_name = ill_sq[1] if ill_sq else ((ill_hub or {}).get("teamName") or ill.get("subLabel") or s_cat)
        lobby_units.append(
            {
                "id": ikey,
                "spineKey": ikey,
                "imageKey": ikey,
                "kind": s_kind,
                "categoryLabel": s_cat,
                "title": ill.get("title") or ikey,
                "speaker": ill.get("title") or ikey,
                "variantTitle": ill.get("subLabel") or s_cat,
                "teamId": s_team_id,
                "teamName": s_team_name,
                "emblemKey": (ill_hub or {}).get("emblemKey") or "",
                "baseId": ill_bid,
                "charAssetId": ill.get("charCardAssetId") or "",
                "memoryCardId": ill.get("memoryCardId") or "",
                "thumbKey": ikey,
                "defaultBgKey": "",
                "speeches": [],
                "isStaticArt": True,
            }
        )

    lobby_units.sort(
        key=lambda u: (_KIND_ORDER.get(u["kind"].upper(), 9), *ctx.char_rank(u.get("baseId")), _natural_sort_key(u["spineKey"]))
    )

    named_categories = {
        "teams": sorted(
            [t for t in ctx.teams.values() if any(h["teamId"] == str(t["id"]) for h in ctx.character_hubs)],
            key=lambda t: int(t["id"]) if str(t["id"]).isdigit() else 999999,
        ),
        "chapters": sorted(ctx.chapters.values(), key=lambda c: c["id"]),
        "subChapters": ctx.sub_chapters_list,
        "events": ctx.events_list,
        "guides": md.get("guides", []),
        "districts": md.get("districts", []),
        "mecha": sorted(md.get("mecha", {}).values(), key=lambda m: m["id"]),
        "npcs": ctx.npcs_list,
        "enemyCount": len(ctx.enemy_assets) + sum(1 for s in ctx.spines if s.get("isEnemy")),
        "ambientSpines": [s for s in ctx.spines if not s["baseId"] and not s.get("isEnemy") and not s.get("isNpc")],
    }

    stats = {
        "totalResolvedKeys": len(resolved_keys),
        "spineCount": len(ctx.spines),
        "sceneCount": len(ctx.scenes_list),
        "fullScriptSceneCount": sum(1 for s in ctx.scenes_list if s["hasFullScript"]),
        "audioSceneCount": sum(1 for s in ctx.scenes_list if s["audioCount"] > 0),
        "homeScenarioCount": len(ctx.home_scenarios_list),
        "characterHubCount": len(ctx.character_hubs),
        "illustrationCount": len(ctx.illustrations),
        "collectiblesCount": len(ctx.collectibles),
        "lobbyUnitCount": len(lobby_units),
        "bgmCount": len(ctx.bgm_list),
        "voiceGroupCount": len(ctx.voice_groups),
        "voiceSubtitleCount": len(ctx.voice_subtitles),
        "talkCount": len(ctx.talks_summary),
        "guideCount": len(md.get("guides", [])),
        "districtCount": len(md.get("districts", [])),
        "directCacheCount": len(ctx.direct_files),
        "masterVersion": md.get("master_version", ""),
        "masterFile": md.get("master_file", ""),
        "catalogs": ctx.cat_stats,
    }

    return {
        "schemaVersion": schema_version,
        "needsImport": False,
        "hasImportedData": True,
        "dataDir": str(data_dir),
        "stats": stats,
        "characterHubs": ctx.character_hubs,
        "memoryCards": sorted(ctx.all_memory_cards, key=lambda m: _natural_sort_key(str(m.get("id") or ""))),
        "namedCategories": named_categories,
        "episodeCatalog": ctx.episode_catalog,
        "spines": ctx.spines,
        "scenes": ctx.scenes_list,
        "homeScenarios": ctx.home_scenarios_list,
        "lobbyUnits": lobby_units,
        "homeBackgrounds": home_bgs,
        "illustrations": ctx.illustrations,
        "collectibles": ctx.collectibles,
        "bgm": ctx.bgm_list,
        "voiceGroups": ctx.voice_groups,
        "voiceSubtitles": ctx.voice_subtitles,
        "talks": ctx.talks_summary,
        "directCache": ctx.direct_files,
    }
