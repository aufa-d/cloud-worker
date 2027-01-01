"""
Pure in-memory Scene/Talk detail builders and compact static cloud release generator.
Shared by local FastAPI (server/app.py), cloud delta pipeline (server/cloud_pipeline.py),
and one-time seeding (scripts/seed_initial.py).
"""
from __future__ import annotations

import gzip
import hashlib
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

SHARD_COUNTS: Dict[str, int] = {"img": 16, "spine": 16, "audio": 128}
_AUDIO_SHARD_PREFIXES = (
    "Local/SoundEffects/",
    "ASASE/",
    "ASCM/",
    "ASBM/",
    "ASCS/",
    "ASCB/",
    "ASTM/",
    "ASA/",
    "ASS/",
    "SE/",
)


def fnv1a_32(text: str) -> int:
    """Deterministic UTF-8 32-bit FNV-1a hash (matches worker/src/index.js 1-to-1)."""
    h = 0x811C9DC5
    for b in str(text or "").encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def canonical_audio_shard_key(key: str) -> str:
    """Normalize audio key aliases so ASA/x.ogg, x.ogg, x, c123/1, ASCM/123/1 all share 1 shard."""
    s = str(key or "").strip()
    for pref in _AUDIO_SHARD_PREFIXES:
        if s.startswith(pref):
            s = s[len(pref) :]
            break
    if s.startswith("c") and "/" in s:
        s = s[1:]
    s_low = s.lower()
    for ext in (".ogg", ".wav", ".m4a"):
        if s_low.endswith(ext):
            s = s[: -len(ext)]
            break
    return s.lower()


def shard_id_for_key(bucket: str, key: str) -> int:
    n = SHARD_COUNTS[bucket]
    norm = canonical_audio_shard_key(key) if bucket == "audio" else str(key or "")
    return fnv1a_32(norm) & (n - 1)


def build_private_release_shards(release_files: Dict[str, bytes]) -> Dict[str, bytes]:
    """Build sharded private release index files and gzipped ui_index."""
    out: Dict[str, bytes] = {}
    if "ui_index.json" in release_files:
        out["ui_index.json.gz"] = gzip.compress(release_files["ui_index.json"], compresslevel=6)

    for bucket, reg_fname in (("img", "reg_images.json"), ("spine", "reg_spine.json"), ("audio", "reg_audio.json")):
        raw = release_files.get(reg_fname)
        data = json.loads(raw.decode("utf-8")) if raw else {}
        n = SHARD_COUNTS[bucket]
        shards: List[Dict[str, Any]] = [{} for _ in range(n)]
        for k, v in (data or {}).items():
            sid = shard_id_for_key(bucket, k)
            shards[sid][k] = v
        for i, shard_map in enumerate(shards):
            out[f"idx/{bucket}/{i:02x}.json"] = _json_bytes(shard_map)

    for short_name, reg_fname in (
        ("direct", "reg_direct.json"),
        ("scenes", "reg_scenes.json"),
        ("talks", "reg_talks.json"),
    ):
        raw = release_files.get(reg_fname)
        out[f"idx/{short_name}.json"] = raw if raw is not None else b"{}"

    return out

# Exact CharacterFacialType mapping from GameUi.dll
ANIM_TYPE_MAP = {
    0: "Normal",
    1: "Shy",
    2: "Delighted",
    3: "Angry",
    4: "Sadness",
    5: "Surprise",
    6: "Confusion",
    7: "Fear",
    8: "Special",
}

COCKPIT_ANIM_MAP = {
    0: "IdlingLoop",
    1: "SequenceIn",
    2: "DamageIn",
    3: "DamageLoop",
    4: "VictoryIn",
    5: "VictoryLoop",
}

ADULT_ANIM_MAP = {
    0: "Animation_1_Loop",
    1: "Animation_2_In|Animation_2_Loop",
    2: "Animation_2_Loop",
    3: "Animation_3_In|Animation_3_Loop",
    4: "Animation_3_Loop",
    5: "Animation_4_In|Animation_4_Loop",
    6: "Animation_4_Loop",
    7: "Animation_5_In|Animation_5_Loop",
    8: "Animation_5_Loop",
}

BG_SPINE_ANIM_MAP = {
    0: "IdlingLoop",
    1: "FirstCameraIn|IdlingLoop",
    2: "SecondCameraIn|IdlingLoop",
    3: "ThirdCameraIn|IdlingLoop",
}


def _safe_scene_id(scene_id: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9_-]+", "", scene_id)
    if not clean:
        raise ValueError("Invalid scene_id")
    return clean


def _resolve_spine_candidate(
    asset_id: str,
    resolved_keys: Dict[str, str],
    prefer_cockpit: bool = False,
    prefer_back: bool = False,
) -> Optional[str]:
    if not asset_id:
        return None
    s = str(asset_id).strip()
    if s.startswith(("SCS/", "SCBS/", "SBSX/", "SBM/", "SBC/", "SBCV/")):
        return s if s in resolved_keys else None

    if prefer_cockpit:
        cands = [f"SBCV/{s}", f"SCBS/{s}", f"SCS/{s}s", f"SCS/{s}", f"SBC/{s}", f"SBSX/c{s}"]
    elif prefer_back:
        cands = [f"SCBS/{s}", f"SCBS/{s}s", f"SCS/{s}", f"SCS/{s}s"]
    else:
        cands = [f"SCS/{s}", f"SCS/{s}s", f"SCS/{s}c", f"SCBS/{s}", f"SBSX/{s}", f"SBSX/c{s}", f"SBC/{s}"]

    for c in cands:
        if c in resolved_keys:
            return c
    return None


def _extract_color_tag(raw: str) -> str:
    """Extract leading Unity TMP hex color from <color=#HEX> tags."""
    if not raw:
        return ""
    m = re.search(r"<color=(#[0-9a-fA-F]{3,8})>", str(raw), re.I)
    return m.group(1) if m else ""


_RUBY_TAG_RE = re.compile(r"<r=[^>]*>(.*?)</r>", re.I | re.S)


def _clean_vn_rich_text(text: str, *, source_locale: str = "en") -> str:
    """Clean VN dialogue keeping <color>/<b>/<i> tags while stripping ruby <r=...>text</r> -> text."""
    if not text:
        return ""
    player_lbl = "指揮官" if str(source_locale or "").lower() == "jp" else "Commander"
    text = text.replace("%usernameusernameuserna%", player_lbl).replace("%username%", player_lbl)
    text = _RUBY_TAG_RE.sub(r"\1", text)
    text = re.sub(r"</?(?:material|size)[^>]*>", "", text, flags=re.I)
    text = re.sub(r"^(?:[ \t\u3000]*\r?\n)+", "", text)
    text = re.sub(r"(?:\r?\n[ \t\u3000]*)+$", "", text)
    return text


def _clean_vn_text(text: str, *, source_locale: str = "en") -> str:
    if not text:
        return ""
    text = _clean_vn_rich_text(text, source_locale=source_locale)
    text = re.sub(r"</?(?:color|b|i|ruby)[^>]*>", "", text, flags=re.I)
    return text


_EN_TEAM_CLEAN_MAP = {
    "生徒会": "Student Council",
    "InScarlet": "In Scarlet",
    "Pre ClassA": "Pre-Class A",
    "Pre-Class-A": "Pre-Class A",
}
_EN_SPEAKER_CLEAN_MAP = {
    "エヴィ": "Evi",
}


def _clean_vn_label(text: str, *, source_locale: str = "en", is_team: bool = False) -> str:
    """Clean speaker name / speaker title (team) tags, stray tabs, and known raw EN leaks."""
    s = _clean_vn_text(text, source_locale=source_locale)
    s = re.sub(r"[ \t]+", " ", s).strip(" \t\u3000\r\n")
    if str(source_locale or "en").lower() == "en" and s:
        table = _EN_TEAM_CLEAN_MAP if is_team else _EN_SPEAKER_CLEAN_MAP
        if s in table:
            s = table[s]
    return s


def _clean_talk_text(text: str) -> str:
    if not text:
        return ""
    text = str(text).replace("\\n", "\n")
    text = text.replace("@T_Commander", "@Commander")
    text = text.replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
    return text.strip()


def _pick_frame_speaker_slot(slots_resolved: List[dict], speaker_idx_list: Optional[List[int]]) -> Optional[dict]:
    """Choose the primary active character/cockpit slot matching GameUi SpeakerTypes (1..5=Char, 6..10=Cockpit)."""
    if not slots_resolved:
        return None
    if speaker_idx_list:
        for sp_code in speaker_idx_list:
            if not isinstance(sp_code, int) or sp_code <= 0:
                continue
            target_slot = f"Character{sp_code}" if sp_code <= 5 else f"Cockpit{sp_code - 5}"
            hit = next((s for s in slots_resolved if s.get("slot") == target_slot), None)
            if hit:
                return hit
        for s in slots_resolved:
            if s.get("hasMove"):
                return s
    center = next((s for s in slots_resolved if s.get("x", 0) == 0), None)
    return center or slots_resolved[0]



_VOICE_INDEX_CACHE: Tuple[int, int, Dict[str, Any]] = (0, 0, {})


def _build_voice_lookup_index(resolved_keys: Dict[str, Any]) -> Dict[str, Any]:
    """
    Build fast case-insensitive & per-character ASCM lookup index cached per resolved_keys dict.
    Recovers:
      - Case mismatches (e.g. ASCM/<id>/fear_2.ogg vs Fear_2 across 48 characters)
      - Sibling variant folders of the same 3-digit base character (e.g. 118301 -> 118302/Happiness_2.ogg)
      - Stripped _2/_3 emotion suffixes for 31-clip characters (e.g. 129301/Surprised_2 -> Surprised.ogg)
    """
    global _VOICE_INDEX_CACHE
    cache_id, cache_len, cached = _VOICE_INDEX_CACHE
    if cache_id == id(resolved_keys) and cache_len == len(resolved_keys) and cached:
        return cached

    lower_map: Dict[str, str] = {}
    ascm_by_base: Dict[str, Dict[str, str]] = {}
    # Sort keys deterministically so primary variant folders (xxx301/xxx201/xxx101) win over xxx302
    for k in sorted(resolved_keys.keys()):
        kl = k.lower()
        lower_map.setdefault(kl, k)
        if k.startswith("ASCM/"):
            parts = k.split("/")
            if len(parts) >= 3:
                fld = parts[1]
                clip_stem = re.sub(r"\.(?:ogg|wav|m4a)$", "", parts[2], flags=re.I).lower()
                if not clip_stem:
                    continue
                if fld.isdigit() and len(fld) >= 3:
                    b3 = fld[:3]
                    ascm_by_base.setdefault(b3, {}).setdefault(clip_stem, k)
                else:
                    ascm_by_base.setdefault(fld.lower(), {}).setdefault(clip_stem, k)

    idx = {"lower_map": lower_map, "ascm_by_base": ascm_by_base}
    _VOICE_INDEX_CACHE = (id(resolved_keys), len(resolved_keys), idx)
    return idx


def _expand_voice_asset_id(v: str) -> List[str]:
    """Expand dot-joined voice IDs like '10020301/7_1.10020301/7_2' and '10260401/4.5'."""
    if not v or v in ("#REF!", "#VALUE!") or v.endswith("/") or v.endswith("/0"):
        return []
    if "." not in v or v.lower().endswith((".ogg", ".wav", ".m4a")):
        return [v]
    # Case 1: full prefix repeated after dot: '10020301/7_1.10020301/7_2'
    if re.search(r"\.\d+/", v):
        return [p.strip() for p in re.split(r"\.(?=\d+/)", v) if p.strip()]
    # Case 2: shorthand suffix list after slash: '10260401/4.5' -> ['10260401/4', '10260401/5']
    if "/" in v:
        pref, tail = v.rsplit("/", 1)
        segs = [s.strip() for s in tail.split(".") if s.strip()]
        if len(segs) >= 2 and all(re.match(r"^\d+(?:_\d+)?$", s) for s in segs):
            return [f"{pref}/{s}" for s in segs]
    return [v]


def _resolve_scene_voice_key(
    v: str,
    sid: str,
    speaker_char_id: str,
    resolved_keys: Dict[str, Any],
    voice_idx: Dict[str, Any],
) -> Optional[str]:
    cand_keys: List[str] = []
    if v.startswith("/") and speaker_char_id:
        cand_keys.extend([f"ASCM/{speaker_char_id}{v}.ogg", f"ASCM/{speaker_char_id}{v}"])
    if v.startswith("c") and "/" in v:
        cand_keys.extend([f"ASCM/{v[1:]}.ogg", f"ASCM/{v[1:]}"])
    cand_keys.extend(
        [
            v,
            f"{v}.ogg",
            f"ASA/{v}",
            f"ASA/{v}.ogg",
            f"{sid}/{v}",
            f"{sid}/{v}.ogg",
            f"ASA/{sid}/{v}",
            f"ASA/{sid}/{v}.ogg",
            f"ASCM/{v}",
            f"ASCM/{v}.ogg",
        ]
    )

    # 1. Exact match
    for ck in cand_keys:
        if ck in resolved_keys:
            return ck

    # 2. Case-insensitive exact match (e.g. ASCM/<id>/fear_2.ogg vs Fear_2)
    lower_map = voice_idx["lower_map"]
    for ck in cand_keys:
        hit = lower_map.get(ck.lower())
        if hit:
            return hit

    # 3. Character ASCM fallbacks (same folder stripped _2/_3 suffix, and same 3-digit base char variant)
    ascm_folder = ""
    ascm_clip = ""
    if v.startswith("c") and "/" in v:
        ascm_folder, ascm_clip = v[1:].split("/", 1)
    elif v.startswith("ASCM/") and v.count("/") >= 2:
        _, ascm_folder, ascm_clip = v.split("/", 2)
    elif v.startswith("/") and speaker_char_id:
        ascm_folder, ascm_clip = speaker_char_id, v[1:]

    if ascm_folder and ascm_clip:
        clip_stem = re.sub(r"\.(?:ogg|wav|m4a)$", "", ascm_clip, flags=re.I).strip()
        if not clip_stem or clip_stem.isdigit():
            # Numeric sentinels like /300 are intentional silent cues in Unity ScenarioController
            return None
        base_clip = re.sub(r"_\d+$", "", clip_stem)
        ascm_by_base = voice_idx["ascm_by_base"]
        base_bucket = ascm_folder[:3] if (ascm_folder.isdigit() and len(ascm_folder) >= 3) else ascm_folder.lower()

        # 3a. Exact clip in sibling variant folder of same base character (e.g. 118301 -> 118302/Happiness_2.ogg)
        bmap = ascm_by_base.get(base_bucket)
        if bmap:
            hit = bmap.get(clip_stem.lower())
            if hit:
                return hit

        # 3b. Stripped _2/_3 suffix in same exact folder (e.g. 129301/Surprised_2 -> 129301/Surprised.ogg)
        if base_clip and base_clip.lower() != clip_stem.lower():
            for suffix in (".ogg", ""):
                hit = lower_map.get(f"ascm/{ascm_folder.lower()}/{base_clip.lower()}{suffix}")
                if hit:
                    return hit
            # 3c. Stripped _2/_3 suffix in sibling variant folder of same base character
            if bmap:
                hit = bmap.get(base_clip.lower())
                if hit:
                    return hit

    return None


def build_scene_detail(
    scene_id: str,
    ui_payload: Dict[str, Any],
    master_data: Dict[str, Any],
    resolved_keys: Dict[str, Any],
    *,
    raw_frames_override: Optional[List[dict]] = None,
    source_locale: str = "en",
) -> Dict[str, Any]:
    sid = _safe_scene_id(scene_id)
    scene_meta = next((s for s in ui_payload.get("scenes", []) if s["id"] == sid), None)
    raw_frames = (
        raw_frames_override
        if raw_frames_override is not None
        else master_data.get("scene_frames", {}).get(sid, [])
    )

    enriched_frames: List[dict] = []
    discovered_spines: List[str] = []
    discovered_bgs: List[str] = []
    last_bg_key: Optional[str] = None
    last_bg_asset_raw: str = ""
    last_bg_x: int = 0
    last_bg_y: int = 0
    last_bg_scale: int = 1000
    last_bg_anim_speed: float = 1.0
    last_bg_spine_key: Optional[str] = None
    last_bg_spine_anim: Optional[str] = None
    last_bg_spine_anim_code: Optional[int] = None
    last_adult_anim_code: Optional[int] = None
    prev_frame_speaker: Optional[str] = None
    prev_frame_team: Optional[str] = None

    branch_meta_map = master_data.get("scene_branch_meta", {})
    branches_by_bid: Dict[int, List[dict]] = {}
    for b_opt in master_data.get("scene_branches", {}).values():
        bid_val = int(b_opt.get("branchId") or 0)
        if bid_val > 0:
            branches_by_bid.setdefault(bid_val, []).append(b_opt)
    for b_list in branches_by_bid.values():
        b_list.sort(key=lambda o: int(o.get("id") or 0))

    for fr in raw_frames:
        cfg = fr.get("config") or {}
        phrase = cfg.get("Phrase") or {}
        bg = cfg.get("Background") or {}

        # Resolve Character1..5 (SCS) & Cockpit1..5 (SCBS) first so speaker context assists voice resolution
        chars_resolved: List[dict] = []
        cockpit_fade_outs: Dict[str, dict] = {}
        for slot_prefix in ("Character", "Cockpit"):
            is_cockpit = slot_prefix == "Cockpit"
            for idx in range(1, 6):
                slot = cfg.get(f"{slot_prefix}{idx}")
                if not isinstance(slot, dict):
                    continue
                if is_cockpit and slot.get("FadeOutType"):
                    cockpit_fade_outs[f"{slot_prefix}{idx}"] = {
                        "fadeOutType": int(slot.get("FadeOutType") or 0),
                        "fadeOutDuration": int(slot["FadeOutDuration"]) if slot.get("FadeOutDuration") is not None else 0,
                    }
                aid = str(slot.get("AssetId") or "").strip()
                if not aid or aid == "0" or aid in ("#REF!", "#VALUE!"):
                    continue
                sp_key = _resolve_spine_candidate(
                    aid,
                    resolved_keys,
                    prefer_cockpit=is_cockpit,
                    prefer_back=(not is_cockpit and bool(slot.get("IsBack"))),
                )
                if sp_key and sp_key not in discovered_spines:
                    discovered_spines.append(sp_key)

                anim_name = slot.get("AnimationName") or slot.get("FacialExpression") or ""
                if not anim_name:
                    ft = slot.get("FacialType")
                    at = slot.get("AnimationType")
                    code = ft if isinstance(ft, int) else (at if isinstance(at, int) else 0)
                    if is_cockpit or (sp_key and sp_key.startswith("SBCV/")):
                        anim_name = COCKPIT_ANIM_MAP.get(code, "IdlingLoop")
                    else:
                        anim_name = ANIM_TYPE_MAP.get(code, "Normal")

                chars_resolved.append(
                    {
                        "slot": f"{slot_prefix}{idx}",
                        "assetId": aid,
                        "spineKey": sp_key,
                        "animation": anim_name,
                        "x": int(slot["X"]) if slot.get("X") is not None else 0,
                        "y": int(slot["Y"]) if slot.get("Y") is not None else 0,
                        "scale": int(slot["Scale"]) if slot.get("Scale") is not None else 1000,
                        "hasMove": bool(slot.get("HasMove")),
                        "isCockpit": is_cockpit,
                        "orderInLayer": slot.get("OrderInLayer") if isinstance(slot.get("OrderInLayer"), int) else idx,
                        "emotionType": slot.get("EmotionType"),
                        "fadeInType": slot.get("FadeInType"),
                        "fadeInDuration": int(slot["FadeInDuration"]) if slot.get("FadeInDuration") is not None else 0,
                        "fadeOutType": slot.get("FadeOutType"),
                        "fadeOutDuration": int(slot["FadeOutDuration"]) if slot.get("FadeOutDuration") is not None else 0,
                        "shakeAxisFlags": slot.get("ShakeAxisFlags"),
                        "shakeStrength": slot.get("ShakeStrength"),
                        "shakeOnce": slot.get("ShakeOnce"),
                        "isBack": bool(slot.get("IsBack")),
                        "movePathXs": slot.get("MovePathXs") or [],
                        "movePathYs": slot.get("MovePathYs") or [],
                        "movePathDuration": int(slot.get("MovePathDuration") or 0),
                        "movePathLoopCount": int(slot.get("MovePathLoopCount") or 0),
                        "movePathLoopType": int(slot.get("MovePathLoopType") or 0),
                        "movePathType": int(slot.get("MovePathType") or 0),
                        "movePathEase": int(slot.get("MovePathEase") or 0),
                        "moveImmediately": bool(slot.get("MoveImmediately")),
                        "moveDelay": int(slot.get("MoveDelay") or 0),
                        "moveScale": slot.get("MoveScale"),
                        "moveScaleDuration": int(slot.get("MoveScaleDuration") or 0),
                        "moveScaleEase": int(slot.get("MoveScaleEase") or 0),
                    }
                )

        explicit_speakers = [sp for sp in (phrase.get("Speakers") or []) if isinstance(sp, int) and sp > 0]
        explicit_slot_list = [
            f"Character{sp}" if sp <= 5 else f"Cockpit{sp - 5}"
            for sp in explicit_speakers
        ]
        # Master-data fallback: some 5-pilot cockpit chorus frames specify Speakers=[1..5] even though
        # only Cockpit1..5 are active (no Character1..5). Map them to Cockpit1..5 when zero direct matches exist.
        active_slot_names = {c_slot["slot"] for c_slot in chars_resolved}
        if (
            explicit_slot_list
            and chars_resolved
            and all(c_slot.get("isCockpit") for c_slot in chars_resolved)
            and not any(s in active_slot_names for s in explicit_slot_list)
            and all(1 <= sp <= 5 for sp in explicit_speakers)
        ):
            explicit_slot_list = [f"Cockpit{sp}" for sp in explicit_speakers]
        explicit_slots = set(explicit_slot_list)
        speaker_track_idx = {s_name: idx_sp for idx_sp, s_name in enumerate(explicit_slot_list)}
        primary = _pick_frame_speaker_slot(chars_resolved, phrase.get("Speakers"))
        for c_slot in chars_resolved:
            if explicit_slots:
                c_slot["isSpeaker"] = c_slot["slot"] in explicit_slots
                if c_slot["isSpeaker"]:
                    c_slot["voiceTrackIndex"] = speaker_track_idx.get(c_slot["slot"], 0)
            elif c_slot.get("isCockpit"):
                c_slot["isSpeaker"] = False
            else:
                c_slot["isSpeaker"] = len(chars_resolved) == 1
                if c_slot["isSpeaker"]:
                    c_slot["voiceTrackIndex"] = 0

        # Resolve HiddenCharacter (bottom-left Shot bust)
        hidden_char_resolved: Optional[dict] = None
        hc = cfg.get("HiddenCharacter")
        if isinstance(hc, dict) and hc.get("AssetId") and not hc.get("Deactivate"):
            hc_aid = str(hc.get("AssetId") or "").strip()
            if hc_aid and hc_aid not in ("0", "#REF!", "#VALUE!"):
                hc_spine = _resolve_spine_candidate(hc_aid, resolved_keys, prefer_cockpit=False, prefer_back=False)
                if hc_spine and hc_spine not in discovered_spines:
                    discovered_spines.append(hc_spine)
                hc_ft = hc.get("FacialType")
                hc_anim = ANIM_TYPE_MAP.get(hc_ft, "Normal") if isinstance(hc_ft, int) else "Normal"
                hc_img_cands = [f"ICV/{hc_aid}"]
                if len(hc_aid) >= 3 and hc_aid[:3].isdigit():
                    hc_base = hc_aid[:3]
                    hc_img_cands.extend([f"ICV/{hc_base}301", f"ICV/{hc_base}201", f"ICV/{hc_base}101"])
                # Never use cropped square ICS/ bust icons for HiddenCharacter fallback; always full ICV/ standing art
                hc_img = next((k for k in hc_img_cands if k in resolved_keys), "")
                sp_raw = str(phrase.get("SpeakerName") or "")
                hidden_char_resolved = {
                    "assetId": hc_aid,
                    "spineKey": hc_spine,
                    "portraitKey": hc_img,
                    "animation": hc_anim,
                    "emotionType": hc.get("EmotionType"),
                    "isSpeaker": bool(sp_raw and not sp_raw.startswith("%username")),
                }

        # Resolve voice audio keys cleanly (supports ASA/<id>/<n>, ASCM c<id>/<clip>, dot-joined IDs, and /Mood)
        speaker_char_id = ""
        raw_sp_aid = (
            (primary or {}).get("assetId")
            or (hidden_char_resolved or {}).get("assetId")
            or str(phrase.get("LogCharacterAssetId") or "").strip()
            or (chars_resolved[0].get("assetId") if chars_resolved else "")
        )
        if raw_sp_aid:
            m_dig = re.search(r"(\d{6})", str(raw_sp_aid))
            if m_dig:
                speaker_char_id = m_dig.group(1)

        raw_vids = list(phrase.get("VoiceAssetIds") or [])
        if bg.get("VoiceAssetId"):
            raw_vids.append(str(bg["VoiceAssetId"]))

        expanded_vids: List[str] = []
        for vid in raw_vids:
            expanded_vids.extend(_expand_voice_asset_id(str(vid).strip()))

        voice_idx = _build_voice_lookup_index(resolved_keys)
        voice_keys: List[str] = []
        for v in expanded_vids:
            if not v or v.endswith("/") or v.endswith("/0"):
                continue
            hit = _resolve_scene_voice_key(v, sid, speaker_char_id, resolved_keys, voice_idx)
            if hit and hit not in voice_keys:
                voice_keys.append(hit)

        # Resolve Background / Full-Screen Spine CG cleanly across frames
        bg_asset = str(bg.get("AssetId") or "").strip()
        bg_type = bg.get("Type")
        bg_color_type = bg.get("ColorType")
        bg_fade_type = bg.get("FadeType")
        bg_blackout = bool((not bg_asset) and bg_color_type == 1)
        if bg_blackout:
            last_bg_spine_key = None
            last_bg_spine_anim = None
            last_bg_spine_anim_code = None
            last_adult_anim_code = None
        if bg_asset and bg_asset not in ("#REF!", "#VALUE!"):
            if bg_asset != last_bg_asset_raw:
                last_bg_asset_raw = bg_asset
                last_bg_x = 0
                last_bg_y = 0
                last_bg_scale = 1000
                last_bg_anim_speed = 1.0
            if bg_type == 2:
                if f"SBSX/{bg_asset}" in resolved_keys:
                    new_sp = f"SBSX/{bg_asset}"
                    if new_sp != last_bg_spine_key:
                        last_bg_spine_anim = None
                        last_bg_spine_anim_code = None
                        last_adult_anim_code = None
                    last_bg_spine_key = new_sp
                    last_bg_key = None
                    if last_bg_spine_key not in discovered_spines:
                        discovered_spines.append(last_bg_spine_key)
                else:
                    last_bg_spine_key = None
                    last_bg_spine_anim = None
                    last_bg_spine_anim_code = None
                    last_adult_anim_code = None
                    for bc in (f"TCBX/{bg_asset}", f"TMCB/{bg_asset}", f"TSTX/{bg_asset}"):
                        if bc in resolved_keys:
                            last_bg_key = bc
                            if bc not in discovered_bgs:
                                discovered_bgs.append(bc)
                            break
            elif bg_type == 1:
                sp_hit = next(
                    (sc for sc in (f"SBC/{bg_asset}", f"SBSX/{bg_asset}", f"SCS/{bg_asset}") if sc in resolved_keys),
                    None,
                )
                if sp_hit:
                    if sp_hit != last_bg_spine_key:
                        last_bg_spine_anim = None
                        last_bg_spine_anim_code = None
                        last_adult_anim_code = None
                    last_bg_spine_key = sp_hit
                    last_bg_key = None
                    if sp_hit not in discovered_spines:
                        discovered_spines.append(sp_hit)
                else:
                    last_bg_spine_key = None
                    last_bg_spine_anim = None
                    last_bg_spine_anim_code = None
                    last_adult_anim_code = None
                    for bc in (f"TMB/{bg_asset}", f"TMCB/{bg_asset}", f"TAB/{bg_asset}"):
                        if bc in resolved_keys:
                            last_bg_key = bc
                            if bc not in discovered_bgs:
                                discovered_bgs.append(bc)
                            break
            elif bg_type == 4:
                last_bg_spine_key = None
                last_bg_spine_anim = None
                last_bg_spine_anim_code = None
                last_adult_anim_code = None
                for bc in (f"TMB/{bg_asset}", f"TMCB/{bg_asset}", f"TAB/{bg_asset}"):
                    if bc in resolved_keys:
                        last_bg_key = bc
                        if bc not in discovered_bgs:
                            discovered_bgs.append(bc)
                        break
            elif bg_type in (3, 5):
                last_bg_spine_key = None
                last_bg_spine_anim = None
                last_bg_spine_anim_code = None
                last_adult_anim_code = None
                for bc in (f"TCBX/{bg_asset}", f"TMCB/{bg_asset}", f"TSTX/{bg_asset}"):
                    if bc in resolved_keys:
                        last_bg_key = bc
                        if bc not in discovered_bgs:
                            discovered_bgs.append(bc)
                        break
            else:
                last_bg_spine_key = None
                last_bg_spine_anim = None
                last_bg_spine_anim_code = None
                last_adult_anim_code = None
                for bc in (f"TAB/{bg_asset}", f"TMCB/{bg_asset}", f"TCBX/{bg_asset}", f"TSTX/{bg_asset}", f"TMB/{bg_asset}"):
                    if bc in resolved_keys:
                        last_bg_key = bc
                        if bc not in discovered_bgs:
                            discovered_bgs.append(bc)
                        break

        bg_anim_trigger = False
        if last_bg_spine_key:
            if isinstance(bg.get("AdultStillAnimationType"), int):
                a_code = bg["AdultStillAnimationType"]
                last_bg_spine_anim = ADULT_ANIM_MAP.get(a_code, "Animation_1_Loop")
                bg_anim_trigger = (a_code != last_adult_anim_code)
                last_adult_anim_code = a_code
            elif isinstance(bg.get("SpineAnimationType"), int):
                s_code = bg["SpineAnimationType"]
                last_bg_spine_anim = BG_SPINE_ANIM_MAP.get(s_code, "IdlingLoop")
                # Only trigger a fresh CameraIn / motion transition when SpineAnimationType actually changes
                # (prevents repeating FirstCameraIn/ThirdCameraIn on every dialogue line in stories like Kate's "Someday, to Be Your Blade").
                bg_anim_trigger = (s_code != last_bg_spine_anim_code)
                last_bg_spine_anim_code = s_code
            else:
                # No explicit motion command on this frame -> keep flowing / stay idle (never replay CameraIn)
                last_bg_spine_anim_code = None
                if last_bg_spine_key.startswith("SBC/"):
                    last_bg_spine_anim = "IdlingLoop"
                elif not last_bg_spine_anim:
                    last_bg_spine_anim = "Animation_1_Loop" if last_bg_spine_key.startswith("SBSX/") else "IdlingLoop"

        bgm_asset = str(bg.get("BgmAssetId") or "").strip()
        frame_bgm_key = f"ASBM/{bgm_asset}" if (bgm_asset and f"ASBM/{bgm_asset}" in resolved_keys) else ""

        se_name = str(bg.get("SoundEffect") or "").strip()
        se_key = None
        if se_name and se_name not in ("#REF!", "#VALUE!"):
            for sec in (
                f"ASASE/{se_name}",
                f"SE/{se_name}",
                f"Local/SoundEffects/{se_name}.ogg",
                f"Local/SoundEffects/{se_name}",
                f"ASASE/{se_name.replace(' ', '_')}",
                f"SE/{se_name}.ogg",
                f"SE/{se_name}.wav",
            ):
                if sec in resolved_keys:
                    se_key = sec
                    break
        if not se_key:
            for scr in bg.get("ScreenAssetIds") or []:
                scr_s = str(scr).strip()
                if scr_s and scr_s not in ("#REF!", "#VALUE!") and f"SE/{scr_s}" in resolved_keys:
                    se_key = f"SE/{scr_s}"
                    break

        if bg.get("AnimationSpeed") is not None:
            raw_spd = int(bg.get("AnimationSpeed") or 1000)
            last_bg_anim_speed = max(0.1, min(4.0, raw_spd / 1000.0)) if raw_spd > 0 else 1.0

        if bg_blackout:
            frame_spine = primary["spineKey"] if primary else None
            frame_anim = primary["animation"] if primary else "Normal"
            is_full_spine = False
        elif last_bg_spine_key:
            frame_spine = last_bg_spine_key
            frame_anim = last_bg_spine_anim or "Animation_1_Loop"
            is_full_spine = True
        else:
            frame_spine = primary["spineKey"] if primary else None
            frame_anim = primary["animation"] if primary else "Normal"
            is_full_spine = False

        # Track sticky Background camera position/scale + HasMove tween (reset omitted X/Y/Scale to default when BG key/transform is specified)
        has_bg_spec = (
            bool(bg.get("AssetId"))
            or (bg.get("X") is not None)
            or (bg.get("Y") is not None)
            or (bg.get("Scale") is not None)
            or bool(bg.get("HasMove"))
        )
        if has_bg_spec:
            last_bg_x = int(bg["X"]) if bg.get("X") is not None else 0
            last_bg_y = int(bg["Y"]) if bg.get("Y") is not None else 0
            last_bg_scale = int(bg["Scale"]) if bg.get("Scale") is not None else 1000
        bg_start_x = last_bg_x
        bg_start_y = last_bg_y
        bg_start_scale = last_bg_scale
        bg_has_move = bool(bg.get("HasMove"))
        if bg_has_move:
            bg_move_x = int(bg["MoveX"]) if bg.get("MoveX") is not None else 0
            bg_move_y = int(bg["MoveY"]) if bg.get("MoveY") is not None else 0
            bg_move_scale = int(bg["MoveScale"]) if bg.get("MoveScale") is not None else bg_start_scale
            bg_move_duration = int(bg.get("MoveDuration") or 0)
            bg_move_ease = int(bg.get("MoveEase") or 0)
            bg_move_scale_duration = int(bg.get("MoveScaleDuration") or 0)
            bg_move_scale_ease = int(bg.get("MoveScaleEase") or 0)
            last_bg_x = bg_move_x
            last_bg_y = bg_move_y
            last_bg_scale = bg_move_scale
        else:
            bg_move_x = bg_start_x
            bg_move_y = bg_start_y
            bg_move_scale = bg_start_scale
            bg_move_duration = 0
            bg_move_ease = 0
            bg_move_scale_duration = 0
            bg_move_scale_ease = 0
        bg_transition_duration = int(bg.get("TransitionDuration") if bg.get("TransitionDuration") is not None else 200)
        bg_blur = float(bg.get("Blur") or 0)
        bg_blur_duration = int(bg.get("BlurDuration") or 0)
        bg_move_path_xs = bg.get("MovePathXs") or []
        bg_move_path_ys = bg.get("MovePathYs") or []

        branch_id = int(fr.get("branchId") or 0)
        branch_sel_id = fr.get("branchSelectionId") or 0
        branch_lbl = (
            master_data.get("scene_branches", {})
            .get(str(branch_sel_id), {})
            .get("label", "")
        )
        choices_for_frame = [
            {"id": int(opt["id"]), "label": opt.get("label", "")}
            for opt in branches_by_bid.get(branch_id, [])
        ] if branch_id > 0 else []
        branch_caution = bool(
            branch_meta_map.get(str(branch_id), {}).get("isAffectStory", False)
        ) if branch_id > 0 else False

        # Resolve Camera shake, Background shake, Phrase.TextSize, and Item1 popup
        cam_cfg = cfg.get("Camera") or {}
        cam_shake_strength = int(cam_cfg.get("ShakeStrength") or 0)
        cam_shake_flags = int(cam_cfg.get("ShakeAxisFlags") or (3 if cam_shake_strength > 0 else 0))

        bg_shake_strength = int(bg.get("ShakeStrength") or 0)
        bg_shake_flags = int(bg.get("ShakeAxisFlags") or (3 if bg_shake_strength > 0 else 0))
        bg_shake_once = int(bg.get("ShakeOnce") or 0)

        raw_ts = phrase.get("TextSize")
        text_size = int(raw_ts) if isinstance(raw_ts, int) and raw_ts in (0, 1, 2) else 0

        item1_resolved: Optional[dict] = None
        it_cfg = cfg.get("Item1")
        if isinstance(it_cfg, dict) and it_cfg.get("AssetId") and not it_cfg.get("Deactivate"):
            it_aid = str(it_cfg.get("AssetId") or "").strip()
            if it_aid and it_aid not in ("0", "#REF!", "#VALUE!"):
                it_img = next(
                    (k for k in (f"TIBI/{it_aid}", f"TEII/{it_aid}", f"TI/{it_aid}") if k in resolved_keys),
                    "",
                )
                if it_img:
                    item1_resolved = {
                        "assetId": it_aid,
                        "imageKey": it_img,
                        "x": int(it_cfg.get("X") or 0),
                        "y": int(it_cfg.get("Y") or 0),
                        "scale": int(it_cfg.get("Scale") or 1000),
                        "fadeInType": int(it_cfg.get("FadeInType") or 0),
                        "fadeInDuration": int(it_cfg.get("FadeInDuration") or 0),
                        "fadeOutType": int(it_cfg.get("FadeOutType") or 0),
                        "fadeOutDuration": int(it_cfg.get("FadeOutDuration") or 0),
                        "hasMove": bool(it_cfg.get("HasMove")),
                        "moveScale": it_cfg.get("MoveScale"),
                        "moveScaleDuration": int(it_cfg.get("MoveScaleDuration") or 0),
                        "moveScaleEase": int(it_cfg.get("MoveScaleEase") or 0),
                        "movePathType": int(it_cfg.get("MovePathType") or 0),
                        "movePathXs": it_cfg.get("MovePathXs") or [],
                        "movePathYs": it_cfg.get("MovePathYs") or [],
                        "movePathDuration": int(it_cfg.get("MovePathDuration") or 0),
                        "movePathEase": int(it_cfg.get("MovePathEase") or 0),
                        "movePathLoopCount": int(it_cfg.get("MovePathLoopCount") or 0),
                        "movePathLoopType": int(it_cfg.get("MovePathLoopType") or 0),
                        "moveDelay": int(it_cfg.get("MoveDelay") or 0),
                        "shakeAxisFlags": it_cfg.get("ShakeAxisFlags"),
                        "shakeStrength": int(it_cfg.get("ShakeStrength") or 0),
                        "shakeOnce": bool(it_cfg.get("ShakeOnce", True)),
                    }

        title_asset_id = str(phrase.get("TitleAssetId") or "").strip()
        cur_speaker = _clean_vn_label(phrase.get("SpeakerName") or "", source_locale=source_locale, is_team=False)
        cur_team = _clean_vn_label(phrase.get("TeamName") or "", source_locale=source_locale, is_team=True)
        raw_phrase_text = phrase.get("Text") or ""
        rich_text = _clean_vn_rich_text(raw_phrase_text, source_locale=source_locale)
        plain_text = _clean_vn_text(raw_phrase_text, source_locale=source_locale)
        has_phrase = bool(plain_text.strip())
        needs_hide_text = bool(phrase.get("NeedsHideText"))
        effective_hide_text = (not has_phrase) or bool(title_asset_id) or needs_hide_text
        # Exact Unity ScenarioController.GenerateFrame (0x15D54D0) EstimatedSecondsToRead formula
        estimated_sec = round((len(plain_text) * 60.0) / 500.0 + 1.6, 3) if has_phrase else 0.0
        screen_effects_list = [
            str(sa).strip()
            for sa in (bg.get("ScreenAssetIds") or [])
            if str(sa).strip() and str(sa).strip() not in ("#REF!", "#VALUE!")
        ]
        disable_func_flags = int(cfg.get("DisableFunctionFlags") or 0)
        keep_spine_type = int(cfg.get("KeepSpineAnimationType") or 0)
        screen_fx_needs_wait = bool(screen_effects_list)
        flip_at_end = (not has_phrase) and (not bool(choices_for_frame))
        jam_flags = 0x80  # FrameProcessing
        if (disable_func_flags & 1) == 0 and bg_type == 3 and bg_asset:
            jam_flags |= 0x100  # Video
        if (disable_func_flags & 0x20) == 0:
            if has_phrase:
                jam_flags |= 4  # Texting
            if choices_for_frame:
                jam_flags |= 0x40  # Choice
        if (disable_func_flags & 4) == 0 and voice_keys:
            jam_flags |= 8  # PlayingVoice
        if (disable_func_flags & 8) == 0 and screen_fx_needs_wait:
            jam_flags |= 0x200  # Effect
        needs_clear_name_plate = bool(
            effective_hide_text
            or prev_frame_speaker is None
            or cur_speaker != prev_frame_speaker
            or cur_team != prev_frame_team
            or bg_has_move
            or screen_fx_needs_wait
        )
        prev_frame_speaker = cur_speaker
        prev_frame_team = cur_team

        frame_entry: Dict[str, Any] = {
            "order": fr["order"],
            "branchId": branch_id,
            "branchSelectionId": branch_sel_id,
            "branchLabel": branch_lbl,
            "choices": choices_for_frame,
            "branchCaution": branch_caution,
            "titleAssetId": title_asset_id,
            "needsHideText": needs_hide_text,
            "needsClearNamePlate": needs_clear_name_plate,
            "disableFunctionFlags": disable_func_flags,
            "flipFrameJammingFlags": jam_flags,
            "keepSpineAnimationType": keep_spine_type,
            "flipAtEnd": flip_at_end,
            "screenEffectNeedsWait": screen_fx_needs_wait,
            "estimatedSecondsToRead": estimated_sec,
            "speaker": cur_speaker,
            "team": cur_team,
            "teamColor": _extract_color_tag(phrase.get("TeamName") or ""),
            "logCharacterAssetId": str(phrase.get("LogCharacterAssetId") or "").strip(),
            "logIconType": phrase.get("LogIconType"),
            "text": plain_text,
            "textSpeed": phrase.get("TextSpeed"),
            "textSize": text_size,
            "textBackgroundAlpha": phrase.get("TextBackgroundAlpha"),
            "voiceKeys": voice_keys,
            "seKey": se_key,
            "bgKey": last_bg_key,
            "bgBlackout": bg_blackout,
            "bgX": bg_start_x,
            "bgY": bg_start_y,
            "bgScale": bg_start_scale,
            "bgAnimSpeed": round(last_bg_anim_speed, 3),
            "bgHasMove": bg_has_move,
            "bgMoveX": bg_move_x,
            "bgMoveY": bg_move_y,
            "bgMoveScale": bg_move_scale,
            "bgMoveDuration": bg_move_duration,
            "bgMoveEase": bg_move_ease,
            "bgMoveScaleDuration": bg_move_scale_duration,
            "bgMoveScaleEase": bg_move_scale_ease,
            "bgTransitionDuration": bg_transition_duration,
            "bgBlur": bg_blur,
            "bgBlurDuration": bg_blur_duration,
            "bgMovePathXs": bg_move_path_xs,
            "bgMovePathYs": bg_move_path_ys,
            "bgShakeStrength": bg_shake_strength,
            "bgShakeAxisFlags": bg_shake_flags,
            "bgShakeOnce": bg_shake_once,
            "cameraShakeStrength": cam_shake_strength,
            "cameraShakeAxisFlags": cam_shake_flags,
            "item1": item1_resolved,
            "bgmKey": frame_bgm_key,
            "primarySpine": frame_spine,
            "primaryAnim": frame_anim,
            "animTrigger": bg_anim_trigger,
            "isFullSpine": is_full_spine,
            "isCockpitFrame": any(c.get("isCockpit") for c in chars_resolved),
            "cockpitFadeOuts": cockpit_fade_outs,
            "hiddenCharacter": hidden_char_resolved,
            "bgColorType": bg_color_type,
            "bgShaderType": int(bg.get("ShaderType") or 0),
            "fadeType": bg_fade_type,
            "bgFadeType": int(bg.get("FadeType") or 0),
            "bgFadeInDuration": int(bg.get("FadeInDuration") or 0),
            "bgFadeOutDuration": int(bg.get("FadeOutDuration") or 0),
            "bgFadeWaitDuration": int(bg.get("FadeWaitDuration") or 0),
            "bgFadeWaitDurationBefore": int(bg.get("FadeWaitDurationBefore") or 0),
            "bgFadeFlashDuration": int(bg.get("FadeFlashDuration") or 0),
            "bgFadeTiming": int(bg.get("FadeTiming") or 0),
            "bgFadeFlashCount": int(bg.get("FadeFlashCount") or 0),
            "waitAnimation": bool(bg.get("WaitAnimation")),
            "screenEffects": screen_effects_list,
            "characters": chars_resolved,
        }
        if rich_text and rich_text != plain_text:
            frame_entry["richText"] = rich_text
        enriched_frames.append(frame_entry)

    sc_master = master_data.get("scenes", {}).get(sid, {})
    ep_id = sc_master.get("episodeId") or (scene_meta or {}).get("episodeId") or 0
    ep_master = master_data.get("episodes", {}).get(str(ep_id), {}) if ep_id else {}
    ep_title = ep_master.get("title") or (scene_meta or {}).get("episodeTitle") or ""
    ep_sub = ep_master.get("subtitle") or ""
    sc_title = sc_master.get("title") or (scene_meta or {}).get("title") or f"Scene {sid}"
    return {
        "scene": scene_meta or {"id": sid, "title": sc_title},
        "sourceLocale": str(source_locale or "en"),
        "episodeTitle": ep_title,
        "episodeSubtitle": ep_sub,
        "episodeAssetId": str(ep_master.get("charMasterId") or ep_master.get("assetId") or "").strip(),
        "sceneTitle": sc_title,
        "hasFullScript": bool(enriched_frames),
        "hasFullSpine": any(f["isFullSpine"] for f in enriched_frames),
        "frames": enriched_frames,
        "discoveredSpines": discovered_spines,
        "discoveredBgs": discovered_bgs,
    }




def build_talk_detail(
    talk_id: str,
    ui_payload: Dict[str, Any],
    master_data: Dict[str, Any],
    resolved_keys: Dict[str, Any],
) -> Optional[Dict[str, Any]]:
    tid = _safe_scene_id(talk_id)
    raw_msgs = master_data.get("talks", {}).get(tid)
    if raw_msgs is None:
        return None

    chars = master_data.get("characters", {})
    bases = master_data.get("characters_base", {})
    npcs = master_data.get("npc_profiles", {})
    choices_map = master_data.get("talk_choices", {})
    chars_by_asset = {c["assetId"]: c for c in chars.values() if c.get("assetId")}
    npc_by_num = {np["id"]: np for np in npcs.values() if isinstance(np.get("id"), int)}
    summary = next((t for t in ui_payload.get("talks", []) if t["id"] == tid), None)

    resolved_msgs: List[dict] = []
    for m in raw_msgs:
        sid_num = m.get("senderId", 0)
        is_commander = sid_num == 2
        np_hit = npc_by_num.get(sid_num)
        sender_name = "Commander" if is_commander else ""
        sender_handle = (np_hit.get("handle") or "") if np_hit else ("@T_Commander" if is_commander else "")
        avatar_key = ""
        base_id = ""
        if not is_commander:
            ch = chars_by_asset.get(str(sid_num)) or chars.get(str(sid_num))
            if ch:
                base_id = str(ch["baseId"])
                sender_name = (np_hit.get("name") if np_hit and np_hit.get("name") else None) or bases.get(base_id, {}).get("name") or ch["name"]
                aid = ch.get("assetId") or str(sid_num)
                avatar_key = next(
                    (ck for ck in (f"ICS/{aid}", f"ICV/{aid}", f"TMB/{aid}") if ck in resolved_keys),
                    "",
                )
            elif np_hit:
                sender_name = np_hit["name"]
                np_aid = np_hit.get("assetId", "")
                if sid_num == 501302:
                    base_id = "5012"
                elif sid_num == 501303:
                    base_id = "5013"
                avatar_key = next(
                    (ck for ck in (f"ICS/{np_aid}", f"ICV/{np_aid}") if ck in resolved_keys),
                    "",
                )
            if not sender_name:
                sender_name = f"Unit {sid_num}"

        cg_id = m.get("choiceGroupId") or 0
        raw_choices = choices_map.get(str(cg_id), []) if cg_id > 0 else []
        choices = [{**ch, "text": _clean_talk_text(ch.get("text") or "")} for ch in raw_choices]
        resolved_msgs.append(
            {
                "id": m["id"],
                "order": m["order"],
                "senderId": sid_num,
                "senderName": sender_name,
                "senderHandle": sender_handle,
                "senderAvatar": avatar_key,
                "baseId": base_id,
                "isCommander": is_commander,
                "text": _clean_talk_text(m.get("text") or ""),
                "replyToChoiceId": m.get("replyToChoiceId") or 0,
                "choices": choices,
            }
        )
    return {
        "id": tid,
        "title": summary["title"] if summary else f"Tweety #{tid}",
        "participants": summary["participants"] if summary else [],
        "messages": resolved_msgs,
    }




def _json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _md5_hex(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def build_compact_release(
    *,
    ui_payload: Dict[str, Any],
    master_data: Dict[str, Any],
    resolved_keys: Dict[str, Any],
    cloud_registry: Dict[str, Dict[str, Any]],
) -> Tuple[Dict[str, bytes], Dict[str, bytes], Set[str]]:
    """
    Build all static release JSONs and content-addressed scene/talk JSON blobs.

    `cloud_registry` maps:
      - images: { key: "<md5>.<ext>" }
      - spine:  { key: { "s": "<md5>.skel|.json", "a": "<md5>.atlas", "b": 0|1, "p": 0|1, "t": { "page.png": "<md5>.png" } } }
      - audio:  { key: ["<md5>.<ext>", durationSec] }
      - direct: { rel: "<md5>.<ext>" }

    Returns:
      - release_files: { "<filename>.json": bytes } to upload under releases/<ver>/
      - json_blobs:    { "<md5>.json": bytes } to upload under blobs/ (content-addressed scenes/talks)
      - referenced_blobs: set of all "<md5>.<ext>" filenames referenced by this release (for Auto-GC)
    """
    clean_ui = dict(ui_payload)
    clean_ui.pop("dataDir", None)
    clean_ui["needsImport"] = False
    clean_ui["hasImportedData"] = True

    reg_images = dict(cloud_registry.get("images") or {})
    reg_spine = dict(cloud_registry.get("spine") or {})
    reg_audio = dict(cloud_registry.get("audio") or {})
    reg_direct = dict(cloud_registry.get("direct") or {})

    # Pre-bake all scenes & talks into content-addressed blobs/<md5>.json
    reg_scenes: Dict[str, str] = {}
    reg_talks: Dict[str, str] = {}
    json_blobs: Dict[str, bytes] = {}

    en_frame_ids = set((master_data.get("scene_frames") or {}).keys())
    jp_only_scene_ids: Set[str] = {
        str(sc.get("id") or "").strip()
        for sc in (clean_ui.get("scenes") or [])
        if sc.get("scriptLocale") == "jp" and str(sc.get("id") or "").strip() not in en_frame_ids
    }
    scene_ids: Set[str] = set()
    for sc in clean_ui.get("scenes") or []:
        sid = str(sc.get("id") or "").strip()
        # Do NOT emit empty EN stubs for JP-only scenes so Worker serves playable JP scenes from isolated locales/jp/
        if sid and sid not in jp_only_scene_ids:
            scene_ids.add(sid)
    for sid in en_frame_ids:
        if sid:
            scene_ids.add(str(sid))

    for sid in sorted(scene_ids):
        try:
            detail = build_scene_detail(sid, clean_ui, master_data, resolved_keys)
        except Exception:
            continue
        raw = _json_bytes(detail)
        bname = f"{_md5_hex(raw)}.json"
        reg_scenes[sid] = bname
        json_blobs[bname] = raw

    talk_ids: Set[str] = set()
    for tk in clean_ui.get("talks") or []:
        tid = str(tk.get("id") or "").strip()
        if tid:
            talk_ids.add(tid)
    for tid in (master_data.get("talks") or {}).keys():
        if tid:
            talk_ids.add(str(tid))

    for tid in sorted(talk_ids):
        try:
            detail = build_talk_detail(tid, clean_ui, master_data, resolved_keys)
        except Exception:
            continue
        if detail is None:
            continue
        raw = _json_bytes(detail)
        bname = f"{_md5_hex(raw)}.json"
        reg_talks[tid] = bname
        json_blobs[bname] = raw

    release_files: Dict[str, bytes] = {
        "ui_index.json": _json_bytes(clean_ui),
        "reg_images.json": _json_bytes(reg_images),
        "reg_spine.json": _json_bytes(reg_spine),
        "reg_audio.json": _json_bytes(reg_audio),
        "reg_direct.json": _json_bytes(reg_direct),
        "reg_scenes.json": _json_bytes(reg_scenes),
        "reg_talks.json": _json_bytes(reg_talks),
    }

    referenced_blobs: Set[str] = set()
    for v in reg_images.values():
        if isinstance(v, str) and v:
            referenced_blobs.add(v)
    for sp in reg_spine.values():
        if isinstance(sp, dict):
            if sp.get("s"):
                referenced_blobs.add(sp["s"])
            if sp.get("a"):
                referenced_blobs.add(sp["a"])
            for tv in (sp.get("t") or {}).values():
                if tv:
                    referenced_blobs.add(tv)
    for av in reg_audio.values():
        if isinstance(av, list) and av and av[0]:
            referenced_blobs.add(str(av[0]))
        elif isinstance(av, str) and av:
            referenced_blobs.add(av)
    for dv in reg_direct.values():
        if isinstance(dv, str) and dv:
            referenced_blobs.add(dv)
    referenced_blobs.update(json_blobs.keys())

    return release_files, json_blobs, referenced_blobs
