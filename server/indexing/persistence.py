"""Persistent metadata serialization, offline snapshot loading, and asset path resolvers."""

from __future__ import annotations

import gzip
import io
import json
import logging
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from indexing.constants import IndexSnapshot, _empty_asset_registry
from media_utils import media_type_for_path, write_bytes_if_changed

logger = logging.getLogger(__name__)


def build_empty_payload(schema_version: int, data_dir: Path) -> Dict[str, Any]:
    return {
        "schemaVersion": schema_version,
        "needsImport": True,
        "hasImportedData": False,
        "dataDir": str(data_dir),
        "stats": {
            "totalResolvedKeys": 0,
            "spineCount": 0,
            "sceneCount": 0,
            "fullScriptSceneCount": 0,
            "audioSceneCount": 0,
            "homeScenarioCount": 0,
            "characterHubCount": 0,
            "illustrationCount": 0,
            "collectiblesCount": 0,
            "lobbyUnitCount": 0,
            "bgmCount": 0,
            "voiceGroupCount": 0,
            "voiceSubtitleCount": 0,
            "talkCount": 0,
            "guideCount": 0,
            "districtCount": 0,
            "directCacheCount": 0,
            "masterVersion": "",
            "masterFile": "",
            "catalogs": {},
        },
        "characterHubs": [],
        "namedCategories": {
            "teams": [],
            "chapters": [],
            "subChapters": [],
            "events": [],
            "guides": [],
            "districts": [],
            "mecha": [],
            "npcs": [],
            "enemyCount": 0,
            "ambientSpines": [],
        },
        "episodeCatalog": {
            "chapters": [],
            "eventParts": [],
            "characterEpisodes": [],
            "dateEpisodes": [],
            "memoryCardEpisodes": [],
            "memoryEpisodes": [],
            "otherEpisodes": [],
        },
        "spines": [],
        "scenes": [],
        "homeScenarios": [],
        "lobbyUnits": [],
        "homeBackgrounds": [],
        "illustrations": [],
        "collectibles": [],
        "bgm": [],
        "voiceGroups": [],
        "voiceSubtitles": {},
        "talks": [],
        "directCache": [],
    }


def save_persistent_metadata_files(
    meta_dir: Path,
    *,
    ui_payload: Dict[str, Any],
    master_data: Dict[str, Any],
    asset_registry: Dict[str, Dict[str, Any]],
) -> None:
    ui_bytes = json.dumps(ui_payload, ensure_ascii=False).encode("utf-8")
    md_raw = json.dumps(master_data, ensure_ascii=False).encode("utf-8")
    gz_bio = io.BytesIO()
    with gzip.GzipFile(filename="master_data.json", mode="wb", fileobj=gz_bio, compresslevel=5, mtime=0) as gz:
        gz.write(md_raw)
    md_gz_bytes = gz_bio.getvalue()
    reg_bytes = json.dumps(asset_registry, ensure_ascii=False).encode("utf-8")

    targets = [
        (meta_dir / "ui_index.json", ui_bytes),
        (meta_dir / "master_data.json.gz", md_gz_bytes),
        (meta_dir / "asset_registry.json", reg_bytes),
    ]

    meta_dir.mkdir(parents=True, exist_ok=True)
    previous: Dict[Path, Optional[bytes]] = {}
    for path, _ in targets:
        try:
            previous[path] = path.read_bytes() if path.is_file() else None
        except OSError:
            previous[path] = None

    try:
        for path, data in targets:
            write_bytes_if_changed(path, data)
    except Exception:
        for path, old in previous.items():
            try:
                if old is None:
                    if path.is_file():
                        path.unlink()
                else:
                    write_bytes_if_changed(path, old)
            except Exception:
                logger.exception("Failed to restore metadata file %s", path)
        raise


def load_persistent_files(
    meta_dir: Path, data_dir: Path
) -> Optional[Tuple[Dict[str, Any], Dict[str, Any], Dict[str, str], Dict[str, Dict[str, Any]]]]:
    ui_file = meta_dir / "ui_index.json"
    md_file = meta_dir / "master_data.json.gz"
    reg_file = meta_dir / "asset_registry.json"
    if not (ui_file.is_file() and md_file.is_file() and reg_file.is_file()):
        return None
    try:
        payload = json.loads(ui_file.read_text(encoding="utf-8"))
        with gzip.open(md_file, "rb") as gz:
            md = json.loads(gz.read().decode("utf-8"))
        reg = json.loads(reg_file.read_text(encoding="utf-8"))
        payload["needsImport"] = False
        payload["hasImportedData"] = True
        payload["dataDir"] = str(data_dir)
        registry = {
            "spine": reg.get("spine") or {},
            "images": reg.get("images") or {},
            "audio": reg.get("audio") or {},
            "direct": reg.get("direct") or {},
        }
        rkeys: Dict[str, str] = {}
        for k, v in registry["spine"].items():
            if isinstance(v, str):
                rkeys[k] = v
            elif isinstance(v, dict):
                rkeys[k] = v.get("manifest") or v.get("path", "")
        for k, v in registry["images"].items():
            if isinstance(v, str):
                rkeys[k] = v
            elif isinstance(v, dict):
                rkeys[k] = v.get("path", "")
        for k, v in registry["audio"].items():
            if isinstance(v, str):
                rkeys[k] = v
            elif isinstance(v, dict):
                rkeys[k] = v.get("path", "")
        return payload, md, rkeys, registry
    except Exception as exc:
        print(f"[GGXIndex] Failed to load persistent data: {exc}")
        return None


def resolve_persistent_spine(data_dir: Path, key: str, snap: IndexSnapshot) -> Optional[dict]:
    entry = snap.asset_registry.get("spine", {}).get(key)
    if not entry:
        return None
    rel_manifest = entry if isinstance(entry, str) else entry.get("manifest")
    if not rel_manifest:
        return None
    mpath = (data_dir / rel_manifest).resolve()
    if not mpath.is_file():
        return None
    try:
        return json.loads(mpath.read_text(encoding="utf-8"))
    except Exception:
        return None


def resolve_persistent_image(data_dir: Path, key: str, snap: IndexSnapshot) -> Optional[Path]:
    rel = snap.asset_registry.get("images", {}).get(key)
    if not rel:
        return None
    rel_str = rel if isinstance(rel, str) else rel.get("path", "")
    if not rel_str:
        return None
    p = (data_dir / rel_str).resolve()
    return p if p.is_file() else None


def resolve_persistent_audio(
    data_dir: Path, key: str, snap: IndexSnapshot
) -> Optional[Tuple[str, Path, dict]]:
    audio_map = snap.asset_registry.get("audio", {})
    cands = [key]
    if key.startswith("c") and "/" in key:
        cands.append(f"ASCM/{key[1:]}")
        if not key.endswith((".ogg", ".wav")):
            cands.append(f"ASCM/{key[1:]}.ogg")
    cands.extend(
        [
            f"ASA/{key}",
            f"ASASE/{key}",
            f"SE/{key}",
            f"ASS/{key}",
            f"ASCM/{key}",
            f"Local/SoundEffects/{key}",
        ]
    )
    if not key.endswith((".ogg", ".wav")):
        cands.extend(
            [
                f"{key}.ogg",
                f"ASA/{key}.ogg",
                f"ASCM/{key}.ogg",
                f"Local/SoundEffects/{key}.ogg",
                f"ASS/{key}.ogg",
            ]
        )
    for cand in cands:
        entry = audio_map.get(cand)
        if not entry:
            continue
        rel_str = entry if isinstance(entry, str) else entry.get("path", "")
        if not rel_str:
            continue
        p = (data_dir / rel_str).resolve()
        if p.is_file():
            meta = entry if isinstance(entry, dict) else {"path": rel_str, "mediaType": media_type_for_path(p)}
            return cand, p, meta
    return None


def resolve_persistent_direct(
    data_dir: Path, rel_path: str, snap: IndexSnapshot
) -> Optional[Tuple[Path, str]]:
    norm_rel = rel_path.replace("\\", "/").lstrip("/")
    entry = snap.asset_registry.get("direct", {}).get(norm_rel)
    if not entry:
        return None
    rel_str = entry if isinstance(entry, str) else entry.get("path", "")
    if not rel_str:
        return None
    base = (data_dir / "direct").resolve()
    target = (data_dir / rel_str).resolve()
    if base not in target.parents and target != base:
        raise PermissionError("Path escapes persistent direct directory")
    if not target.is_file():
        return None
    mtype = entry.get("mediaType") if isinstance(entry, dict) else media_type_for_path(target)
    return target, mtype or media_type_for_path(target)
