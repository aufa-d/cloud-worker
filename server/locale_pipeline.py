"""
GGXView Hybrid Local-First Localization Engine (Pull -> Extract -> Validate -> Pack -> Push).

Principles:
- 100% read-only against English R2 data (ggx-private/releases/* & ggx-public/blobs/*).
- Manual-first deterministic conversion between R2 JSONs and clean, consistent work JSONs.
- Smart grouping with strict H-CG / adult story isolation (04_hcg_stories/) while preserving
  canonical IDs so packing back into R2 overlay indexes can never misplace a single scene.
- BGM / OST song titles are intentionally left untranslated as original art titles.
- Output overlays live in isolated R2 prefix locales/<lang>/ (immune to main English Auto-GC).
"""
from __future__ import annotations

import concurrent.futures
import gzip
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

WORK_SCHEMA = "ggx-locale-work-v1"
OVERLAY_VERSION = 1

DEFAULT_STYLE_RULES: Dict[str, Any] = {
    "description": "Kasual, alami, tidak terlalu kaku tapi tetap baku (EYD V). Kata ganti dasar: Aku & Kamu (fleksibel sesuai konteks formal). Commander -> Komandan. Judul BGM/OST dipertahankan asli.",
    "forbiddenPronouns": ["gue", "gw", "gua", "lu", "loe", "elo", "ane", "ente"],
    "warnPronouns": ["saya", "anda"],
    "warnTerms": {"commander": "Komandan"},
    "maxLengthRatio": 1.45,
    "minLengthForRatioCheck": 24,
}

DEFAULT_SPEAKER_MAP: Dict[str, str] = {
    "Commander": "Komandan",
    "Instructor": "Instruktur",
    "Announcer": "Penyiar",
    "Announcement": "Pengumuman",
    "System": "Sistem",
    "Narrator": "Narator",
    "Voice": "Suara",
    "Voice over Comms": "Suara dari Radio",
    "Student": "Siswi",
    "Student A": "Siswi A",
    "Student B": "Siswi B",
    "Student C": "Siswi C",
    "Student D": "Siswi D",
    "Female Student": "Siswi",
    "Female Student A": "Siswi A",
    "Female Student B": "Siswi B",
    "Female Student C": "Siswi C",
    "Girl A": "Gadis A",
    "Girl B": "Gadis B",
    "Girl C": "Gadis C",
    "Operator": "Operator",
    "Staff": "Staf",
    "Doctor": "Dokter",
    "Nurse": "Perawat",
    "Researcher": "Peneliti",
    "Soldier": "Prajurit",
    "Guard": "Penjaga",
    "Crowd": "Kerumunan",
    "Everyone": "Semuanya",
    "All": "Semua",
    "???": "???",
}

DEFAULT_GLOSSARY_TERMS: Dict[str, str] = {
    "Commander": "Komandan",
    "Squad": "Skuad",
    "Academy": "Akademi",
    "Student": "Siswi",
    "Memory": "Memori",
    "Memory Card": "Kartu Memori",
    "Instructor": "Instruktur",
    "Main Story": "Main Story",
    "Event": "Event",
    "Date": "Date",
    "H-CG": "H-CG",
    "Lobby": "Lobby",
    "Smart Device": "Smart Device",
    "Talk": "Talk",
    "Tweety": "Tweety",
    "Maze": "Maze",
    "Maze Garden": "Maze Garden",
    "Maze Guarder": "Maze Guarder",
    "Zar'tum Island": "Zar'tum Island",
}

_WIN_BAD_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_PLACEHOLDER_RE = re.compile(
    r"(%usernameusernameuserna%|%username%|\{[A-Za-z0-9_]+\}|</?(?:color|size|b|i|material)[^>]*>)"
)
_NUMERIC_OR_SYMBOL_RE = re.compile(r"^[\s\d\W_…・♪★☆♥♡※—–\-+=:;,.!?/\\()\[\]{}<>~`'\"|]+$")


def _slug(text: str, max_len: int = 44) -> str:
    s = _WIN_BAD_CHARS.sub(" ", str(text or "")).strip()
    s = re.sub(r"\s+", "_", s)
    s = re.sub(r"[^A-Za-z0-9._-]+", "", s).strip("._-")
    if not s:
        return "untitled"
    if len(s) > max_len:
        s = s[:max_len].rstrip("._-")
    return s or "untitled"


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _md5_bytes(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def _json_compact(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")


def _write_json_pretty(path: Path, obj: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path) -> Optional[Any]:
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _is_translatable_text(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    s = val.strip()
    if not s:
        return False
    if _NUMERIC_OR_SYMBOL_RE.match(s):
        return False
    return True


def _effective_status(entry: Dict[str, Any]) -> str:
    st = str(entry.get("status") or "todo").strip().lower()
    tr = str(entry.get("id") or "").strip()
    if st == "skip":
        return "skip"
    if st == "stale":
        return "stale"
    if tr:
        return "reviewed" if st == "reviewed" else "translated"
    return "todo"


def _has_translation(entry: Dict[str, Any]) -> bool:
    st = _effective_status(entry)
    return st in ("translated", "reviewed") and bool(str(entry.get("id") or "").strip())


def _is_entry_strictly_translated(entry: Dict[str, Any]) -> bool:
    """Strict completeness check: explicit status 'translated'/'reviewed' AND non-empty `id`."""
    raw_st = str(entry.get("status") or "").strip().lower()
    tr = str(entry.get("id") or "").strip()
    return raw_st in ("translated", "reviewed") and bool(tr)


def _check_document_complete(doc: Dict[str, Any]) -> Tuple[bool, int, int]:
    """
    Return (is_complete, translated_count, total_count).
    A JSON work document is strictly complete ONLY when it has >= 1 entry and
    EVERY entry is strictly translated (status in {'translated', 'reviewed'} with non-empty `id`).
    """
    entries = doc.get("entries") or []
    total = len(entries)
    if total == 0:
        return (False, 0, 0)
    done = sum(1 for ent in entries if _is_entry_strictly_translated(ent))
    return (done == total, done, total)


# ==================== 1. PULL (READ-ONLY FROM R2) ====================


def pull_from_r2(
    s3: Any,
    work_root: Path,
    *,
    max_workers: int = 16,
    force: bool = False,
) -> Dict[str, Any]:
    """Pull active EN ui_index + all baked scene & talk JSONs from R2 (100% read-only)."""
    raw_dir = work_root / "01_raw_r2"
    scenes_dir = raw_dir / "scenes"
    talks_dir = raw_dir / "talks"
    scenes_dir.mkdir(parents=True, exist_ok=True)
    talks_dir.mkdir(parents=True, exist_ok=True)

    latest = s3.get_json(s3.private_bucket, "state/latest_release.json")
    if not latest or not latest.get("version"):
        raise RuntimeError("ggx-private/state/latest_release.json not found on R2.")
    ver = str(latest["version"])

    ui_index = s3.get_json(s3.private_bucket, f"releases/{ver}/ui_index.json.gz", gzipped=True)
    if not isinstance(ui_index, dict):
        raise RuntimeError(f"Failed to pull releases/{ver}/ui_index.json.gz")
    idx_scenes = s3.get_json(s3.private_bucket, f"releases/{ver}/idx/scenes.json") or {}
    idx_talks = s3.get_json(s3.private_bucket, f"releases/{ver}/idx/talks.json") or {}

    _write_json_pretty(raw_dir / "ui_index.json", ui_index)
    _write_json_pretty(raw_dir / "idx_scenes.json", idx_scenes)
    _write_json_pretty(raw_dir / "idx_talks.json", idx_talks)

    cache_path = raw_dir / "_blob_cache.json"
    blob_cache: Dict[str, str] = {} if force else (_read_json(cache_path) or {})

    tasks: List[Tuple[str, str, str, Path]] = []
    for sid, blob_name in sorted(idx_scenes.items()):
        ck = f"scene:{sid}"
        dest = scenes_dir / f"{sid}.json"
        if not force and blob_cache.get(ck) == blob_name and dest.is_file():
            continue
        tasks.append((ck, str(blob_name), f"blobs/{blob_name}", dest))

    for tid, blob_name in sorted(idx_talks.items()):
        ck = f"talk:{tid}"
        dest = talks_dir / f"{tid}.json"
        if not force and blob_cache.get(ck) == blob_name and dest.is_file():
            continue
        tasks.append((ck, str(blob_name), f"blobs/{blob_name}", dest))

    downloaded = 0
    failed: List[str] = []

    def _fetch_one(item: Tuple[str, str, str, Path]) -> Tuple[str, str, bool]:
        ck, bname, s3_key, dest = item
        for attempt in range(4):
            try:
                raw = s3.get_bytes(s3.public_bucket, s3_key)
                if raw is None:
                    return ck, bname, False
                # Validate JSON before saving
                parsed = json.loads(raw.decode("utf-8"))
                _write_json_pretty(dest, parsed)
                return ck, bname, True
            except Exception:
                if attempt == 3:
                    return ck, bname, False
        return ck, bname, False

    if tasks:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, max_workers)) as pool:
            for ck, bname, ok in pool.map(_fetch_one, tasks):
                if ok:
                    blob_cache[ck] = bname
                    downloaded += 1
                else:
                    failed.append(f"{ck} ({bname})")

    # Remove stale local raw files that no longer exist in R2 index
    valid_scene_files = {f"{sid}.json" for sid in idx_scenes.keys()}
    for p in scenes_dir.glob("*.json"):
        if p.name not in valid_scene_files:
            p.unlink(missing_ok=True)
    valid_talk_files = {f"{tid}.json" for tid in idx_talks.keys()}
    for p in talks_dir.glob("*.json"):
        if p.name not in valid_talk_files:
            p.unlink(missing_ok=True)

    _write_json_pretty(cache_path, blob_cache)
    meta = {
        "version": ver,
        "publishedAt": latest.get("publishedAt", ""),
        "masterVersion": latest.get("masterVersion", ""),
        "pulledAt": datetime.now(timezone.utc).isoformat(),
        "sceneCount": len(idx_scenes),
        "talkCount": len(idx_talks),
        "downloaded": downloaded,
        "cachedSkipped": (len(idx_scenes) + len(idx_talks)) - len(tasks),
        "failed": failed,
    }
    _write_json_pretty(raw_dir / "release_meta.json", meta)
    return meta


# ==================== 2. H-CG DETECTOR & SMART GROUPER ====================


def _build_scene_classification(
    ui_index: Dict[str, Any],
    scenes_raw: Dict[str, Dict[str, Any]],
) -> Tuple[Dict[str, Dict[str, Any]], Set[str], Set[int]]:
    """
    Classify every sceneId into its clean narrative group AND detect 100% of H-CG / adult stories
    so they are completely isolated in 04_hcg_stories/ while recording originGroup for reference.

    Returns:
      - scene_info: { sid: { isHcg, hcgReasons, folder, originGroup, charName, teamName } }
      - adult_scene_ids: set of all sceneIds routed to 04_hcg_stories/
      - adult_episode_ids: set of all episodeIds linked to adult/H-CG content
    """
    hubs_by_id = {str(h.get("baseId") or ""): h for h in (ui_index.get("characterHubs") or [])}
    scenes_meta_by_id = {str(s.get("id") or ""): s for s in (ui_index.get("scenes") or [])}

    # Build authoritative episodeCatalog provenance maps
    ep_cat = ui_index.get("episodeCatalog") or {}
    provenance: Dict[str, Dict[str, Any]] = {}
    adult_scene_reasons: Dict[str, List[str]] = {}
    adult_episode_ids: Set[int] = set()

    def _mark_adult(sid: str, reason: str, eid: int = 0) -> None:
        if sid:
            reasons = adult_scene_reasons.setdefault(sid, [])
            if reason not in reasons:
                reasons.append(reason)
        if eid:
            adult_episode_ids.add(int(eid))

    def _register_ep_scenes(
        ep: Dict[str, Any],
        *,
        kind: str,
        folder: str,
        origin_group: str,
        char_name: str = "",
        team_name: str = "",
    ) -> None:
        eid = int(ep.get("episodeId") or 0)
        ep_adult = bool(ep.get("isAdult"))
        sids: List[str] = []
        primary = str(ep.get("sceneId") or "").strip()
        if primary:
            sids.append(primary)
        for alt in ep.get("altSceneIds") or []:
            a = str(alt or "").strip()
            if a and a not in sids:
                sids.append(a)
        cg_sid = str(ep.get("cgStorySceneId") or "").strip()
        if cg_sid:
            if cg_sid not in sids:
                sids.append(cg_sid)
            _mark_adult(cg_sid, "episode.cgStorySceneId", eid)

        for sid in sids:
            if sid not in provenance:
                provenance[sid] = {
                    "kind": kind,
                    "folder": folder,
                    "originGroup": origin_group,
                    "charName": char_name,
                    "teamName": team_name,
                    "episodeId": eid,
                }
            if ep_adult:
                _mark_adult(sid, f"episodeCatalog.{kind}.isAdult", eid)

    # 1. Main Story Chapters (Part 1 / Part 2)
    for ch in ep_cat.get("chapters") or []:
        part_num = int(ch.get("part") or 1)
        ch_order = int(ch.get("order") or ch.get("id") or 0)
        ch_title = str(ch.get("title") or f"Chapter_{ch_order}")
        part_dir = "01_main_story_part1" if part_num == 1 else f"02_main_story_part{part_num}"
        ch_dir = f"ch{ch_order:02d}_{_slug(ch_title, 32)}"
        for pt in ch.get("parts") or []:
            pt_code = str(pt.get("code") or pt.get("title") or "").strip()
            origin = f"Main Story Part {part_num} / {ch_title}" + (f" / {pt_code}" if pt_code else "")
            for ep in pt.get("episodes") or []:
                _register_ep_scenes(
                    ep,
                    kind="main_story",
                    folder=f"02_stories/{part_dir}/{ch_dir}",
                    origin_group=origin,
                )

    # 2. Event Stories
    for ev_idx, ev in enumerate(ep_cat.get("eventParts") or [], start=1):
        ev_id = ev.get("id") or ev_idx
        ev_title = str(ev.get("title") or f"Event_{ev_id}")
        ev_dir = f"{ev_idx:02d}_{_slug(ev_title, 36)}"
        for ep in ev.get("episodes") or []:
            _register_ep_scenes(
                ep,
                kind="event",
                folder=f"02_stories/03_event_stories/{ev_dir}",
                origin_group=f"Event Story / {ev_title}",
            )

    # 3. Character Stories
    for ep in ep_cat.get("characterEpisodes") or []:
        bid = str(ep.get("baseId") or "")
        hub = hubs_by_id.get(bid, {})
        team = str(ep.get("teamName") or hub.get("teamName") or "Other_Squad")
        cname = str(ep.get("charName") or hub.get("name") or f"Char_{bid or 'Unknown'}")
        _register_ep_scenes(
            ep,
            kind="character",
            folder=f"02_stories/04_character_stories/{_slug(team, 28)}/{_slug(cname, 28)}",
            origin_group=f"Character Story / {team} / {cname}",
            char_name=cname,
            team_name=team,
        )

    # 4. Date Stories
    for ep in ep_cat.get("dateEpisodes") or []:
        bid = str(ep.get("baseId") or "")
        hub = hubs_by_id.get(bid, {})
        team = str(ep.get("teamName") or hub.get("teamName") or "Other_Squad")
        cname = str(ep.get("charName") or hub.get("name") or f"Char_{bid or 'Unknown'}")
        _register_ep_scenes(
            ep,
            kind="date",
            folder=f"02_stories/05_date_stories/{_slug(cname, 28)}",
            origin_group=f"Date Story / {cname}",
            char_name=cname,
            team_name=team,
        )

    # 5. Memory Card Stories
    for ep in ep_cat.get("memoryCardEpisodes") or []:
        cname = str(ep.get("charName") or "")
        mvar = str(ep.get("charVariant") or ep.get("title") or "")
        _register_ep_scenes(
            ep,
            kind="memory",
            folder="02_stories/06_memory_stories",
            origin_group=f"Memory Card Story / {mvar or cname or 'Memory'}",
            char_name=cname,
        )

    # 6. Special / Intro / Other Episodes
    for ep in ep_cat.get("otherEpisodes") or []:
        _register_ep_scenes(
            ep,
            kind="other",
            folder="02_stories/07_special_and_other",
            origin_group="Special & Intro",
        )

    # Cross-check characterHubs scenes & H-CG spines
    for hub in ui_index.get("characterHubs") or []:
        cname = str(hub.get("name") or "")
        team = str(hub.get("teamName") or "")
        for sc_ref in hub.get("scenes") or []:
            sid = str(sc_ref.get("id") or "").strip()
            if not sid:
                continue
            if sc_ref.get("isAdult"):
                _mark_adult(sid, "characterHub.scenes.isAdult")
            if sid not in provenance:
                provenance[sid] = {
                    "kind": "character",
                    "folder": f"02_stories/04_character_stories/{_slug(team or 'Other', 28)}/{_slug(cname or sid, 28)}",
                    "originGroup": f"Character Story / {team or 'General'} / {cname or sid}",
                    "charName": cname,
                    "teamName": team,
                    "episodeId": int((scenes_meta_by_id.get(sid) or {}).get("episodeId") or 0),
                }

    # Build character assetId -> hub lookup so unlinked 61xxxxxx Date scenes resolve their character cleanly
    hub_by_char_asset: Dict[str, Dict[str, Any]] = {}
    for h in ui_index.get("characterHubs") or []:
        bid = str(h.get("baseId") or "")
        if bid:
            hub_by_char_asset[bid] = h
        for v in h.get("variants") or []:
            aid = str(v.get("assetId") or "")
            if aid:
                hub_by_char_asset[aid] = h
                if len(aid) >= 3:
                    hub_by_char_asset.setdefault(aid[:3], h)
        for sp in h.get("spines") or []:
            sk = str(sp.get("key") or "") if isinstance(sp, dict) else str(sp or "")
            m_aid = re.search(r"/[a-z]?(\d{5,6})", sk)
            if m_aid:
                hub_by_char_asset.setdefault(m_aid.group(1), h)

    def _infer_hub_from_detail(detail: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        for sp in detail.get("discoveredSpines") or []:
            m_aid = re.search(r"/(?:c|n)?(\d{5,6})", str(sp or ""))
            if m_aid:
                aid = m_aid.group(1)
                if aid in hub_by_char_asset:
                    return hub_by_char_asset[aid]
                if aid[:3] in hub_by_char_asset:
                    return hub_by_char_asset[aid[:3]]
        return None

    # Deep scan EVERY scene metadata + baked scene JSON for H-CG / adult signals
    all_sids = sorted(set(scenes_raw.keys()) | set(scenes_meta_by_id.keys()))
    for sid in all_sids:
        sc_meta = scenes_meta_by_id.get(sid) or {}
        detail = scenes_raw.get(sid) or {}
        eid = int(sc_meta.get("episodeId") or 0)

        if sc_meta.get("isAdult"):
            _mark_adult(sid, "sceneMeta.isAdult", eid)
        if isinstance(detail.get("scene"), dict) and detail["scene"].get("isAdult"):
            _mark_adult(sid, "sceneDetail.scene.isAdult", eid)

        # Check baked discoveredSpines / discoveredBgs / frame spines & BGs
        for sp in detail.get("discoveredSpines") or []:
            if isinstance(sp, str) and sp.startswith("SBSX/"):
                _mark_adult(sid, f"discoveredSpine:{sp}", eid)
                break
        for bg in detail.get("discoveredBgs") or []:
            if isinstance(bg, str) and bg.startswith("TCBX/"):
                _mark_adult(sid, f"discoveredBg:{bg}", eid)
                break

        frames = detail.get("frames") or []
        for fr in frames:
            if not isinstance(fr, dict):
                continue
            ps = str(fr.get("primarySpine") or "")
            bgk = str(fr.get("bgKey") or "")
            if ps.startswith("SBSX/"):
                _mark_adult(sid, f"frame.primarySpine:{ps}", eid)
                break
            if bgk.startswith("TCBX/"):
                _mark_adult(sid, f"frame.bgKey:{bgk}", eid)
                break
            for ch_slot in fr.get("characters") or []:
                sp_k = str((ch_slot or {}).get("spineKey") or "")
                if sp_k.startswith("SBSX/"):
                    _mark_adult(sid, f"frame.charSpine:{sp_k}", eid)
                    break

        # Safety net: paired H-CG scene IDs (40xxxx02 / 50xxxx02)
        if sid not in adult_scene_reasons and re.match(r"^(?:40|50)\d{3,}02$", sid):
            _mark_adult(sid, "sceneId.pairedHcgSuffix02", eid)

    # Finalize routing: H-CG scenes go strictly to 04_hcg_stories/<sub_bucket>/
    scene_info: Dict[str, Dict[str, Any]] = {}
    adult_scene_ids: Set[str] = set()

    for sid in all_sids:
        sc_meta = scenes_meta_by_id.get(sid) or {}
        detail = scenes_raw.get(sid) or {}
        prov = provenance.get(sid)
        if not prov:
            bid = str(sc_meta.get("baseId") or "")
            hub = hubs_by_id.get(bid) or _infer_hub_from_detail(detail) or {}
            cname = str(hub.get("name") or "")
            team = str(hub.get("teamName") or "")
            ep_title = str(sc_meta.get("episodeTitle") or "")
            if sid.startswith("61"):
                prov = {
                    "kind": "date",
                    "folder": f"02_stories/05_date_stories/{_slug(cname or 'Other_Date', 28)}",
                    "originGroup": f"Date Story / {cname or 'Other'}",
                    "charName": cname,
                    "teamName": team,
                    "episodeId": int(sc_meta.get("episodeId") or 0),
                }
            elif sid.startswith(("71", "72")):
                prov = {
                    "kind": "recap",
                    "folder": "02_stories/07_recaps_and_prologues",
                    "originGroup": f"Recap & Prologue / {ep_title or sid}",
                    "charName": cname,
                    "teamName": team,
                    "episodeId": int(sc_meta.get("episodeId") or 0),
                }
            elif sid.startswith("40") and cname:
                prov = {
                    "kind": "character",
                    "folder": f"02_stories/04_character_stories/{_slug(team or 'Other_Squad', 28)}/{_slug(cname, 28)}",
                    "originGroup": f"Character Story / {team or 'General'} / {cname}",
                    "charName": cname,
                    "teamName": team,
                    "episodeId": int(sc_meta.get("episodeId") or 0),
                }
            elif sid.startswith("50"):
                prov = {
                    "kind": "memory",
                    "folder": "02_stories/06_memory_stories",
                    "originGroup": f"Memory Card Story / {ep_title or sid}",
                    "charName": cname,
                    "teamName": team,
                    "episodeId": int(sc_meta.get("episodeId") or 0),
                }
            else:
                prov = {
                    "kind": "other",
                    "folder": "02_stories/08_modes_and_special",
                    "originGroup": str(sc_meta.get("chapterTitle") or ep_title or "Modes & Special"),
                    "charName": cname,
                    "teamName": team,
                    "episodeId": int(sc_meta.get("episodeId") or 0),
                }

        reasons = adult_scene_reasons.get(sid) or []
        is_hcg = bool(reasons)
        if is_hcg:
            adult_scene_ids.add(sid)
            kind = prov["kind"]
            cname = prov.get("charName") or ""
            if kind == "character" or sid.startswith("40"):
                hcg_folder = (
                    f"04_hcg_stories/01_character_hcg/{_slug(cname, 28)}"
                    if cname
                    else "04_hcg_stories/01_character_hcg/_unassigned"
                )
            elif kind == "memory" or sid.startswith("50"):
                hcg_folder = "04_hcg_stories/02_memory_hcg"
            elif kind == "date" or sid.startswith("61"):
                hcg_folder = (
                    f"04_hcg_stories/03_date_hcg/{_slug(cname, 28)}"
                    if cname
                    else "04_hcg_stories/03_date_hcg"
                )
            else:
                hcg_folder = "04_hcg_stories/04_other_hcg"

            scene_info[sid] = {
                "isHcg": True,
                "hcgReasons": reasons,
                "folder": hcg_folder,
                "originGroup": prov["originGroup"],
                "charName": cname,
                "teamName": prov.get("teamName") or "",
                "episodeId": prov.get("episodeId") or 0,
            }
        else:
            scene_info[sid] = {
                "isHcg": False,
                "hcgReasons": [],
                "folder": prov["folder"],
                "originGroup": prov["originGroup"],
                "charName": prov.get("charName") or "",
                "teamName": prov.get("teamName") or "",
                "episodeId": prov.get("episodeId") or 0,
            }

    return scene_info, adult_scene_ids, adult_episode_ids


# ==================== 3. EXTRACT (R2 MIRROR -> CLEAN WORK JSONs) ====================


def _load_existing_work_index(work_dir: Path) -> Dict[Tuple[str, str], Dict[str, Dict[str, Any]]]:
    """
    Index all existing entries in 02_work/**/*.json by (kind, doc_id) -> { entry_key: entry }
    so re-running extract ALWAYS preserves manual translations even if folders reorganize!
    """
    existing: Dict[Tuple[str, str], Dict[str, Dict[str, Any]]] = {}
    if not work_dir.is_dir():
        return existing
    for p in work_dir.rglob("*.json"):
        if p.name.startswith("_"):
            continue
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(doc, dict) or doc.get("schema") != WORK_SCHEMA:
            continue
        kind = str(doc.get("kind") or "")
        doc_id = str(doc.get("id") or "")
        if not kind or not doc_id:
            continue
        bucket = existing.setdefault((kind, doc_id), {})
        for ent in doc.get("entries") or []:
            k = str(ent.get("key") or "")
            if k:
                bucket[k] = ent
    return existing


def _merge_entry(
    new_entry: Dict[str, Any],
    prev_map: Dict[str, Dict[str, Any]],
) -> Dict[str, Any]:
    """Preserve prior manual translation cleanly; flag stale if source EN text changed."""
    k = new_entry["key"]
    prev = prev_map.get(k)
    if not prev:
        return new_entry
    prev_id = str(prev.get("id") or "")
    prev_en = str(prev.get("en") or "")
    prev_status = str(prev.get("status") or "todo").strip().lower()
    prev_note = prev.get("note")

    out = dict(new_entry)
    if prev_note:
        out["note"] = prev_note
    if prev_id.strip():
        out["id"] = prev_id
        if prev_en == str(new_entry.get("en") or ""):
            out["status"] = "reviewed" if prev_status == "reviewed" else "translated"
        else:
            out["status"] = "stale"
            out["prev_en"] = prev_en
    elif prev_status == "skip":
        out["status"] = "skip"
    return out


def _seed_config_and_guide(work_root: Path, ui_index: Dict[str, Any], lang: str) -> None:
    cfg_dir = work_root / "config"
    cfg_dir.mkdir(parents=True, exist_ok=True)

    # Seed style_rules.json (do not overwrite user customizations)
    style_path = cfg_dir / "style_rules.json"
    if not style_path.is_file():
        _write_json_pretty(style_path, DEFAULT_STYLE_RULES)

    # Seed speaker_map.json
    spk_path = cfg_dir / "speaker_map.json"
    if not spk_path.is_file():
        _write_json_pretty(spk_path, DEFAULT_SPEAKER_MAP)

    # Seed / enrich glossary.json (keep user edits, add newly discovered character/squad names)
    gloss_path = cfg_dir / "glossary.json"
    gloss = _read_json(gloss_path) or {
        "keepOriginal": {"characters": [], "squads": [], "districts": []},
        "terms": dict(DEFAULT_GLOSSARY_TERMS),
        "notes": "Isi keepOriginal dipertahankan 100% asli (tidak diterjemahkan). Isi terms diterjemahkan konsisten.",
    }
    keep = gloss.setdefault("keepOriginal", {})
    chars_set = set(keep.get("characters") or [])
    squads_set = set(keep.get("squads") or [])
    dist_set = set(keep.get("districts") or [])
    for h in ui_index.get("characterHubs") or []:
        if h.get("name"):
            chars_set.add(str(h["name"]))
        if h.get("teamName"):
            squads_set.add(str(h["teamName"]))
    for tm in (ui_index.get("namedCategories") or {}).get("teams") or []:
        if tm.get("name"):
            squads_set.add(str(tm["name"]))
    for d in (ui_index.get("namedCategories") or {}).get("districts") or []:
        if d.get("name"):
            dist_set.add(str(d["name"]))
    keep["characters"] = sorted(chars_set)
    keep["squads"] = sorted(squads_set)
    keep["districts"] = sorted(dist_set)
    terms = gloss.setdefault("terms", {})
    for k, v in DEFAULT_GLOSSARY_TERMS.items():
        terms.setdefault(k, v)
    _write_json_pretty(gloss_path, gloss)

    # Write concise translator handbook at workspace root (parent of lang dir or inside lang dir)
    guide_path = work_root / "README_PANDUAN.md"
    if not guide_path.is_file():
        guide_text = f"""# Panduan Penerjemahan Manual GGXView (`{lang}`)

Folder ini adalah workspace lokal terisolasi untuk menerjemahkan seluruh data teks **GGXView** secara manual, lalu mengonversinya kembali ke format overlay *database-ready* untuk Cloudflare R2 (`locales/{lang}/`).

## 1. Struktur Folder
- `01_raw_r2/` — Mirror mentah *read-only* langsung dari database R2 (jangan diedit manual).
- `02_work/` — **Folder kerja utama tempat kamu mengedit terjemahan JSON:**
  - `01_catalog/` — Profil karakter, kartu memori, chapter/episode, panduan & lore, panggilan Talk, dialog Lobby, subtitle suara, collectibles, dan galeri (non-HCG; **judul BGM/OST sengaja tidak ikut diekstrak**).
  - `02_stories/` — Seluruh cerita **non-HCG**, dikelompokkan rapi (`01_main_story_part1`, `02_main_story_part2`, `03_event_stories`, `04_character_stories`, `05_date_stories`, `06_memory_stories`, `07_special_and_other`).
  - `03_tweety_talks/` — Seluruh thread sosial Tweety (`01_main_group` & `02_solo_character`).
  - `04_hcg_stories/` — **Kelompok khusus H-CG / cerita dewasa (terpisah penuh dari `02_stories/` & `01_catalog/`).** Setiap file tetap menyimpan `id` kanonik asli sehingga saat `pack` dijamin 100% masuk ke slot scene yang tepat tanpa mungkin salah tempat.
- `03_dist/` — Paket overlay *database-ready* hasil perintah `pack` (siap dikirim ke R2).
- `config/` — `glossary.json`, `speaker_map.json`, dan `style_rules.json`.
- `reports/` — Laporan statistik ekstraksi dan laporan validasi (`validation_report.md`).

## 2. Cara Mengedit JSON
Cukup isi field `"id": "..."` di sebelah `"en": "..."` pada setiap entri di `02_work/`:
```json
{{
  "key": "f:10:text",
  "order": 10,
  "type": "dialogue",
  "speaker": "Mao Taiga",
  "en": "Wait a second, Commander!",
  "id": "Tunggu sebentar, Komandan!",
  "status": "todo"
}}
```
- **Tidak wajib mengubah `"status"` secara manual:** setiap entri dengan `"id"` terisi otomatis dianggap sudah diterjemahkan (ubah ke `"reviewed"` bila ingin menandai sudah final dicek).
- **Jangan mengubah** field `"key"`, `"order"`, `"id"` pada root dokumen, atau token placeholder seperti `%username%` dan `\\n`.

## 3. Pedoman & Constraint Bahasa Indonesia
1. **Kasual tapi Tetap Baku:** alami saat diucapkan lisan, tidak kaku ala terjemahan harfiah, namun tetap rapi sesuai ejaan baku (hindari slang ekstrem seperti `gue`/`gw`/`lu`/`elo`/`bgt`/`yg`).
2. **Kata Ganti Dasar:** gunakan **`Aku`** dan **`Kamu`** (variasi `ku-`/`-ku`/`-mu` boleh jika alami). Pengecualian kontekstual seperti `"saya"`/`"Anda"` diperbolehkan hanya bila situasi memang sangat formal (linter akan menandainya sebagai *warning* ringan untuk dicek).
3. **Istilah Baku:** `Commander` → **`Komandan`** (kecuali handle `@Commander`), `Squad` → **`Skuad`**, `Academy` → **`Akademi`**, `Student` → **`Siswi`**, `Memory Card` → **`Kartu Memori`**.
4. **Tetap Asli:** seluruh nama karakter, nama skuad, nama distrik/lokasi (*Zar'tum Island*, *Maze*, *Maze Garden*, *Maze Guarder*), dan judul BGM/OST dipertahankan asli.
5. **Panjang Teks ADV:** usahakan ≤ 1,35× panjang teks Inggris agar nyaman di kotak dialog 4 baris.

## 4. Perintah Engine (`scripts/locale_tool.py`)
Jalankan dari folder `e:\\Multi\\GGXHost\\GGXView`:
```powershell
# 1. Tarik data terbaru dari R2 (read-only, aman untuk update delta)
python scripts/locale_tool.py pull

# 2. Ekstrak / perbarui folder 02_work (terjemahan manual kamu 100% aman & dipertahankan)
python scripts/locale_tool.py extract

# 3. Cek progres terjemahan per kelompok
python scripts/locale_tool.py stats

# 4. Validasi constraint (pronoun, placeholder, glossary, JSON valid)
python scripts/locale_tool.py validate

# 5. Konversi 02_work -> paket database-ready di 03_dist (bisa parsial, sisanya auto fallback EN)
python scripts/locale_tool.py pack

# 6. Kirim atomik ke R2 (namespace terisolasi locales/id/, cek dulu pakai --dry-run)
python scripts/locale_tool.py push --dry-run
python scripts/locale_tool.py push
```
"""
        guide_path.write_text(guide_text, encoding="utf-8")


def extract_work_files(work_root: Path, *, lang: str = "id") -> Dict[str, Any]:
    """
    Convert 01_raw_r2/ into smartly grouped, clean manual-translation JSONs in 02_work/,
    strictly isolating all H-CG / adult content into 04_hcg_stories/ and preserving any
    previously written manual translations.
    """
    raw_dir = work_root / "01_raw_r2"
    work_dir = work_root / "02_work"
    reports_dir = work_root / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)

    ui_index = _read_json(raw_dir / "ui_index.json")
    if not isinstance(ui_index, dict):
        raise FileNotFoundError(f"Missing {raw_dir / 'ui_index.json'}. Run `pull` first.")
    idx_scenes: Dict[str, str] = _read_json(raw_dir / "idx_scenes.json") or {}
    idx_talks: Dict[str, str] = _read_json(raw_dir / "idx_talks.json") or {}

    _seed_config_and_guide(work_root, ui_index, lang)

    # Load all raw scene & talk JSONs into memory
    scenes_raw: Dict[str, Dict[str, Any]] = {}
    for sid in sorted(idx_scenes.keys()):
        d = _read_json(raw_dir / "scenes" / f"{sid}.json")
        if isinstance(d, dict):
            scenes_raw[sid] = d

    talks_raw: Dict[str, Dict[str, Any]] = {}
    for tid in sorted(idx_talks.keys()):
        d = _read_json(raw_dir / "talks" / f"{tid}.json")
        if isinstance(d, dict):
            talks_raw[tid] = d

    prev_index = _load_existing_work_index(work_dir)
    scene_info, adult_scene_ids, adult_episode_ids = _build_scene_classification(ui_index, scenes_raw)

    # Track written files so stale old work files from renamed folders can be cleaned cleanly
    written_files: Set[Path] = set()
    manifest_docs: List[Dict[str, Any]] = []
    group_stats: Dict[str, Dict[str, int]] = {}

    def _record_doc(
        rel_path: str,
        *,
        kind: str,
        doc_id: str,
        group: str,
        origin_group: str,
        is_hcg: bool,
        entries: List[Dict[str, Any]],
        hcg_reasons: Optional[List[str]] = None,
        extra_meta: Optional[Dict[str, Any]] = None,
    ) -> None:
        if not entries:
            return
        prev_map = prev_index.get((kind, doc_id), {})
        merged = [_merge_entry(e, prev_map) for e in entries]
        en_concat = "\n".join(f"{e['key']}={e['en']}" for e in merged).encode("utf-8")
        doc: Dict[str, Any] = {
            "schema": WORK_SCHEMA,
            "lang": lang,
            "kind": kind,
            "id": doc_id,
            "group": group,
            "originGroup": origin_group,
            "isHcg": is_hcg,
            "sourceHash": f"sha256:{_sha256_bytes(en_concat)[:24]}",
        }
        if is_hcg and hcg_reasons:
            doc["hcgReasons"] = hcg_reasons
        if extra_meta:
            doc.update(extra_meta)
        doc["entries"] = merged

        full_path = work_dir / rel_path
        _write_json_pretty(full_path, doc)
        written_files.add(full_path.resolve())

        top_grp = rel_path.split("/", 1)[0]
        gs = group_stats.setdefault(top_grp, {"files": 0, "entries": 0, "translated": 0, "reviewed": 0, "stale": 0})
        gs["files"] += 1
        gs["entries"] += len(merged)
        for e in merged:
            st = _effective_status(e)
            if st == "translated":
                gs["translated"] += 1
            elif st == "reviewed":
                gs["reviewed"] += 1
            elif st == "stale":
                gs["stale"] += 1

        manifest_docs.append(
            {
                "file": rel_path,
                "kind": kind,
                "id": doc_id,
                "group": group,
                "originGroup": origin_group,
                "isHcg": is_hcg,
                "entryCount": len(merged),
            }
        )

    # ---- A. CATALOG EXTRACTION (01_catalog/ + H-CG meta separated into 04_hcg_stories/05_hcg_catalog_meta.json) ----
    hcg_catalog_entries: List[Dict[str, Any]] = []

    # A1. Characters Profile
    char_entries: List[Dict[str, Any]] = []
    for h in ui_index.get("characterHubs") or []:
        bid = str(h.get("baseId") or "").strip()
        if not bid:
            continue
        cname = str(h.get("name") or bid)
        team = str(h.get("teamName") or "")
        for fld in ("bio", "hobby", "favorite", "birthPlace"):
            if _is_translatable_text(h.get(fld)):
                char_entries.append(
                    {
                        "key": f"characterHubs:{bid}:{fld}",
                        "type": fld,
                        "character": cname,
                        "team": team,
                        "en": str(h[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
        for v in h.get("variants") or []:
            vid = str(v.get("id") or v.get("assetId") or "").strip()
            if not vid:
                continue
            for fld in ("title", "subtitle", "variantTitle", "description", "quote"):
                if _is_translatable_text(v.get(fld)):
                    char_entries.append(
                        {
                            "key": f"characterHubs:{bid}:variants:{vid}:{fld}",
                            "type": f"card_{fld}",
                            "character": cname,
                            "en": str(v[fld]),
                            "id": "",
                            "status": "todo",
                        }
                    )
            for s_idx, sk in enumerate(v.get("skills") or []):
                if not isinstance(sk, dict):
                    continue
                for fld in ("name", "title", "description", "desc"):
                    if _is_translatable_text(sk.get(fld)):
                        char_entries.append(
                            {
                                "key": f"characterHubs:{bid}:variants:{vid}:skills:{s_idx}:{fld}",
                                "type": f"skill_{fld}",
                                "character": cname,
                                "en": str(sk[fld]),
                                "id": "",
                                "status": "todo",
                            }
                        )
    _record_doc(
        "01_catalog/01_characters_profile.json",
        kind="catalog",
        doc_id="01_characters_profile",
        group="01_catalog",
        origin_group="Character Profiles & Cards",
        is_hcg=False,
        entries=char_entries,
    )

    # A2. Memory Cards (separate adult H-CG memory cards if marked isAdult)
    mc_normal_entries: List[Dict[str, Any]] = []
    for mc in ui_index.get("memoryCards") or []:
        mid = str(mc.get("id") or "").strip()
        if not mid:
            continue
        is_mc_hcg = bool(mc.get("isAdult") or mc.get("hcgSpineKey") or mc.get("adultCgKey"))
        target_list = hcg_catalog_entries if is_mc_hcg else mc_normal_entries
        for fld in ("name", "title", "subtitle", "description", "quote"):
            if _is_translatable_text(mc.get(fld)):
                target_list.append(
                    {
                        "key": f"memoryCards:{mid}:{fld}",
                        "type": f"memory_{fld}",
                        "en": str(mc[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
        for s_idx, sk in enumerate(mc.get("skills") or []):
            if not isinstance(sk, dict):
                continue
            for fld in ("name", "title", "description", "desc"):
                if _is_translatable_text(sk.get(fld)):
                    target_list.append(
                        {
                            "key": f"memoryCards:{mid}:skills:{s_idx}:{fld}",
                            "type": f"memory_skill_{fld}",
                            "en": str(sk[fld]),
                            "id": "",
                            "status": "todo",
                        }
                    )
    _record_doc(
        "01_catalog/02_memory_cards.json",
        kind="catalog",
        doc_id="02_memory_cards",
        group="01_catalog",
        origin_group="Memory Cards (Non-HCG)",
        is_hcg=False,
        entries=mc_normal_entries,
    )

    # A3. Episodes & Chapters Catalog (separate adult episodes into hcg_catalog_entries)
    ep_entries: List[Dict[str, Any]] = []
    seen_ep_ids: Set[int] = set()
    ep_cat = ui_index.get("episodeCatalog") or {}

    for ch in ep_cat.get("chapters") or []:
        cid = str(ch.get("id") or "").strip()
        if not cid:
            continue
        for fld in ("title", "subtitle", "description"):
            if _is_translatable_text(ch.get(fld)):
                ep_entries.append(
                    {
                        "key": f"episodeCatalog:chapters:{cid}:{fld}",
                        "type": f"chapter_{fld}",
                        "en": str(ch[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
        for pt in ch.get("parts") or []:
            pid = str(pt.get("id") or "").strip()
            if pid:
                for fld in ("title", "description"):
                    if _is_translatable_text(pt.get(fld)):
                        ep_entries.append(
                            {
                                "key": f"episodeCatalog:chapters:{cid}:parts:{pid}:{fld}",
                                "type": f"part_{fld}",
                                "en": str(pt[fld]),
                                "id": "",
                                "status": "todo",
                            }
                        )
            for ep in pt.get("episodes") or []:
                eid = int(ep.get("episodeId") or 0)
                if not eid or eid in seen_ep_ids:
                    continue
                seen_ep_ids.add(eid)
                tgt = hcg_catalog_entries if (eid in adult_episode_ids or ep.get("isAdult")) else ep_entries
                for fld in ("title", "subtitle"):
                    if _is_translatable_text(ep.get(fld)):
                        tgt.append(
                            {
                                "key": f"episodeCatalog:episodes:{eid}:{fld}",
                                "type": f"episode_{fld}",
                                "en": str(ep[fld]),
                                "id": "",
                                "status": "todo",
                            }
                        )

    for ev in ep_cat.get("eventParts") or []:
        evid = str(ev.get("id") or "").strip()
        if evid:
            for fld in ("title", "description"):
                if _is_translatable_text(ev.get(fld)):
                    ep_entries.append(
                        {
                            "key": f"episodeCatalog:eventParts:{evid}:{fld}",
                            "type": f"event_{fld}",
                            "en": str(ev[fld]),
                            "id": "",
                            "status": "todo",
                        }
                    )
        for ep in ev.get("episodes") or []:
            eid = int(ep.get("episodeId") or 0)
            if not eid or eid in seen_ep_ids:
                continue
            seen_ep_ids.add(eid)
            tgt = hcg_catalog_entries if (eid in adult_episode_ids or ep.get("isAdult")) else ep_entries
            for fld in ("title", "subtitle"):
                if _is_translatable_text(ep.get(fld)):
                    tgt.append(
                        {
                            "key": f"episodeCatalog:episodes:{eid}:{fld}",
                            "type": f"episode_{fld}",
                            "en": str(ep[fld]),
                            "id": "",
                            "status": "todo",
                        }
                    )

    for list_key in ("characterEpisodes", "dateEpisodes", "memoryCardEpisodes", "otherEpisodes"):
        for ep in ep_cat.get(list_key) or []:
            eid = int(ep.get("episodeId") or 0)
            if not eid or eid in seen_ep_ids:
                continue
            seen_ep_ids.add(eid)
            sid = str(ep.get("sceneId") or "")
            is_ep_hcg = bool(eid in adult_episode_ids or ep.get("isAdult") or sid in adult_scene_ids)
            tgt = hcg_catalog_entries if is_ep_hcg else ep_entries
            for fld in ("title", "subtitle", "charVariant"):
                if _is_translatable_text(ep.get(fld)):
                    tgt.append(
                        {
                            "key": f"episodeCatalog:episodes:{eid}:{fld}",
                            "type": f"episode_{fld}",
                            "en": str(ep[fld]),
                            "id": "",
                            "status": "todo",
                        }
                    )
    _record_doc(
        "01_catalog/03_episodes_and_chapters.json",
        kind="catalog",
        doc_id="03_episodes_and_chapters",
        group="01_catalog",
        origin_group="Chapters, Events & Episodes",
        is_hcg=False,
        entries=ep_entries,
    )

    # A4. Guides, Lore, Districts, Teams, Mecha
    lore_entries: List[Dict[str, Any]] = []
    nc = ui_index.get("namedCategories") or {}
    for tm in nc.get("teams") or []:
        tname = str(tm.get("name") or "").strip()
        if tname and _is_translatable_text(tm.get("description")):
            lore_entries.append(
                {
                    "key": f"namedCategories:teams:{tname}:description",
                    "type": "squad_description",
                    "squad": tname,
                    "en": str(tm["description"]),
                    "id": "",
                    "status": "todo",
                }
            )
    for d in nc.get("districts") or []:
        did = str(d.get("id") or d.get("name") or "").strip()
        if did and _is_translatable_text(d.get("description")):
            lore_entries.append(
                {
                    "key": f"namedCategories:districts:{did}:description",
                    "type": "district_description",
                    "district": str(d.get("name") or did),
                    "en": str(d["description"]),
                    "id": "",
                    "status": "todo",
                }
            )
    for g in nc.get("guides") or []:
        gid = str(g.get("id") or "").strip()
        if not gid:
            continue
        for fld in ("title", "description"):
            if _is_translatable_text(g.get(fld)):
                lore_entries.append(
                    {
                        "key": f"namedCategories:guides:{gid}:{fld}",
                        "type": f"guide_{fld}",
                        "en": str(g[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    for ch in nc.get("chapters") or []:
        cid = str(ch.get("id") or "").strip()
        if not cid:
            continue
        for fld in ("title", "subtitle", "description"):
            if _is_translatable_text(ch.get(fld)):
                lore_entries.append(
                    {
                        "key": f"namedCategories:chapters:{cid}:{fld}",
                        "type": f"nc_chapter_{fld}",
                        "en": str(ch[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    for ev in nc.get("events") or []:
        evid = str(ev.get("id") or "").strip()
        if not evid:
            continue
        for fld in ("title", "subtitle", "description"):
            if _is_translatable_text(ev.get(fld)):
                lore_entries.append(
                    {
                        "key": f"namedCategories:events:{evid}:{fld}",
                        "type": f"nc_event_{fld}",
                        "en": str(ev[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    for m in nc.get("mecha") or []:
        mname = str(m.get("name") or "").strip()
        if not mname:
            continue
        for fld in ("category", "description"):
            if _is_translatable_text(m.get(fld)):
                lore_entries.append(
                    {
                        "key": f"namedCategories:mecha:{mname}:{fld}",
                        "type": f"mecha_{fld}",
                        "en": str(m[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    _record_doc(
        "01_catalog/04_guides_and_lore.json",
        kind="catalog",
        doc_id="04_guides_and_lore",
        group="01_catalog",
        origin_group="Guides, Districts, Squads & Mecha Lore",
        is_hcg=False,
        entries=lore_entries,
    )

    # A5. Smart Device Talk Calls (homeScenarios)
    call_entries: List[Dict[str, Any]] = []
    for hs in ui_index.get("homeScenarios") or []:
        hid = str(hs.get("id") or "").strip()
        if not hid:
            continue
        cname = str(hs.get("charName") or "")
        if _is_translatable_text(hs.get("title")):
            call_entries.append(
                {
                    "key": f"homeScenarios:{hid}:title",
                    "type": "call_title",
                    "character": cname,
                    "en": str(hs["title"]),
                    "id": "",
                    "status": "todo",
                }
            )
        for l_idx, ln in enumerate(hs.get("lines") or []):
            if not isinstance(ln, dict):
                continue
            txt = ln.get("text")
            if _is_translatable_text(txt):
                call_entries.append(
                    {
                        "key": f"homeScenarios:{hid}:lines:{l_idx}",
                        "type": "call_line",
                        "character": cname,
                        "en": str(txt),
                        "id": "",
                        "status": "todo",
                    }
                )
    _record_doc(
        "01_catalog/05_smart_device_calls.json",
        kind="catalog",
        doc_id="05_smart_device_calls",
        group="01_catalog",
        origin_group="Smart Device Talk Calls",
        is_hcg=False,
        entries=call_entries,
    )

    # A6. Lobby Speeches (separate adult SBSX/hcg_art units into hcg_catalog_entries)
    lobby_entries: List[Dict[str, Any]] = []
    for lu in ui_index.get("lobbyUnits") or []:
        ukey = str(lu.get("spineKey") or lu.get("id") or "").strip()
        if not ukey:
            continue
        is_lu_hcg = bool(lu.get("isAdult") or ukey.startswith(("SBSX/", "TCBX/")) or lu.get("kind") in ("sbsx", "hcg_art"))
        tgt = hcg_catalog_entries if is_lu_hcg else lobby_entries
        for fld in ("variantTitle", "categoryLabel"):
            if _is_translatable_text(lu.get(fld)):
                tgt.append(
                    {
                        "key": f"lobbyUnits:{ukey}:{fld}",
                        "type": f"lobby_{fld}",
                        "unit": str(lu.get("title") or ukey),
                        "en": str(lu[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
        for s_idx, sp in enumerate(lu.get("speeches") or []):
            if not isinstance(sp, dict):
                continue
            sp_id = str(sp.get("id") if sp.get("id") is not None else s_idx)
            for fld in ("label", "text"):
                if _is_translatable_text(sp.get(fld)):
                    tgt.append(
                        {
                            "key": f"lobbyUnits:{ukey}:speeches:{sp_id}:{fld}",
                            "type": f"lobby_speech_{fld}",
                            "unit": str(lu.get("title") or ukey),
                            "en": str(sp[fld]),
                            "id": "",
                            "status": "todo",
                        }
                    )
    _record_doc(
        "01_catalog/06_lobby_speeches.json",
        kind="catalog",
        doc_id="06_lobby_speeches",
        group="01_catalog",
        origin_group="Lobby Interactive Speeches",
        is_hcg=False,
        entries=lobby_entries,
    )

    # A7. Voice Subtitles
    vsub_entries: List[Dict[str, Any]] = []
    for akey, vobj in sorted((ui_index.get("voiceSubtitles") or {}).items()):
        if not isinstance(vobj, dict):
            continue
        for fld in ("title", "text"):
            if _is_translatable_text(vobj.get(fld)):
                vsub_entries.append(
                    {
                        "key": f"voiceSubtitles:{akey}:{fld}",
                        "type": f"voice_sub_{fld}",
                        "en": str(vobj[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    _record_doc(
        "01_catalog/07_voice_subtitles.json",
        kind="catalog",
        doc_id="07_voice_subtitles",
        group="01_catalog",
        origin_group="Voice Clip Subtitles",
        is_hcg=False,
        entries=vsub_entries,
    )

    # A8. Collectibles & Items
    col_entries: List[Dict[str, Any]] = []
    for col in ui_index.get("collectibles") or []:
        ckey = str(col.get("key") or "").strip()
        if not ckey:
            continue
        for fld in ("title", "subLabel", "description"):
            if _is_translatable_text(col.get(fld)):
                col_entries.append(
                    {
                        "key": f"collectibles:{ckey}:{fld}",
                        "type": f"collectible_{fld}",
                        "en": str(col[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    _record_doc(
        "01_catalog/08_collectibles_and_items.json",
        kind="catalog",
        doc_id="08_collectibles_and_items",
        group="01_catalog",
        origin_group="Collectibles & Items",
        is_hcg=False,
        entries=col_entries,
    )

    # A9. Gallery Captions & Summary Titles (BGM/OST strictly excluded; H-CG illustrations routed to 04_hcg_stories!)
    gal_entries: List[Dict[str, Any]] = []
    for il in ui_index.get("illustrations") or []:
        ikey = str(il.get("key") or "").strip()
        if not ikey:
            continue
        is_il_hcg = bool(il.get("isAdult") or ikey.startswith("TCBX/"))
        tgt = hcg_catalog_entries if is_il_hcg else gal_entries
        for fld in ("title", "subtitle", "subLabel"):
            if _is_translatable_text(il.get(fld)):
                tgt.append(
                    {
                        "key": f"illustrations:{ikey}:{fld}",
                        "type": f"illustration_{fld}",
                        "en": str(il[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    for sc in ui_index.get("scenes") or []:
        sid = str(sc.get("id") or "").strip()
        if not sid:
            continue
        tgt = hcg_catalog_entries if sid in adult_scene_ids else gal_entries
        for fld in ("title", "episodeTitle", "episodeSubtitle", "chapterTitle", "subChapterTitle"):
            if _is_translatable_text(sc.get(fld)):
                tgt.append(
                    {
                        "key": f"scenes:{sid}:{fld}",
                        "type": f"scene_summary_{fld}",
                        "en": str(sc[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    for tk in ui_index.get("talks") or []:
        tid = str(tk.get("id") or "").strip()
        if not tid:
            continue
        for fld in ("title", "preview"):
            if _is_translatable_text(tk.get(fld)):
                gal_entries.append(
                    {
                        "key": f"talks:{tid}:{fld}",
                        "type": f"talk_summary_{fld}",
                        "en": str(tk[fld]),
                        "id": "",
                        "status": "todo",
                    }
                )
    _record_doc(
        "01_catalog/09_gallery_and_summaries.json",
        kind="catalog",
        doc_id="09_gallery_and_summaries",
        group="01_catalog",
        origin_group="Gallery Captions & Scene/Talk Summaries (Excl. BGM & H-CG)",
        is_hcg=False,
        entries=gal_entries,
    )

    # Save isolated H-CG catalog metadata under 04_hcg_stories/
    _record_doc(
        "04_hcg_stories/05_hcg_catalog_meta.json",
        kind="catalog",
        doc_id="05_hcg_catalog_meta",
        group="04_hcg_stories",
        origin_group="H-CG Episodes, Memory Cards, Lobby & Gallery Captions",
        is_hcg=True,
        hcg_reasons=["isolated_hcg_catalog"],
        entries=hcg_catalog_entries,
    )

    # ---- B. STORY SCENES (02_stories/* for Non-HCG, 04_hcg_stories/* for H-CG) ----
    _AUTO_STUB_TITLE_RE = re.compile(r"^(?:Voice Scene|Scene)\s+\S+$|^(?:Voice Archive|Home Scenario)$", re.I)
    for sid in sorted(scenes_raw.keys()):
        detail = scenes_raw[sid]
        frames = [fr for fr in (detail.get("frames") or []) if isinstance(fr, dict)]
        info = scene_info.get(sid) or {
            "isHcg": False,
            "hcgReasons": [],
            "folder": "02_stories/08_modes_and_special",
            "originGroup": "Modes & Special",
        }
        entries: List[Dict[str, Any]] = []
        for mfld in ("episodeTitle", "episodeSubtitle", "sceneTitle"):
            val = str(detail.get(mfld) or "").strip()
            if not _is_translatable_text(val):
                continue
            if not frames and _AUTO_STUB_TITLE_RE.match(val):
                continue
            entries.append(
                {
                    "key": f"meta:{mfld}",
                    "type": mfld,
                    "en": val,
                    "id": "",
                    "status": "todo",
                }
            )

        for fr in frames:
            order = fr.get("order")
            if order is None:
                continue
            ord_s = str(order)
            spk = str(fr.get("speaker") or "").strip()
            team = str(fr.get("team") or "").strip()

            if _is_translatable_text(fr.get("text")):
                row: Dict[str, Any] = {
                    "key": f"f:{ord_s}:text",
                    "order": order,
                    "type": "dialogue" if spk else "narration",
                    "en": str(fr["text"]),
                    "id": "",
                    "status": "todo",
                }
                if spk:
                    row["speaker"] = spk
                if team:
                    row["team"] = team
                entries.append(row)

            if _is_translatable_text(fr.get("branchLabel")):
                entries.append(
                    {
                        "key": f"f:{ord_s}:branchLabel",
                        "order": order,
                        "type": "branch_label",
                        "en": str(fr["branchLabel"]),
                        "id": "",
                        "status": "todo",
                    }
                )

            for c_idx, ch in enumerate(fr.get("choices") or []):
                if not isinstance(ch, dict):
                    continue
                cid = str(ch.get("id") if ch.get("id") is not None else c_idx)
                lbl = ch.get("label")
                if _is_translatable_text(lbl):
                    entries.append(
                        {
                            "key": f"f:{ord_s}:choice:{cid}",
                            "order": order,
                            "choiceId": cid,
                            "type": "choice",
                            "en": str(lbl),
                            "id": "",
                            "status": "todo",
                        }
                    )

        title_hint = str(detail.get("sceneTitle") or detail.get("episodeTitle") or sid)
        fname = f"{sid}_{_slug(title_hint, 36)}.json"
        rel_path = f"{info['folder']}/{fname}"
        _record_doc(
            rel_path,
            kind="scene",
            doc_id=sid,
            group=info["folder"],
            origin_group=info["originGroup"],
            is_hcg=bool(info["isHcg"]),
            hcg_reasons=info.get("hcgReasons") or [],
            entries=entries,
            extra_meta={"sourceBlob": idx_scenes.get(sid, ""), "frameCount": len(frames)},
        )

    # ---- C. TWEETY TALKS (03_tweety_talks/) ----
    talks_summary_by_id = {str(t.get("id") or ""): t for t in (ui_index.get("talks") or [])}
    hubs_by_name = {str(h.get("name") or ""): h for h in (ui_index.get("characterHubs") or []) if h.get("name")}
    for tid in sorted(talks_raw.keys()):
        detail = talks_raw[tid]
        summ = talks_summary_by_id.get(tid) or {}
        raw_parts = detail.get("participants") or summ.get("participants") or []
        part_names = [
            (str(p.get("name") or "") if isinstance(p, dict) else str(p or "")).strip()
            for p in raw_parts
        ]
        non_cmd = [nm for nm in part_names if nm and nm != "Commander"]
        t_cat = str(summ.get("category") or "").strip().lower()
        if t_cat == "main" or tid.startswith("10"):
            t_folder = "03_tweety_talks/01_main_story_tweety"
            t_origin = "Tweety Main Story"
        else:
            lead = non_cmd[0] if non_cmd else "Other"
            lead_team = str((hubs_by_name.get(lead) or {}).get("teamName") or "Other_Squad")
            t_folder = f"03_tweety_talks/02_character_tweety/{_slug(lead_team, 28)}"
            t_origin = f"Tweety Character / {lead_team} / {lead}"

        entries = []
        if _is_translatable_text(detail.get("title")):
            entries.append(
                {
                    "key": "meta:title",
                    "type": "talk_title",
                    "en": str(detail["title"]),
                    "id": "",
                    "status": "todo",
                }
            )
        for m_idx, msg in enumerate(detail.get("messages") or []):
            if not isinstance(msg, dict):
                continue
            mid = str(msg.get("id") if msg.get("id") is not None else m_idx)
            sname = str(msg.get("senderName") or "").strip()
            if _is_translatable_text(msg.get("text")):
                row = {
                    "key": f"m:{mid}:text",
                    "messageId": mid,
                    "type": "talk_message",
                    "sender": sname,
                    "en": str(msg["text"]),
                    "id": "",
                    "status": "todo",
                }
                entries.append(row)
            for c_idx, ch in enumerate(msg.get("choices") or []):
                if not isinstance(ch, dict):
                    continue
                cid = str(ch.get("id") if ch.get("id") is not None else c_idx)
                ctxt = ch.get("text")
                if _is_translatable_text(ctxt):
                    entries.append(
                        {
                            "key": f"m:{mid}:choice:{cid}",
                            "messageId": mid,
                            "choiceId": cid,
                            "type": "talk_choice",
                            "en": str(ctxt),
                            "id": "",
                            "status": "todo",
                        }
                    )

        title_hint = str(detail.get("title") or tid)
        fname = f"talk_{tid}_{_slug(title_hint, 32)}.json"
        _record_doc(
            f"{t_folder}/{fname}",
            kind="talk",
            doc_id=tid,
            group=t_folder,
            origin_group=t_origin,
            is_hcg=False,
            entries=entries,
            extra_meta={"sourceBlob": idx_talks.get(tid, "")},
        )

    # Clean up obsolete JSON files inside 02_work that were relocated or removed
    if work_dir.is_dir():
        for old_p in list(work_dir.rglob("*.json")):
            if old_p.name.startswith("_"):
                continue
            if old_p.resolve() not in written_files:
                old_p.unlink(missing_ok=True)
        # Prune empty subdirs
        for d in sorted((p for p in work_dir.rglob("*") if p.is_dir()), reverse=True):
            try:
                d.rmdir()
            except OSError:
                pass

    # Safety assertions: 0 overlap between non-HCG and H-CG scenes, 0 duplicate scene IDs
    non_hcg_scene_ids = [d["id"] for d in manifest_docs if d["kind"] == "scene" and not d["isHcg"]]
    hcg_scene_ids_emitted = [d["id"] for d in manifest_docs if d["kind"] == "scene" and d["isHcg"]]
    overlap = set(non_hcg_scene_ids) & set(hcg_scene_ids_emitted)
    if overlap:
        raise AssertionError(f"H-CG overlap detected: {sorted(overlap)[:10]}")
    if len(non_hcg_scene_ids) != len(set(non_hcg_scene_ids)) or len(hcg_scene_ids_emitted) != len(set(hcg_scene_ids_emitted)):
        raise AssertionError("Duplicate scene IDs detected during extraction!")

    manifest = {
        "schema": WORK_SCHEMA,
        "lang": lang,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sourceRelease": (_read_json(raw_dir / "release_meta.json") or {}).get("version", ""),
        "totals": {
            "documents": len(manifest_docs),
            "entries": sum(d["entryCount"] for d in manifest_docs),
            "nonHcgScenes": len(non_hcg_scene_ids),
            "hcgScenes": len(hcg_scene_ids_emitted),
            "talks": sum(1 for d in manifest_docs if d["kind"] == "talk"),
            "catalogFiles": sum(1 for d in manifest_docs if d["kind"] == "catalog"),
        },
        "groupStats": group_stats,
        "hcgOverlapCount": 0,
        "documents": manifest_docs,
    }
    _write_json_pretty(work_dir / "_manifest.json", manifest)

    # Write human-readable extraction summary report
    sub_counts: Dict[str, Dict[str, int]] = {}
    for d in manifest_docs:
        parts = d["group"].split("/")
        key = "/".join(parts[:2]) if len(parts) >= 2 else parts[0]
        sc = sub_counts.setdefault(key, {"files": 0, "entries": 0})
        sc["files"] += 1
        sc["entries"] += d["entryCount"]

    lines = [
        f"# Ringkasan Ekstraksi Terjemahan (`{lang}`)",
        "",
        f"- **Rilis R2 sumber:** `{manifest['sourceRelease']}`",
        f"- **Total file kerja JSON:** `{manifest['totals']['documents']:,}` file",
        f"- **Total entri teks:** `{manifest['totals']['entries']:,}` baris",
        f"- **Scene Non-HCG (`02_stories/`):** `{manifest['totals']['nonHcgScenes']:,}` scene",
        f"- **Scene H-CG Terisolasi (`04_hcg_stories/`):** `{manifest['totals']['hcgScenes']:,}` scene (`overlap = 0`)",
        f"- **Tweety Talks (`03_tweety_talks/`):** `{manifest['totals']['talks']:,}` thread",
        f"- **BGM / OST Titles:** `0` *(sengaja dipertahankan asli)*",
        "",
        "## Rincian Per Kelompok",
        "",
        "| Kelompok | Jumlah File | Jumlah Baris Teks |",
        "| --- | ---: | ---: |",
    ]
    for grp_k in sorted(sub_counts.keys()):
        lines.append(f"| `{grp_k}` | {sub_counts[grp_k]['files']:,} | {sub_counts[grp_k]['entries']:,} |")
    (reports_dir / "extraction_summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    return manifest


# ==================== 4. VALIDATE & STATS ====================


def _extract_placeholders(text: str) -> List[str]:
    return sorted(_PLACEHOLDER_RE.findall(str(text or "")))


def validate_work_files(work_root: Path) -> Dict[str, Any]:
    """Validate all JSON files in 02_work/ against hard technical & linguistic constraints."""
    work_dir = work_root / "02_work"
    reports_dir = work_root / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    rules = _read_json(work_root / "config" / "style_rules.json") or DEFAULT_STYLE_RULES

    forb_re = re.compile(
        r"\b(" + "|".join(re.escape(w) for w in (rules.get("forbiddenPronouns") or [])) + r")\b",
        re.I,
    ) if rules.get("forbiddenPronouns") else None
    warn_pron_re = re.compile(
        r"\b(" + "|".join(re.escape(w) for w in (rules.get("warnPronouns") or [])) + r")\b",
        re.I,
    ) if rules.get("warnPronouns") else None
    warn_terms: Dict[str, str] = {k.lower(): v for k, v in (rules.get("warnTerms") or {}).items()}
    max_ratio = float(rules.get("maxLengthRatio") or 1.45)
    min_len_ratio = int(rules.get("minLengthForRatioCheck") or 24)

    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    seen_doc_ids: Dict[Tuple[str, str], str] = {}
    stats = {"files": 0, "total": 0, "todo": 0, "translated": 0, "reviewed": 0, "stale": 0, "skip": 0}

    for p in sorted(work_dir.rglob("*.json")):
        if p.name.startswith("_"):
            continue
        rel = p.relative_to(work_dir).as_posix()
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
        except Exception as exc:
            errors.append({"file": rel, "key": "*", "code": "INVALID_JSON", "msg": str(exc)})
            continue

        if not isinstance(doc, dict) or doc.get("schema") != WORK_SCHEMA:
            errors.append({"file": rel, "key": "*", "code": "BAD_SCHEMA", "msg": "Missing or invalid schema"})
            continue

        kind = str(doc.get("kind") or "")
        doc_id = str(doc.get("id") or "")
        dk = (kind, doc_id)
        if not kind or not doc_id:
            errors.append({"file": rel, "key": "*", "code": "MISSING_ID", "msg": "Document missing kind or id"})
        elif dk in seen_doc_ids:
            errors.append(
                {
                    "file": rel,
                    "key": "*",
                    "code": "DUPLICATE_DOC_ID",
                    "msg": f"Duplicate {kind}:{doc_id} (also in {seen_doc_ids[dk]})",
                }
            )
        else:
            seen_doc_ids[dk] = rel

        stats["files"] += 1
        seen_keys: Set[str] = set()
        for ent in doc.get("entries") or []:
            k = str(ent.get("key") or "")
            if not k:
                errors.append({"file": rel, "key": "?", "code": "MISSING_KEY", "msg": "Entry missing key"})
                continue
            if k in seen_keys:
                errors.append({"file": rel, "key": k, "code": "DUPLICATE_KEY", "msg": "Duplicate entry key"})
                continue
            seen_keys.add(k)

            st = _effective_status(ent)
            stats["total"] += 1
            stats[st] = stats.get(st, 0) + 1

            tr = str(ent.get("id") or "").strip()
            en = str(ent.get("en") or "").strip()
            if not tr:
                continue

            # Hard check 1: placeholders must match 100%
            if _extract_placeholders(en) != _extract_placeholders(tr):
                errors.append(
                    {
                        "file": rel,
                        "key": k,
                        "code": "PLACEHOLDER_MISMATCH",
                        "msg": f"EN={_extract_placeholders(en)} vs ID={_extract_placeholders(tr)}",
                    }
                )

            # Hard check 2: forbidden slang pronouns (gue/gw/lu/elo/etc.)
            # Skip verbatim tokens already present in EN (e.g. name stutter "Lu… Lucie!").
            if forb_re:
                for m in forb_re.finditer(tr):
                    tok = m.group(0)
                    if re.search(rf"\b{re.escape(tok)}\b", en):
                        continue
                    errors.append(
                        {
                            "file": rel,
                            "key": k,
                            "code": "FORBIDDEN_PRONOUN",
                            "msg": f"Kata ganti non-baku terlarang '{tok}' ditemukan",
                        }
                    )
                    break

            # Soft warning 1: saya / Anda context check
            if warn_pron_re:
                m = warn_pron_re.search(tr)
                if m:
                    warnings.append(
                        {
                            "file": rel,
                            "key": k,
                            "code": "FORMAL_PRONOUN_CHECK",
                            "msg": f"Mengandung '{m.group(0)}' — pastikan sesuai konteks formal (dasar: Aku/Kamu)",
                        }
                    )

            # Soft warning 2: Commander left untranslated (ignoring @Commander handle)
            tr_no_handle = re.sub(r"@[A-Za-z0-9_]+", "", tr)
            for term_en, term_id in warn_terms.items():
                if re.search(rf"\b{re.escape(term_en)}\b", tr_no_handle, re.I):
                    warnings.append(
                        {
                            "file": rel,
                            "key": k,
                            "code": "GLOSSARY_TERM",
                            "msg": f"Istilah '{term_en}' belum diubah ke '{term_id}'",
                        }
                    )

            # Soft warning 3: excessive length ratio on ADV dialogues
            if len(en) >= min_len_ratio and len(tr) > len(en) * max_ratio:
                warnings.append(
                    {
                        "file": rel,
                        "key": k,
                        "code": "LENGTH_RATIO",
                        "msg": f"Panjang ID ({len(tr)}) > {max_ratio:.2f}x EN ({len(en)})",
                    }
                )

    report = {
        "ok": len(errors) == 0,
        "stats": stats,
        "errorCount": len(errors),
        "warningCount": len(warnings),
        "errors": errors,
        "warnings": warnings,
    }

    md = [
        "# Laporan Validasi Terjemahan",
        "",
        f"- **Status:** {'PASS (0 error)' if report['ok'] else f'FAIL ({len(errors)} error)'}",
        f"- **Total file:** `{stats['files']:,}` | **Total baris:** `{stats['total']:,}`",
        f"- **Diterjemahkan:** `{stats['translated']:,}` | **Direview:** `{stats['reviewed']:,}` | **Todo:** `{stats['todo']:,}` | **Stale:** `{stats['stale']:,}`",
        f"- **Hard Errors:** `{len(errors)}` | **Soft Warnings:** `{len(warnings)}`",
        "",
    ]
    if errors:
        md.append("## Hard Errors (Wajib Diperbaiki Sebelum Pack)")
        for e in errors[:200]:
            md.append(f"- `{e['file']}` [`{e['key']}`] **{e['code']}**: {e['msg']}")
        md.append("")
    if warnings:
        md.append("## Soft Warnings (Untuk Review Konteks)")
        for w in warnings[:200]:
            md.append(f"- `{w['file']}` [`{w['key']}`] **{w['code']}**: {w['msg']}")
    (reports_dir / "validation_report.md").write_text("\n".join(md) + "\n", encoding="utf-8")

    return report


def compute_stats(work_root: Path) -> Dict[str, Any]:
    """Compute per-group translation progress and strict file-level completeness across 02_work/."""
    work_dir = work_root / "02_work"
    by_group: Dict[str, Dict[str, int]] = {}
    totals = {
        "files": 0,
        "completeFiles": 0,
        "incompleteFiles": 0,
        "total": 0,
        "done": 0,
        "reviewed": 0,
        "todo": 0,
        "stale": 0,
    }

    for p in sorted(work_dir.rglob("*.json")):
        if p.name.startswith("_"):
            continue
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(doc, dict) or doc.get("schema") != WORK_SCHEMA:
            continue
        rel_parts = p.relative_to(work_dir).as_posix().split("/")
        grp_key = "/".join(rel_parts[:2]) if len(rel_parts) >= 2 else rel_parts[0]
        g = by_group.setdefault(
            grp_key,
            {
                "files": 0,
                "completeFiles": 0,
                "incompleteFiles": 0,
                "total": 0,
                "done": 0,
                "reviewed": 0,
                "todo": 0,
                "stale": 0,
            },
        )
        g["files"] += 1
        totals["files"] += 1
        is_complete, _, _ = _check_document_complete(doc)
        if is_complete:
            g["completeFiles"] += 1
            totals["completeFiles"] += 1
        else:
            g["incompleteFiles"] += 1
            totals["incompleteFiles"] += 1
        for ent in doc.get("entries") or []:
            st = _effective_status(ent)
            if st == "skip":
                continue
            g["total"] += 1
            totals["total"] += 1
            if st == "reviewed":
                g["reviewed"] += 1
                g["done"] += 1
                totals["reviewed"] += 1
                totals["done"] += 1
            elif st == "translated":
                g["done"] += 1
                totals["done"] += 1
            elif st == "stale":
                g["stale"] += 1
                totals["stale"] += 1
            else:
                g["todo"] += 1
                totals["todo"] += 1

    return {"totals": totals, "byGroup": by_group}


# ==================== 5. PACK (WORK JSON -> DATABASE-READY OVERLAY) ====================


def _set_nested(root: Dict[str, Any], parts: List[str], value: str) -> None:
    cur = root
    for p in parts[:-1]:
        nxt = cur.get(p)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[p] = nxt
        cur = nxt
    cur[parts[-1]] = value


def pack_to_dist(
    work_root: Path,
    *,
    lang: str = "id",
    skip_validation: bool = False,
    only_complete: bool = True,
) -> Dict[str, Any]:
    """
    Compile translated entries in 02_work/ into compact, content-addressed, database-ready
    overlay files in 03_dist/. Strictly validates zero duplicate IDs and verifies every
    scene/talk ID exists in 01_raw_r2/ so isolated H-CG scenes always map 100% accurately.

    When `only_complete=True` (default), ONLY JSON documents whose EVERY line is strictly
    translated (status in {'translated', 'reviewed'} with non-empty `id`) are packed.
    Any unfinished/partial JSON document is skipped completely.
    """
    if not skip_validation:
        val = validate_work_files(work_root)
        if not val["ok"]:
            raise RuntimeError(
                f"Validation failed with {val['errorCount']} hard error(s). See reports/validation_report.md."
            )

    raw_dir = work_root / "01_raw_r2"
    work_dir = work_root / "02_work"
    dist_dir = work_root / "03_dist"
    reports_dir = work_root / "reports"
    pub_blobs_dir = dist_dir / "public" / "blobs"
    priv_dir = dist_dir / "private"
    priv_idx_dir = priv_dir / "idx"
    priv_state_dir = priv_dir / "state"

    # Clean previous dist build cleanly
    if dist_dir.is_dir():
        for p in sorted(dist_dir.rglob("*"), reverse=True):
            if p.is_file():
                p.unlink(missing_ok=True)
            else:
                try:
                    p.rmdir()
                except OSError:
                    pass
    pub_blobs_dir.mkdir(parents=True, exist_ok=True)
    priv_idx_dir.mkdir(parents=True, exist_ok=True)
    priv_state_dir.mkdir(parents=True, exist_ok=True)
    reports_dir.mkdir(parents=True, exist_ok=True)

    raw_meta = _read_json(raw_dir / "release_meta.json") or {}
    raw_idx_scenes: Dict[str, str] = _read_json(raw_dir / "idx_scenes.json") or {}
    raw_idx_talks: Dict[str, str] = _read_json(raw_dir / "idx_talks.json") or {}

    catalog_domains: Dict[str, Any] = {}
    idx_scenes: Dict[str, str] = {}
    idx_talks: Dict[str, str] = {}
    source_hashes: Dict[str, str] = {}
    seen_scenes: Set[str] = set()
    seen_talks: Set[str] = set()

    packed_catalog_files = 0
    packed_catalog_entries = 0
    packed_scene_entries = 0
    packed_talk_entries = 0
    hcg_scenes_packed = 0
    complete_files_packed = 0
    skipped_incomplete: List[Dict[str, Any]] = []
    skipped_by_kind = {"catalog": 0, "scene": 0, "talk": 0}

    entry_check = _is_entry_strictly_translated if only_complete else _has_translation

    for p in sorted(work_dir.rglob("*.json")):
        if p.name.startswith("_"):
            continue
        doc = json.loads(p.read_text(encoding="utf-8"))
        if not isinstance(doc, dict) or doc.get("schema") != WORK_SCHEMA:
            continue
        rel = p.relative_to(work_dir).as_posix()
        kind = str(doc.get("kind") or "")
        doc_id = str(doc.get("id") or "")
        entries = doc.get("entries") or []

        # Always enforce unique/canonical ID checks even before completeness filtering
        if kind == "scene":
            if doc_id in seen_scenes:
                raise RuntimeError(f"Duplicate sceneId during pack: {doc_id}")
            if raw_idx_scenes and doc_id not in raw_idx_scenes:
                raise RuntimeError(f"Scene {doc_id} not found in 01_raw_r2/idx_scenes.json — aborting pack!")
            seen_scenes.add(doc_id)
        elif kind == "talk":
            if doc_id in seen_talks:
                raise RuntimeError(f"Duplicate talkId during pack: {doc_id}")
            if raw_idx_talks and doc_id not in raw_idx_talks:
                raise RuntimeError(f"Talk {doc_id} not found in 01_raw_r2/idx_talks.json — aborting pack!")
            seen_talks.add(doc_id)

        is_complete, done_cnt, total_cnt = _check_document_complete(doc)
        if only_complete and not is_complete:
            skipped_incomplete.append(
                {
                    "file": rel,
                    "kind": kind,
                    "id": doc_id,
                    "translated": done_cnt,
                    "total": total_cnt,
                }
            )
            if kind in skipped_by_kind:
                skipped_by_kind[kind] += 1
            continue

        if kind == "catalog":
            doc_tr_count = 0
            for ent in entries:
                if not entry_check(ent):
                    continue
                k = str(ent["key"])
                tr = str(ent["id"]).strip()
                parts = k.split(":")
                # Special handling: audioKey / illustrationKey / spineKey can contain "/" (safe with ":" split)
                _set_nested(catalog_domains, parts, tr)
                packed_catalog_entries += 1
                doc_tr_count += 1
            if doc_tr_count > 0:
                packed_catalog_files += 1
                complete_files_packed += 1

        elif kind == "scene":
            overlay: Dict[str, Any] = {"v": OVERLAY_VERSION, "id": doc_id}
            frames_ov: Dict[str, Dict[str, Any]] = {}
            doc_tr_count = 0

            for ent in entries:
                if not entry_check(ent):
                    continue
                k = str(ent["key"])
                tr = str(ent["id"]).strip()
                if k.startswith("meta:"):
                    overlay[k[5:]] = tr
                    doc_tr_count += 1
                elif k.startswith("f:"):
                    segs = k.split(":")
                    ord_s = segs[1]
                    fld = segs[2]
                    frec = frames_ov.setdefault(ord_s, {})
                    if fld == "choice" and len(segs) >= 4:
                        frec.setdefault("choices", {})[segs[3]] = tr
                    else:
                        frec[fld] = tr
                    doc_tr_count += 1

            if doc_tr_count > 0:
                if frames_ov:
                    overlay["frames"] = frames_ov
                raw_bytes = _json_compact(overlay)
                bname = f"{_md5_bytes(raw_bytes)}.json"
                (pub_blobs_dir / bname).write_bytes(raw_bytes)
                idx_scenes[doc_id] = bname
                source_hashes[f"scene:{doc_id}"] = str(doc.get("sourceHash") or "")
                packed_scene_entries += doc_tr_count
                complete_files_packed += 1
                if doc.get("isHcg"):
                    hcg_scenes_packed += 1

        elif kind == "talk":
            overlay = {"v": OVERLAY_VERSION, "id": doc_id}
            msgs_ov: Dict[str, Dict[str, Any]] = {}
            doc_tr_count = 0

            for ent in entries:
                if not entry_check(ent):
                    continue
                k = str(ent["key"])
                tr = str(ent["id"]).strip()
                if k == "meta:title":
                    overlay["title"] = tr
                    doc_tr_count += 1
                elif k.startswith("m:"):
                    segs = k.split(":")
                    mid = segs[1]
                    fld = segs[2]
                    mrec = msgs_ov.setdefault(mid, {})
                    if fld == "choice" and len(segs) >= 4:
                        mrec.setdefault("choices", {})[segs[3]] = tr
                    else:
                        mrec[fld] = tr
                    doc_tr_count += 1

            if doc_tr_count > 0:
                if msgs_ov:
                    overlay["messages"] = msgs_ov
                raw_bytes = _json_compact(overlay)
                bname = f"{_md5_bytes(raw_bytes)}.json"
                (pub_blobs_dir / bname).write_bytes(raw_bytes)
                idx_talks[doc_id] = bname
                source_hashes[f"talk:{doc_id}"] = str(doc.get("sourceHash") or "")
                packed_talk_entries += doc_tr_count
                complete_files_packed += 1

    now_iso = datetime.now(timezone.utc).isoformat()
    speaker_map = _read_json(work_root / "config" / "speaker_map.json") or DEFAULT_SPEAKER_MAP
    source_release = str(raw_meta.get("version") or "")

    # Pure deterministic hashes (EXCLUDING volatile `updatedAt` timestamp!)
    index_overlay_core = {
        "v": OVERLAY_VERSION,
        "lang": lang,
        "sourceRelease": source_release,
        "speakerMap": speaker_map,
        "domains": catalog_domains,
    }
    index_overlay_sha256 = _sha256_bytes(_json_compact(index_overlay_core))
    idx_scenes_bytes = _json_compact(idx_scenes)
    idx_talks_bytes = _json_compact(idx_talks)
    idx_scenes_sha256 = _sha256_bytes(idx_scenes_bytes)
    idx_talks_sha256 = _sha256_bytes(idx_talks_bytes)
    content_sha256 = _sha256_bytes(
        _json_compact(
            {
                "indexOverlaySha256": index_overlay_sha256,
                "idxScenesSha256": idx_scenes_sha256,
                "idxTalksSha256": idx_talks_sha256,
            }
        )
    )

    index_overlay = {
        **index_overlay_core,
        "updatedAt": now_iso,
    }
    index_bytes = _json_compact(index_overlay)
    index_gz = gzip.compress(index_bytes, compresslevel=6)
    (priv_dir / "index_overlay.json.gz").write_bytes(index_gz)
    (priv_idx_dir / "scenes.json").write_bytes(idx_scenes_bytes)
    (priv_idx_dir / "talks.json").write_bytes(idx_talks_bytes)

    tver = f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}_{lang}_{content_sha256[:8]}"

    state_hashes: Dict[str, str] = {}
    _write_json_pretty(priv_state_dir / "source_hashes.json", source_hashes)
    state_hashes["source_hashes.json"] = _sha256_bytes(_json_compact(source_hashes))
    gloss = _read_json(work_root / "config" / "glossary.json")
    if gloss is not None:
        _write_json_pretty(priv_state_dir / "glossary.json", gloss)
        state_hashes["glossary.json"] = _sha256_bytes(_json_compact(gloss))

    latest_manifest = {
        "v": OVERLAY_VERSION,
        "lang": lang,
        "translationVersion": tver,
        "contentSha256": content_sha256,
        "indexOverlaySha256": index_overlay_sha256,
        "idxScenesSha256": idx_scenes_sha256,
        "idxTalksSha256": idx_talks_sha256,
        "stateHashes": state_hashes,
        "sourceRelease": source_release,
        "updatedAt": now_iso,
        "onlyComplete": only_complete,
        "coverage": {
            "completeFilesPacked": complete_files_packed,
            "catalogFilesPacked": packed_catalog_files,
            "skippedIncompleteFiles": len(skipped_incomplete),
            "skippedIncompleteCatalogFiles": skipped_by_kind["catalog"],
            "skippedIncompleteScenes": skipped_by_kind["scene"],
            "skippedIncompleteTalks": skipped_by_kind["talk"],
            "catalogEntries": packed_catalog_entries,
            "scenesPacked": len(idx_scenes),
            "hcgScenesPacked": hcg_scenes_packed,
            "sceneEntries": packed_scene_entries,
            "talksPacked": len(idx_talks),
            "talkEntries": packed_talk_entries,
            "totalBlobs": len(list(pub_blobs_dir.glob("*.json"))),
            "indexOverlayGzBytes": len(index_gz),
        },
    }
    _write_json_pretty(priv_dir / "latest.json", latest_manifest)
    _write_json_pretty(
        reports_dir / "pack_skipped_incomplete.json",
        {
            "onlyComplete": only_complete,
            "count": len(skipped_incomplete),
            "byKind": skipped_by_kind,
            "files": skipped_incomplete,
        },
    )

    return latest_manifest


# ==================== 6. PUSH (ATOMIC DELTA UPLOAD TO R2 locales/<lang>/) ====================


def push_dist_to_r2(
    s3: Any,
    work_root: Path,
    *,
    lang: str = "id",
    dry_run: bool = False,
    force: bool = False,
    max_workers: int = 16,
) -> Dict[str, Any]:
    """
    Atomically upload 03_dist/ into isolated R2 namespace locales/<lang>/ using strict
    hash-based delta checks:
      - Public blobs (<md5>.json): skipped if MD5 already exists in R2; uploaded if new/changed.
      - Private release (index_overlay.json.gz, idx/{scenes,talks}.json): skipped if
        `contentSha256` matches R2's active `latest.json` (unless `force=True`).
      - Private state snapshots (source_hashes.json, glossary.json): skipped per-file if
        SHA-256 matches R2's active `latest.json.stateHashes`.
      - Atomic flip: ggx-private/locales/<lang>/latest.json written LAST only when
        release or state actually changed.
    """
    dist_dir = work_root / "03_dist"
    priv_dir = dist_dir / "private"
    pub_blobs_dir = dist_dir / "public" / "blobs"
    latest = _read_json(priv_dir / "latest.json")
    if not isinstance(latest, dict) or not latest.get("translationVersion"):
        raise FileNotFoundError(f"Missing {priv_dir / 'latest.json'}. Run `pack` first.")

    tver = str(latest["translationVersion"])
    local_sha = str(latest.get("contentSha256") or "")
    local_state_hashes: Dict[str, str] = dict(latest.get("stateHashes") or {})
    pub_prefix = f"locales/{lang}/blobs/"
    priv_prefix = f"locales/{lang}/"

    # Compare against active remote latest.json (SHA-256)
    remote_latest = s3.get_json(s3.private_bucket, f"{priv_prefix}latest.json")
    remote_sha = str((remote_latest or {}).get("contentSha256") or "")
    remote_state_hashes: Dict[str, str] = dict((remote_latest or {}).get("stateHashes") or {})

    # 1. Public MD5 blob delta
    local_blobs = sorted(pub_blobs_dir.glob("*.json"))
    existing_pub = s3.list_keys(s3.public_bucket, prefix=pub_prefix)
    to_upload_blobs: List[Tuple[str, bytes]] = []
    for bp in local_blobs:
        key = f"{pub_prefix}{bp.name}"
        if force or key not in existing_pub:
            to_upload_blobs.append((key, bp.read_bytes()))

    # 2. Private release SHA-256 delta
    release_changed = bool(force or not remote_latest or not local_sha or remote_sha != local_sha)

    # 3. Private state SHA-256 delta
    state_candidates = [
        (st_name, priv_dir / "state" / st_name)
        for st_name in ("source_hashes.json", "glossary.json")
        if (priv_dir / "state" / st_name).is_file()
    ]
    state_to_upload: List[Tuple[str, Path]] = []
    for st_name, st_path in state_candidates:
        local_st_sha = local_state_hashes.get(st_name, "")
        remote_st_sha = remote_state_hashes.get(st_name, "")
        if force or not remote_latest or not local_st_sha or remote_st_sha != local_st_sha:
            state_to_upload.append((st_name, st_path))

    unchanged = (not to_upload_blobs) and (not release_changed) and (not state_to_upload)

    summary = {
        "lang": lang,
        "translationVersion": tver if release_changed else str((remote_latest or {}).get("translationVersion") or tver),
        "contentSha256": local_sha,
        "remoteContentSha256": remote_sha,
        "dryRun": dry_run,
        "force": force,
        "unchanged": unchanged,
        "releaseChanged": release_changed,
        "totalLocalBlobs": len(local_blobs),
        "newBlobsToUpload": len(to_upload_blobs),
        "skippedExistingBlobs": len(local_blobs) - len(to_upload_blobs),
        "stateFilesToUpload": [name for name, _ in state_to_upload],
        "skippedStateFiles": [name for name, _ in state_candidates if all(name != u for u, _ in state_to_upload)],
        "coverage": latest.get("coverage") or {},
    }
    if dry_run or unchanged:
        return summary

    # 1. Upload new/changed immutable public blobs (MD5 priority)
    def _put_pub(item: Tuple[str, bytes]) -> None:
        key, data = item
        s3.put_bytes(
            s3.public_bucket,
            key,
            data,
            content_type="application/json; charset=utf-8",
            cache_control="public, max-age=31536000, immutable",
        )

    if to_upload_blobs:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, max_workers)) as pool:
            list(pool.map(_put_pub, to_upload_blobs))

    # 2. Upload private release manifests ONLY if contentSha256 changed
    if release_changed:
        rel_prefix = f"{priv_prefix}releases/{tver}/"
        s3.put_bytes(
            s3.private_bucket,
            f"{rel_prefix}index_overlay.json.gz",
            (priv_dir / "index_overlay.json.gz").read_bytes(),
            content_type="application/gzip",
            cache_control="public, max-age=31536000, immutable",
        )
        for fname in ("scenes.json", "talks.json"):
            s3.put_bytes(
                s3.private_bucket,
                f"{rel_prefix}idx/{fname}",
                (priv_dir / "idx" / fname).read_bytes(),
                content_type="application/json; charset=utf-8",
                cache_control="public, max-age=31536000, immutable",
            )

    # 3. Upload changed private state snapshots only
    for st_name, st_path in state_to_upload:
        s3.put_bytes(
            s3.private_bucket,
            f"{priv_prefix}state/{st_name}",
            st_path.read_bytes(),
            content_type="application/json; charset=utf-8",
            cache_control="no-cache, max-age=0, must-revalidate",
        )

    # 4. Atomic flip latest.json LAST (only if release or state changed)
    if release_changed:
        s3.put_json(
            s3.private_bucket,
            f"{priv_prefix}latest.json",
            latest,
            cache_control="no-cache, max-age=0, must-revalidate",
        )
    elif state_to_upload and isinstance(remote_latest, dict):
        merged_latest = dict(remote_latest)
        merged_latest["stateHashes"] = local_state_hashes
        s3.put_json(
            s3.private_bucket,
            f"{priv_prefix}latest.json",
            merged_latest,
            cache_control="no-cache, max-age=0, must-revalidate",
        )

    return summary
