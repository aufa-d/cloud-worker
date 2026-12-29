"""
MessagePack + LZ4BlockArray (Ext 98) parser for Best.HTTP.v3 LocalCache files in GGXView.
Reads MasterData and SceneFrameMaster caches cleanly without modifying local_data/.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import gzip
import io
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import lz4.block
import msgpack


LZ4_BLOCK_ARRAY_EXT = 98
_JST = timezone(timedelta(hours=9))


def _extract_msgpack_ts(val: Any) -> Tuple[int, str]:
    """Decode msgpack.Timestamp or [Timestamp, tzOffsetMin] into (unix_sec, 'YYYY-MM-DD' JST)."""
    ts_obj = None
    if isinstance(val, list) and val and hasattr(val[0], "seconds"):
        ts_obj = val[0]
    elif hasattr(val, "seconds"):
        ts_obj = val
    if ts_obj is not None:
        sec = int(ts_obj.seconds)
        if sec > 0:
            return sec, datetime.fromtimestamp(sec, _JST).strftime("%Y-%m-%d")
    if isinstance(val, str) and len(val) >= 10 and val[:4].isdigit() and ("-" in val or "/" in val):
        norm = val[:10].replace("/", "-")
        try:
            dt = datetime.strptime(norm, "%Y-%m-%d").replace(tzinfo=_JST)
            return int(dt.timestamp()), norm
        except ValueError:
            pass
    return 0, ""


MAX_LZ4_CHUNK_BYTES = 64 * 1024 * 1024  # 64 MiB per block
MAX_LZ4_TOTAL_BYTES = 256 * 1024 * 1024  # 256 MiB total decompressed cap


def _safe_gunzip(raw: bytes, max_bytes: int = MAX_LZ4_TOTAL_BYTES) -> bytes:
    """Decompress gzip payload with a strict uncompressed byte cap against gzip bombs."""
    with gzip.GzipFile(fileobj=io.BytesIO(raw), mode="rb") as gf:
        out = gf.read(max_bytes + 1)
    if len(out) > max_bytes:
        raise ValueError(f"Gzip uncompressed size exceeds cap ({max_bytes} bytes)")
    return out


def decode_msgpack_lz4(raw: bytes) -> Any:
    """
    Decode raw MessagePack payload or [Ext(98, sizes), chunk1, chunk2, ...] LZ4BlockArray.
    Transparently unwraps gzip-encoded HTTP cache files and enforces strict size limits.
    """
    if len(raw) >= 2 and raw[0] == 0x1F and raw[1] == 0x8B:
        raw = _safe_gunzip(raw, MAX_LZ4_TOTAL_BYTES)
    obj = msgpack.unpackb(raw, raw=False, strict_map_key=False)
    if (
        isinstance(obj, list)
        and len(obj) >= 2
        and isinstance(obj[0], msgpack.ExtType)
        and obj[0].code == LZ4_BLOCK_ARRAY_EXT
    ):
        sizes = list(msgpack.Unpacker(io.BytesIO(obj[0].data), raw=False))
        raw_chunks = obj[1:]
        if len(sizes) != len(raw_chunks):
            raise ValueError(f"LZ4BlockArray size count mismatch ({len(sizes)} != {len(raw_chunks)})")
        total_uncompressed = 0
        chunks: List[bytes] = []
        for chunk, sz in zip(raw_chunks, sizes):
            if not isinstance(sz, int) or sz < 0 or sz > MAX_LZ4_CHUNK_BYTES:
                raise ValueError(f"LZ4BlockArray chunk uncompressed_size out of bounds: {sz}")
            total_uncompressed += sz
            if total_uncompressed > MAX_LZ4_TOTAL_BYTES:
                raise ValueError(f"LZ4BlockArray total uncompressed size exceeds cap ({total_uncompressed})")
            chunks.append(lz4.block.decompress(chunk, uncompressed_size=sz))
        decompressed = b"".join(chunks)
        return msgpack.unpackb(decompressed, raw=False, strict_map_key=False)
    return obj


def _safe_str(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, bytes):
        return val.decode("utf-8", "replace")
    return str(val)


def _natural_sort_key(s: str) -> List[Any]:
    return [int(p) if (p.isascii() and p.isdigit()) else p.lower() for p in re.split(r"(\d+)", str(s or ""))]


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None:
        return default
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


_SCENE_FRAME_CONFIG_KEYS = (
    "Phrase",
    "Background",
    "Character1",
    "Character2",
    "Character3",
    "Character4",
    "Character5",
    "Cockpit1",
    "Cockpit2",
    "Cockpit3",
    "Cockpit4",
    "Cockpit5",
    "Bgm",
    "Se",
    "ScreenEffect",
    "Cg",
)


def parse_scene_bin_bytes(raw: bytes, fallback_scene_id: str = "") -> Optional[Tuple[str, List[dict]]]:
    """
    Decode a raw MessagePack/LZ4BlockArray SceneFrameMaster payload (.bin or Best.HTTP.v3 cache)
    into (scene_id, sorted_frames). Returns None if payload is corrupt or not a SceneFrameMaster.
    """
    if not raw or len(raw) < 16:
        return None
    try:
        decoded = decode_msgpack_lz4(raw)
    except Exception:
        return None
    if not isinstance(decoded, list) or not decoded:
        return None

    frames: List[dict] = []
    scene_id_str = ""
    has_scene_marker = False

    for row in decoded:
        if not isinstance(row, list) or len(row) < 5 or not isinstance(row[4], str):
            continue
        order_idx = _safe_int(row[0])
        sc_id = _safe_str(row[1]).strip()
        if sc_id and sc_id != "0":
            scene_id_str = sc_id
        branch_id = _safe_int(row[2])
        branch_sel_id = _safe_int(row[3])
        try:
            cfg = json.loads(row[4])
        except Exception:
            continue
        if not isinstance(cfg, dict):
            continue
        if not has_scene_marker and any(k in cfg for k in _SCENE_FRAME_CONFIG_KEYS):
            has_scene_marker = True
        frames.append(
            {
                "order": order_idx,
                "sceneMasterId": sc_id or fallback_scene_id,
                "branchId": branch_id,
                "branchSelectionId": branch_sel_id,
                "config": cfg,
            }
        )

    final_id = scene_id_str or str(fallback_scene_id or "").strip()
    if not final_id or not frames or not has_scene_marker:
        return None

    for fr in frames:
        if not fr.get("sceneMasterId"):
            fr["sceneMasterId"] = final_id
    frames.sort(key=lambda f: f["order"])
    return final_id, frames


def parse_master_and_scenes(
    http_cache_content_dir: Path,
    existing_scene_frames: Optional[Dict[str, List[dict]]] = None,
    mtime_overrides: Optional[Dict[str, float]] = None,
) -> Dict[str, Any]:
    """
    Scan Best.HTTP.v3 LocalCache Content directory:
      - Find newest MasterData cache (> 1MB MessagePack with [items, version])
      - Find all SceneFrameMaster caches (< 500KB with [Order, SceneMasterId, BranchId, BranchSelId, Json])
    """
    if not http_cache_content_dir.is_dir():
        return {
            "master_version": "",
            "master_file": None,
            "chapters": {},
            "episodes": {},
            "scenes": {},
            "characters_base": {},
            "characters": {},
            "backgrounds": {},
            "soundtracks": {},
            "memories": {},
            "memory_cards": {},
            "date_memory_map": {},
            "stage_banners": {},
            "npc_profiles": {},
            "alt_forms": {},
            "locations": {},
            "home_scenarios": {},
            "home_scenario_lines": {},
            "home_speeches": {},
            "trophies": {},
            "profile_frames": {},
            "items": {},
            "relics": {},
            "artifacts": {},
            "mg_gears": {},
            "battle_ranks": {},
            "player_avatars": {},
            "adult_cgs": {},
            "scene_frames": {},
            "tag_counts": {},
        }

    # Scan ALL non-header cache files under LocalCache/Content/ (supports both <hash>/content.cache and flat <hash> files)
    candidates = [
        p
        for p in http_cache_content_dir.rglob("*")
        if p.is_file()
        and p.name != "headers.cache"
        and not p.name.endswith((".headers", ".meta", ".tmp"))
    ]
    # Sort newest mtime first, then largest first
    def _eff_mtime(p: Path) -> float:
        if mtime_overrides:
            for k in (p.as_posix(), f"{p.parent.name}/{p.name}", p.name):
                if k in mtime_overrides:
                    return float(mtime_overrides[k])
        return p.stat().st_mtime

    candidates.sort(key=lambda p: (_eff_mtime(p), p.stat().st_size), reverse=True)

    master_obj = None
    master_file = None
    master_path = None
    master_sort_key: Tuple[List[Any], float, int] = ([], 0.0, 0)
    scene_frames: Dict[str, List[dict]] = {}

    for p in candidates:
        size = p.stat().st_size
        if size < 16:
            continue
        try:
            raw = p.read_bytes()
            decoded = decode_msgpack_lz4(raw)
        except Exception:
            continue

        # Detect MasterData: [items_list, version_str] where items_list has [tag, row_list]
        if (
            size > 500_000
            and isinstance(decoded, list)
            and len(decoded) == 2
            and isinstance(decoded[0], list)
            and isinstance(decoded[1], str)
            and len(decoded[0]) > 100
        ):
            cur_key = (_natural_sort_key(decoded[1]), _eff_mtime(p), size)
            if cur_key > master_sort_key:
                master_obj = decoded
                master_file = p.parent.name if p.name == "content.cache" else p.name
                master_path = str(p)
                master_sort_key = cur_key
            continue

        # Detect SceneFrameMaster: list of rows [Order, SceneMasterId, BranchId, BranchSelId, ConfigJson]
        if (
            size < 500_000
            and isinstance(decoded, list)
            and len(decoded) > 0
            and isinstance(decoded[0], list)
            and len(decoded[0]) >= 5
            and isinstance(decoded[0][4], str)
            and ("Phrase" in decoded[0][4] or "Background" in decoded[0][4] or "Character1" in decoded[0][4])
        ):
            frames: List[dict] = []
            scene_id_str = ""
            for row in decoded:
                if not isinstance(row, list) or len(row) < 5:
                    continue
                order_idx = _safe_int(row[0])
                sc_id = _safe_str(row[1])
                if sc_id:
                    scene_id_str = sc_id
                branch_id = _safe_int(row[2])
                branch_sel_id = _safe_int(row[3])
                try:
                    cfg = json.loads(row[4])
                except Exception:
                    cfg = {"raw": row[4]}
                frames.append(
                    {
                        "order": order_idx,
                        "sceneMasterId": sc_id,
                        "branchId": branch_id,
                        "branchSelectionId": branch_sel_id,
                        "config": cfg,
                    }
                )
            if scene_id_str and frames:
                frames.sort(key=lambda f: f["order"])
                # Keep newest if multiple caches exist for same scene
                if scene_id_str not in scene_frames:
                    scene_frames[scene_id_str] = frames

    result: Dict[str, Any] = {
        "master_version": master_obj[1] if master_obj else "",
        "master_file": master_file,
        "master_path": master_path,
        "chapters": {},
        "sub_chapters": {},
        "schools": {},
        "episodes": {},
        "scenes": {},
        "teams": {},
        "characters_base": {},
        "characters": {},
        "backgrounds": {},
        "soundtracks": {},
        "memories": {},
        "memory_cards": {},
        "memory_cg_map": {},
        "date_memory_map": {},
        "stage_banners": {},
        "npc_profiles": {},
        "alt_forms": {},
        "events": {},
        "mecha": {},
        "minigame_chars": {},
        "locations": {},
        "home_scenarios": {},
        "home_scenario_lines": {},
        "home_speeches": {},
        "voice_labels": {},
        "trophies": {},
        "profile_frames": {},
        "items": {},
        "relics": {},
        "artifacts": {},
        "mg_gears": {},
        "battle_ranks": {},
        "player_avatars": {},
        "talks": {},
        "talk_choices": {},
        "guides": [],
        "districts": [],
        "scene_branches": {},
        "scene_branch_meta": {},
        "adult_cgs": {},
        "scene_frames": ({**(existing_scene_frames or {}), **scene_frames}),
        "tag_counts": {},
    }

    if not master_obj:
        return result

    items_list = master_obj[0]
    by_tag: Dict[int, List[Any]] = {}
    for entry in items_list:
        if isinstance(entry, list) and len(entry) >= 2:
            tag = _safe_int(entry[0], -1)
            if tag >= 0:
                by_tag.setdefault(tag, []).append(entry[1])

    result["tag_counts"] = {str(k): len(v) for k, v in sorted(by_tag.items())}

    # tag=271: ChaptersMaster
    for r in by_tag.get(271, []):
        if isinstance(r, list) and len(r) >= 4:
            cid = _safe_int(r[0])
            asset_id = _safe_str(r[-1])
            for cand in reversed(r):
                s = _safe_str(cand)
                if s.isdigit() and len(s) >= 4:
                    asset_id = s
                    break
            result["chapters"][str(cid)] = {
                "id": cid,
                "title": _safe_str(r[1]),
                "subtitle": _safe_str(r[2]),
                "description": _safe_str(r[3]),
                "order": _safe_int(r[4], 0) if len(r) > 4 else 0,
                "part": _safe_int(r[8], 1) if len(r) > 8 else 1,
                "assetId": asset_id,
                "raw": r[:10],
            }

    # tag=8: EpisodesMaster
    for r in by_tag.get(8, []):
        if isinstance(r, list) and len(r) >= 5:
            eid = _safe_int(r[0])
            chap_id = _safe_int(r[1])
            title = _safe_str(r[2])
            subtitle = _safe_str(r[3])
            order = _safe_int(r[4])
            char_master_id = _safe_str(r[5]) if len(r) > 5 and _safe_int(r[5]) >= 100000 else ""
            thumb_id = _safe_str(r[9]) if len(r) > 9 else ""
            asset_id = thumb_id or char_master_id
            if not asset_id:
                for cand in r[5:]:
                    s = _safe_str(cand)
                    if s and s != "0":
                        asset_id = s
                        break
            result["episodes"][str(eid)] = {
                "id": eid,
                "chapterId": chap_id,
                "title": title,
                "subtitle": subtitle,
                "order": order,
                "charMasterId": char_master_id,
                "thumbAssetId": thumb_id,
                "assetId": asset_id,
                "raw": r,
            }

    # tag=10: SceneBranchMaster ([Id, BranchType, IsAffectStory])
    for r in by_tag.get(10, []):
        if isinstance(r, list) and len(r) >= 2:
            bid = _safe_int(r[0])
            result["scene_branch_meta"][str(bid)] = {
                "id": bid,
                "type": _safe_int(r[1]),
                "isAffectStory": bool(r[2]) if len(r) > 2 else False,
            }

    # tag=12: SceneBranchSelectionMaster ([Id, BranchId, Label, ...])
    for r in by_tag.get(12, []):
        if isinstance(r, list) and len(r) >= 3:
            bsid = _safe_int(r[0])
            lbl = _safe_str(r[2]).replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
            result["scene_branches"][str(bsid)] = {
                "id": bsid,
                "branchId": _safe_int(r[1]),
                "label": lbl,
            }

    # tag=13: ScenesMaster ([Id, EpisodeMasterId, Types, Order, IsAdult, Title, AssetId])
    for r in by_tag.get(13, []):
        if isinstance(r, list) and len(r) >= 7:
            sid = _safe_str(r[0])
            result["scenes"][sid] = {
                "id": sid,
                "episodeId": _safe_int(r[1]),
                "type": _safe_int(r[2]),
                "order": _safe_int(r[3]),
                "isAdult": bool(r[4]),
                "title": _safe_str(r[5]),
                "assetId": _safe_str(r[6]),
            }

    # tag=19: HomeBackgroundsMaster ([Id, Name, ..., AssetId])
    for r in by_tag.get(19, []):
        if isinstance(r, list) and len(r) >= 2:
            bid = _safe_int(r[0])
            asset_id = ""
            for cand in reversed(r[2:]):
                s = _safe_str(cand)
                if s:
                    asset_id = s
                    break
            result["backgrounds"][str(bid)] = {
                "id": bid,
                "title": _safe_str(r[1]),
                "assetId": asset_id,
                "raw": r,
            }

    # tag=21: HomeSoundtracksMaster ([Id, Title, Order, DurSec, ..., AssetId=5, LoopStart=6, LoopEnd=7])
    for r in by_tag.get(21, []):
        if isinstance(r, list) and len(r) >= 4:
            tid = _safe_int(r[0])
            title = _safe_str(r[1])
            dur_sec = _safe_int(r[3]) if len(r) > 3 else 0
            asset_id = _safe_str(r[5]) if len(r) > 5 else ""
            if not (asset_id.isdigit() and len(asset_id) >= 4):
                asset_id = ""
                for cand in r[2:]:
                    s = _safe_str(cand)
                    if s.isdigit() and len(s) >= 4:
                        asset_id = s
                        break
                if not asset_id:
                    asset_id = _safe_str(r[3]) if len(r) > 3 else ""
            loop_start = _safe_int(r[6]) if len(r) > 6 else 0
            loop_end = _safe_int(r[7]) if len(r) > 7 else 0
            artist = _safe_str(r[9]).strip() if len(r) > 9 and r[9] else ""
            result["soundtracks"][str(tid)] = {
                "id": tid,
                "title": title,
                "assetId": asset_id,
                "durationSec": dur_sec,
                "loopStartSample": loop_start,
                "loopEndSample": loop_end,
                "artist": artist,
                "isVocal": bool(artist),
                "category": "vocal" if artist else "instrumental",
                "raw": r,
            }

    # tag=73: Quest / LocationNode Master -> exact release timestamp per SubChapterId (r[8] -> r[13])
    sub_release_ts: Dict[int, Tuple[int, str]] = {}
    for r in by_tag.get(73, []):
        if isinstance(r, list) and len(r) > 13:
            sc_ref = _safe_int(r[8])
            if sc_ref > 0:
                sec, dstr = _extract_msgpack_ts(r[13])
                if sec > 0:
                    prev = sub_release_ts.get(sc_ref)
                    if not prev or sec < prev[0]:
                        sub_release_ts[sc_ref] = (sec, dstr)

    # tag=16: SubChapters / Quest Chapters
    for r in by_tag.get(16, []):
        if isinstance(r, list) and len(r) >= 4:
            sc_id = _safe_int(r[0])
            rel_ts, rel_date = sub_release_ts.get(sc_id, (0, ""))
            result["sub_chapters"][str(sc_id)] = {
                "id": sc_id,
                "code": _safe_str(r[1]),
                "title": _safe_str(r[2]),
                "chapterId": _safe_int(r[3]),
                "assetId": _safe_str(r[5]) if len(r) > 5 else "",
                "description": _safe_str(r[6]) if len(r) > 6 else "",
                "chapterGroupId": _safe_int(r[7]) if len(r) > 7 else 0,
                "releaseTs": rel_ts,
                "releaseDate": rel_date,
            }

    # tag=59: CharacterVoiceMaster ([Id, Order, ..., Label, MotionKey, ...])
    for r in by_tag.get(59, []):
        if isinstance(r, list) and len(r) >= 5:
            mkey = _safe_str(r[4])
            if mkey:
                result["voice_labels"][mkey] = {
                    "id": _safe_int(r[0]),
                    "label": _safe_str(r[3]),
                    "key": mkey,
                }

    # tag=58: Teams / Squads ([Id, Name, Desc, EmblemId, BgId, CollabIdx])
    for r in by_tag.get(58, []):
        if isinstance(r, list) and len(r) >= 3:
            tid = _safe_int(r[0])
            result["teams"][str(tid)] = {
                "id": tid,
                "name": _safe_str(r[1]),
                "description": _safe_str(r[2]),
                "emblemAssetId": _safe_str(r[3]) if len(r) > 3 else "",
                "bgAssetId": _safe_str(r[4]) if len(r) > 4 else "",
            }

    # tag=66: SkillMaster ([0=Id, 1=Name, ..., 10=[[lv, desc], ...], 11=[[paramKey, type, [[lv, val], ...]], ...]])
    def _fmt_skill_val(v: object) -> str:
        try:
            fv = float(v)  # type: ignore[arg-type]
            return str(int(fv)) if fv.is_integer() else f"{fv:g}"
        except Exception:
            return _safe_str(v)

    skills_by_id: Dict[int, dict] = {}
    for r in by_tag.get(66, []):
        if isinstance(r, list) and len(r) >= 11:
            sk_id = _safe_int(r[0])
            sk_name = _safe_str(r[1])
            if not sk_id or not sk_name:
                continue
            params_by_key_lv: Dict[str, Dict[int, str]] = {}
            raw_params = r[11] if len(r) > 11 and isinstance(r[11], list) else []
            for p_row in raw_params:
                if isinstance(p_row, list) and len(p_row) >= 3 and isinstance(p_row[2], list):
                    pk = _safe_str(p_row[0])
                    if not pk:
                        continue
                    lv_map: Dict[int, str] = {}
                    for pair in p_row[2]:
                        if isinstance(pair, list) and len(pair) >= 2:
                            lv_map[_safe_int(pair[0])] = _fmt_skill_val(pair[1])
                    params_by_key_lv[pk] = lv_map
            lv_descs: List[dict] = []
            raw_descs = r[10] if isinstance(r[10], list) else []
            for d_row in raw_descs:
                if isinstance(d_row, list) and len(d_row) >= 2:
                    lv = _safe_int(d_row[0])
                    txt = _safe_str(d_row[1]).replace("\\n", "\n")
                    for pk, lv_map in params_by_key_lv.items():
                        val_s = lv_map.get(lv) or next(iter(lv_map.values()), "")
                        if val_s:
                            txt = txt.replace(f"{{{pk}}}", val_s)
                    lv_descs.append({"level": lv, "text": txt})
            skills_by_id[sk_id] = {
                "skillId": sk_id,
                "name": sk_name,
                "description": lv_descs[0]["text"] if lv_descs else "",
                "levelDescriptions": lv_descs,
            }

    # tag=39: MemoryCardSkillMaster ([rowId, slotOrder, memoryCardId, skillId])
    mc_skills_by_id: Dict[str, List[dict]] = {}
    for r in by_tag.get(39, []):
        if isinstance(r, list) and len(r) >= 4:
            slot = _safe_int(r[1])
            mc_ref = _safe_str(r[2])
            sk_ref = _safe_int(r[3])
            sk_info = skills_by_id.get(sk_ref)
            if mc_ref and sk_info:
                mc_skills_by_id.setdefault(mc_ref, []).append({"slot": slot, **sk_info})
    for lst in mc_skills_by_id.values():
        lst.sort(key=lambda x: (x.get("slot", 0), x.get("skillId", 0)))

    # tag=173: FieldEffectMaster ([0=Id, 1={lv: name}, 2={lv: desc}, 3={lv: iconId}, ...])
    def _clean_rich_text(s: str) -> str:
        import re as _re
        return _re.sub(r"</?color[^>]*>", "", s.replace("\\n", "\n")).strip()

    field_effects_by_id: Dict[int, dict] = {}
    for r in by_tag.get(173, []):
        if isinstance(r, list) and len(r) >= 3:
            fe_id = _safe_int(r[0])
            names_d = r[1] if isinstance(r[1], dict) else {}
            descs_d = r[2] if isinstance(r[2], dict) else {}
            icons_d = r[3] if len(r) > 3 and isinstance(r[3], dict) else {}
            if not fe_id or not names_d:
                continue
            name_val = next((_safe_str(v) for _, v in sorted(names_d.items()) if v), "")
            desc_vals = [_clean_rich_text(_safe_str(v)) for _, v in sorted(descs_d.items()) if v]
            icon_val = next((_safe_str(v) for _, v in sorted(icons_d.items()) if v), "")
            field_effects_by_id[fe_id] = {
                "effectId": fe_id,
                "name": name_val,
                "description": desc_vals[0] if desc_vals else "",
                "descriptionMax": desc_vals[-1] if len(desc_vals) > 1 and desc_vals[-1] != desc_vals[0] else "",
                "iconAssetId": icon_val,
            }

    # tag=184: MemoryCardFieldEffectMaster ([rowId, slotOrder, memoryCardId, effectId])
    mc_traits_by_id: Dict[str, List[dict]] = {}
    for r in by_tag.get(184, []):
        if isinstance(r, list) and len(r) >= 4:
            slot = _safe_int(r[1])
            mc_ref = _safe_str(r[2])
            fe_ref = _safe_int(r[3])
            fe_info = field_effects_by_id.get(fe_ref)
            if mc_ref and fe_info:
                mc_traits_by_id.setdefault(mc_ref, []).append({"slot": slot, **fe_info})
    for lst in mc_traits_by_id.values():
        lst.sort(key=lambda x: (x.get("slot", 0), x.get("effectId", 0)))

    # tag=37: MemoryCards / Gallery Illustrations (1=SR Memory, 2=Char Bond, 3=SSR Memory)
    # Key strictly by primary card id first, then add assetId aliases only when they don't collide with any card id.
    _mc_alias_pending: List[Tuple[str, dict]] = []
    for r in by_tag.get(37, []):
        if isinstance(r, list) and len(r) >= 5:
            cid = _safe_str(r[0])
            aid = _safe_str(r[4])
            base_ids: List[int] = []
            cond_team_ids: List[int] = []
            cond_school_ids: List[int] = []
            if len(r) > 5 and isinstance(r[5], list):
                for t in r[5]:
                    if isinstance(t, list) and len(t) >= 2 and _safe_int(t[1]) > 0:
                        bid_v = _safe_int(t[1])
                        if bid_v not in base_ids:
                            base_ids.append(bid_v)
                    if isinstance(t, list) and len(t) >= 6:
                        sc_v = _safe_int(t[4])
                        tm_v = _safe_int(t[5])
                        if sc_v > 0 and sc_v not in cond_school_ids:
                            cond_school_ids.append(sc_v)
                        if tm_v > 0 and tm_v not in cond_team_ids:
                            cond_team_ids.append(tm_v)
            if not base_ids and aid and aid.isdigit() and len(aid) == 6:
                bid_v = _safe_int(aid[:3])
                if bid_v > 0:
                    base_ids.append(bid_v)
            single_bid = base_ids[0] if len(base_ids) == 1 else 0
            card_obj = {
                "id": cid,
                "rarity": _safe_int(r[1]),
                "title": _safe_str(r[2]),
                "quote": _safe_str(r[3]),
                "assetId": aid,
                "singleBaseId": single_bid,
                "baseIds": base_ids,
                "conditionTeamIds": cond_team_ids,
                "conditionSchoolIds": cond_school_ids,
                "skills": mc_skills_by_id.get(cid, []),
                "traits": mc_traits_by_id.get(cid, []),
            }
            if cid and cid not in result["memory_cards"]:
                result["memory_cards"][cid] = card_obj
            if aid and aid.isdigit() and len(aid) in (5, 6):
                _mc_alias_pending.append((aid, card_obj))
    for aid, card_obj in _mc_alias_pending:
        if aid not in result["memory_cards"]:
            result["memory_cards"][aid] = card_obj

    # tag=201: SpecialMemory / Date Episode Unlock Master
    # Row format: [0=SpecialMemoryMasterId (matches Episode.raw[8]), 1=GroupId, 2=CharacterMasterId (exact SR/SSR card)]
    for r in by_tag.get(201, []):
        if isinstance(r, list) and len(r) >= 3:
            sm_id = _safe_int(r[0])
            ch_id = _safe_int(r[2])
            if sm_id and ch_id:
                result["date_memory_map"][str(sm_id)] = ch_id

    # tag=126: CharacterSchoolsMaster
    for r in by_tag.get(126, []):
        if isinstance(r, list) and len(r) >= 2:
            result["schools"][str(_safe_int(r[0]))] = _safe_str(r[1])

    # tag=41: CharacterBasesMaster
    # [0=Id, 1=Name, 2=NameRuby, 3=Order, 4=TeamId, 5=SchoolId, 6=Hobby, 7=Desc, 8=BMonth, 9=BDay, 10=BgAssetId, 11=BirthPlace, 12=Favorite, 13=Height]
    for r in by_tag.get(41, []):
        if isinstance(r, list) and len(r) >= 2:
            cbid = _safe_int(r[0])
            team_id = _safe_int(r[4]) if len(r) > 4 else 0
            school_id = _safe_int(r[5]) if len(r) > 5 else 0
            hobby = _safe_str(r[6]) if len(r) > 6 else ""
            bio = _safe_str(r[7]) if len(r) > 7 and isinstance(r[7], str) else ""
            if not bio:
                for cand in reversed(r[2:]):
                    s = _safe_str(cand)
                    if len(s) > 10 and s != hobby:
                        bio = s
                        break
            b_mon = _safe_int(r[8]) if len(r) > 8 else 0
            b_day = _safe_int(r[9]) if len(r) > 9 else 0
            cname = _safe_str(r[1])
            if cbid == 147:
                cname = "Nina Mishina (Nina / Gina)"
            elif cbid == 155:
                cname = "Gina Mishina (Alt)"
            result["characters_base"][str(cbid)] = {
                "id": cbid,
                "name": cname,
                "nameRuby": _safe_str(r[2]) if len(r) > 2 else "",
                "teamId": team_id,
                "schoolId": school_id,
                "schoolName": result["schools"].get(str(school_id), ""),
                "hobby": hobby,
                "bio": bio,
                "birthday": f"{b_mon}/{b_day}" if b_mon and b_day else "",
                "birthPlace": _safe_str(r[11]) if len(r) > 11 else "",
                "favorite": _safe_str(r[12]) if len(r) > 12 else "",
                "height": _safe_str(r[13]) if len(r) > 13 else "",
                "bgAssetId": _safe_str(r[10]) if len(r) > 10 else "",
                "raw": r,
            }

    rarity_map = {1: "R", 2: "R+", 3: "SR", 4: "SR+", 5: "SSR", 6: "SSR+", 7: "UR", 8: "UR+", 9: "LR"}
    attr_map = {1: "Aggressive", 2: "Smart", 3: "Shy", 4: "Cute", 5: "Comical", 6: "Clever"}
    role_map = {1: "Physical Attacker", 2: "Intelligence Attacker", 3: "Tank", 4: "Support", 5: "Control"}
    type_map = {1: "Physical", 2: "Energy", 3: "Agility"}
    pos_map = {1: "Front", 2: "Back", 3: "Front/Back"}

    # tag=53: CharactersMaster ([Id, CharBaseId, IsDefault, VariantTitle, Order, Rarity, Type, Attr, AssetId, ...])
    for r in by_tag.get(53, []):
        if isinstance(r, list) and len(r) >= 3:
            cid = _safe_int(r[0])
            cbid = _safe_int(r[1])
            variant = _safe_str(r[3]) if len(r) > 3 and isinstance(r[3], str) else ""
            asset_id = ""
            if len(r) > 8 and _safe_str(r[8]).isdigit() and len(_safe_str(r[8])) == 6:
                asset_id = _safe_str(r[8])
            if not asset_id:
                for cand in r[2:]:
                    if isinstance(cand, bool) or cand is None:
                        continue
                    s = _safe_str(cand)
                    if not s:
                        continue
                    if s.isdigit() and len(s) == 6:
                        asset_id = s
                        break
            if not variant:
                for cand in r[2:]:
                    if isinstance(cand, bool) or cand is None:
                        continue
                    s = _safe_str(cand)
                    if s and not s.isdigit() and len(s) >= 2:
                        variant = s
                        break
            base = result["characters_base"].get(str(cbid), {})
            result["characters"][str(cid)] = {
                "id": cid,
                "baseId": cbid,
                "name": base.get("name", f"Char {cbid}"),
                "variantTitle": variant,
                "assetId": asset_id,
                "rarity": rarity_map.get(_safe_int(r[5]) if len(r) > 5 else 0, ""),
                "combatType": type_map.get(_safe_int(r[6]) if len(r) > 6 else 0, ""),
                "attribute": attr_map.get(_safe_int(r[7]) if len(r) > 7 else 0, ""),
                "position": pos_map.get(_safe_int(r[37]) if len(r) > 37 else 0, ""),
                "role": role_map.get(_safe_int(r[38]) if len(r) > 38 else 0, ""),
                "raw": r,
            }

    # tag=65: Memory / OS ([Id, Title, Description, AssetId])
    import re as _re
    for r in by_tag.get(65, []):
        if isinstance(r, list) and len(r) >= 4:
            mid = _safe_int(r[0])
            desc = _safe_str(r[2])
            aid = _safe_str(r[3])
            result["memories"][str(mid)] = {
                "id": mid,
                "title": _safe_str(r[1]),
                "description": desc,
                "assetId": aid,
                "raw": r,
            }
            # Supplement collab/extra base characters missing from tag=41 (e.g. 135..153)
            if aid.isdigit() and len(aid) >= 6:
                bkey = str(int(aid[:3]))
                if bkey not in result["characters_base"]:
                    m_for = _re.search(r"Exclusive OS for\s+([^\"':]+)|Dedicated OS for\s+([^\"':]+)|^([^:]+):", desc)
                    cname = (
                        (m_for.group(1) or m_for.group(2) or m_for.group(3)).strip()
                        if m_for
                        else f"Character {bkey}"
                    )
                    result["characters_base"][bkey] = {
                        "id": int(bkey),
                        "name": cname,
                        "teamId": 801 if int(bkey) < 160 else 0,
                        "hobby": "",
                        "bio": desc,
                        "raw": r,
                    }

    # tag=259: Memory CG mapping ([Id (matches TMCB/<Id>), Order, CharBaseId, EpId, Type, Level/Key])
    for r in by_tag.get(259, []):
        if isinstance(r, list) and len(r) >= 4:
            mc_id = _safe_str(r[0])
            base_id = _safe_int(r[2])
            ep_id = _safe_int(r[3])
            if mc_id:
                result["memory_cg_map"][mc_id] = {
                    "id": mc_id,
                    "baseId": base_id,
                    "episodeId": ep_id,
                    "assetId": mc_id,
                }

    # tag=220: Chapter Stage / Feature Banners (TMGIB/<stem>)
    for r in by_tag.get(220, []):
        if isinstance(r, list) and len(r) >= 10:
            group_id = _safe_int(r[0])
            for cand in r[9:]:
                s = _safe_str(cand)
                if s and s.isdigit() and s not in result["stage_banners"]:
                    result["stage_banners"][s] = {
                        "assetId": s,
                        "groupId": group_id,
                        "chapterIdx": _safe_int(r[1]),
                        "stageIdx": _safe_int(r[2]),
                    }

    # tag=86: Profiles & NPC Contacts ([Id, Type, Name, Handle, AssetId, ...])
    for r in by_tag.get(86, []):
        if isinstance(r, list) and len(r) >= 5:
            aid = _safe_str(r[4])
            name = _safe_str(r[2]).replace("%usernameusernameuserna%", "Commander")
            if aid:
                result["npc_profiles"][aid] = {
                    "id": _safe_int(r[0]),
                    "type": _safe_int(r[1]),
                    "name": name,
                    "handle": _safe_str(r[3]),
                    "assetId": aid,
                }

    # tag=330: Alt Forms / Dual Unit Links ([Id, ParentAssetId, BaseId, Slot, FormAssetId, NpcId])
    for r in by_tag.get(330, []):
        if isinstance(r, list) and len(r) >= 6:
            npc_id = _safe_str(r[5])
            if npc_id:
                result["alt_forms"][npc_id] = {
                    "baseId": _safe_int(r[2]),
                    "parentAssetId": _safe_str(r[1]),
                    "formAssetId": _safe_str(r[4]),
                }

    # tag=210: Story Events (exact msgpack.Timestamp start/end dates from r[3], r[4])
    for r in by_tag.get(210, []):
        if isinstance(r, list) and len(r) >= 2:
            ev_id = _safe_int(r[0])
            start_ts, start_date = _extract_msgpack_ts(r[3]) if len(r) > 3 else (0, "")
            end_ts, end_date = _extract_msgpack_ts(r[4]) if len(r) > 4 else (0, "")
            result["events"][str(ev_id)] = {
                "id": ev_id,
                "title": _safe_str(r[1]),
                "order": _safe_int(r[2]) if len(r) > 2 else ev_id,
                "startTs": start_ts,
                "startDate": start_date,
                "endTs": end_ts,
                "endDate": end_date,
                "bannerAssetId": _safe_str(r[9]) if len(r) > 9 else "",
                "introEpisodeId": _safe_int(r[10]) if len(r) > 10 else 0,
            }

    # tag=89: TalkChoiceMaster ([ChoiceId, ChoiceGroupId, Text])
    for r in by_tag.get(89, []):
        if isinstance(r, list) and len(r) >= 3:
            cg_id = str(_safe_int(r[1]))
            txt = _safe_str(r[2]).replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
            result["talk_choices"].setdefault(cg_id, []).append(
                {"id": _safe_int(r[0]), "text": txt}
            )

    # tag=90: TalkMessageMaster ([Id, TalkId, ChoiceGroupId, ReplyToChoiceId, SenderId, Text, Order, ...])
    for r in by_tag.get(90, []):
        if isinstance(r, list) and len(r) >= 7:
            tid = str(_safe_int(r[1]))
            msg_id = _safe_int(r[0])
            txt = (
                _safe_str(r[5])
                .replace("%usernameusernameuserna%", "Commander")
                .replace("%username%", "Commander")
                .strip()
            )
            result["talks"].setdefault(tid, []).append(
                {
                    "id": msg_id,
                    "talkId": tid,
                    "choiceGroupId": _safe_int(r[2]),
                    "replyToChoiceId": _safe_int(r[3]),
                    "senderId": _safe_int(r[4]),
                    "text": txt,
                    "order": _safe_int(r[6]),
                }
            )
    for msgs in result["talks"].values():
        msgs.sort(key=lambda m: (m["order"], m["id"]))

    # tag=187: GameGuideMaster ([Id, GroupId, Order, Rank, Title, Description])
    for r in by_tag.get(187, []):
        if isinstance(r, list) and len(r) >= 6:
            result["guides"].append(
                {
                    "id": _safe_int(r[0]),
                    "groupId": _safe_int(r[1]),
                    "order": _safe_int(r[2]),
                    "rank": _safe_int(r[3]),
                    "title": _safe_str(r[4]),
                    "description": _safe_str(r[5]).replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander"),
                }
            )
    result["guides"].sort(key=lambda g: (int(g.get("rank") or 0), g["groupId"], g["order"], g["id"]))

    # tag=199: Academy Districts ([Id, Name, Description, Order, ...])
    for r in by_tag.get(199, []):
        if isinstance(r, list) and len(r) >= 4:
            result["districts"].append(
                {
                    "id": _safe_int(r[0]),
                    "name": _safe_str(r[1]),
                    "description": _safe_str(r[2]),
                    "order": _safe_int(r[3]),
                }
            )
    result["districts"].sort(key=lambda d: d["order"])

    # tag=258: Mecha / Enemy Lore
    for r in by_tag.get(258, []):
        if isinstance(r, list) and len(r) >= 8:
            mid = _safe_int(r[0])
            result["mecha"][str(mid)] = {
                "id": mid,
                "faction": _safe_str(r[2]),
                "category": _safe_str(r[3]),
                "name": _safe_str(r[4]),
                "assetId": _safe_str(r[7]),
                "description": _safe_str(r[8]) if len(r) > 8 else "",
            }

    # tag=294: Minigame Characters ([Id, Order, Name, SpineStem, ...])
    for r in by_tag.get(294, []):
        if isinstance(r, list) and len(r) >= 4:
            stem = _safe_str(r[3])
            if stem:
                result["minigame_chars"][stem] = {
                    "id": _safe_int(r[0]),
                    "name": _safe_str(r[2]),
                    "stem": stem,
                }

    # tag=94: HomeScenarioes
    for r in by_tag.get(94, []):
        if isinstance(r, list) and len(r) >= 4:
            hsid = _safe_str(r[0])
            title = ""
            char_id = _safe_int(r[1])
            ep_id = _safe_int(r[-1]) if len(r) > 2 else 0
            for cand in r[2:]:
                s = _safe_str(cand)
                if s and not s.isdigit():
                    title = s
                    break
            result["home_scenarios"][hsid] = {
                "id": hsid,
                "charId": char_id,
                "title": title,
                "episodeId": ep_id,
                "raw": r,
            }

    # tag=95: HomeScenarioLines
    for r in by_tag.get(95, []):
        if isinstance(r, list) and len(r) >= 5:
            line_id = _safe_int(r[0])
            scen_id = _safe_str(r[1])
            text = ""
            audio = ""
            for cand in r[2:]:
                s = _safe_str(cand)
                if s.endswith(".ogg") or s.endswith(".wav"):
                    audio = s
                elif s and not s.isdigit() and len(s) > len(text):
                    text = s
            text = (
                text.replace("%usernameusernameuserna%", "Commander")
                .replace("%username%", "Commander")
            )
            line_order = _safe_int(r[2], 0) if len(r) > 2 else 0
            result["home_scenario_lines"].setdefault(scen_id, []).append(
                {
                    "id": line_id,
                    "order": line_order,
                    "scenarioId": scen_id,
                    "text": text,
                    "audioFile": audio,
                    "raw": r,
                }
            )
    for lines in result["home_scenario_lines"].values():
        lines.sort(key=lambda x: (x.get("order") or 999999, x["id"]))

    # tag=183: Adult CG & Event Story CG mapping (c100201, s200017, s300004, 30054_ep)
    for r in by_tag.get(183, []):
        if isinstance(r, list) and len(r) >= 5:
            acid = _safe_str(r[0])
            ep_id = _safe_int(r[2])
            is_adult = bool(r[3]) if isinstance(r[3], bool) else False
            asset_id = _safe_str(r[4])
            if asset_id:
                result["adult_cgs"][acid] = {
                    "id": acid,
                    "episodeId": ep_id,
                    "isAdult": is_adult,
                    "assetId": asset_id,
                    "raw": r,
                }

    # tag=200: Locations
    for r in by_tag.get(200, []):
        if isinstance(r, list) and len(r) >= 2:
            lid = _safe_str(r[0])
            name = ""
            asset_id = ""
            for cand in r[1:]:
                s = _safe_str(cand)
                if s.isdigit() and len(s) >= 4:
                    asset_id = s
                elif s and not s.isdigit():
                    name = s
            result["locations"][lid] = {
                "id": lid,
                "name": name,
                "assetId": asset_id,
                "raw": r,
            }

    # tag=253: HomeSpeechesMaster
    for r in by_tag.get(253, []):
        if isinstance(r, list) and len(r) >= 8:
            sp_id = _safe_int(r[0])
            sp_type = _safe_int(r[1], 1)
            char_asset = _safe_str(r[2])
            text = (
                _safe_str(r[4])
                .replace("%usernameusernameuserna%", "Commander")
                .replace("%username%", "Commander")
                .replace("\\n", "\n")
            )
            motion1 = _safe_str(r[7])
            motion2 = _safe_str(r[8]) if len(r) > 8 else ""
            motion3 = _safe_str(r[9]) if len(r) > 9 else ""
            result["home_speeches"].setdefault(char_asset, []).append(
                {
                    "id": sp_id,
                    "charAssetId": char_asset,
                    "speechType": sp_type,
                    "text": text,
                    "motionKey": motion1,
                    "motionKeys": [m for m in (motion1, motion2, motion3) if m],
                }
            )

    # tag=27: Trophies / Profile Badges ([Id, Title, ..., CondDesc=6, ShortText=7, ..., AssetId=10, StyleType=11])
    for r in by_tag.get(27, []):
        if isinstance(r, list) and len(r) >= 11:
            aid = _safe_str(r[10])
            if not aid:
                continue
            style_type = _safe_int(r[11]) if len(r) > 11 else 0
            title = _safe_str(r[1]).replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
            cond = _safe_str(r[6]).replace("\\n", "\n").replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
            short_t = _safe_str(r[7])
            prev = result["trophies"].get(aid)
            if not prev or (style_type == 1 and prev.get("styleType") != 1):
                result["trophies"][aid] = {
                    "id": _safe_int(r[0]),
                    "title": title,
                    "description": cond or short_t,
                    "shortText": short_t,
                    "assetId": aid,
                    "styleType": style_type,
                }

    # tag=25: Profile Icon Frames ([Id, Order, AssetId, IsDefault, Title, Desc])
    for r in by_tag.get(25, []):
        if isinstance(r, list) and len(r) >= 6:
            aid = _safe_str(r[2])
            if aid:
                result["profile_frames"][aid] = {
                    "id": _safe_int(r[0]),
                    "title": _safe_str(r[4]),
                    "description": _safe_str(r[5]).replace("\\n", "\n"),
                    "assetId": aid,
                }

    # tag=17: Items ([Id, ..., Title=3, Desc=4, ..., AssetId=10])
    for r in by_tag.get(17, []):
        if isinstance(r, list) and len(r) >= 5:
            iid = _safe_str(r[0])
            aid = _safe_str(r[10]) if len(r) > 10 else ""
            item_obj = {
                "id": _safe_int(r[0]),
                "title": _safe_str(r[3]),
                "description": _safe_str(r[4]).replace("\\n", "\n"),
                "assetId": aid or iid,
            }
            if aid:
                result["items"].setdefault(aid, item_obj)
            if iid:
                result["items"].setdefault(iid, item_obj)

    # tag=173: Relics ([Id, TitleDict, DescDict])
    for r in by_tag.get(173, []):
        if isinstance(r, list) and len(r) >= 3:
            rid = _safe_str(r[0])
            t_dict = r[1] if isinstance(r[1], dict) else {}
            d_dict = r[2] if isinstance(r[2], dict) else {}
            t_vals = [(_safe_int(k), _safe_str(v)) for k, v in t_dict.items() if _safe_str(v)]
            d_vals = [(_safe_int(k), _safe_str(v)) for k, v in d_dict.items() if _safe_str(v)]
            t_vals.sort(key=lambda x: x[0])
            d_vals.sort(key=lambda x: x[0])
            title = t_vals[0][1] if t_vals else f"Relic {rid}"
            desc = _re.sub(r"</?color[^>]*>", "", d_vals[0][1]).replace("\\n", "\n") if d_vals else ""
            if rid:
                result["relics"][rid] = {"id": _safe_int(r[0]), "title": title, "description": desc}

    # tag=138: Maze Artifacts ([Id, ..., Title=2, Desc=3, AssetId=4])
    for r in by_tag.get(138, []):
        if isinstance(r, list) and len(r) >= 5:
            aid = _safe_str(r[4])
            if aid:
                result["artifacts"][aid] = {
                    "id": _safe_int(r[0]),
                    "title": _safe_str(r[2]),
                    "description": _safe_str(r[3]).replace("\\n", "\n"),
                    "assetId": aid,
                }

    # tag=139: MG Gears ([Id, ..., Title=3, Desc=4, ..., Tiers=6])
    for r in by_tag.get(139, []):
        if isinstance(r, list) and len(r) >= 7:
            g_title = _safe_str(r[3])
            g_desc = _safe_str(r[4]).replace("\\n", "\n")
            tiers = r[6] if isinstance(r[6], list) else []
            for t in tiers:
                if isinstance(t, list) and len(t) >= 4:
                    aid = _safe_str(t[3])
                    if aid:
                        result["mg_gears"][aid] = {
                            "title": g_title,
                            "description": g_desc,
                            "assetId": aid,
                        }

    # tag=275: Battle Ranks ([..., RankName=4, RankAssetId=5, ...])
    for r in by_tag.get(275, []):
        if isinstance(r, list) and len(r) >= 6:
            raid = _safe_str(r[5])
            rname = _safe_str(r[4])
            if raid and rname and raid not in result["battle_ranks"]:
                result["battle_ranks"][raid] = rname

    # tag=285: Player Avatars ([Id, Order, AssetId, IsDefault, Title, Desc])
    for r in by_tag.get(285, []):
        if isinstance(r, list) and len(r) >= 6:
            aid = _safe_str(r[2])
            if aid:
                result["player_avatars"][aid] = {
                    "id": _safe_int(r[0]),
                    "title": _safe_str(r[4]),
                    "description": _safe_str(r[5]).replace("\\n", "\n"),
                    "assetId": aid,
                }

    return result