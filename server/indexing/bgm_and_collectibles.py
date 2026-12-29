"""Stage 6 & 7: BGM, DirectCache, grouped NPC archive, and Collectibles Archive indexing."""

from __future__ import annotations

import re
from typing import Dict, List

from indexing.constants import RE_NPC_STEM, _natural_sort_key
from indexing.context import BuildContext
from media_utils import native_filename_for_key

_COLLECTIBLE_SPECS = [
    # (prefix, group, groupLabel, subLabel, wideThumb)
    ("TSI", "stickers", "Stickers & Chibi", "Chat Sticker", False),
    ("TSDI", "stickers", "Stickers & Chibi", "Chibi SD Icon", False),
    ("TTT", "badges", "Profile Badges", "Profile Badge", True),
    ("TTF", "badges", "Profile Badges", "Badge Frame", True),
    ("TTS", "badges", "Profile Badges", "Badge Gem", False),
    ("TPIF", "frames", "Frames & Circle", "Profile Frame", False),
    ("TPAI", "frames", "Frames & Circle", "Profile Avatar", False),
    ("TCI", "frames", "Frames & Circle", "Circle Emblem", False),
    ("TCIF", "frames", "Frames & Circle", "Circle Frame", False),
    ("TTE", "emblems", "Emblems & Logos", "Squad Emblem", False),
    ("TTL", "emblems", "Emblems & Logos", "Squad Logo", True),
    ("TSL", "emblems", "Emblems & Logos", "Academy Logo", True),
    ("TBRE", "emblems", "Emblems & Logos", "Rank Emblem", False),
    ("TBRL", "emblems", "Emblems & Logos", "Rank Logo", True),
    ("TCNP", "emblems", "Emblems & Logos", "Nameplate", False),
    ("TII", "items", "Items & Relics", "Item", False),
    ("TRI", "items", "Items & Relics", "Relic", False),
    ("TMI", "items", "Items & Relics", "Module", False),
    ("TAI", "items", "Items & Relics", "Actuator", False),
    ("TZBI", "items", "Items & Relics", "Maze Artifact", False),
    ("TTEI", "items", "Items & Relics", "MG Gear", False),
    ("TEII", "items", "Items & Relics", "Currency & Bonus", False),
    ("TSBI", "items", "Items & Relics", "Strategy Buff", False),
    ("TCC", "jackets", "OST Covers", "OST Cover", False),
]


def _humanize_stem(st: str) -> str:
    return re.sub(r"\s+", " ", st.replace("/", " · ").replace("_", " ")).strip().title()


def build_bgm_direct_and_collectibles(ctx: BuildContext) -> None:
    ctx.check_cancel()
    resolved_keys = ctx.resolved_keys
    md = ctx.md

    # 6. BGM & DirectCache
    bgm_list: List[dict] = []
    soundtracks_by_asset = {st.get("assetId"): st for st in md.get("soundtracks", {}).values() if st.get("assetId")}
    for key in resolved_keys:
        ctx.check_cancel()
        if key.startswith("ASBM/"):
            aid = key.split("/", 1)[1]
            st = soundtracks_by_asset.get(aid)
            cover_key = next((c for c in (f"TCC/{aid}_en", f"TCC/{aid}") if c in resolved_keys), "")
            artist = (st or {}).get("artist", "")
            is_vocal = bool((st or {}).get("isVocal", False) or artist)
            cat = (st or {}).get("category") or ("vocal" if is_vocal else "instrumental")
            raw_row = (st or {}).get("raw")
            sort_ord = (
                int(raw_row[2])
                if isinstance(raw_row, list) and len(raw_row) > 2 and isinstance(raw_row[2], (int, float))
                else 9999
            )
            bgm_list.append(
                {
                    "key": key,
                    "assetId": aid,
                    "title": st["title"] if st else f"BGM {aid}",
                    "artist": artist,
                    "isVocal": is_vocal,
                    "category": cat,
                    "sortOrder": sort_ord,
                    "coverKey": cover_key,
                    "durationSec": (st or {}).get("durationSec", 0),
                    "loopStartSample": (st or {}).get("loopStartSample", 0),
                    "loopEndSample": (st or {}).get("loopEndSample", 0),
                }
            )
    bgm_list.sort(key=lambda b: (0 if b["isVocal"] else 1, b["sortOrder"], _natural_sort_key(b["assetId"])))
    ctx.bgm_list = bgm_list

    direct_by_rel: Dict[str, dict] = {}
    for prev_df in ctx.existing_direct_files or []:
        if isinstance(prev_df, dict) and prev_df.get("rel"):
            norm_rel = str(prev_df["rel"]).replace("\\", "/").lstrip("/")
            if not norm_rel or ".." in norm_rel.split("/"):
                continue
            entry_copy = dict(prev_df)
            entry_copy["rel"] = norm_rel
            entry_copy["kind"] = str(entry_copy.get("kind") or "other")
            direct_by_rel[norm_rel] = entry_copy
    if ctx.direct_cache_dir.is_dir():
        for p in ctx.direct_cache_dir.rglob("*"):
            ctx.check_cancel()
            if not p.is_file() or p.name.lower().endswith(".etag.txt"):
                continue
            rel = p.relative_to(ctx.direct_cache_dir).as_posix()
            ext = p.suffix.lower()
            kind = (
                "video"
                if ext in (".mp4", ".webm")
                else ("image" if ext in (".dds", ".png", ".jpg", ".jpeg", ".webp") else "other")
            )
            try:
                fsize = p.stat().st_size
            except OSError:
                continue
            direct_by_rel[rel] = {"rel": rel, "name": p.name, "ext": ext, "kind": kind, "size": fsize}
    ctx.direct_files = sorted(direct_by_rel.values(), key=lambda f: (str(f.get("kind") or "other"), str(f.get("rel") or "")))

    # Named non-character category tree for browsing (including NPCs)
    npcs_grouped: Dict[str, dict] = {}
    for npc_aid, np in ctx.npc_profiles.items():
        if not npc_aid.startswith(("n", "cn")):
            continue
        npcs_grouped[npc_aid] = {
            "assetId": npc_aid,
            "name": np["name"],
            "handle": np.get("handle", ""),
            "portraits": [],
            "spines": [],
            "voiceBanks": [],
        }
    for na in ctx.npc_assets:
        entry = npcs_grouped.setdefault(
            na["stem"],
            {"assetId": na["stem"], "name": na["title"], "handle": "", "portraits": [], "spines": [], "voiceBanks": []},
        )
        entry["portraits"].append(na["key"])
    for sp in ctx.spines:
        if sp.get("isNpc"):
            entry = npcs_grouped.setdefault(
                sp["stem"],
                {"assetId": sp["stem"], "name": sp["label"], "handle": "", "portraits": [], "spines": [], "voiceBanks": []},
            )
            entry["spines"].append(sp["key"])
    for vg in ctx.voice_groups:
        if RE_NPC_STEM.match(vg["groupId"]):
            entry = npcs_grouped.setdefault(
                vg["groupId"],
                {"assetId": vg["groupId"], "name": vg["label"], "handle": "", "portraits": [], "spines": [], "voiceBanks": []},
            )
            entry["voiceBanks"].append({"bucket": vg["bucket"], "groupId": vg["groupId"], "count": vg["count"]})
    ctx.npcs_list = sorted(
        [v for v in npcs_grouped.values() if v["portraits"] or v["spines"] or v["voiceBanks"]],
        key=lambda x: _natural_sort_key(x["assetId"]),
    )

    # 7. Collectibles Archive
    ctx.check_cancel()
    _build_collectibles(ctx, soundtracks_by_asset)


def _build_collectibles(ctx: BuildContext, soundtracks_by_asset: Dict[str, dict]) -> None:
    resolved_keys = ctx.resolved_keys
    md = ctx.md
    teams = ctx.teams
    bases = ctx.bases
    minigame_chars = ctx.minigame_chars

    def _iter_prefix_dedup(prefix_name: str):
        p_slash = prefix_name + "/"
        by_stem: Dict[str, str] = {}
        for k in resolved_keys:
            ctx.check_cancel()
            if not k.startswith(p_slash):
                continue
            if k.endswith("_zh-Hans") or k.endswith("_zh-Hant") or k.endswith("_ja") or k.endswith("_ko"):
                continue
            rest_k = k[len(p_slash):]
            if rest_k.endswith("_en"):
                by_stem[rest_k[:-3]] = k
            else:
                by_stem.setdefault(rest_k, k)
        for st in sorted(by_stem.keys(), key=_natural_sort_key):
            yield st, by_stem[st]

    trophies_map = md.get("trophies", {})
    pframes_map = md.get("profile_frames", {})
    items_map = md.get("items", {})
    relics_map = md.get("relics", {})
    artifacts_map = md.get("artifacts", {})
    gears_map = md.get("mg_gears", {})
    ranks_map = md.get("battle_ranks", {})
    avatars_map = md.get("player_avatars", {})
    schools_map = md.get("schools", {})
    team_by_emblem = {str(t.get("emblemAssetId") or ""): t for t in teams.values() if t.get("emblemAssetId")}
    team_by_bg = {str(t.get("bgAssetId") or ""): t for t in teams.values() if t.get("bgAssetId")}

    collectibles: List[dict] = []
    for pref, grp, grp_lbl, sub_lbl, is_wide in _COLLECTIBLE_SPECS:
        for stem, key in _iter_prefix_dedup(pref):
            title = ""
            desc = ""
            bid_link = ""
            if pref == "TSI":
                title = f"Chat Sticker #{stem}"
                desc = "Circle Chat Stamp"
            elif pref == "TSDI":
                clean_st = stem[:-2] if stem.endswith("_d") else stem
                mg = minigame_chars.get(clean_st)
                title = f"{mg['name']} (Damaged)" if (mg and stem.endswith("_d")) else (mg["name"] if mg else f"Chibi Icon {stem}")
                desc = "Minigame Chibi SD"
            elif pref == "TTT":
                tr = trophies_map.get(stem)
                if tr:
                    title = tr["title"]
                    desc = tr.get("description") or ""
                else:
                    title = "Starter Profile Badge" if stem == "0" else f"Profile Badge #{stem}"
            elif pref == "TTF":
                title = f"Badge Frame #{stem}"
                desc = "Profile Title Background Frame"
            elif pref == "TTS":
                title = f"Badge Gem · {_humanize_stem(stem)}"
                desc = "Profile Title Ornament"
            elif pref == "TPIF":
                pf = pframes_map.get(stem)
                title = pf["title"] if pf else f"Profile Frame #{stem}"
                desc = pf.get("description", "") if pf else "Usable as profile icon frame"
            elif pref == "TPAI":
                av = avatars_map.get(stem)
                title = av["title"] if av else f"Player Avatar #{stem}"
                desc = av.get("description", "") if av else "Usable as profile icon"
            elif pref == "TCI":
                title = f"Circle Emblem #{stem}"
                desc = "Squadron / Circle Symbol"
            elif pref == "TCIF":
                title = f"Circle Frame #{stem}"
                desc = "Circle Emblem Border"
            elif pref in ("TTE", "TTL"):
                tm = team_by_emblem.get(stem) or team_by_bg.get(stem) or (teams.get(stem[:3]) if len(stem) >= 3 else None)
                suffix = "Emblem" if pref == "TTE" else "Logo"
                title = f"{tm['name']} ({suffix})" if tm else f"Squad {suffix} #{stem}"
                desc = tm.get("description", "") if tm else ""
            elif pref == "TSL":
                sc_id = stem.lstrip("0") or stem
                sc_name = schools_map.get(sc_id)
                title = f"{sc_name} Academy Logo" if sc_name else f"Academy Logo #{stem}"
            elif pref in ("TBRE", "TBRL"):
                rname = ranks_map.get(stem)
                kind_s = "Emblem" if pref == "TBRE" else "Logo"
                title = f"{rname} Rank {kind_s}" if rname else f"Battle Rank {kind_s} #{stem}"
            elif pref == "TCNP":
                b_ch = bases.get(stem)
                if b_ch:
                    title = f"{b_ch['name']} Nameplate"
                    bid_link = stem
                else:
                    title = f"Nameplate #{stem}"
            elif pref == "TII":
                alt_id = (stem[0] + stem[2:]) if len(stem) == 6 and stem.startswith("10") else stem
                it = items_map.get(stem) or items_map.get(alt_id)
                title = it["title"] if it else f"Item #{stem}"
                desc = it.get("description", "") if it else ""
            elif pref == "TRI":
                rl = relics_map.get(stem)
                title = rl["title"] if rl else f"Relic #{stem}"
                desc = rl.get("description", "") if rl else ""
            elif pref == "TMI":
                title = f"Module #{stem}"
            elif pref == "TAI":
                title = f"Actuator #{stem}"
            elif pref == "TZBI":
                clean_st = stem.replace("/", "_").replace("_crystal", "")
                art = artifacts_map.get(stem) or artifacts_map.get(clean_st)
                if art:
                    title = f"{art['title']} ({stem.split('_')[-1]})" if "crystal" in stem else art["title"]
                    desc = art.get("description", "")
                else:
                    title = _humanize_stem(stem)
            elif pref == "TTEI":
                gr = gears_map.get(stem)
                title = f"{gr['title']} (Tier {stem})" if gr else f"MG Gear #{stem}"
                desc = gr.get("description", "") if gr else ""
            elif pref == "TEII":
                title = _humanize_stem(stem)
            elif pref == "TSBI":
                title = f"Strategy Buff #{stem}"
            elif pref == "TCC":
                st = soundtracks_by_asset.get(stem)
                title = st["title"] if st else f"Soundtrack Cover #{stem}"
                desc = f"BGM {stem}"

            collectibles.append(
                {
                    "key": key,
                    "prefix": pref,
                    "stem": stem,
                    "group": grp,
                    "groupLabel": grp_lbl,
                    "subLabel": sub_lbl,
                    "title": title or f"{pref} {stem}",
                    "description": desc,
                    "wide": is_wide,
                    "baseId": bid_link,
                    "nativeName": native_filename_for_key(key, ".png"),
                }
            )
    ctx.collectibles = collectibles
