"""
Unified index & categorization builder for GGXView.
Combines Addressables catalogs, unity_data/__data presence, Best.HTTP.v3 MasterData,
SceneFrameMaster, and DirectCache into:
  - Per-character Unified Archive Hubs (grouped by Squad/Team + Base Character)
  - Role-accurate Spine audio & lip-sync capability profiles
  - Categorized Illustrations, Audio Banks, Scenes, and Non-Character collections
"""

from __future__ import annotations

import colorsys
from dataclasses import dataclass
import gzip
import io
import json
import logging
import re
import threading
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Set, Tuple

from catalog_parser import AssetLocation, load_all_catalogs
from media_utils import media_type_for_path, native_filename_for_key, write_bytes_if_changed
from masterdata_parser import parse_master_and_scenes

logger = logging.getLogger(__name__)


SPINE_ROLES = {
    "SCS": {
        "category": "Standing",
        "audioMode": "lipsync",
        "roleLabel": "Dialogue Model (Lip-Sync)",
        "allowEyes": True,
        "allowLipSync": "yes",
        "banks": ["ASCS", "ASTM", "ASCM", "ASS"],
    },
    "SBCV": {
        "category": "Cockpit",
        "audioMode": "cockpit_adv",
        "roleLabel": "Cockpit View (Robot Deck)",
        "allowEyes": False,
        "allowLipSync": "auto",
        "banks": ["ASCB", "SE", "ASBM"],
    },
    "SBC": {
        "category": "Battle Unit",
        "audioMode": "gacha_card",
        "roleLabel": "Unit / Gacha Card (Voice & SFX)",
        "allowEyes": False,
        "allowLipSync": "no",
        "banks": ["ASCB", "SE", "ASBM"],
    },
    "SBSX": {
        "category": "H-CG Spine",
        "audioMode": "cg_scene",
        "roleLabel": "Event / H-CG Scene Motion",
        "allowEyes": False,
        "allowLipSync": "auto",
        "banks": ["ASA", "ASCM", "ASBM", "SE"],
    },
    "SCBS": {
        "category": "Back View",
        "audioMode": "cockpit_adv",
        "roleLabel": "Back Standing Model (Dialogue/Voice)",
        "allowEyes": False,
        "allowLipSync": "no",
        "banks": ["ASCB", "ASCS", "SE"],
    },
    "SBM": {
        "category": "MG Unit",
        "audioMode": "sd_battle",
        "roleLabel": "Maze Guarder (MG) Mecha",
        "allowEyes": False,
        "allowLipSync": "no",
        "banks": ["ASCB", "SE"],
    },
    "SBES": {
        "category": "Skill Sequence",
        "audioMode": "sequence",
        "roleLabel": "Skill Sequence (Voice & SFX)",
        "allowEyes": False,
        "allowLipSync": "no",
        "banks": ["ASCB", "SE"],
    },
    "SSD": {
        "category": "Minigame SD",
        "audioMode": "minigame",
        "roleLabel": "Minigame Chibi (No Voice)",
        "allowEyes": False,
        "allowLipSync": "no",
        "banks": ["ASBM"],
    },
    "SAS": {
        "category": "Title Spine",
        "audioMode": "ambient",
        "roleLabel": "Title / Ambient Motion (BGM Only)",
        "allowEyes": False,
        "allowLipSync": "no",
        "banks": ["ASBM"],
    },
}

GALLERY_PREFIXES = {
    "TCBX": ("H-CG Illustrations", "cg"),
    "TSTX": ("CG Stills", "cg"),
    "TMCB": ("Episode Chapter Covers", "episode_cover"),
    "TMGIB": ("Story & Stage Banners", "bg"),
    "TMB": ("Character Key Art", "char"),
    "TAB": ("Backgrounds", "bg"),
    "BFA": ("Battle Stages", "bg"),
    "TFB": ("Feature Visuals", "char"),
    "TQTB": ("Event Visuals", "char"),
    "ICV": ("Standing Portraits", "portrait"),
}

# Dominant palette colors + official emblem (TTE) / logo (TTL) mapping per Squad ID
SQUAD_THEMES: Dict[str, Dict[str, str]] = {
    "101": {"emblem": "TTE/10001", "logo": "TTL/10001", "color": "#f981f0"},
    "102": {"emblem": "TTE/10101", "logo": "TTL/10101", "color": "#9c9cb5"},
    "201": {"emblem": "TTE/10202", "logo": "TTL/10202", "color": "#867376"},
    "202": {"emblem": "TTE/10302", "logo": "TTL/10302", "color": "#633e48"},
    "301": {"emblem": "TTE/10403", "logo": "TTL/10403", "color": "#b1ad79"},
    "401": {"emblem": "TTE/10504", "logo": "TTL/10504", "color": "#438479"},
    "402": {"emblem": "TTE/10804", "logo": "TTL/10804", "color": "#b058e3"},
    "501": {"emblem": "TTE/10605", "logo": "TTL/10605", "color": "#d09e6b"},
    "601": {"emblem": "TTE/11100", "logo": "TTL/11100", "color": "#d43936"},
    "701": {"emblem": "TTE/10700", "logo": "TTL/10700", "color": "#4b448f"},
    "801": {"emblem": "TTE/9001", "logo": "TTL/9001", "color": "#3bcbbd"},
    "802": {"emblem": "TTE/9002", "logo": "TTL/9002", "color": "#3dc1b7"},
    "803": {"emblem": "TTE/9003", "logo": "TTL/9003", "color": "#535461"},
    "901": {"emblem": "TTE/11511", "logo": "TTL/11511", "color": "#949ced"},
    "1100": {"emblem": "TTE/11000", "logo": "TTL/11000", "color": "#41385a"},
}


RE_ENEMY_STEM = re.compile(r"^e(\d{4,6})(?:_[A-Za-z0-9]+)?$", re.I)
RE_NPC_STEM = re.compile(r"^c?n(\d{4,6})(?:_[A-Za-z0-9]+)?$", re.I)
RE_MINIGAME_NPC = re.compile(r"^mn(\d+)|^m5\d{5}", re.I)
RE_CG_CHAR_STEM = re.compile(r"^c(\d{6})(?:_[A-Za-z0-9]+)?$", re.I)
RE_ADV_CHAR_STEM = re.compile(r"^ADVC_(\d{6})$", re.I)
RE_DIGIT_CHAR_STEM = re.compile(r"^(\d{6})(?:[cs]|_[A-Za-z0-9]+)?$", re.I)
RE_MEMORY_STEM = re.compile(r"^\d{5}$")


def _sample_png_palette(raw_bytes: bytes, *, for_emblem: bool = False) -> Optional[Tuple[str, str]]:
    """
    Extract dominant vibrant accent & pastel soft tint from an official TCNP nameplate
    or TTE/TTL squad emblem PNG. Works deterministically for any new character or team.
    """
    if not raw_bytes:
        return None
    try:
        import io
        from PIL import Image

        with Image.open(io.BytesIO(raw_bytes)) as raw_im:
            im = raw_im.convert("RGBA")
        w, h = im.size
        im_s = im.resize((min(120, max(1, w)), min(120, max(1, h))), Image.Resampling.BILINEAR)
        buckets: Dict[Tuple[int, int, int], List[float]] = {}
        min_sat = 0.14 if for_emblem else 0.16
        min_val = 0.14 if for_emblem else 0.16
        for r, g, b, a in im_s.getdata():
            if a < 180:
                continue
            hh, ss, vv = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)
            if ss < min_sat or vv < min_val or (vv > 0.96 and ss < 0.22):
                continue
            weight = (ss ** 1.4) * (0.4 + 0.6 * vv)
            bkey = (int(hh * 24) % 24, int(ss * 4), int(vv * 4))
            cur = buckets.get(bkey)
            if cur is None:
                buckets[bkey] = [weight, r * weight, g * weight, b * weight]
            else:
                cur[0] += weight
                cur[1] += r * weight
                cur[2] += g * weight
                cur[3] += b * weight

        if not buckets:
            # Pass 2: silver / frost-white / slate emblems & nameplates (e.g. Shirona, Fee, Kei)
            opaque_px = [(r, g, b) for (r, g, b, a) in im_s.getdata() if a >= 180]
            sub_px = [
                (r, g, b)
                for (r, g, b) in opaque_px
                if colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)[2] <= 0.88
            ]
            if not sub_px:
                sub_px = [
                    (r, g, b)
                    for (r, g, b) in opaque_px
                    if colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)[2] < 0.96
                ]
            if not sub_px:
                return None
            w_tot = 0.0
            rw = gw = bw = 0.0
            for r, g, b in sub_px:
                _, ss, vv = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)
                w_px = (1.05 - vv * 0.75) * (0.25 + ss * 2.5)
                w_tot += w_px
                rw += r * w_px
                gw += g * w_px
                bw += b * w_px
            if w_tot <= 0:
                return None
            r_avg, g_avg, b_avg = rw / w_tot, gw / w_tot, bw / w_tot
            hh, ss, vv = colorsys.rgb_to_hsv(r_avg / 255.0, g_avg / 255.0, b_avg / 255.0)
            s_acc = max(0.11, min(0.26, ss * 1.45))
            v_acc = max(0.46, min(0.60, vv * 0.72))
            ra, ga, ba = [int(round(c * 255)) for c in colorsys.hsv_to_rgb(hh, s_acc, v_acc)]
            s_soft = max(0.04, min(0.10, s_acc * 0.35))
            rs, gs, bs = [int(round(c * 255)) for c in colorsys.hsv_to_rgb(hh, s_soft, 0.97)]
            return f"#{ra:02x}{ga:02x}{ba:02x}", f"#{rs:02x}{gs:02x}{bs:02x}"

        best = max(buckets.values(), key=lambda x: x[0])
        r_avg, g_avg, b_avg = best[1] / best[0], best[2] / best[0], best[3] / best[0]
        hh, ss, vv = colorsys.rgb_to_hsv(r_avg / 255.0, g_avg / 255.0, b_avg / 255.0)
        if for_emblem:
            s_acc = max(0.38, min(0.84, ss * 1.05))
            v_acc = max(0.56, min(0.84, vv * 1.08))
        else:
            s_acc = max(0.50, min(0.86, ss * 1.12))
            v_acc = max(0.48, min(0.82, vv))
        if 0.11 <= hh <= 0.22:
            v_acc = min(v_acc, 0.72)
        ra, ga, ba = [int(round(c * 255)) for c in colorsys.hsv_to_rgb(hh, s_acc, v_acc)]
        s_soft = min(0.16, s_acc * 0.22)
        rs, gs, bs = [int(round(c * 255)) for c in colorsys.hsv_to_rgb(hh, s_soft, 0.98)]
        return f"#{ra:02x}{ga:02x}{ba:02x}", f"#{rs:02x}{gs:02x}{bs:02x}"
    except Exception:
        return None


def _natural_sort_key(text: str) -> List[Any]:
    return [int(tok) if (tok.isascii() and tok.isdigit()) else tok.lower() for tok in re.split(r"(\d+)", str(text or ""))]


def _extract_char_digits(stem: str, prefix: str = "") -> str:
    """
    Strictly extract a playable 6-digit character AssetId ONLY from valid heroine asset stems.
    Explicitly rejects enemy ('e...'), NPC ('n...'/'cn...'), minigame mob ('mn...'),
    story CG ('s20...'/'s30...'), 5-digit memory cards, and 4-digit stage banners.
    """
    if not stem:
        return ""
    if RE_ENEMY_STEM.match(stem) or RE_NPC_STEM.match(stem) or stem.startswith(("BMEC", "Dummy")):
        return ""
    if prefix in ("SBSX", "TCBX", "TSTX"):
        m_c = RE_CG_CHAR_STEM.match(stem)
        return m_c.group(1) if m_c else ""
    if prefix == "SSD":
        if RE_MINIGAME_NPC.match(stem):
            return ""
        m_sd = re.match(r"^m(\d{6})", stem, re.I)
        return m_sd.group(1) if m_sd else ""
    if prefix in ("TMGIB", "TMCB", "SAS"):
        return ""
    if prefix == "TMB" and RE_MEMORY_STEM.match(stem):
        return ""

    m_adv = RE_ADV_CHAR_STEM.match(stem)
    if m_adv:
        return m_adv.group(1)

    m_d = RE_DIGIT_CHAR_STEM.match(stem)
    if m_d:
        return m_d.group(1)

    # Voice / SE numeric folder fallback (e.g. '100301A' or '1023011')
    if prefix in ("ASCS", "ASCB", "ASCM", "ASTM", "ASS", "SE"):
        m_v = re.match(r"^(\d{6})[A-Z0-9]*$", stem)
        if m_v:
            return m_v.group(1)
    return ""


def _infer_base_id(
    stem_or_id: str,
    chars_by_asset: Dict[str, dict],
    bases: Dict[str, dict],
    prefix: str = "",
) -> Optional[str]:
    digits = _extract_char_digits(stem_or_id, prefix=prefix)
    if not digits:
        return None
    if digits in chars_by_asset:
        return str(chars_by_asset[digits]["baseId"])
    if digits.isdigit() and len(digits) == 6:
        cand = str(int(digits[:3]))
        if cand in bases:
            return cand
    return None


def _cover_priority_key(ill: dict) -> Tuple[int, int, str]:
    """Deterministic gallery sort: prefer official TMB key art, then clean ICV portrait, never enemy/NPC."""
    prefix = ill["prefix"]
    stem = ill["stem"]
    m6 = re.match(r"^(\d{6})(.*)$", stem)
    d6 = m6.group(1) if m6 else "000000"
    suf = m6.group(2) if m6 else stem
    if prefix == "TMB" and suf == "":
        tier = 0
    elif prefix == "TMB":
        tier = 1
    elif prefix == "ICV" and suf == "":
        tier = 2
    elif prefix == "ICV" and suf.lower() == "s":
        tier = 3
    elif prefix == "ICV" and suf.lower() == "c":
        tier = 4
    else:
        tier = 9
    var_dist = abs(int(d6[3:]) - 301) if d6.isdigit() else 999
    return (tier, var_dist, stem)


def _basic_cover_priority_key(ill: dict) -> Tuple[int, int, str]:
    """Pick transparent neutral standing ICV art (R > SR > SSR cutout '*s' > Costume '*c') so it sits cleanly over TCNP nameplates."""
    prefix = ill["prefix"]
    stem = ill["stem"]
    m6 = re.match(r"^(\d{6})(.*)$", stem)
    d6 = m6.group(1) if m6 else "999999"
    suf = m6.group(2) if m6 else stem
    rarity_digit = d6[3] if (len(d6) == 6 and d6.isdigit()) else ""
    if prefix == "ICV" and suf == "" and rarity_digit == "1":
        tier = 0  # R card neutral standing (transparent)
    elif prefix == "ICV" and suf == "" and rarity_digit == "2":
        tier = 1  # SR card neutral standing (transparent)
    elif prefix == "ICV" and suf.lower() == "s" and stem != "121301s":
        tier = 2  # Neutral SSR standing cutout ('*s', transparent)
    elif prefix == "ICV" and suf.lower() == "c":
        tier = 3  # Costume standing cutout ('*c')
    elif prefix == "ICV" and suf == "":
        tier = 4
    elif prefix == "ICV":
        tier = 5
    elif prefix == "TMB" and suf == "":
        tier = 6
    elif prefix == "TMB":
        tier = 7
    else:
        tier = 9
    var_num = int(d6) if d6.isdigit() else 999999
    return (tier, var_num, stem)


def _is_redundant_locale(key: str) -> bool:
    low = key.lower()
    return low.endswith(("_zh-hans", "_zh-hant", "/nc_zh-hans", "/nc_zh-hant"))


def _unescape_newlines(raw_s: str) -> str:
    """Convert escaped \\n sequences from MasterData into real newlines without modifying line breaks."""
    if not raw_s:
        return ""
    return str(raw_s).replace("\\r\\n", "\n").replace("\r\n", "\n").replace("\\n", "\n").replace("\r", "\n").strip()


@dataclass(frozen=True)
class IndexSnapshot:
    """One coherent, read-only generation of the published index state."""
    generation: int
    ui_payload: Dict[str, Any]
    master_data: Dict[str, Any]
    resolved_keys: Dict[str, str]
    asset_registry: Dict[str, Dict[str, Any]]
    has_imported_data: bool


def _empty_asset_registry() -> Dict[str, Dict[str, Any]]:
    return {"spine": {}, "images": {}, "audio": {}, "direct": {}}


class GGXIndex:
    SCHEMA_VERSION = 35

    def __init__(self, root_dir: Path) -> None:
        self.root_dir = root_dir
        self.data_dir = root_dir / "data"
        self.meta_dir = self.data_dir / "meta"
        self.streaming_aa_dir = root_dir / "engine_assets" / "StreamingAssets" / "aa"

        self.unity_data_dir = root_dir / "unity_data"
        self.local_data_dir = root_dir / "local_data"
        self._sync_source_subdirs()

        self._publish_lock = threading.RLock()
        self._publish_listeners: List[Callable[[IndexSnapshot], None]] = []
        self._snapshot = IndexSnapshot(
            generation=0,
            ui_payload=self._empty_payload(),
            master_data={},
            resolved_keys={},
            asset_registry=_empty_asset_registry(),
            has_imported_data=False,
        )

    @property
    def snapshot(self) -> IndexSnapshot:
        return self._snapshot

    @property
    def ui_payload(self) -> Dict[str, Any]:
        return self._snapshot.ui_payload

    @property
    def master_data(self) -> Dict[str, Any]:
        return self._snapshot.master_data

    @property
    def resolved_keys(self) -> Dict[str, str]:
        return self._snapshot.resolved_keys

    @property
    def asset_registry(self) -> Dict[str, Dict[str, Any]]:
        return self._snapshot.asset_registry

    @property
    def has_imported_data(self) -> bool:
        return self._snapshot.has_imported_data

    def add_publish_listener(self, listener: Callable[[IndexSnapshot], None]) -> None:
        with self._publish_lock:
            if listener not in self._publish_listeners:
                self._publish_listeners.append(listener)

    def publish(
        self,
        *,
        ui_payload: Dict[str, Any],
        master_data: Dict[str, Any],
        resolved_keys: Dict[str, str],
        asset_registry: Dict[str, Dict[str, Any]],
        has_imported_data: bool,
    ) -> IndexSnapshot:
        """Atomically publish a fully built snapshot and notify listeners."""
        with self._publish_lock:
            snapshot = IndexSnapshot(
                generation=self._snapshot.generation + 1,
                ui_payload=ui_payload,
                master_data=master_data,
                resolved_keys=resolved_keys,
                asset_registry=asset_registry,
                has_imported_data=has_imported_data,
            )
            self._snapshot = snapshot
            listeners = list(self._publish_listeners)
        for listener in listeners:
            try:
                listener(snapshot)
            except Exception:
                pass
        return snapshot

    def update_ui_payload(
        self, updater: Callable[[Dict[str, Any]], Dict[str, Any]]
    ) -> IndexSnapshot:
        """
        Atomically derive and publish a new UI payload from the current generation.
        The updater runs under the publish lock and must copy only the branches it changes.
        """
        with self._publish_lock:
            current = self._snapshot
            new_payload = updater(current.ui_payload)
            if new_payload is current.ui_payload:
                return current
            snapshot = IndexSnapshot(
                generation=current.generation + 1,
                ui_payload=new_payload,
                master_data=current.master_data,
                resolved_keys=current.resolved_keys,
                asset_registry=current.asset_registry,
                has_imported_data=current.has_imported_data,
            )
            self._snapshot = snapshot
            listeners = list(self._publish_listeners)
        for listener in listeners:
            try:
                listener(snapshot)
            except Exception:
                pass
        return snapshot

    def publish_ui_payload(self, ui_payload: Dict[str, Any]) -> IndexSnapshot:
        """Publish a new generation with a replaced UI payload, reusing other state."""
        return self.update_ui_payload(lambda _current: ui_payload)

    def commit_snapshot(
        self,
        *,
        ui_payload: Dict[str, Any],
        master_data: Dict[str, Any],
        resolved_keys: Dict[str, str],
        asset_registry: Dict[str, Dict[str, Any]],
        save_persistent: bool = True,
    ) -> IndexSnapshot:
        """Persist candidate metadata first, then publish it as one new generation."""
        if save_persistent:
            self.save_persistent_metadata(
                ui_payload=ui_payload,
                master_data=master_data,
                asset_registry=asset_registry,
            )
        return self.publish(
            ui_payload=ui_payload,
            master_data=master_data,
            resolved_keys=resolved_keys,
            asset_registry=asset_registry,
            has_imported_data=True,
        )

    def new_builder(self, unity_data_dir: Path, local_data_dir: Path) -> "GGXIndex":
        """Create an isolated index builder so a running import never mutates live state."""
        builder = GGXIndex(self.root_dir)
        builder.set_source_dirs(unity_data_dir, local_data_dir)
        return builder

    def _sync_source_subdirs(self) -> None:
        self.addressables_dir = self.local_data_dir / "com.unity.addressables"
        self.http_content_dir = (
            self.local_data_dir / "com.Tivadar.Best.HTTP.v3" / "LocalCache" / "Content"
        )
        self.direct_cache_dir = self.local_data_dir / "DirectCache"

    def set_source_dirs(self, unity_data_dir: Path, local_data_dir: Path) -> None:
        self.unity_data_dir = Path(unity_data_dir)
        self.local_data_dir = Path(local_data_dir)
        self._sync_source_subdirs()

    def _empty_payload(self) -> Dict[str, Any]:
        return {
            "schemaVersion": self.SCHEMA_VERSION,
            "needsImport": True,
            "hasImportedData": False,
            "dataDir": str(self.data_dir),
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

    def rebuild(
        self,
        save_persistent: bool = True,
        cancel_check: Optional[Callable[[], bool]] = None,
        *,
        virtual_unity_bundles: Optional[Dict[str, Dict[str, str]]] = None,
        mtime_overrides: Optional[Dict[str, float]] = None,
        existing_scene_frames: Optional[Dict[str, List[dict]]] = None,
        jp_scene_frames: Optional[Dict[str, List[dict]]] = None,
        tcnp_palette_cache: Optional[Dict[str, List[str]]] = None,
        existing_direct_files: Optional[List[dict]] = None,
        existing_cloud_keys: Optional[Set[str]] = None,
        blob_bytes_loader: Optional[Callable[[str], Optional[bytes]]] = None,
    ) -> Dict[str, Any]:
        def _check_cancel() -> None:
            if cancel_check is not None and cancel_check():
                raise InterruptedError("Rebuild cancelled")

        _check_cancel()
        locs, cat_stats = load_all_catalogs(
            self.addressables_dir,
            self.unity_data_dir,
            self.streaming_aa_dir,
            virtual_unity_bundles=virtual_unity_bundles,
            mtime_overrides=mtime_overrides,
        )
        _check_cancel()
        md = parse_master_and_scenes(
            self.http_content_dir,
            existing_scene_frames=existing_scene_frames,
            mtime_overrides=mtime_overrides,
        )
        _check_cancel()

        resolved_keys: Dict[str, str] = {}
        unique_keys: Dict[str, AssetLocation] = {}
        for key, loc in locs.items():
            _check_cancel()
            if loc.bundle_path:
                resolved_keys[key] = loc.bundle_path
                unique_keys[key] = loc
        if existing_cloud_keys:
            for ck in existing_cloud_keys:
                if ck and ck not in resolved_keys:
                    vpath = f"virtual://cloud/{ck}"
                    resolved_keys[ck] = vpath
                    unique_keys[ck] = AssetLocation(
                        key=ck,
                        primary_key=ck,
                        internal_id=ck,
                        provider="cloud",
                        bundle_name="",
                        bundle_hash="",
                        dependency_hash=0,
                        catalog_name="cloud_registry",
                        catalog_mtime=0.0,
                        bundle_path=vpath,
                    )
        _check_cancel()

        teams = md.get("teams", {})
        bases = md.get("characters_base", {})
        memories_by_asset = {
            m["assetId"]: m for m in md.get("memories", {}).values() if m.get("assetId")
        }
        memories_by_id = md.get("memories", {})
        memory_cards = md.get("memory_cards", {})
        memory_cards_by_asset = {
            str(mc.get("assetId")): mc
            for mc in memory_cards.values()
            if mc.get("assetId")
        }
        memory_cg_map = md.get("memory_cg_map", {})
        stage_banners = md.get("stage_banners", {})
        npc_profiles = md.get("npc_profiles", {})
        alt_forms = md.get("alt_forms", {})
        minigame_chars = md.get("minigame_chars", {})
        episodes = dict(md.get("episodes", {}))
        chapters = md.get("chapters", {})
        sub_chapters = md.get("sub_chapters", {})
        events = md.get("events", {})
        jp_frames_map: Dict[str, List[dict]] = {
            str(k): v for k, v in (jp_scene_frames or {}).items() if k and isinstance(v, list) and v
        }

        def _frames_for_discovery(sid_val: str) -> List[dict]:
            """Read-only EN-first frame lookup with JP fallback for cast/asset discovery (never contaminates EN archive)."""
            if not sid_val:
                return []
            return md.get("scene_frames", {}).get(sid_val) or jp_frames_map.get(sid_val) or []

        def _all_discovery_scene_items() -> Iterable[Tuple[str, List[dict]]]:
            seen_d: Set[str] = set()
            for sid_d, frs_d in (md.get("scene_frames") or {}).items():
                if sid_d and frs_d:
                    seen_d.add(sid_d)
                    yield sid_d, frs_d
            for sid_d, frs_d in jp_frames_map.items():
                if sid_d and frs_d and sid_d not in seen_d:
                    seen_d.add(sid_d)
                    yield sid_d, frs_d

        # Synthesize missing 50xxxx Memory Episode entries from md["scenes"] & JP scenes when MasterData `episodes`
        # omits an unlinked/JP-only card episode (e.g. 500024 "Unforgettable", 500025, 500038, 500039, 500054, 500055).
        for sid_sc_m, sc_m in (md.get("scenes") or {}).items():
            eid_m = int(sc_m.get("episodeId") or 0)
            if not eid_m and str(sid_sc_m).isdigit() and len(str(sid_sc_m)) == 8 and str(sid_sc_m).startswith("50"):
                eid_m = int(str(sid_sc_m)[:-2])
            if eid_m // 10000 == 50 and str(eid_m) not in episodes:
                sc_tit_m = str(sc_m.get("title") or "").strip()
                if sc_tit_m and not re.match(r"^(?:Voice Scene|Scene)\s+\d+$", sc_tit_m, re.I):
                    episodes[str(eid_m)] = {
                        "id": eid_m,
                        "title": sc_tit_m,
                        "subtitle": sc_tit_m,
                        "order": eid_m % 10000,
                        "chapterId": 0,
                        "assetId": "",
                        "thumbAssetId": "",
                        "raw": [],
                        "isSynthesized": True,
                    }
        for jsid_m in jp_frames_map.keys():
            if str(jsid_m).isdigit() and len(str(jsid_m)) == 8 and str(jsid_m).startswith("50"):
                eid_m = int(str(jsid_m)[:-2])
                if str(eid_m) not in episodes:
                    sc_tit_m = str((md.get("scenes") or {}).get(str(jsid_m), {}).get("title") or f"Memory Episode {eid_m}")
                    episodes[str(eid_m)] = {
                        "id": eid_m,
                        "title": sc_tit_m,
                        "subtitle": sc_tit_m,
                        "order": eid_m % 10000,
                        "chapterId": 0,
                        "assetId": "",
                        "thumbAssetId": "",
                        "raw": [],
                        "isSynthesized": True,
                    }

        chars_by_asset: Dict[str, dict] = {}
        chars_by_id: Dict[int, dict] = {}
        for ch in md.get("characters", {}).values():
            _check_cancel()
            aid = ch.get("assetId") or ""
            chars_by_id[ch["id"]] = ch
            if aid and aid not in chars_by_asset:
                chars_by_asset[aid] = ch

        bgs_by_asset = {b["assetId"]: b for b in md.get("backgrounds", {}).values() if b.get("assetId")}
        locs_by_asset = {l["assetId"]: l for l in md.get("locations", {}).values() if l.get("assetId")}
        adult_by_asset = {a["assetId"]: a for a in md.get("adult_cgs", {}).values() if a.get("assetId")}

        # Map episodeId -> adult CG scene IDs & voice assets (ASA, including single-file ASA/<id>)
        scene_audio_map: Dict[str, List[str]] = {}
        for key in resolved_keys:
            _check_cancel()
            if key.startswith("ASA/"):
                sub = key[4:]
                if "/" in sub:
                    sc_id, _ = sub.split("/", 1)
                    norm_key = sub if sub in resolved_keys else key
                    scene_audio_map.setdefault(sc_id, []).append(norm_key)
                elif sub:
                    scene_audio_map.setdefault("General", []).append(key)
            elif "/" in key:
                parts = key.split("/", 1)
                if parts[0].isdigit() and (parts[1].endswith(".ogg") or parts[1].endswith(".wav")):
                    if f"ASA/{key}" not in resolved_keys:
                        scene_audio_map.setdefault(parts[0], []).append(key)
        for sc_id, tracks in scene_audio_map.items():
            _check_cancel()
            scene_audio_map[sc_id] = sorted(set(tracks), key=_natural_sort_key)

        episode_scene_ids: Dict[int, List[str]] = {}
        for sid, sc in md.get("scenes", {}).items():
            _check_cancel()
            ep = sc.get("episodeId", 0)
            if not ep and str(sid).isdigit() and len(str(sid)) == 8 and str(sid).startswith("50"):
                ep = int(str(sid)[:-2])
            if ep:
                episode_scene_ids.setdefault(ep, []).append(sid)
        for jsid_e in jp_frames_map.keys():
            if str(jsid_e).isdigit() and len(str(jsid_e)) == 8 and str(jsid_e).startswith("50"):
                ep_e = int(str(jsid_e)[:-2])
                lst_e = episode_scene_ids.setdefault(ep_e, [])
                if str(jsid_e) not in lst_e:
                    lst_e.append(str(jsid_e))

        # Collect SE keys indexed ONLY by playable heroine 6-digit ID (e.g. SE/100301A -> 100301)
        se_by_digits: Dict[str, List[str]] = {}
        for key in resolved_keys:
            _check_cancel()
            if key.startswith("SE/"):
                s_name = key[3:]
                dig = _extract_char_digits(s_name, prefix="SE")
                if dig:
                    se_by_digits.setdefault(dig, []).append(key)

        # Collect Voice Groups (ASCS, ASS, ASCB, ASCM, ASTM, ASASE, SE, LocalSFX)
        voice_groups: List[dict] = []
        voice_by_char_asset: Dict[str, Dict[str, List[str]]] = {}  # aid -> bucket -> keys
        for bucket in ("ASCS", "ASS", "ASCB", "ASCM", "ASTM", "ASASE", "SE", "LocalSFX"):
            _check_cancel()
            grouped: Dict[str, List[str]] = {}
            if bucket == "LocalSFX":
                for key in resolved_keys:
                    if key.startswith("Local/SoundEffects/"):
                        grouped.setdefault("UI & Gacha", []).append(key)
            elif bucket == "ASASE":
                for key in resolved_keys:
                    if key.startswith("ASASE/"):
                        rest = key[6:]
                        gid = rest.split("/", 1)[0] if "/" in rest else "Scenario SFX"
                        grouped.setdefault(gid, []).append(key)
            else:
                for key in resolved_keys:
                    if key.startswith(f"{bucket}/"):
                        rest = key[len(bucket) + 1 :]
                        gid = rest.split("/", 1)[0] if "/" in rest else bucket
                        grouped.setdefault(gid, []).append(key)
            for gid, keys in grouped.items():
                _check_cancel()
                sorted_keys = sorted(keys, key=_natural_sort_key)
                hs_bid = ""
                if bucket == "ASTM" and gid.isdigit() and len(gid) >= 6:
                    hs_bid = _infer_base_id(gid[:6], chars_by_asset, bases, prefix="ASCS") or ""
                bid = hs_bid or (_infer_base_id(gid, chars_by_asset, bases, prefix=bucket) or "")
                ch_aid = _extract_char_digits(gid, prefix=bucket) or (gid[:6] if bucket == "ASTM" and gid.isdigit() else "")
                ch = chars_by_asset.get(ch_aid)
                npc = npc_profiles.get(gid) or npc_profiles.get(gid.lstrip("c"))
                bname = bases[bid]["name"] if bid and bid in bases else None
                if bucket == "ASASE":
                    label = f"Adventure SFX · {gid}"
                elif bucket == "LocalSFX":
                    label = f"System & UI SFX · {gid}"
                elif ch:
                    label = f"{ch['name']} ({ch['variantTitle']})" if ch.get("variantTitle") else ch["name"]
                elif npc:
                    label = f"{npc['name']} (NPC · {gid})"
                elif bname:
                    label = bname
                else:
                    label = f"{bucket} / {gid}"

                voice_groups.append(
                    {
                        "bucket": bucket,
                        "groupId": gid,
                        "baseId": bid or "",
                        "label": label,
                        "count": len(sorted_keys),
                        "tracks": sorted_keys,
                    }
                )
                voice_by_char_asset.setdefault(gid, {}).setdefault(bucket, []).extend(sorted_keys)

        voice_groups.sort(key=lambda g: (g["bucket"], _natural_sort_key(g["groupId"])))

        # Enrich teams with verified official emblemKey (TTE), logoKey (TTL), and automatic themeColor
        def _resolve_tex(base_key: str) -> str:
            if not base_key:
                return ""
            for cand in (f"{base_key}_en", base_key):
                if cand in resolved_keys:
                    return cand
            return ""

        def _extract_asset_palette(asset_key: str, fallback_color: str, *, for_emblem: bool = False) -> Tuple[str, str]:
            """Resolve dominant (accent, soft) hex palette from cache, local bundle, or R2 blob bytes."""
            fb_acc = fallback_color or "#0092f8"
            fb_soft = "#eef6ff"
            if not asset_key or asset_key not in resolved_keys:
                return fb_acc, fb_soft

            def _cached_pair() -> Optional[Tuple[str, str]]:
                if tcnp_palette_cache and asset_key in tcnp_palette_cache:
                    cached_p = tcnp_palette_cache[asset_key]
                    if (
                        isinstance(cached_p, (list, tuple))
                        and len(cached_p) == 2
                        and isinstance(cached_p[0], str)
                        and isinstance(cached_p[1], str)
                        and cached_p[0].strip()
                        and cached_p[1].strip()
                    ):
                        return cached_p[0].strip(), cached_p[1].strip()
                return None

            bundle_path_str = resolved_keys.get(asset_key)
            bp = Path(bundle_path_str) if bundle_path_str and not str(bundle_path_str).startswith("virtual://") else None
            raw_bytes: Optional[bytes] = None
            if bp and bp.is_file():
                try:
                    from extractor import extract_image
                    img_path = extract_image(asset_key, bp, self.data_dir)
                    raw_bytes = img_path.read_bytes()
                except Exception:
                    raw_bytes = None
            else:
                hit = _cached_pair()
                if hit:
                    return hit
                if blob_bytes_loader is not None:
                    try:
                        raw_bytes = blob_bytes_loader(asset_key)
                    except Exception:
                        raw_bytes = None

            if raw_bytes:
                sampled = _sample_png_palette(raw_bytes, for_emblem=for_emblem)
                if sampled:
                    if tcnp_palette_cache is not None:
                        tcnp_palette_cache[asset_key] = [sampled[0], sampled[1]]
                    return sampled
            hit = _cached_pair()
            return hit if hit else (fb_acc, fb_soft)

        team_theme_map: Dict[str, Dict[str, str]] = {}
        auto_team_ids: Set[str] = set()
        for tid_raw, tinfo in teams.items():
            tid_s = str(tid_raw)
            sq = SQUAD_THEMES.get(tid_s, {})
            e_asset = str(tinfo.get("emblemAssetId") or "")
            e_base = sq.get("emblem") or (f"TTE/{e_asset}" if e_asset else "")
            l_base = sq.get("logo") or (f"TTL/{e_asset}" if e_asset else "")
            e_key = _resolve_tex(e_base)
            l_key = _resolve_tex(l_base)
            t_col = sq.get("color") or ""
            if not t_col:
                auto_team_ids.add(tid_s)
                # Automatically derive official squad theme color from TTE emblem (fallback TTL logo)
                for tex_k in (e_key, l_key):
                    if not tex_k:
                        continue
                    auto_acc, _ = _extract_asset_palette(tex_k, "", for_emblem=True)
                    if auto_acc and auto_acc.lower() != "#0092f8":
                        t_col = auto_acc
                        break
            if not t_col:
                t_col = "#0092f8"
            tinfo["emblemKey"] = e_key
            tinfo["logoKey"] = l_key
            tinfo["themeColor"] = t_col
            team_theme_map[tid_s] = {"emblemKey": e_key, "logoKey": l_key, "themeColor": t_col}

        # Build Unified Character Hubs (one hub per Base Character + rich Wiki Infobox fields)
        hubs_map: Dict[str, dict] = {}
        for bid_str, b in bases.items():
            tid = str(b.get("teamId") or 0)
            tinfo = teams.get(tid, {})
            ttm = team_theme_map.get(tid, {})
            sq_fb = SQUAD_THEMES.get(tid, {})
            tname = tinfo.get("name") or ("Collab / Extra" if int(bid_str) >= 130 else "General")
            bg_aid_ch = str(b.get("bgAssetId") or "").strip()
            nameplate_key = next(
                (k for k in (f"TCNP/{bid_str}", f"TCNP/{bg_aid_ch}" if bg_aid_ch else "") if k and k in resolved_keys),
                "",
            )
            avatar_cands = [
                f"ICS/{bid_str}301",
                f"ICS/{bid_str}302",
                f"ICS/{bid_str}201",
                f"ICS/{bid_str}101",
                f"ICS/{bid_str}001c",
            ]
            avatar_key = next((k for k in avatar_cands if k in resolved_keys), "")
            if not avatar_key:
                pref_ics = f"ICS/{bid_str}"
                avatar_key = next((k for k in sorted(resolved_keys, key=_natural_sort_key) if k.startswith(pref_ics)), "")
            hubs_map[bid_str] = {
                "baseId": bid_str,
                "name": b["name"],
                "nameRuby": b.get("nameRuby", ""),
                "teamId": tid,
                "teamName": tname,
                "emblemKey": ttm.get("emblemKey") or _resolve_tex(sq_fb.get("emblem", "")),
                "logoKey": ttm.get("logoKey") or _resolve_tex(sq_fb.get("logo", "")),
                "themeColor": ttm.get("themeColor") or sq_fb.get("color") or "#0092f8",
                "nameplateKey": nameplate_key,
                "avatarKey": avatar_key,
                "schoolName": b.get("schoolName", ""),
                "birthday": b.get("birthday", ""),
                "height": b.get("height", ""),
                "birthPlace": b.get("birthPlace", ""),
                "favorite": b.get("favorite", ""),
                "hobby": b.get("hobby", ""),
                "bio": _unescape_newlines(b.get("bio", "")),
                "coverImage": None,
                "variants": [],
                "memoryCards": [],
                "spines": [],
                "illustrations": [],
                "voiceBanks": [],
                "sfxKeys": [],
                "homeScenarios": [],
                "scenes": [],
                "talks": [],
            }

        char_ep_by_cid: Dict[int, dict] = {}
        mc_ep_by_ref: Dict[str, dict] = {}
        adult_ep_by_asset: Dict[str, dict] = {}

        def _ep_scenes_info(ep_obj: dict) -> dict:
            eid_int = int(ep_obj["id"])
            sc_ids = sorted(episode_scene_ids.get(eid_int, []), key=_natural_sort_key)
            scenes_md = md.get("scenes", {})
            def _is_adult_scene(sid_v: str) -> bool:
                sc_m = scenes_md.get(sid_v)
                if isinstance(sc_m, dict) and sc_m.get("isAdult") is not None:
                    return bool(sc_m.get("isAdult"))
                return sid_v.endswith("02")
            story_sid = next((s for s in sc_ids if not _is_adult_scene(s)), sc_ids[0] if sc_ids else "")
            cg_story_sid = next((s for s in sc_ids if _is_adult_scene(s)), "")
            return {
                "episodeId": eid_int,
                "storySceneId": story_sid,
                "cgStorySceneId": cg_story_sid,
                "storyTitle": ep_obj.get("subtitle") or ep_obj.get("title") or "",
            }

        for ep in episodes.values():
            eid_int = int(ep["id"])
            raw_ep = ep.get("raw") or []
            if eid_int // 10000 == 40 and len(raw_ep) > 5 and raw_ep[5] is not None:
                try:
                    cid_val = int(raw_ep[5])
                    if cid_val not in char_ep_by_cid:
                        char_ep_by_cid[cid_val] = _ep_scenes_info(ep)
                except (TypeError, ValueError):
                    pass
            if len(raw_ep) > 7 and raw_ep[7] is not None:
                m_ref = str(raw_ep[7])
                if m_ref not in mc_ep_by_ref:
                    mc_ep_by_ref[m_ref] = _ep_scenes_info(ep)

        for astem, ad_info in adult_by_asset.items():
            ep_id_ad = ad_info.get("episodeId")
            ep_obj = episodes.get(str(ep_id_ad)) if ep_id_ad else None
            if ep_obj:
                adult_ep_by_asset[astem] = _ep_scenes_info(ep_obj)

        # Build exact MasterData tag=183 (adult_cgs) episodeId -> ordered CG assetIds lookup (adult first)
        acg_by_ep: Dict[int, List[str]] = {}
        for ac_obj in sorted(
            md.get("adult_cgs", {}).values(),
            key=lambda x: (0 if x.get("isAdult") else 1, _natural_sort_key(str(x.get("id") or ""))),
        ):
            ep_i = int(ac_obj.get("episodeId") or 0)
            ac_aid = str(ac_obj.get("assetId") or "").strip()
            if ep_i and ac_aid:
                lst = acg_by_ep.setdefault(ep_i, [])
                if ac_aid not in lst:
                    lst.append(ac_aid)

        for ch in md.get("characters", {}).values():
            bid_str = str(ch["baseId"])
            if bid_str in hubs_map:
                aid = str(ch.get("assetId") or "").strip()
                raw_ch = ch.get("raw") or []
                alt_stand = str(raw_ch[9] or "").strip() if len(raw_ch) > 9 else ""
                card_art_key = next((k for k in (f"ICV/{aid}", f"ICS/{aid}") if aid and k in resolved_keys), "")
                key_art_key = f"TMB/{aid}" if aid and f"TMB/{aid}" in resolved_keys else ""
                icon_key = f"ICS/{aid}" if aid and f"ICS/{aid}" in resolved_keys else ""
                portrait_key = f"ICV/{aid}" if aid and f"ICV/{aid}" in resolved_keys else icon_key
                spine_card_key = f"SBC/{aid}" if aid and f"SBC/{aid}" in resolved_keys else ""
                spine_stand_key = next(
                    (k for k in (f"SCS/{aid}", f"SCS/{alt_stand}" if alt_stand else "") if k and k in resolved_keys),
                    "",
                )
                spine_skill_key = f"SBES/{aid}" if aid and f"SBES/{aid}" in resolved_keys else ""
                spine_cockpit_key = f"SBCV/{aid}" if aid and f"SBCV/{aid}" in resolved_keys else ""
                spine_sd_key = next(
                    (k for k in (f"SBM/{aid}_F", f"SSD/{aid}") if aid and k in resolved_keys),
                    "",
                )
                ep_match = char_ep_by_cid.get(int(ch["id"])) or (adult_ep_by_asset.get(f"c{aid}") if aid else None) or {}
                ep_acg_aids = acg_by_ep.get(int(ep_match.get("episodeId") or 0), [])
                hcg_spine_keys: List[str] = []
                if aid and f"SBSX/c{aid}" in resolved_keys:
                    hcg_spine_keys.append(f"SBSX/c{aid}")
                for ac_a in ep_acg_aids:
                    cand_sp = f"SBSX/{ac_a}"
                    if cand_sp in resolved_keys and cand_sp not in hcg_spine_keys:
                        hcg_spine_keys.append(cand_sp)
                hcg_spine_key = hcg_spine_keys[0] if hcg_spine_keys else ""
                # Only use real full-res 1920x1080 TCBX H-CG stills (never 300x168 TSTX thumbnails)
                adult_cg_key = (
                    f"TCBX/c{aid}"
                    if aid and f"TCBX/c{aid}" in resolved_keys
                    else next((f"TCBX/{ac_a}" for ac_a in ep_acg_aids if f"TCBX/{ac_a}" in resolved_keys), "")
                )
                stats_obj = None
                if len(raw_ch) >= 37 and isinstance(raw_ch[18], (int, float)):
                    stats_obj = {
                        "hpBase": int(raw_ch[18]),
                        "hpMax": int(raw_ch[19]),
                        "atkBase": int(raw_ch[20]),
                        "atkMax": int(raw_ch[21]),
                        "defBase": int(raw_ch[22]),
                        "defMax": int(raw_ch[23]),
                        "spdBase": int(raw_ch[24]),
                        "spdMax": int(raw_ch[25]),
                        "powerBase": int(raw_ch[35]),
                        "powerMax": int(raw_ch[36]),
                    }
                hubs_map[bid_str]["variants"].append(
                    {
                        "id": ch["id"],
                        "title": ch.get("variantTitle") or "Default",
                        "assetId": aid,
                        "rarity": ch.get("rarity", ""),
                        "attribute": ch.get("attribute", ""),
                        "role": ch.get("role", ""),
                        "combatType": ch.get("combatType", ""),
                        "position": ch.get("position", ""),
                        "cardArtKey": card_art_key,
                        "keyArtKey": key_art_key,
                        "iconKey": icon_key,
                        "portraitKey": portrait_key,
                        "spineCardKey": spine_card_key,
                        "spineStandKey": spine_stand_key,
                        "spineSkillKey": spine_skill_key,
                        "spineCockpitKey": spine_cockpit_key,
                        "spineSdKey": spine_sd_key,
                        "hcgSpineKey": hcg_spine_key,
                        "hcgSpineKeys": hcg_spine_keys,
                        "adultCgKey": adult_cg_key,
                        "storySceneId": ep_match.get("storySceneId", ""),
                        "cgStorySceneId": ep_match.get("cgStorySceneId", ""),
                        "storyTitle": ep_match.get("storyTitle", ""),
                        "stats": stats_obj,
                    }
                )

        # Build unique name-token -> baseId lookup (unambiguous first names >= 3 chars & surnames >= 4 chars)
        # so both scene SpeakerNames and uncached Memory Card quotes/titles resolve accurately (including 2-heroine cards).
        _name_tok_hits: Dict[str, List[str]] = {}
        for bid_k, h_obj in hubs_map.items():
            _check_cancel()
            nm = (h_obj.get("name") or "").strip()
            if not nm or "&" in nm:
                continue
            parts_nm = [re.sub(r"[^a-z]", "", p.lower()) for p in re.split(r"[\s/()]+", nm) if p.strip()]
            for idx_p, tok in enumerate(parts_nm):
                if (idx_p == 0 and len(tok) >= 3) or (idx_p > 0 and len(tok) >= 4):
                    if bid_k not in _name_tok_hits.setdefault(tok, []):
                        _name_tok_hits[tok].append(bid_k)
        # Filter common English words that could collide with short 3-letter names
        _stop_toks = {"the", "and", "for", "you", "her", "his", "she", "are", "all", "new", "day", "one", "two", "may", "can", "way", "out", "now", "our"}
        unique_name_to_bid = {
            tok: bids[0]
            for tok, bids in _name_tok_hits.items()
            if len(bids) == 1 and tok not in _stop_toks
        }

        # Build strict NPC name lookup by exact assetId ONLY (e.g. "n10009" -> "Claudia Vagner").
        # NEVER guess NPC ownership by matching random title words against boss/variant names!
        npc_name_by_asset: Dict[str, str] = {}
        for n_aid, n_obj in (npc_profiles or {}).items():
            n_nm = str((n_obj or {}).get("name") or "").strip()
            if not n_nm or ":" in n_nm or '"' in n_nm:
                continue
            npc_name_by_asset[str(n_aid)] = n_nm

        # Auto-discover display names for unreleased/new numeric characters (e.g. 151, 160, 161, 164)
        # appearing in any EN or JP scene frame while not yet in `bases`.
        discovered_unreleased_char_names: Dict[str, str] = {}
        for _d_sid, _d_frs in _all_discovery_scene_items():
            for _fr_u in _d_frs:
                _cfg_u = _fr_u.get("config") or {}
                _ph_u = _cfg_u.get("Phrase") or {}
                _spk_u = re.sub(r"</?(?:color|material|size)[^>]*>", "", str(_ph_u.get("SpeakerName") or ""), flags=re.I).strip()
                if not _spk_u or _spk_u.startswith("%") or _spk_u in ("???", "？？？", "一同"):
                    continue
                _spks_u = [s for s in (_ph_u.get("Speakers") or []) if isinstance(s, int) and 1 <= s <= 5]
                if len(_spks_u) == 1:
                    _slot_u = _cfg_u.get(f"Character{_spks_u[0]}") or {}
                    _aid_u = str(_slot_u.get("AssetId") or "").strip()
                    if len(_aid_u) >= 6 and _aid_u[:3].isdigit() and _aid_u[:3] not in bases:
                        _ubid = _aid_u[:3]
                        # Prefer Latin/English speaker name if available; otherwise keep first JP speaker name
                        _prev_u = discovered_unreleased_char_names.get(_ubid, "")
                        if not _prev_u or (re.search(r"[A-Za-z]", _spk_u) and not re.search(r"[A-Za-z]", _prev_u)):
                            discovered_unreleased_char_names[_ubid] = _spk_u

        def _extract_scene_npc_names(sid_val: str) -> List[str]:
            """Extract starring NPC names (e.g. Claudia Vagner from n10009) from EN or JP scene frames."""
            if not sid_val:
                return []
            frs = _frames_for_discovery(sid_val)
            if not frs:
                return []
            counts: Dict[str, int] = {}
            order_seen: List[str] = []
            for fr_m in frs:
                cfg_m = fr_m.get("config") or {}
                for ck_m in ("Character1", "Character2", "Character3", "Character4", "Character5", "Cockpit1", "Cockpit2", "Cockpit3", "Cockpit4", "Cockpit5", "HiddenCharacter"):
                    ca_m = str((cfg_m.get(ck_m) or {}).get("AssetId") or "").strip()
                    if ca_m in npc_name_by_asset:
                        nm_n = npc_name_by_asset[ca_m]
                        # Skip male protagonist cameos like Takeru (n10005) when female NPCs/heroines exist
                        if nm_n not in counts:
                            order_seen.append(nm_n)
                        counts[nm_n] = counts.get(nm_n, 0) + 1
            if not counts:
                return []
            return sorted(order_seen, key=lambda n: (-counts[n], order_seen.index(n)))

        def _extract_scene_cast_bids(sid_val: str) -> List[str]:
            """Extract starring character baseIds from EN or JP scene frames (prioritizing speaker frequency & non-NPC assets)."""
            if not sid_val:
                return []
            frs = _frames_for_discovery(sid_val)
            if not frs:
                return []
            counts: Dict[str, int] = {}
            order_seen: List[str] = []
            def _add_bid(b_str: str, weight: int = 1):
                if b_str and b_str in hubs_map:
                    if b_str not in counts:
                        order_seen.append(b_str)
                    counts[b_str] = counts.get(b_str, 0) + weight

            for fr_m in frs:
                cfg_m = fr_m.get("config") or {}
                ph_m = cfg_m.get("Phrase") or {}
                log_aid = str(ph_m.get("LogCharacterAssetId") or "").strip()
                if len(log_aid) >= 6 and log_aid[:3].isdigit():
                    _add_bid(log_aid[:3], 3)
                spk_raw = str(ph_m.get("SpeakerName") or "").strip()
                if spk_raw and not spk_raw.startswith("%"):
                    for w_s in re.findall(r"[a-zA-Z]{3,}", spk_raw.lower()):
                        if w_s in unique_name_to_bid:
                            _add_bid(unique_name_to_bid[w_s], 2)
                for ck_m in ("Character1", "Character2", "Character3", "Character4", "Character5", "Cockpit1", "Cockpit2", "Cockpit3", "Cockpit4", "Cockpit5", "HiddenCharacter"):
                    cv_m = cfg_m.get(ck_m) or {}
                    ca_m = str(cv_m.get("AssetId") or "").strip()
                    if len(ca_m) >= 6 and ca_m[:3].isdigit():
                        _add_bid(ca_m[:3], 1)
            if not counts:
                return []
            # Return starring cast sorted by presence weight (if > 4 cameo characters appear in a group intro,
            # keep those with at least 20% of the lead's presence so group cameos don't pollute unrelated hubs).
            max_w = max(counts.values())
            if len(order_seen) <= 4:
                return sorted(order_seen, key=lambda b: (-counts[b], order_seen.index(b)))
            keep = [b for b in order_seen if counts[b] >= max(2, int(max_w * 0.25))]
            return sorted(keep or order_seen[:2], key=lambda b: (-counts[b], order_seen.index(b)))

        # Build 500xxx memory episode -> starring baseIds + NPC cast + TMB stills + exact tag=183/frame HCG lookup
        mem_ep_by_asset: Dict[str, dict] = {}
        mem_ep_by_eid: Dict[int, dict] = {}
        for ep in episodes.values():
            eid_int = int(ep["id"])
            if eid_int // 10000 != 50:
                continue
            ep_aid = str(ep.get("assetId") or "").strip()
            ep_info = _ep_scenes_info(ep)
            ep_acg_aids: List[str] = list(acg_by_ep.get(eid_int, []))
            ep_still_aids: List[str] = []
            for sid_m in (ep_info.get("storySceneId"), ep_info.get("cgStorySceneId")):
                if not sid_m:
                    continue
                for fr_m in _frames_for_discovery(sid_m):
                    bg_m = (fr_m.get("config") or {}).get("Background") or {}
                    bg_t = bg_m.get("Type")
                    ba_m = str(bg_m.get("AssetId") or "").strip()
                    if not ba_m:
                        continue
                    if bg_t == 2 and ba_m not in ep_acg_aids:
                        ep_acg_aids.append(ba_m)
                    elif bg_t == 4 and ba_m not in ep_still_aids:
                        ep_still_aids.append(ba_m)
            # Prioritize adult H-CG scene (cgStorySceneId, e.g. 50000902) because it stars the exact 1-2 heroines
            # featured in the Memory Card, rather than group cameos in the intro scene (50000901).
            ep_bids = _extract_scene_cast_bids(ep_info.get("cgStorySceneId") or "")
            if not ep_bids:
                ep_bids = _extract_scene_cast_bids(ep_info.get("storySceneId") or "")
            ep_npcs = _extract_scene_npc_names(ep_info.get("cgStorySceneId") or "")
            if not ep_npcs:
                ep_npcs = _extract_scene_npc_names(ep_info.get("storySceneId") or "")
            rec_m = {
                "epId": eid_int,
                "ep": ep_info,
                "acgAssetIds": ep_acg_aids,
                "stillAssetIds": ep_still_aids,
                "baseIds": ep_bids,
                "npcNames": ep_npcs,
            }
            mem_ep_by_eid[eid_int] = rec_m
            if ep_aid:
                mem_ep_by_asset[ep_aid] = rec_m

        seen_mc_per_bid: Dict[str, set] = {}
        hcg_spine_to_mc: Dict[str, Tuple[List[str], dict]] = {}
        mc_resolved_bids_by_id: Dict[str, List[str]] = {}
        mc_resolved_bids_by_asset: Dict[str, List[str]] = {}
        mc_npc_names_by_id: Dict[str, List[str]] = {}
        mc_npc_names_by_asset: Dict[str, List[str]] = {}
        unique_mcs: Dict[str, dict] = {}
        for mc in md.get("memory_cards", {}).values():
            mc_id_s = str(mc.get("id") or "")
            if mc_id_s and mc_id_s not in unique_mcs:
                unique_mcs[mc_id_s] = mc

        # Scan all scenes for in-scene Memory/Event CG stills (Background.Type == 4, e.g. TMB/10039)
        # and episodes referencing thumbAssetId='m<aid>' so every event/story still resolves its starring
        # heroine(s), episode title, and Main/Event Story sub-category automatically without hardcoding.
        ep_by_scene_id: Dict[str, dict] = {}
        ep_by_thumb_mem: Dict[str, dict] = {}
        for ep in episodes.values():
            ep_i_s = str(ep.get("id") or "")
            for s_cand in (str(ep.get("storySceneId") or ""), str(ep.get("cgStorySceneId") or ""), f"{ep_i_s}01" if ep_i_s else ""):
                if s_cand and s_cand not in ep_by_scene_id:
                    ep_by_scene_id[s_cand] = ep
            th_raw = str(ep.get("thumbAssetId") or "").strip()
            if th_raw.startswith("m") and th_raw[1:].isdigit():
                ep_by_thumb_mem.setdefault(th_raw[1:], ep)

        def _extract_frames_cast_bids(frs_list: List[dict]) -> List[str]:
            counts: Dict[str, int] = {}
            order_seen: List[str] = []
            def _add(b_str: str, w: int):
                if b_str and b_str in hubs_map:
                    if b_str not in counts:
                        order_seen.append(b_str)
                    counts[b_str] = counts.get(b_str, 0) + w
            for fr_m in frs_list:
                cfg_m = fr_m.get("config") or {}
                ph_m = cfg_m.get("Phrase") or {}
                log_aid = str(ph_m.get("LogCharacterAssetId") or "").strip()
                if len(log_aid) >= 6 and log_aid[:3].isdigit():
                    _add(log_aid[:3], 4)
                spk_raw = str(ph_m.get("SpeakerName") or "").strip()
                if spk_raw and not spk_raw.startswith("%"):
                    for w_s in re.findall(r"[a-zA-Z]{3,}", spk_raw.lower()):
                        if w_s in unique_name_to_bid:
                            _add(unique_name_to_bid[w_s], 3)
                for ck_m in ("Character1", "Character2", "Character3", "Character4", "Character5", "Cockpit1", "Cockpit2", "Cockpit3", "Cockpit4", "Cockpit5", "HiddenCharacter"):
                    cv_m = cfg_m.get(ck_m) or {}
                    ca_m = str(cv_m.get("AssetId") or "").strip()
                    if len(ca_m) >= 6 and ca_m[:3].isdigit():
                        _add(ca_m[:3], 1)
            if not counts:
                return []
            max_w = max(counts.values())
            keep = [b for b in order_seen if counts[b] >= max(3, int(max_w * 0.35))]
            return sorted(keep or order_seen[:2], key=lambda b: (-counts[b], order_seen.index(b)))

        def _infer_story_subgroup_from_ep(ep_obj: Optional[dict], sid_val: str = "") -> str:
            if ep_obj:
                ch_i = int(ep_obj.get("chapterId") or 0)
                ep_i = int(ep_obj.get("id") or 0)
                if 200000 <= ch_i < 300000 or ep_i // 10000 == 20:
                    return "event_story"
                if (0 < ch_i < 200000) or ep_i // 10000 == 10:
                    return "main_story"
            if sid_val.isdigit() and len(sid_val) >= 8:
                if sid_val.startswith("20"):
                    return "event_story"
                if sid_val.startswith("10"):
                    return "main_story"
            return ""

        bg_still_meta_by_aid: Dict[str, dict] = {}
        for sid_sc, frs_sc in _all_discovery_scene_items():
            # Skip Chapter Recap / Digest scenes (710xxxxx, e.g. 71000004..06) which flash unrelated
            # Memory Card stills while narrating an entire chapter's 5-7 character cast.
            if sid_sc.isdigit() and sid_sc.startswith("71"):
                continue
            still_groups: Dict[str, List[dict]] = {}
            for fr_sc in frs_sc:
                bg_sc = (fr_sc.get("config") or {}).get("Background") or {}
                if bg_sc.get("Type") == 4 and bg_sc.get("AssetId"):
                    aid_sc = str(bg_sc["AssetId"]).strip()
                    if aid_sc:
                        still_groups.setdefault(aid_sc, []).append(fr_sc)
            if not still_groups:
                continue
            ep_sc = ep_by_scene_id.get(sid_sc)
            if not ep_sc and sid_sc.isdigit() and len(sid_sc) >= 8:
                ep_sc = episodes.get(sid_sc[:-2])
            for aid_sc, aid_frs in still_groups.items():
                ep_use = ep_sc or ep_by_thumb_mem.get(aid_sc)
                bids_sc = _extract_frames_cast_bids(aid_frs)
                if not bids_sc:
                    cand_scene_bids = _extract_scene_cast_bids(sid_sc)
                    # Only fall back to full-scene cast when it is focused (<= 2 starring heroines)
                    if len(cand_scene_bids) <= 2:
                        bids_sc = cand_scene_bids
                sg_sc = _infer_story_subgroup_from_ep(ep_use, sid_sc)
                ch_id_sc = int((ep_use or {}).get("chapterId") or 0)
                sub_sc = sub_chapters.get(str(ch_id_sc)) if ch_id_sc else None
                ep_tit_sc = (
                    (ep_use.get("subtitle") or ep_use.get("title") or "")
                    if ep_use
                    else ""
                )
                prev_m = bg_still_meta_by_aid.get(aid_sc)
                # Prefer event/main story episode match or richer cast match
                if not prev_m or (sg_sc and not prev_m.get("storySubGroup")) or (bids_sc and not prev_m.get("baseIds")):
                    bg_still_meta_by_aid[aid_sc] = {
                        "assetId": aid_sc,
                        "sceneId": sid_sc,
                        "episodeId": int((ep_use or {}).get("id") or 0),
                        "episodeTitle": ep_tit_sc,
                        "chapterId": ch_id_sc,
                        "chapterTitle": (sub_sc.get("title") or "") if sub_sc else "",
                        "storySubGroup": sg_sc,
                        "baseIds": bids_sc,
                    }

        for aid_th, ep_th in ep_by_thumb_mem.items():
            if aid_th in bg_still_meta_by_aid:
                continue
            ep_th_info = _ep_scenes_info(ep_th)
            sid_th = ep_th_info.get("storySceneId") or ""
            if sid_th.isdigit() and sid_th.startswith("71"):
                continue
            cand_th_bids = _extract_scene_cast_bids(sid_th) if sid_th else []
            bids_th = cand_th_bids if len(cand_th_bids) <= 2 else []
            ch_id_th = int(ep_th.get("chapterId") or 0)
            sub_th = sub_chapters.get(str(ch_id_th)) if ch_id_th else None
            bg_still_meta_by_aid[aid_th] = {
                "assetId": aid_th,
                "sceneId": sid_th,
                "episodeId": int(ep_th.get("id") or 0),
                "episodeTitle": ep_th.get("subtitle") or ep_th.get("title") or "",
                "chapterId": ch_id_th,
                "chapterTitle": (sub_th.get("title") or "") if sub_th else "",
                "storySubGroup": _infer_story_subgroup_from_ep(ep_th, sid_th),
                "baseIds": bids_th,
            }

        # Exact MasterData tag=37 category/rarity mapping (verified against tag=183 & tag=53):
        #   r[1]==1 (10xxx, s200xxx) => SR Memory
        #   r[1]==2 (20xxx, c<charAssetId>) => Character Bond Memory (inherits SSR from parent Character Card)
        #   r[1]==3 (30xxx, s300xxx) => SSR Memory
        # Build Squad/Team lookup for Group Memory Cards (e.g. "Chaos Maiden", "Sirius Sugar", "Treble Quintet", "Krasna")
        team_members_by_tid: Dict[str, List[str]] = {}
        for bid_k, h_obj in hubs_map.items():
            # Skip alt-duplicate / merged duo internal bases (155, 500, 501, or "&" duo entries)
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

        all_memory_cards: List[dict] = []
        mc_payload_by_asset: Dict[str, dict] = {}
        mc_group_by_asset: Dict[str, Tuple[str, str]] = {}
        for mc in unique_mcs.values():
            _check_cancel()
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
                mem_ep_by_asset.get(mc_id_s) or (mem_ep_by_asset.get(mc_aid) if mc_aid not in unique_mcs else None)
            )
            still_match = None if is_char_bond_mem else bg_still_meta_by_aid.get(mc_aid)

            # Resolve linked Episode & H-CG assets first so we know accurately whether this card has H-CG
            if is_char_bond_mem:
                mc_ep = (
                    (char_ep_by_cid.get(int(mc_aid)) if mc_aid.isdigit() else None)
                    or (adult_ep_by_asset.get(f"c{mc_aid}") if mc_aid else None)
                    or {}
                )
                mc_ep_acg_aids = acg_by_ep.get(int(mc_ep.get("episodeId") or 0), [])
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
                    or mc_ep_by_ref.get(mc_id_s)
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
                mc_adult_cg = next(
                    (f"TCBX/{a}" for a in acg_aids if f"TCBX/{a}" in resolved_keys),
                    "",
                )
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

            # Squad / Group Memory Card (no H-CG, depicts an entire squad like Chaos Maiden / Sirius Sugar / Treble Quintet)
            if not is_char_bond_mem and not has_mc_hcg and not target_bids:
                sq_hit = _match_squad_memory(title_low, quote_low)
                if sq_hit:
                    group_team_id, group_team_name, g_mems = sq_hit
                    is_group_card = True
                    target_bids.extend(g_mems)

            if not target_bids and mep_match and mep_match["baseIds"]:
                target_bids.extend(mep_match["baseIds"])
            # Only trust Event/Story background-still cast when it is strictly a 1-heroine solo scene.
            # Multi-speaker event scenes (e.g. all 5 Sirius Sugar girls talking over TMB/10015 "See You Anew")
            # are ensemble dialogue casts, NOT the Memory Card owner list, and previously duplicated solo cards
            # across unrelated character hubs.
            if not target_bids and still_match and len(still_match.get("baseIds") or []) == 1:
                target_bids.extend(still_match["baseIds"])
            if not target_bids and not is_char_bond_mem and not is_group_card:
                ep_sub_low = ((mep_match or {}).get("ep", {}).get("storyTitle") or "").lower()
                # Exclude negative / possessive-object mentions (e.g. "from Gina", "Is Julia's") so cards like
                # "Keep It a Secret from Gina" or "Liu Is Julia's…" don't duplicate onto secondary mentioned heroines
                clean_title = re.sub(
                    r"\b(?:from|is|for|with|about)\s+[a-z]+(?:'s|’s)?\b",
                    "",
                    f"{title_low} {ep_sub_low}",
                )
                for tok, b_hit in unique_name_to_bid.items():
                    if re.search(rf"\b{re.escape(tok)}(?:'s|’s|s)?\b", clean_title) and b_hit not in target_bids:
                        target_bids.append(b_hit)
                # Only match quote text when it is strictly 3rd-person narrator text (never 1st/2nd-person dialogue
                # where one heroine mentions another heroine, e.g. Julia mentioning "Cuilan's octopus sausages")
                if not target_bids and quote_low and not re.search(r"\b(i|i'm|i'll|i've|my|me|we|we're|you|your)\b", quote_low):
                    for tok, b_hit in unique_name_to_bid.items():
                        if re.search(rf"\b{re.escape(tok)}(?:'s|’s|s)?\b", quote_low) and b_hit not in target_bids:
                            target_bids.append(b_hit)
            # Resolve NPC starring cast STRICTLY from verified episode script asset IDs (e.g. Claudia Vagner n10009
            # in Proof of Grit / TMB/10017). Never guess NPC owners from title keywords — leave unattributed if unknown.
            target_npcs: List[str] = []
            if not target_bids and not is_char_bond_mem and not is_group_card:
                for nm_n in (mep_match or {}).get("npcNames") or []:
                    if nm_n and ":" not in nm_n and '"' not in nm_n and nm_n not in target_npcs:
                        target_npcs.append(nm_n)

            # Minimal verified solo-owner fallback ONLY when MasterData, EN/JP scene script, NPC cast,
            # solo still, and title/quote all lack a match. NEVER overrides NPC-starred cards (like Claudia).
            if not target_bids and not target_npcs and not is_char_bond_mem and not is_group_card:
                _verified_solo_mc_bid = {
                    "10012": "104",  # See You Anew (TMB/10015) -> Shirona Ichijo
                    "10016": "141",  # Bumbling Chairwoman (TMB/10019) -> Carina Gentile
                    "10026": "147",  # Keep It a Secret from Gina (TMB/10028) -> Nina Mishina
                    "10029": "117",  # From the Child I Used to Be (TMB/10031) -> Evi Leenhardt
                }.get(mc_id_s)
                if _verified_solo_mc_bid and _verified_solo_mc_bid in hubs_map:
                    target_bids.append(_verified_solo_mc_bid)
            if target_bids:
                mc_resolved_bids_by_id[mc_id_s] = list(target_bids)
                if mc_aid:
                    mc_resolved_bids_by_asset[mc_aid] = list(target_bids)
                if mep_match:
                    mep_match["resolvedBaseIds"] = list(target_bids)
            if target_npcs:
                mc_npc_names_by_id[mc_id_s] = list(target_npcs)
                if mc_aid:
                    mc_npc_names_by_asset[mc_aid] = list(target_npcs)
                if mep_match:
                    mep_match["resolvedNpcNames"] = list(target_npcs)
            if is_group_card and mc_aid:
                mc_group_by_asset[mc_aid] = (group_team_id, group_team_name)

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
            all_memory_cards.append(dict(mc_payload))
            if mc_aid:
                mc_payload_by_asset[mc_aid] = mc_payload
            for sp_k_mc in mc_hcg_spines:
                if sp_k_mc not in hcg_spine_to_mc:
                    hcg_spine_to_mc[sp_k_mc] = (list(target_bids), dict(mc_payload))
            if not target_bids:
                continue
            for sb in target_bids:
                seen = seen_mc_per_bid.setdefault(sb, set())
                dedup_k = mc_id_s or mc_aid
                if dedup_k in seen:
                    continue
                seen.add(dedup_k)
                hubs_map[sb]["memoryCards"].append(dict(mc_payload))

        # Auto-synthesize Memory Cards for unlinked 50xxxx Memory Episodes (e.g. 500024 "Unforgettable" -> TMB/10018 + SBSX/s200016)
        # whose tag=37 memory_cards row is absent in EN MasterData yet whose scenes/art/H-CG exist in R2 / scenes-jp!
        linked_mem_scene_ids: Set[str] = set()
        for existing_mc in all_memory_cards:
            for s_k in ("storySceneId", "cgStorySceneId", "episodeSceneId"):
                sv = str(existing_mc.get(s_k) or "").strip()
                if sv:
                    linked_mem_scene_ids.add(sv)

        for eid_u, mrec_u in sorted(mem_ep_by_eid.items()):
            ep_u = mrec_u.get("ep") or {}
            st_sid = str(ep_u.get("storySceneId") or "").strip()
            cg_sid = str(ep_u.get("cgStorySceneId") or "").strip()
            if (st_sid and st_sid in linked_mem_scene_ids) or (cg_sid and cg_sid in linked_mem_scene_ids):
                continue
            still_aids_u = [a for a in (mrec_u.get("stillAssetIds") or []) if f"TMB/{a}" in resolved_keys]
            acg_aids_u = list(mrec_u.get("acgAssetIds") or [])
            hcg_spines_u = [f"SBSX/{a}" for a in acg_aids_u if f"SBSX/{a}" in resolved_keys]
            adult_cg_u = next((f"TCBX/{a}" for a in acg_aids_u if f"TCBX/{a}" in resolved_keys), "")
            has_script_u = bool(_frames_for_discovery(st_sid) or _frames_for_discovery(cg_sid))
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
            all_memory_cards.append(dict(synth_mc))
            if mc_aid_u:
                mc_payload_by_asset.setdefault(mc_aid_u, synth_mc)
                memory_cards_by_asset.setdefault(
                    mc_aid_u,
                    {"id": synth_id, "assetId": mc_aid_u, "rarity": rar_num_u, "title": title_u, "singleBaseId": 0},
                )
                if bids_u:
                    mc_resolved_bids_by_asset[mc_aid_u] = list(bids_u)
                if npcs_u:
                    mc_npc_names_by_asset[mc_aid_u] = list(npcs_u)
            if bids_u:
                mc_resolved_bids_by_id[synth_id] = list(bids_u)
                mrec_u["resolvedBaseIds"] = list(bids_u)
            if npcs_u:
                mc_npc_names_by_id[synth_id] = list(npcs_u)
                mrec_u["resolvedNpcNames"] = list(npcs_u)
            for sp_k_u in hcg_spines_u:
                if sp_k_u not in hcg_spine_to_mc:
                    hcg_spine_to_mc[sp_k_u] = (list(bids_u), dict(synth_mc))
            for sb_u in bids_u:
                seen_u = seen_mc_per_bid.setdefault(sb_u, set())
                if synth_id not in seen_u:
                    seen_u.add(synth_id)
                    hubs_map[sb_u]["memoryCards"].append(dict(synth_mc))

        def _resolve_spine_thumb_key(pref: str, stem_s: str, char_aid_s: str, bid_s: Optional[str]) -> str:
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
            if bid_s and bid_s in hubs_map:
                for ck in (f"TMB/{bid_s}301", f"ICV/{bid_s}301", f"ICV/{bid_s}201", f"ICV/{bid_s}101"):
                    if ck in resolved_keys:
                        return ck
            return ""

        # 1. Index Spines with exact Roles, Character Hubs & Native Audio capabilities
        spines: List[dict] = []
        for key, loc in unique_keys.items():
            _check_cancel()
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
            mem_info = memories_by_asset.get(base_digits) if base_digits else None
            adult_info = adult_by_asset.get(stem)
            ep_info = episodes.get(str(adult_info["episodeId"])) if adult_info else None
            mg_info = minigame_chars.get(stem)
            npc_info = npc_profiles.get(stem) if is_npc else None
            alt_info = alt_forms.get(stem) if is_npc else None
            mc_link = hcg_spine_to_mc.get(key)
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
            elif base_digits and len(base_digits) >= 3 and base_digits[:3] in discovered_unreleased_char_names:
                label = discovered_unreleased_char_names[base_digits[:3]]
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

            # Match Episode audio IDs if H-CG Spine has an AdultCG Episode
            linked_scene_ids: List[str] = []
            if adult_info and adult_info.get("episodeId"):
                for sid in episode_scene_ids.get(adult_info["episodeId"], []):
                    if sid in scene_audio_map:
                        linked_scene_ids.append(sid)

            # Match Unit SFX keys ONLY for playable battle/cut-in/CG/cockpit units (never enemies/NPC/SCS/SSD/SAS)
            sfx_keys: List[str] = []
            if bid and base_digits and prefix not in ("SCS", "SSD", "SAS"):
                sfx_keys = list(se_by_digits.get(base_digits, []))
                if not sfx_keys and base_digits.isdigit() and len(base_digits) >= 6:
                    sfx_keys = list(se_by_digits.get(base_digits[:4] + "01", []))

            spine_thumb_key = (
                (mc_link_obj.get("artKey") if (mc_link_obj and mc_link_obj.get("artKey") in resolved_keys) else "")
                or _resolve_spine_thumb_key(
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

        spine_by_char: Dict[str, List[str]] = {}
        for sp in spines:
            cid = sp["charAssetId"]
            if cid:
                spine_by_char.setdefault(cid, []).append(sp["key"])

        # Attach Voice Groups to Character Hubs
        voice_bucket_names = {
            "ASCS": "Home & Lounge",
            "ASS": "Special",
            "ASCB": "Battle",
            "ASCM": "Expressions",
            "ASTM": "Talk",
        }
        for vg in voice_groups:
            bid = vg.get("baseId")
            if bid and bid in hubs_map:
                bkt_lbl = voice_bucket_names.get(vg["bucket"], vg["bucket"])
                var_title = next(
                    (v.get("title") for v in hubs_map[bid]["variants"] if str(v.get("assetId")) == str(vg["groupId"]) and v.get("title")),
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

        # 2. Master Scenes

        def _extract_scene_frame_assets(sc_frames: List[dict]) -> List[str]:
            found: List[str] = []
            for fr in sc_frames:
                cfg = fr.get("config") or {}
                bg = cfg.get("Background") or {}
                bg_type = bg.get("Type")
                bg_aid = str(bg.get("AssetId") or "").strip()
                if bg_aid and bg_aid not in ("#REF!", "#VALUE!"):
                    bg_cands: List[str] = []
                    if bg_type == 2:
                        bg_cands = [f"SBSX/{bg_aid}"]
                    elif bg_type == 1:
                        bg_cands = [f"SBC/{bg_aid}", f"SBSX/{bg_aid}", f"SCS/{bg_aid}"]
                    for cand in bg_cands:
                        if cand in resolved_keys and cand not in found:
                            found.append(cand)
                            break
                for slot_pref in ("Character", "Cockpit"):
                    for i in range(1, 6):
                        slot = cfg.get(f"{slot_pref}{i}")
                        if not isinstance(slot, dict):
                            continue
                        aid = str(slot.get("AssetId") or "").strip()
                        if not aid or aid == "0":
                            continue
                        order = (
                            [f"SCS/{aid}", f"SCS/{aid}s", f"SCBS/{aid}", f"SBSX/c{aid}"]
                            if slot_pref == "Character"
                            else [f"SCBS/{aid}", f"SCS/{aid}", f"SCS/{aid}s", f"SBC/{aid}"]
                        )
                        for cand in order:
                            if cand in resolved_keys:
                                if cand not in found:
                                    found.append(cand)
                                break
            return found

        heroine_by_episode: Dict[int, str] = {}
        for hs in md.get("home_scenarios", {}).values():
            ep_id = hs.get("episodeId")
            ch_info = chars_by_id.get(hs.get("charId", 0), {})
            if ep_id and ch_info.get("assetId"):
                heroine_by_episode[ep_id] = ch_info["assetId"]

        def _resolve_scene_frame_voice_keys(sc_frames: List[dict], sid_val: str) -> List[str]:
            """Extract and resolve playable voice keys from SceneFrameMaster frames when folder lookup misses."""
            out_keys: List[str] = []
            for fr in sc_frames:
                cfg = fr.get("config") or {}
                phrase = cfg.get("Phrase") or {}
                bg = cfg.get("Background") or {}
                sp_char_id = ""
                for sp_num in phrase.get("Speakers") or []:
                    if isinstance(sp_num, int) and sp_num > 0:
                        slot_name = f"Character{sp_num}" if sp_num <= 5 else f"Cockpit{sp_num - 5}"
                        slot = cfg.get(slot_name) or {}
                        m_dig = re.search(r"(\d{6})", str(slot.get("AssetId") or ""))
                        if m_dig:
                            sp_char_id = m_dig.group(1)
                            break
                if not sp_char_id:
                    for cand_aid in (
                        str(phrase.get("LogCharacterAssetId") or ""),
                        str((cfg.get("HiddenCharacter") or {}).get("AssetId") or ""),
                        str((cfg.get("Character1") or {}).get("AssetId") or ""),
                        str((cfg.get("Cockpit1") or {}).get("AssetId") or ""),
                    ):
                        m_dig = re.search(r"(\d{6})", cand_aid)
                        if m_dig:
                            sp_char_id = m_dig.group(1)
                            break

                raw_vids = list(phrase.get("VoiceAssetIds") or [])
                if bg.get("VoiceAssetId"):
                    raw_vids.append(str(bg["VoiceAssetId"]))
                expanded: List[str] = []
                for vid in raw_vids:
                    v = str(vid).strip()
                    if not v or v in ("#REF!", "#VALUE!") or v.endswith("/") or v.endswith("/0"):
                        continue
                    if "." in v and not v.lower().endswith((".ogg", ".wav")):
                        expanded.extend(p.strip() for p in re.split(r"\.(?=\d+/)", v) if p.strip())
                    else:
                        expanded.append(v)

                for v in expanded:
                    if not v or v.endswith("/") or v.endswith("/0"):
                        continue
                    cands: List[str] = []
                    if v.startswith("/") and sp_char_id:
                        cands.extend([f"ASCM/{sp_char_id}{v}.ogg", f"ASCM/{sp_char_id}{v}"])
                    if v.startswith("c") and "/" in v:
                        cands.extend([f"ASCM/{v[1:]}.ogg", f"ASCM/{v[1:]}"])
                    cands.extend([
                        v, f"{v}.ogg", f"ASA/{v}", f"ASA/{v}.ogg",
                        f"{sid_val}/{v}", f"{sid_val}/{v}.ogg",
                        f"ASA/{sid_val}/{v}", f"ASA/{sid_val}/{v}.ogg",
                        f"ASCM/{v}", f"ASCM/{v}.ogg",
                    ])
                    hit = next((ck for ck in cands if ck in resolved_keys), None)
                    if hit and hit not in out_keys:
                        out_keys.append(hit)
            return out_keys

        scenes_list: List[dict] = []
        known_scene_ids = set()
        for sid, sc in md.get("scenes", {}).items():
            _check_cancel()
            known_scene_ids.add(sid)
            ep = episodes.get(str(sc["episodeId"]), {})
            sub_ch = sub_chapters.get(str(ep.get("chapterId", 0)), {})
            ch = (
                chapters.get(str(sub_ch.get("chapterGroupId", 0)), {})
                or chapters.get(str(sub_ch.get("assetId", "")), {})
                or chapters.get(str(ep.get("chapterId", 0)), {})
            )
            sub_aid = str(sub_ch.get("assetId") or "").strip()
            part_cover_key = f"TMCB/{sub_aid}" if sub_aid and f"TMCB/{sub_aid}" in resolved_keys else ""
            audio_tracks = list(scene_audio_map.get(sid, []))
            en_frames = md.get("scene_frames", {}).get(sid)
            jp_frames = jp_frames_map.get(sid)
            full_frames = en_frames or jp_frames
            script_locale = "en" if en_frames else ("jp" if jp_frames else "")
            if full_frames:
                for vk in _resolve_scene_frame_voice_keys(full_frames, sid):
                    if vk not in audio_tracks:
                        audio_tracks.append(vk)

            suggested_spines: List[str] = []
            if full_frames:
                suggested_spines = _extract_scene_frame_assets(full_frames)

            linked_bid: Optional[str] = None
            for acg in adult_by_asset.values():
                if acg.get("episodeId") == sc["episodeId"]:
                    linked_bid = _infer_base_id(acg["assetId"], chars_by_asset, bases, prefix="SBSX")
                    acg_d = _extract_char_digits(acg["assetId"], prefix="SBSX")
                    for cg_key in (f"SBSX/{acg['assetId']}", f"SCS/{acg_d}" if acg_d else ""):
                        if cg_key and cg_key in resolved_keys and cg_key not in suggested_spines:
                            suggested_spines.append(cg_key)
            h_aid = heroine_by_episode.get(sc["episodeId"]) or ep.get("charMasterId") or ep.get("assetId", "")
            if h_aid:
                if not linked_bid:
                    linked_bid = _infer_base_id(h_aid, chars_by_asset, bases)
                if h_aid in spine_by_char:
                    for sk in spine_by_char[h_aid]:
                        if sk.startswith(("SCS/", "SCBS/", "SBSX/")) and sk not in suggested_spines:
                            suggested_spines.append(sk)

            is_full_spine = bool(
                full_frames
                and any(
                    ((fr.get("config") or {}).get("Background") or {}).get("Type") in (1, 2)
                    for fr in full_frames
                )
            )
            thumb_key = ""
            ep_thumb = str(ep.get("thumbAssetId") or "").strip()
            if ep_thumb and f"TMET/{ep_thumb}" in resolved_keys:
                thumb_key = f"TMET/{ep_thumb}"
            if not thumb_key and full_frames:
                for fr in full_frames:
                    bg_aid = str(((fr.get("config") or {}).get("Background") or {}).get("AssetId") or "").strip()
                    if not bg_aid or bg_aid in ("#REF!", "#VALUE!"):
                        continue
                    bg_hit = next(
                        (bk for bk in (f"TAB/{bg_aid}", f"TMB/{bg_aid}", f"TCBX/{bg_aid}", f"TSTX/{bg_aid}") if bk in resolved_keys),
                        None,
                    )
                    if bg_hit:
                        thumb_key = bg_hit
                        break
            if not thumb_key and linked_bid and linked_bid in hubs_map:
                thumb_key = hubs_map[linked_bid].get("coverImage") or ""

            sc_obj = {
                "id": sid,
                "title": sc.get("title") or ep.get("subtitle") or ep.get("title") or f"Scene {sid}",
                "episodeId": sc["episodeId"],
                "episodeTitle": ep.get("title", ""),
                "episodeSubtitle": ep.get("subtitle", ""),
                "chapterTitle": (f"{ch.get('title')} — {ch.get('subtitle')}" if ch.get("subtitle") and ch.get("subtitle") != ch.get("title") else ch.get("title", "")),
                "chapterGroupId": int(sub_ch.get("chapterGroupId") or 0) if sub_ch else 0,
                "subChapterId": int(sub_ch.get("id") or 0) if sub_ch else 0,
                "subChapterCode": sub_ch.get("code", "") if sub_ch else "",
                "subChapterTitle": sub_ch.get("title", "") if sub_ch else "",
                "partCoverKey": part_cover_key,
                "order": sc.get("order", 0),
                "isAdult": sc.get("isAdult", False),
                "hasFullScript": bool(full_frames),
                "hasEnScript": bool(en_frames),
                "hasJpScript": bool(jp_frames),
                "scriptLocale": script_locale,
                "isFullSpine": is_full_spine,
                "fullFrameCount": len(full_frames) if full_frames else 0,
                "audioCount": len(audio_tracks),
                "audioTracks": audio_tracks,
                "suggestedSpines": suggested_spines[:8],
                "baseId": linked_bid or "",
                "thumbKey": thumb_key,
            }
            scenes_list.append(sc_obj)
            if linked_bid and linked_bid in hubs_map and (sc_obj["audioCount"] > 0 or sc_obj["hasFullScript"]):
                hubs_map[linked_bid]["scenes"].append(
                    {"id": sid, "title": sc_obj["title"], "audioCount": sc_obj["audioCount"], "isAdult": sc_obj["isAdult"], "hasFullScript": sc_obj["hasFullScript"], "isFullSpine": is_full_spine}
                )

        home_scen_ids = set(md.get("home_scenarios", {}).keys())
        for sid, audio_tracks in scene_audio_map.items():
            if sid in known_scene_ids:
                continue
            known_scene_ids.add(sid)
            orphan_en = md.get("scene_frames", {}).get(sid, [])
            orphan_jp = jp_frames_map.get(sid, [])
            orphan_frames = orphan_en or orphan_jp
            orphan_loc = "en" if orphan_en else ("jp" if orphan_jp else "")
            scenes_list.append(
                {
                    "id": sid,
                    "title": md["home_scenarios"][sid]["title"] if sid in home_scen_ids else f"Voice Scene {sid}",
                    "episodeId": int(sid[:-2]) if (sid.isdigit() and len(sid) == 8 and sid.startswith("50")) else 0,
                    "episodeTitle": "Home Scenario" if sid in home_scen_ids else "Voice Archive",
                    "episodeSubtitle": "",
                    "chapterTitle": "",
                    "order": 9999,
                    "isAdult": sid.endswith("02") and sid.startswith(("40", "50")),
                    "hasFullScript": bool(orphan_frames),
                    "hasEnScript": bool(orphan_en),
                    "hasJpScript": bool(orphan_jp),
                    "scriptLocale": orphan_loc,
                    "isFullSpine": any(((fr.get("config") or {}).get("Background") or {}).get("Type") in (1, 2) for fr in orphan_frames),
                    "fullFrameCount": len(orphan_frames),
                    "audioCount": len(audio_tracks),
                    "audioTracks": audio_tracks,
                    "suggestedSpines": _extract_scene_frame_assets(orphan_frames)[:8] if orphan_frames else [],
                    "baseId": "",
                    "thumbKey": "",
                }
            )

        # Also include any brand-new JP-only scene not yet present in EN MasterData or EN audio map
        for jsid_new, jfrs_new in sorted(jp_frames_map.items()):
            if jsid_new in known_scene_ids:
                continue
            known_scene_ids.add(jsid_new)
            j_eid = int(jsid_new[:-2]) if (jsid_new.isdigit() and len(jsid_new) == 8 and jsid_new.startswith(("10", "20", "40", "50", "61"))) else 0
            j_ep = episodes.get(str(j_eid), {}) if j_eid else {}
            j_audio = _resolve_scene_frame_voice_keys(jfrs_new, jsid_new)
            scenes_list.append(
                {
                    "id": jsid_new,
                    "title": j_ep.get("subtitle") or j_ep.get("title") or f"Scene {jsid_new}",
                    "episodeId": j_eid,
                    "episodeTitle": j_ep.get("title", ""),
                    "episodeSubtitle": j_ep.get("subtitle", ""),
                    "chapterTitle": "",
                    "order": 2 if jsid_new.endswith("02") else 1,
                    "isAdult": bool(
                        (jsid_new.endswith("02") and jsid_new.startswith(("40", "50")))
                        or any(((fr.get("config") or {}).get("Background") or {}).get("Type") == 2 for fr in jfrs_new)
                    ),
                    "hasFullScript": True,
                    "hasEnScript": False,
                    "hasJpScript": True,
                    "scriptLocale": "jp",
                    "isFullSpine": any(((fr.get("config") or {}).get("Background") or {}).get("Type") in (1, 2) for fr in jfrs_new),
                    "fullFrameCount": len(jfrs_new),
                    "audioCount": len(j_audio),
                    "audioTracks": j_audio,
                    "suggestedSpines": _extract_scene_frame_assets(jfrs_new)[:8],
                    "baseId": "",
                    "thumbKey": "",
                }
            )

        scenes_list.sort(
            key=lambda x: (
                0 if x["hasFullScript"] else (1 if x["audioCount"] > 0 else 2),
                _natural_sort_key(x["id"]),
            )
        )

        ascm_by_aid = {
            vg["groupId"]: vg["tracks"][0]
            for vg in voice_groups
            if vg.get("bucket") == "ASCM" and vg.get("tracks")
        }
        for sp in spines:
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

        # 3. Home Scenarios
        home_scenarios_list: List[dict] = []
        for hsid, hs in md.get("home_scenarios", {}).items():
            cid_raw = str(hs.get("charId") or "").strip()
            ch_info = chars_by_id.get(hs.get("charId", 0), {})
            asset_id = ch_info.get("assetId", "")
            if not asset_id and len(cid_raw) == 6 and cid_raw.isdigit():
                asset_id = cid_raw
            bid = str(ch_info["baseId"]) if ch_info else _infer_base_id(hsid, chars_by_asset, bases)
            if not bid and len(cid_raw) >= 3 and cid_raw[:3] in hubs_map:
                bid = cid_raw[:3]
            if not bid and len(cid_raw) >= 3 and cid_raw[:3] in bases:
                bid = cid_raw[:3]
            ep_id_str = str(hs.get("episodeId", ""))
            lines = md.get("home_scenario_lines", {}).get(hsid, [])
            matched_lines = []
            for ln in lines:
                af = ln.get("audioFile", "")
                found_audio = None
                if af:
                    for cand in (
                        f"ASTM/{hsid}/{af}",
                        f"{hsid}/{af}",
                        f"ASA/{hsid}/{af}",
                        f"{ep_id_str}01/{af}" if ep_id_str else "",
                        f"ASA/{ep_id_str}01/{af}" if ep_id_str else "",
                        f"ASCS/{asset_id}/{af}" if asset_id else "",
                        f"ASCM/{asset_id}/{af}" if asset_id else "",
                    ):
                        if cand and cand in resolved_keys:
                            found_audio = cand
                            break
                matched_lines.append({**ln, "audioKey": found_audio})

            hub_info = hubs_map.get(bid or "", {})
            resolved_char_name = (
                ch_info.get("name")
                or hub_info.get("name")
                or (bases.get(bid or "") or {}).get("name")
                or ""
            )
            portrait_key = next(
                (
                    k
                    for k in (
                        f"ICS/{asset_id}" if asset_id else "",
                        f"ICS/{asset_id}s" if asset_id else "",
                        f"ICS/{asset_id[:4]}01" if len(asset_id) == 6 else "",
                        hub_info.get("avatarKey") or "",
                        f"ICV/{asset_id}" if asset_id else "",
                        f"ICV/{asset_id}s" if asset_id else "",
                        f"TMB/{asset_id}" if asset_id else "",
                        f"ICV/{asset_id[:4]}01" if len(asset_id) == 6 else "",
                    )
                    if k and k in resolved_keys
                ),
                hub_info.get("coverImage") or "",
            )
            receive_call_audio = ""
            if asset_id:
                for alt_a in (asset_id, asset_id[:4] + "01" if len(asset_id) == 6 else ""):
                    if not alt_a:
                        continue
                    hit = next(
                        (k for k in (f"ASCS/{alt_a}/ReceiveCall.ogg", f"ASCS/{alt_a}/ReceiveCall") if k in resolved_keys),
                        "",
                    )
                    if hit:
                        receive_call_audio = hit
                        break

            hs_obj = {
                "id": hsid,
                "title": hs.get("title", f"Scenario {hsid}"),
                "charId": hs.get("charId"),
                "baseId": bid or "",
                "charName": resolved_char_name,
                "charVariant": ch_info.get("variantTitle", ""),
                "charAssetId": asset_id,
                "teamName": hub_info.get("teamName", ""),
                "themeColor": hub_info.get("themeColor", "#0092f8"),
                "portraitKey": portrait_key,
                "receiveCallAudioKey": receive_call_audio,
                "episodeId": hs.get("episodeId"),
                "lineCount": len(matched_lines),
                "lines": matched_lines,
                "suggestedSpines": spine_by_char.get(asset_id, []),
            }
            home_scenarios_list.append(hs_obj)
            if bid and bid in hubs_map:
                hubs_map[bid]["homeScenarios"].append({"id": hsid, "title": hs_obj["title"], "lineCount": hs_obj["lineCount"]})
        home_scenarios_list.sort(key=lambda x: _natural_sort_key(x["id"]))

        # 4. Illustrations & Strict Category + Two-Layer Subcategory Attribution
        _check_cancel()
        illustrations: List[dict] = []
        npc_assets: List[dict] = []
        enemy_assets: List[dict] = []
        sub_by_asset = {str(sc.get("assetId") or ""): sc for sc in sub_chapters.values() if sc.get("assetId")}
        hub_ill_seen: Dict[str, set] = {}

        for key in sorted(resolved_keys, key=_natural_sort_key):
            _check_cancel()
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
                # Enemy portrait — NEVER attribute to playable heroines!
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
                npc = npc_profiles.get(stem)
                alt = alt_forms.get(stem)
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
                bg_meta = bgs_by_asset.get(stem) or locs_by_asset.get(stem)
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
                    card = memory_cards_by_asset.get(stem)
                    still_meta = bg_still_meta_by_aid.get(stem)
                    story_sub_group = (still_meta or {}).get("storySubGroup") or ""
                    resolved_bids = []
                    if card:
                        sb = str(card.get("singleBaseId") or 0)
                        if sb in bases and sb not in resolved_bids:
                            resolved_bids.append(sb)
                        for rb in mc_resolved_bids_by_id.get(str(card.get("id") or ""), []):
                            if rb in bases and rb not in resolved_bids:
                                resolved_bids.append(rb)
                    for rb in mc_resolved_bids_by_asset.get(stem, []):
                        if rb in bases and rb not in resolved_bids:
                            resolved_bids.append(rb)
                    # Only fall back to Event Story background-still speakers for non-Memory-Card story stills
                    # (never leak Event Story side speakers onto verified Memory Card illustrations)
                    if not card:
                        for rb in (still_meta or {}).get("baseIds", []):
                            if rb in bases and rb not in resolved_bids:
                                resolved_bids.append(rb)
                    bid = resolved_bids[0] if resolved_bids else None
                    sq_info = mc_group_by_asset.get(stem)
                    npc_names_mc = (
                        mc_npc_names_by_id.get(str(card.get("id") or ""), [])
                        if card
                        else []
                    ) or mc_npc_names_by_asset.get(stem, [])
                    char_names_list = [bases[b]["name"] for b in resolved_bids[:2] if b in bases]
                    if not char_names_list and npc_names_mc:
                        char_names_list = list(npc_names_mc[:2])
                    char_names_lbl = ", ".join(char_names_list)
                    ep_lbl = "" if card else ((still_meta or {}).get("episodeTitle") or "")
                    # Avoid redundant episode subtitle when it merely repeats the starring NPC name (e.g. "Claudia Vagner · Claudia")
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
                # Tag 259 SubChapter / Episode Chapter Cover Banner (never Character Hub)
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
                # Tag 220 Chapter/Stage Feature Banners (never H-CG or heroine collision)
                bid = None
                resolved_bids = []
                group = "bg"
                sub_group = "stage_banner"
                sub_label = "Stage Banner"
                is_adult = False
                sb = stage_banners.get(stem)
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
                acg = adult_by_asset.get(stem)
                ep_info = episodes.get(str(acg["episodeId"])) if acg and acg.get("episodeId") else None
                ch = chars_by_asset.get(base_digits) if base_digits else None
                mc_hcg_link = hcg_spine_to_mc.get(f"SBSX/{stem}")
                if not resolved_bids and mc_hcg_link and mc_hcg_link[0]:
                    resolved_bids = [b for b in mc_hcg_link[0] if b in bases]
                if not resolved_bids and ep_info:
                    ep_m_rec = mem_ep_by_eid.get(int(ep_info.get("id") or 0))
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
                    sg_cg = _infer_story_subgroup_from_ep(ep_info)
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
            if not char_names_list and prefix == "TMB" and stem in mc_npc_names_by_asset:
                char_names_list = list(mc_npc_names_by_asset[stem])
            elif not char_names_list and prefix in ("TCBX", "TSTX"):
                mc_hl_npc = hcg_spine_to_mc.get(f"SBSX/{stem}")
                if mc_hl_npc and mc_hl_npc[1] and mc_hl_npc[1].get("npcNames"):
                    char_names_list = list(mc_hl_npc[1]["npcNames"])
            linked_mc_id = ""
            linked_char_aid = ""
            if prefix == "TMB" and stem in mc_payload_by_asset:
                linked_mc_id = str(mc_payload_by_asset[stem].get("id") or "")
            elif prefix in ("TCBX", "TSTX"):
                mc_hl = hcg_spine_to_mc.get(f"SBSX/{stem}")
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

            # Attach to Character Hub strictly when validated non-enemy non-NPC (supports multi-heroine stills)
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

        # Finalize characterHubs list with deterministic cover priority
        prefix_order = {"SCS": 0, "SCBS": 1, "SBSX": 2, "SBC": 3, "SBCV": 4, "SBM": 5, "SBES": 6, "SSD": 7}
        character_hubs = []
        rarity_rank = {"SSR": 0, "SR": 1, "R": 2}
        for hub in hubs_map.values():
            _check_cancel()
            c_acc, c_soft = _extract_asset_palette(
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
            hub["variants"].sort(key=lambda v: (rarity_rank.get(v.get("rarity"), 9), v["id"]))
            hub["memoryCards"].sort(key=lambda m: _natural_sort_key(str(m.get("id") or "")))
            hub["spines"].sort(key=lambda s: (prefix_order.get(s["prefix"], 9), _natural_sort_key(s["key"])))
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
        for tid_auto in auto_team_ids:
            tinfo_a = teams.get(tid_auto)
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
                if tid_auto in team_theme_map:
                    team_theme_map[tid_auto]["themeColor"] = member_col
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
        team_rank_map = {
            str(t["id"]): i
            for i, t in enumerate(sorted(teams.values(), key=lambda x: int(x["id"]) if str(x["id"]).isdigit() else 999999))
        }
        char_rank_map = {
            str(h["baseId"]): (team_rank_map.get(str(h.get("teamId") or ""), 999), idx)
            for idx, h in enumerate(character_hubs)
        }

        def _char_rank(bid: Any) -> Tuple[int, int]:
            return char_rank_map.get(str(bid or ""), (9999, 9999))

        spines.sort(
            key=lambda s: (
                prefix_order.get(s["prefix"], 99),
                0 if not (s.get("isEnemy") or s.get("isNpc")) else 1,
                *_char_rank(s.get("baseId")),
                _natural_sort_key(s["stem"]),
            )
        )
        voice_groups.sort(key=lambda g: (g["bucket"], *_char_rank(g.get("baseId")), _natural_sort_key(g["groupId"])))
        home_scenarios_list.sort(key=lambda x: (*_char_rank(x.get("baseId")), _natural_sort_key(x["id"])))
        illustrations.sort(key=lambda i: (i["group"], i["prefix"], *_char_rank(i.get("baseId")), _natural_sort_key(i["stem"])))

        for bid_s, hub in hubs_map.items():
            _check_cancel()
            # Ensure coverImage fallback fills spine thumbKey where stem didn't carry a 6-digit charAssetId
            cov = hub.get("coverImage") or ""
            if cov:
                for hs_sp in hub["spines"]:
                    if not hs_sp.get("thumbKey"):
                        hs_sp["thumbKey"] = cov
                for sp in spines:
                    if sp.get("baseId") == bid_s and not sp.get("thumbKey"):
                        sp["thumbKey"] = cov

        # 5. Voice Subtitles (HomeSpeechMaster tag=253 + CharacterVoiceMaster tag=59) & Tweety Talks (tag=89/90)
        _check_cancel()
        voice_labels = md.get("voice_labels", {})
        voice_subtitles: Dict[str, dict] = {}
        for char_asset, entries in md.get("home_speeches", {}).items():
            _check_cancel()
            for ent in entries:
                _check_cancel()
                mk = ent.get("motionKey") or ""
                txt = (ent.get("text") or "").strip()
                if not mk:
                    continue
                vmeta = voice_labels.get(mk) or {}
                vtitle = vmeta.get("label") or mk
                for ak in (
                    f"ASCS/{char_asset}/{mk}.ogg",
                    f"ASS/{char_asset}/{mk}.ogg",
                    f"ASCS/{char_asset}/{mk}",
                    f"ASS/{char_asset}/{mk}",
                ):
                    if ak in resolved_keys:
                        prev = voice_subtitles.get(ak)
                        if not prev or (txt and not prev.get("text")):
                            voice_subtitles[ak] = {"title": vtitle, "text": txt}

        for vg in voice_groups:
            if vg["bucket"] not in ("ASCS", "ASS"):
                continue
            for ak in vg["tracks"]:
                if ak in voice_subtitles:
                    continue
                stem = ak.rsplit("/", 1)[-1].rsplit(".", 1)[0]
                if stem in voice_labels:
                    voice_subtitles[ak] = {"title": voice_labels[stem]["label"], "text": ""}

        talks_summary: List[dict] = []
        npc_by_num_id = {np["id"]: np for np in npc_profiles.values() if isinstance(np.get("id"), int)}
        for tid, msgs in sorted(md.get("talks", {}).items(), key=lambda x: _natural_sort_key(x[0])):
            _check_cancel()
            if not msgs:
                continue
            participant_bids: List[str] = []
            participant_names: List[str] = []
            preview = ""
            for m in msgs:
                _check_cancel()
                txt = (m.get("text") or "").strip().replace("\\n", " ").replace("@T_Commander", "@Commander")
                txt = txt.replace("%usernameusernameuserna%", "Commander").replace("%username%", "Commander")
                if txt and not preview:
                    preview = txt.replace("\n", " ")[:90]
                sid_num = m.get("senderId", 0)
                if sid_num == 2:
                    continue
                sid_str = str(sid_num)
                ch = chars_by_asset.get(sid_str) or chars_by_id.get(sid_num)
                if ch:
                    bid_s = str(ch["baseId"])
                    bname = bases.get(bid_s, {}).get("name") or ch["name"]
                    if bname not in participant_names:
                        participant_names.append(bname)
                    if bid_s not in participant_bids and bid_s in hubs_map:
                        participant_bids.append(bid_s)
                elif sid_num in npc_by_num_id:
                    nname = npc_by_num_id[sid_num]["name"]
                    if nname not in participant_names:
                        participant_names.append(nname)
                    if sid_num in (501302, 501303) and "501" in hubs_map and "501" not in participant_bids:
                        participant_bids.append("501")
            title = ", ".join(participant_names[:3]) if participant_names else f"Tweety #{tid}"
            t_sum = {
                "id": tid,
                "title": title,
                "category": "main" if str(tid).startswith("100") else "solo",
                "participants": participant_names,
                "baseIds": participant_bids,
                "messageCount": len(msgs),
                "preview": preview or "(Choice / Image)",
            }
            talks_summary.append(t_sum)
            for bid_s in participant_bids:
                hubs_map[bid_s]["talks"].append(
                    {"id": tid, "title": title, "messageCount": len(msgs), "preview": t_sum["preview"]}
                )

        # Split Inia & Cryska (base 501) into two individual portals (Inia Sestina & Cryska Barchenowa),
        # mirroring Olga Volkova & Nadja Volkova (base 500) so each gets her own assets + shared duo card 501301.
        if "501" in hubs_map:
            duo501 = hubs_map["501"]
            team801_theme = team_theme_map.get("801", {})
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
                character_hubs.append(new_hub)
            # Also update talks_summary baseIds & spine baseIds so Smart Device / Lobby find 5012 & 5013
            for ts_item in talks_summary:
                if "501" in ts_item.get("baseIds", []):
                    ts_item["baseIds"] = [b for b in ts_item["baseIds"] if b != "501"] + ["5012", "5013"]
            for sp_item in spines:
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
            for ill_item in illustrations:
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

        # Merge Dual-Character Hubs (e.g. "Olga & Nadja" -> Olga Volkova & Nadja Volkova) into both individual portals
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

        merged_duo_sources: set = set()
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
        # Per-duo solo asset prefixes (standing/portrait/voiceBank belonging strictly to one partner, not the other)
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
                matched = [
                    name_to_single_bid.get(p) or first_name_to_bid.get(p.split()[0])
                    for p in parts
                ]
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
                # Filter partner-specific solo standing spines / portraits / voiceBanks cleanly (while keeping shared duo H-CGs like SBSX/c500302 & c500303)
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
                for sp_item in spines:
                    sk_s = str(sp_item.get("key") or "")
                    if sp_item.get("prefix") == "SCS" and "500302" in sk_s and h143:
                        sp_item["baseId"] = "143"
                        sp_item["label"] = h143["name"]
                    elif sp_item.get("prefix") == "SCS" and "500303" in sk_s and h144:
                        sp_item["baseId"] = "144"
                        sp_item["label"] = h144["name"]
                for ill_item in illustrations:
                    ik_s = str(ill_item.get("key") or "")
                    if ill_item.get("prefix") == "ICV" and "500302" in ik_s and h143:
                        ill_item["baseId"] = "143"
                        ill_item["title"] = str(ill_item.get("title") or "").replace(duo_label, h143["name"])
                    elif ill_item.get("prefix") == "ICV" and "500303" in ik_s and h144:
                        ill_item["baseId"] = "144"
                        ill_item["title"] = str(ill_item.get("title") or "").replace(duo_label, h144["name"])
            merged_duo_sources.add(duo_bid)

        if merged_duo_sources:
            for tbid, thub in hubs_map.items():
                if tbid in merged_duo_sources:
                    continue
                thub["illustrations"].sort(key=_cover_priority_key)
                thub["variants"].sort(key=lambda v: (rarity_rank.get(v.get("rarity"), 9), v["id"]))
                thub["memoryCards"].sort(key=lambda m: _natural_sort_key(str(m.get("id") or "")))
                thub["spines"].sort(key=lambda s: (prefix_order.get(s["prefix"], 9), _natural_sort_key(s["key"])))
                thub["voiceBanks"].sort(key=lambda b: (b["bucket"], _natural_sort_key(b["groupId"])))
            character_hubs = [h for h in character_hubs if h["baseId"] not in merged_duo_sources]
            character_hubs.sort(
                key=lambda h: (
                    int(h["teamId"]) if str(h.get("teamId") or "").isascii() and str(h.get("teamId") or "").isdigit() else 999999,
                    int(h["baseId"]) if str(h.get("baseId") or "").isascii() and str(h.get("baseId") or "").isdigit() else 999999,
                    h.get("name") or "",
                )
            )
            # Normalize any remaining stale merged baseIds ("500", "501", "155") across memoryCards,
            # illustrations, spines, and voice_groups so every reference resolves to real Character Hubs.
            live_hub_by_bid = {str(h["baseId"]): h for h in character_hubs}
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
                    repl = merged_remap.get(bs, [bs])
                    for rb in repl:
                        if rb in live_hub_by_bid and rb not in out_b:
                            out_b.append(rb)
                return out_b

            for mc_item in all_memory_cards:
                orig_bids = [str(b) for b in (mc_item.get("baseIds") or [])]
                if any(b in merged_remap for b in orig_bids):
                    for mb in orig_bids:
                        if mb in merged_duo_labels and not mc_item.get("isGroupCard") and not mc_item.get("duoLabel"):
                            mc_item["duoLabel"] = merged_duo_labels[mb]
                    mc_item["baseIds"] = _remap_bid_list(orig_bids, str(mc_item.get("assetId") or ""))
            for h_item in character_hubs:
                for mc_item in h_item.get("memoryCards") or []:
                    orig_bids = [str(b) for b in (mc_item.get("baseIds") or [])]
                    if any(b in merged_remap for b in orig_bids):
                        for mb in orig_bids:
                            if mb in merged_duo_labels and not mc_item.get("isGroupCard") and not mc_item.get("duoLabel"):
                                mc_item["duoLabel"] = merged_duo_labels[mb]
                        mc_item["baseIds"] = _remap_bid_list(orig_bids, str(mc_item.get("assetId") or ""))
            for ill_item in illustrations:
                ik_s = str(ill_item.get("key") or "")
                orig_bids = [str(b) for b in (ill_item.get("baseIds") or [])]
                orig_bid = str(ill_item.get("baseId") or "")
                if any(b in merged_remap for b in orig_bids) or orig_bid in merged_remap:
                    new_bids = _remap_bid_list(orig_bids or ([orig_bid] if orig_bid else []), ik_s)
                    ill_item["baseIds"] = new_bids
                    ill_item["charNames"] = [live_hub_by_bid[b]["name"] for b in new_bids if b in live_hub_by_bid]
                    if orig_bid in merged_remap or (new_bids and orig_bid not in live_hub_by_bid and orig_bid):
                        ill_item["baseId"] = new_bids[0] if new_bids else ""
            for sp_item in spines:
                sk_s = str(sp_item.get("key") or "")
                orig_bid = str(sp_item.get("baseId") or "")
                if orig_bid in merged_remap:
                    new_bids = _remap_bid_list([orig_bid], sk_s)
                    sp_item["baseId"] = new_bids[0] if new_bids else ""
                    if orig_bid == "155" and sp_item["baseId"] in live_hub_by_bid:
                        sp_item["label"] = live_hub_by_bid[sp_item["baseId"]]["name"]
            for vg_item in voice_groups:
                gid_s = str(vg_item.get("groupId") or "")
                orig_bid = str(vg_item.get("baseId") or "")
                if orig_bid in merged_remap:
                    new_bids = _remap_bid_list([orig_bid], gid_s)
                    vg_item["baseId"] = new_bids[0] if new_bids else ""

        for hub in character_hubs:
            hub["talks"].sort(key=lambda x: _natural_sort_key(x["id"]))

        # Enrich SubChapters & Events with episode/scene counts
        sc_count_by_ep = {}
        for s_obj in scenes_list:
            ep_i = s_obj.get("episodeId") or 0
            if ep_i:
                sc_count_by_ep[ep_i] = sc_count_by_ep.get(ep_i, 0) + 1
        ep_by_sub = {}
        for ep in episodes.values():
            ep_by_sub.setdefault(str(ep.get("chapterId") or 0), []).append(ep)

        sub_chapters_list: List[dict] = []
        for sc in sorted(sub_chapters.values(), key=lambda x: x["id"]):
            linked_eps = ep_by_sub.get(str(sc["id"]), [])
            linked_scenes = sum(sc_count_by_ep.get(e["id"], 0) for e in linked_eps)
            sub_chapters_list.append(
                {
                    **sc,
                    "episodeCount": len(linked_eps),
                    "sceneCount": linked_scenes,
                }
            )

        scenes_by_ep: Dict[int, List[dict]] = {}
        for s_obj in scenes_list:
            if s_obj.get("episodeId"):
                scenes_by_ep.setdefault(s_obj["episodeId"], []).append(
                    {
                        "id": s_obj["id"],
                        "title": s_obj["title"],
                        "hasFullScript": s_obj["hasFullScript"],
                        "hasJpScript": bool(s_obj.get("hasJpScript")),
                        "scriptLocale": str(s_obj.get("scriptLocale") or ""),
                        "fullFrameCount": s_obj["fullFrameCount"],
                        "audioCount": s_obj["audioCount"],
                        "isAdult": s_obj["isAdult"],
                        "isFullSpine": s_obj["isFullSpine"],
                        "thumbKey": s_obj["thumbKey"],
                    }
                )
        events_list: List[dict] = []
        for ev in sorted(events.values(), key=lambda e: e["id"]):
            intro_ep = ev.get("introEpisodeId") or 0
            banner_aid = ev.get("bannerAssetId") or ""
            banner_key = next((c for c in (f"TMGIB/{banner_aid}", f"TFB/{banner_aid}", f"TQTB/{banner_aid}") if banner_aid and c in resolved_keys), "")
            ev_scenes = list(scenes_by_ep.get(intro_ep, [])) if intro_ep else []
            events_list.append({**ev, "bannerKey": banner_key, "linkedScenes": ev_scenes})

        # Complete Episode Catalog organized by Chapter -> Part (SubChapter) -> Episodes with Covers
        def _build_ep_entry(ep_obj: dict) -> Optional[dict]:
            eid = int(ep_obj.get("id") or 0)
            linked = sorted(
                scenes_by_ep.get(eid, []),
                key=lambda s: (0 if s["hasFullScript"] else 1, 0 if not s["isAdult"] else 1, _natural_sort_key(s["id"])),
            )
            primary_sc = linked[0] if linked else None
            if not primary_sc:
                return None
            ep_thumb_aid = str(ep_obj.get("thumbAssetId") or "").strip()
            ep_cover = (
                f"TMET/{ep_thumb_aid}"
                if ep_thumb_aid and f"TMET/{ep_thumb_aid}" in resolved_keys
                else (primary_sc.get("thumbKey") or "")
            )
            return {
                "episodeId": eid,
                "sceneId": primary_sc["id"],
                "altSceneIds": [s["id"] for s in linked[1:]],
                "title": ep_obj.get("title") or "",
                "subtitle": ep_obj.get("subtitle") or primary_sc.get("title") or "",
                "order": int(ep_obj.get("order") or 0),
                "thumbKey": ep_cover,
                "hasFullScript": primary_sc["hasFullScript"],
                "hasJpScript": bool(primary_sc.get("hasJpScript")),
                "scriptLocale": str(primary_sc.get("scriptLocale") or ""),
                "fullFrameCount": primary_sc["fullFrameCount"],
                "audioCount": primary_sc["audioCount"],
                "isAdult": primary_sc["isAdult"],
                "isFullSpine": primary_sc["isFullSpine"],
            }

        sub_by_ch_group: Dict[int, List[dict]] = {}
        event_sub_chapters: List[dict] = []
        for sc in sorted(sub_chapters.values(), key=lambda x: x["id"]):
            cg_id = int(sc.get("chapterGroupId") or 0)
            sc_num = int(sc.get("id") or 0)
            if cg_id > 0:
                sub_by_ch_group.setdefault(cg_id, []).append(sc)
            elif cg_id == 0 and 200000 <= sc_num < 300000:
                # Strictly Event Story sub-chapters (200001..299999); 300001/300002 (1-EP / Part 2) go to Special/Intro
                event_sub_chapters.append(sc)

        ep_catalog_chapters: List[dict] = []
        grouped_ep_ids: set = set()
        for ch_id in sorted(int(k) for k in chapters):
            ch_obj = chapters.get(ch_id) or chapters.get(str(ch_id))
            if not ch_obj:
                continue
            raw_ch = ch_obj.get("raw") or []
            r5 = str(raw_ch[5]) if len(raw_ch) > 5 and raw_ch[5] is not None else ""
            ch_aid = str(ch_obj.get("assetId") or "")
            ch_thumb = next(
                (k for k in (f"TMCT/{r5}" if r5 else "", f"TMCT/{ch_aid}" if ch_aid else "") if k and k in resolved_keys),
                "",
            )
            parts_out: List[dict] = []
            for sc in sub_by_ch_group.get(ch_id, []):
                sc_eps = sorted(ep_by_sub.get(str(sc["id"]), []), key=lambda e: (int(e.get("order") or 0), int(e.get("id") or 0)))
                ep_entries = []
                for e in sc_eps:
                    ent = _build_ep_entry(e)
                    if ent:
                        ep_entries.append(ent)
                        grouped_ep_ids.add(ent["episodeId"])
                if not ep_entries:
                    continue
                sc_aid = str(sc.get("assetId") or "").strip()
                part_cov = next(
                    (k for k in (f"TMCB/{sc_aid}" if sc_aid else "", f"TMCT/{sc_aid}" if sc_aid else "") if k and k in resolved_keys),
                    "",
                ) or ep_entries[0].get("thumbKey", "")
                parts_out.append(
                    {
                        "id": sc["id"],
                        "code": sc.get("code") or "",
                        "title": sc.get("title") or sc.get("code") or f"Part {sc['id']}",
                        "description": _unescape_newlines(sc.get("description") or ""),
                        "coverKey": part_cov,
                        "episodes": ep_entries,
                    }
                )
            if parts_out:
                ch_part = int(ch_obj.get("part") or (raw_ch[8] if len(raw_ch) > 8 and raw_ch[8] is not None else 1) or 1)
                ch_order = int(ch_obj.get("order") or (raw_ch[4] if len(raw_ch) > 4 and raw_ch[4] is not None else 0) or 0)
                ep_catalog_chapters.append(
                    {
                        "id": ch_id,
                        "part": ch_part,
                        "order": ch_order,
                        "title": ch_obj.get("title") or f"Chapter {ch_id}",
                        "subtitle": ch_obj.get("subtitle") or "",
                        "description": _unescape_newlines(ch_obj.get("description") or ""),
                        "thumbKey": ch_thumb or parts_out[0]["coverKey"],
                        "parts": parts_out,
                    }
                )

        ep_catalog_chapters.sort(key=lambda c: (int(c.get("part") or 1), int(c.get("order") or 0), int(c.get("id") or 0)))

        known_sub_ids = {int(sc["id"]) for sc in sub_chapters.values()}
        extra_ev_subs: List[dict] = []
        for sub_k, sub_eps in sorted(ep_by_sub.items(), key=lambda x: int(x[0]) if x[0].isdigit() else 9999999):
            if not sub_k.isdigit():
                continue
            sid_num = int(sub_k)
            if 200000 <= sid_num < 300000 and sid_num not in known_sub_ids:
                aid_guess = str(sid_num - 200000 + 1999)
                ep_first = sub_eps[0] if sub_eps else {}
                ev_title = str(ep_first.get("title") or "").strip()
                extra_ev_subs.append(
                    {
                        "id": sid_num,
                        "code": f"EV-{sid_num - 200000}",
                        "title": ev_title or f"Event Story #{sid_num - 200000}",
                        "description": "",
                        "assetId": aid_guess,
                        "chapterGroupId": 0,
                        "releaseTs": 0,
                        "releaseDate": "",
                    }
                )

        ep_catalog_events: List[dict] = []
        for sc in event_sub_chapters + extra_ev_subs:
            sc_eps = sorted(ep_by_sub.get(str(sc["id"]), []), key=lambda e: (int(e.get("order") or 0), int(e.get("id") or 0)))
            ep_entries = []
            for e in sc_eps:
                ent = _build_ep_entry(e)
                if ent:
                    ep_entries.append(ent)
                    grouped_ep_ids.add(ent["episodeId"])
            if not ep_entries:
                continue
            sc_aid = str(sc.get("assetId") or "").strip()
            part_cov = f"TMCB/{sc_aid}" if sc_aid and f"TMCB/{sc_aid}" in resolved_keys else ep_entries[0].get("thumbKey", "")
            ev_name = ep_entries[0].get("title") or sc.get("title") or sc.get("code") or f"Event {sc['id']}"
            ep_catalog_events.append(
                {
                    "id": sc["id"],
                    "code": sc.get("code") or "",
                    "title": sc.get("title") or ev_name,
                    "subtitle": ep_entries[0].get("subtitle") or ep_entries[0].get("title") or "",
                    "description": _unescape_newlines(sc.get("description") or ""),
                    "coverKey": part_cov,
                    "releaseTs": int(sc.get("releaseTs") or 0),
                    "releaseDate": str(sc.get("releaseDate") or ""),
                    "episodes": ep_entries,
                }
            )

        # Pure chronological sort strictly by MasterData release timestamp (oldest at top -> newest at bottom).
        ep_catalog_events.sort(
            key=lambda p: (
                int(p.get("releaseTs") or 0) or 9999999999,
                int(p.get("id") or 0),
            )
        )

        # Helper to resolve 610xxx Date/SpecialMemory owner accurately using MasterData tag=201
        # (exact SpecialMemoryMasterId -> CharacterMasterId for all SR & SSR cards) with fallbacks.
        date_memory_map = md.get("date_memory_map", {})

        def _norm_alnum(s: str) -> str:
            return re.sub(r"[^a-z0-9]+", "", str(s or "").lower())

        def _resolve_date_card_owner(ep_obj: dict, m_ref_s: str, ent_obj: dict) -> Tuple[Optional[dict], str, str, str]:
            """Returns (ch_info, base_id, card_asset_id, parsed_variant_title)."""
            raw_aid = m_ref_s[:6] if len(m_ref_s) >= 6 else m_ref_s
            raw_suffix = raw_aid[3:] if len(raw_aid) == 6 else ""
            ep_title_str = str(ep_obj.get("title") or "").strip()
            m_q = re.search(r'"([^"]+)"', ep_title_str)
            q_var = m_q.group(1).strip() if m_q else ""

            # 0. Exact MasterData tag=201 ground truth (maps every SR & SSR SpecialMemoryId -> exact CharacterMasterId)
            exact_cid = date_memory_map.get(m_ref_s)
            if exact_cid is not None and exact_cid in chars_by_id:
                ch_exact = chars_by_id[exact_cid]
                return (
                    ch_exact,
                    str(ch_exact["baseId"]),
                    str(ch_exact["assetId"]),
                    ch_exact.get("variantTitle") or q_var,
                )

            is_focus_ep = ep_title_str.lower().startswith("focus:")
            q_name_raw = (
                re.sub(r"^focus:\s*", "", ep_title_str, flags=re.I).strip()
                if is_focus_ep
                else re.sub(r'"[^"]*"', "", ep_title_str).replace(":", "").strip()
            )
            q_var_norm = _norm_alnum(q_var)
            q_name_norm = _norm_alnum(q_name_raw)
            q_words = set(re.findall(r"[a-z]{3,}", q_name_raw.lower()))

            # 1. Direct assetId lookup ONLY if character name doesn't contradict ep_title (handles SR & SSR when tag=201 absent)
            direct_ch = chars_by_asset.get(raw_aid)
            if direct_ch:
                d_words = set(re.findall(r"[a-z]{3,}", str(direct_ch.get("name") or "").lower()))
                if not q_words or (q_words & d_words):
                    return direct_ch, str(direct_ch["baseId"]), raw_aid, direct_ch.get("variantTitle") or q_var

            # 2. Exact variant title match across all CharacterMaster entries
            if q_var_norm:
                var_matches = [
                    c for c in chars_by_asset.values()
                    if c.get("variantTitle") and _norm_alnum(c["variantTitle"]) == q_var_norm
                ]
                if len(var_matches) == 1:
                    c_hit = var_matches[0]
                    return c_hit, str(c_hit["baseId"]), str(c_hit["assetId"]), c_hit.get("variantTitle") or q_var
                elif len(var_matches) > 1:
                    for c_hit in var_matches:
                        c_words = set(re.findall(r"[a-z]{3,}", str(c_hit.get("name") or "").lower()))
                        if q_words & c_words:
                            return c_hit, str(c_hit["baseId"]), str(c_hit["assetId"]), c_hit.get("variantTitle") or q_var

            # 3. Ground truth from actual scene frames if cached (only when card rarity matches raw_aid or no variant match)
            sc_id_d = ent_obj.get("sceneId") or ""
            if sc_id_d:
                for fr_d in md.get("scene_frames", {}).get(sc_id_d, []):
                    cfg_d = fr_d.get("config") or {}
                    for ck_d in ("Character1", "Character2", "HiddenCharacter"):
                        ca_d = str((cfg_d.get(ck_d) or {}).get("AssetId") or "").strip()
                        m6 = re.match(r"^(\d{6})", ca_d)
                        if m6 and m6.group(1) in chars_by_asset:
                            ch_hit = chars_by_asset[m6.group(1)]
                            return ch_hit, str(ch_hit["baseId"]), m6.group(1), ch_hit.get("variantTitle") or q_var

            # 4. Resolve character baseId from ep_title name (matching full name / first+last / unique surname)
            best_bid = ""
            best_score = 0
            for b_k, h_o in hubs_map.items():
                h_nm = str(h_o.get("name") or "").strip()
                if not h_nm or "&" in h_nm:
                    continue
                h_words = set(re.findall(r"[a-z]{3,}", h_nm.lower()))
                overlap = q_words & h_words
                if not overlap:
                    # Handle minor transliteration aliases (Tatiana/Tatyana, Mao Oga/Taiga)
                    if "tatiana" in q_words and "tatyana" in h_words:
                        overlap = {"tatyana"}
                    elif "nanasa" in q_words and "nanairo" in h_words:
                        overlap = {"nanairo"}
                if overlap:
                    sc_val = len(overlap) * 10 + (5 if _norm_alnum(h_nm) in q_name_norm else 0)
                    # Prefer exact first-name match for shared surnames (Olga Volkova vs Nadja Volkova)
                    h_first = re.findall(r"[a-z]{3,}", h_nm.lower())[0] if re.findall(r"[a-z]{3,}", h_nm.lower()) else ""
                    if h_first and h_first in q_words:
                        sc_val += 8
                    if sc_val > best_score:
                        best_score = sc_val
                        best_bid = b_k

            if best_bid:
                if is_focus_ep:
                    # Focus Date episodes belong to the character's Focus card bucket (never misattributed to another character)
                    focus_ch = chars_by_asset.get(f"{best_bid}301") or next(
                        (c for c in chars_by_asset.values() if str(c.get("baseId")) == best_bid), None
                    )
                    return focus_ch, best_bid, f"{best_bid}_focus", "Focus"
                cand_cards = [c for c in chars_by_asset.values() if str(c.get("baseId")) == best_bid]
                if cand_cards:
                    # Pick card by variant word overlap, then matching 3-digit suffix (301/302/303), then first SSR
                    qv_words = set(re.findall(r"[a-z]{3,}", q_var.lower()))
                    def _card_match_score(c_o: dict) -> tuple:
                        cv_words = set(re.findall(r"[a-z]{3,}", str(c_o.get("variantTitle") or "").lower()))
                        ov = len(qv_words & cv_words) if qv_words else 0
                        suf_ok = 1 if (raw_suffix and str(c_o.get("assetId") or "").endswith(raw_suffix)) else 0
                        ssr_ok = 1 if c_o.get("rarity") == "SSR" else 0
                        return (ov, suf_ok, ssr_ok)
                    cand_cards.sort(key=_card_match_score, reverse=True)
                    best_c = cand_cards[0]
                    return best_c, best_bid, str(best_c["assetId"]), best_c.get("variantTitle") or q_var

            # 5. Last resort fallback
            fb_bid = str(direct_ch["baseId"]) if direct_ch else (_infer_base_id(raw_aid, chars_by_asset, bases) or "")
            return direct_ch, fb_bid, raw_aid, (direct_ch.get("variantTitle") if direct_ch else "") or q_var

        ep_catalog_char: List[dict] = []
        ep_catalog_dates: List[dict] = []
        ep_catalog_mem_cards: List[dict] = []
        ep_catalog_other: List[dict] = []
        for ep in sorted(episodes.values(), key=lambda e: int(e.get("id") or 0)):
            eid = int(ep.get("id") or 0)
            if eid in grouped_ep_ids:
                continue
            ent = _build_ep_entry(ep)
            if not ent:
                continue
            raw_ep = ep.get("raw") or []
            ep_pref = eid // 10000
            if ep_pref == 40:
                cid = raw_ep[5] if len(raw_ep) > 5 else None
                ch_info = chars_by_id.get(cid, {}) if cid else {}
                bid = str(ch_info.get("baseId") or "")
                aid = str(ch_info.get("assetId") or "")
                hub_info = hubs_map.get(bid, {})
                portrait = next(
                    (k for k in (f"ICV/{aid}" if aid else "", f"ICS/{aid}" if aid else "") if k and k in resolved_keys),
                    hub_info.get("coverImage") or "",
                )
                # Attach linked H-CG adult scene ID (e.g. 40007301 -> 40007302) for seamless auto-chaining
                ep_sc_pair = _ep_scenes_info(ep)
                ent.update(
                    {
                        "category": "character",
                        "charId": cid,
                        "baseId": bid,
                        "charName": ch_info.get("name") or "",
                        "charVariant": ch_info.get("variantTitle") or "",
                        "teamId": hub_info.get("teamId") or "",
                        "teamName": hub_info.get("teamName") or "",
                        "emblemKey": hub_info.get("emblemKey") or "",
                        "charColor": hub_info.get("charColor") or hub_info.get("themeColor") or "#0092f8",
                        "themeColor": hub_info.get("themeColor") or "#0092f8",
                        "portraitKey": portrait,
                        "cgStorySceneId": ep_sc_pair.get("cgStorySceneId") or "",
                    }
                )
                ep_catalog_char.append(ent)
            elif ep_pref == 61:
                m_ref = raw_ep[8] if len(raw_ep) > 8 else None
                m_ref_s = str(m_ref).strip() if m_ref is not None else ""
                date_order = int(m_ref_s[6:]) if (len(m_ref_s) > 6 and m_ref_s[6:].isdigit()) else 0
                ch_info, bid, card_aid, char_var = _resolve_date_card_owner(ep, m_ref_s, ent)
                hub_info = hubs_map.get(bid, {})
                char_nm = (ch_info.get("name") if ch_info else "") or hub_info.get("name") or ""
                card_aid_real = (ch_info.get("assetId") if ch_info else "") or (card_aid if len(card_aid) == 6 and card_aid.isdigit() else "")
                card_rar = (ch_info.get("rarity") if ch_info else "") or (
                    {"1": "R", "2": "SR", "3": "SSR"}.get(card_aid_real[3], "") if len(card_aid_real) == 6 else ""
                )
                team_id = hub_info.get("teamId") or ""
                team_name = hub_info.get("teamName") or ""
                emblem_key = hub_info.get("emblemKey") or ""
                theme_col = hub_info.get("themeColor") or "#0092f8"
                portrait = next(
                    (
                        k
                        for k in (
                            f"ICS/{card_aid_real}" if card_aid_real else "",
                            f"ICV/{card_aid_real}" if card_aid_real else "",
                            hub_info.get("avatarKey") or "",
                            hub_info.get("coverImage") or "",
                        )
                        if k and k in resolved_keys
                    ),
                    "",
                )
                if not ent.get("thumbKey") and card_aid_real:
                    ent["thumbKey"] = next(
                        (k for k in (f"TMB/{card_aid_real}", f"ICV/{card_aid_real}", f"ICS/{card_aid_real}") if k in resolved_keys),
                        "",
                    )
                ent.update(
                    {
                        "category": "date",
                        "baseId": bid,
                        "cardAssetId": card_aid,
                        "dateOrder": date_order,
                        "charName": char_nm,
                        "charVariant": char_var,
                        "rarity": card_rar,
                        "teamId": team_id,
                        "teamName": team_name,
                        "emblemKey": emblem_key,
                        "themeColor": theme_col,
                        "portraitKey": portrait,
                    }
                )
                ep_catalog_dates.append(ent)
            elif ep_pref == 50:
                m_ref = raw_ep[7] if len(raw_ep) > 7 else None
                m_ref_s = str(m_ref).strip() if m_ref is not None else ""
                m_rec = mem_ep_by_eid.get(eid) or mem_ep_by_asset.get(m_ref_s) or {}
                mc_obj = (
                    unique_mcs.get(m_ref_s)
                    or memories_by_id.get(m_ref_s)
                    or mc_payload_by_asset.get(next((a for a in (m_rec.get("stillAssetIds") or []) if a in mc_payload_by_asset), ""), None)
                    or {}
                )
                m_aid = str(mc_obj.get("assetId") or next((a for a in (m_rec.get("stillAssetIds") or []) if f"TMB/{a}" in resolved_keys), "")).strip()
                if m_aid and not ent.get("thumbKey") and f"TMB/{m_aid}" in resolved_keys:
                    ent["thumbKey"] = f"TMB/{m_aid}"
                m_bids = list(m_rec.get("resolvedBaseIds") or m_rec.get("baseIds") or mc_resolved_bids_by_id.get(m_ref_s, []))
                m_names = [hubs_map[b]["name"] for b in m_bids if b in hubs_map]
                if not m_names:
                    m_npcs = list(m_rec.get("resolvedNpcNames") or m_rec.get("npcNames") or mc_npc_names_by_id.get(m_ref_s, []))
                    m_names = m_npcs
                rar_n = int(mc_obj.get("rarity") or 1)
                rar_l = "SR" if rar_n == 1 else ("SSR" if rar_n == 3 else "")
                ep_sc_pair = _ep_scenes_info(ep)
                ent.update(
                    {
                        "category": "memory_card",
                        "baseId": m_bids[0] if m_bids else "",
                        "baseIds": m_bids,
                        "charName": ", ".join(m_names),
                        "charVariant": mc_obj.get("title") or ent.get("subtitle") or "",
                        "cardAssetId": m_aid,
                        "rarity": rar_l,
                        "cgStorySceneId": ep_sc_pair.get("cgStorySceneId") or "",
                    }
                )
                ep_catalog_mem_cards.append(ent)
            else:
                ent["category"] = "other"
                ep_catalog_other.append(ent)

        # Attach per-card 610xxx Date episodes onto each Character Card variant in hubs
        date_eps_by_card_aid: Dict[str, List[dict]] = {}
        for mep in ep_catalog_dates:
            ca = mep.get("cardAssetId") or ""
            if ca and len(ca) == 6 and ca.isdigit():
                date_eps_by_card_aid.setdefault(ca, []).append(
                    {
                        "episodeId": mep["episodeId"],
                        "sceneId": mep["sceneId"],
                        "dateOrder": mep.get("dateOrder") or mep.get("order") or 0,
                        "title": mep.get("subtitle") or mep.get("title") or mep["sceneId"],
                    }
                )
        for dep_list in date_eps_by_card_aid.values():
            dep_list.sort(key=lambda x: (x["dateOrder"], x["episodeId"]))
        for h_obj in character_hubs:
            for v_obj in h_obj.get("variants", []):
                va = str(v_obj.get("assetId") or "")
                if va and va in date_eps_by_card_aid:
                    v_obj["dateEpisodes"] = date_eps_by_card_aid[va]

        ep_catalog_char.sort(
            key=lambda e: (
                *_char_rank(e.get("baseId")),
                int(e.get("charId") or 0),
                int(e.get("order") or 0),
                int(e.get("episodeId") or 0),
            )
        )
        ep_catalog_dates.sort(
            key=lambda e: (
                *_char_rank(e.get("baseId")),
                str(e.get("cardAssetId") or ""),
                int(e.get("dateOrder") or 0),
                int(e.get("episodeId") or 0),
            )
        )
        ep_catalog_mem_cards.sort(key=lambda e: int(e.get("episodeId") or 0))
        ep_catalog_memories = ep_catalog_dates + ep_catalog_mem_cards

        episode_catalog = {
            "chapters": ep_catalog_chapters,
            "eventParts": ep_catalog_events,
            "characterEpisodes": ep_catalog_char,
            "dateEpisodes": ep_catalog_dates,
            "memoryCardEpisodes": ep_catalog_mem_cards,
            "memoryEpisodes": ep_catalog_memories,
            "otherEpisodes": ep_catalog_other,
        }

        # 6. BGM & DirectCache
        _check_cancel()
        bgm_list: List[dict] = []
        soundtracks_by_asset = {st.get("assetId"): st for st in md.get("soundtracks", {}).values() if st.get("assetId")}
        for key in resolved_keys:
            _check_cancel()
            if key.startswith("ASBM/"):
                aid = key.split("/", 1)[1]
                st = soundtracks_by_asset.get(aid)
                cover_key = next(
                    (c for c in (f"TCC/{aid}_en", f"TCC/{aid}") if c in resolved_keys),
                    "",
                )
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

        direct_by_rel: Dict[str, dict] = {}
        for prev_df in existing_direct_files or []:
            if isinstance(prev_df, dict) and prev_df.get("rel"):
                norm_rel = str(prev_df["rel"]).replace("\\", "/").lstrip("/")
                if not norm_rel or ".." in norm_rel.split("/"):
                    continue
                entry_copy = dict(prev_df)
                entry_copy["rel"] = norm_rel
                entry_copy["kind"] = str(entry_copy.get("kind") or "other")
                direct_by_rel[norm_rel] = entry_copy
        if self.direct_cache_dir.is_dir():
            for p in self.direct_cache_dir.rglob("*"):
                _check_cancel()
                if not p.is_file() or p.name.lower().endswith(".etag.txt"):
                    continue
                rel = p.relative_to(self.direct_cache_dir).as_posix()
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
        direct_files: List[dict] = sorted(direct_by_rel.values(), key=lambda f: (str(f.get("kind") or "other"), str(f.get("rel") or "")))

        # Named non-character category tree for browsing (including NPCs & Enemies)
        npcs_grouped: Dict[str, dict] = {}
        for npc_aid, np in npc_profiles.items():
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
        for na in npc_assets:
            entry = npcs_grouped.setdefault(
                na["stem"],
                {"assetId": na["stem"], "name": na["title"], "handle": "", "portraits": [], "spines": [], "voiceBanks": []},
            )
            entry["portraits"].append(na["key"])
        for sp in spines:
            if sp.get("isNpc"):
                entry = npcs_grouped.setdefault(
                    sp["stem"],
                    {"assetId": sp["stem"], "name": sp["label"], "handle": "", "portraits": [], "spines": [], "voiceBanks": []},
                )
                entry["spines"].append(sp["key"])
        for vg in voice_groups:
            if RE_NPC_STEM.match(vg["groupId"]):
                entry = npcs_grouped.setdefault(
                    vg["groupId"],
                    {"assetId": vg["groupId"], "name": vg["label"], "handle": "", "portraits": [], "spines": [], "voiceBanks": []},
                )
                entry["voiceBanks"].append({"bucket": vg["bucket"], "groupId": vg["groupId"], "count": vg["count"]})
        npcs_list = sorted(
            [v for v in npcs_grouped.values() if v["portraits"] or v["spines"] or v["voiceBanks"]],
            key=lambda x: _natural_sort_key(x["assetId"]),
        )

        # 7. Collectibles Archive (Stickers, Profile Badges, Frames, Emblems, Items, Relics, OST Covers)
        _check_cancel()

        def _iter_prefix_dedup(prefix_name: str):
            p_slash = prefix_name + "/"
            by_stem: Dict[str, str] = {}
            for k in resolved_keys:
                _check_cancel()
                if not k.startswith(p_slash):
                    continue
                if k.endswith("_zh-Hans") or k.endswith("_zh-Hant") or k.endswith("_ja") or k.endswith("_ko"):
                    continue
                rest_k = k[len(p_slash):]
                if rest_k.endswith("_en"):
                    st = rest_k[:-3]
                    by_stem[st] = k
                else:
                    by_stem.setdefault(rest_k, k)
            for st in sorted(by_stem.keys(), key=_natural_sort_key):
                yield st, by_stem[st]

        def _humanize_stem(st: str) -> str:
            return re.sub(r"\s+", " ", st.replace("/", " · ").replace("_", " ")).strip().title()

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
        collectible_specs = [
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

        for pref, grp, grp_lbl, sub_lbl, is_wide in collectible_specs:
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

        # 8. Interactive Home Lobby Units & Home Backgrounds (HomeSpeechesMaster + SBC/SCS/SBSX/SAS + TAB/)
        _check_cancel()
        home_bgs: List[dict] = []
        seen_bg_assets = set()
        for b in sorted(md.get("backgrounds", {}).values(), key=lambda x: x["id"]):
            _check_cancel()
            aid = b.get("assetId") or ""
            bg_key = f"TAB/{aid}" if aid else ""
            if bg_key and bg_key in resolved_keys and aid not in seen_bg_assets:
                seen_bg_assets.add(aid)
                home_bgs.append({"id": b["id"], "assetId": aid, "key": bg_key, "title": b["title"]})

        def _clean_speech_text(raw_t: str) -> str:
            t = re.sub(r"\[[0-9]+\]", "", raw_t or "")
            t = re.sub(r"\s*\|\s*", "\n", t)
            return t.strip()

        def _resolve_voice_clip(char_aid: str, motion_key: str) -> Optional[str]:
            if not motion_key:
                return None
            norm_mk = motion_key.translate(str.maketrans("０１２３４５６７８９", "0123456789"))
            cands = []
            for m in (motion_key, norm_mk) if norm_mk != motion_key else (motion_key,):
                for bkt in ("ASCS", "ASCM", "ASS"):
                    cands.append(f"{bkt}/{char_aid}/{m}.ogg")
                    cands.append(f"{bkt}/{char_aid}/{m}")
            return next((c for c in cands if c in resolved_keys), None)

        motion_anim_map = {2: "FirstCameraIn", 3: "SecondCameraIn", 4: "ThirdCameraIn"}
        motion_label_map = {
            "HomeMotion1": "Motion 1",
            "HomeMotion3": "Motion 2",
            "HomeMotion5": "Motion 3",
            "HomeSpecial1": "Special 1",
            "HomeSpecial3": "Special 2",
            "HomeSpecial5": "Special 3",
            "UserBirthday": "Commander Birthday",
            "LeaveAlone": "Idle",
        }
        kind_order = {"SBC": 0, "CHARACTER": 1, "COSTUME": 2, "SBSX": 3, "SAS": 4}
        outfit_counts: Dict[str, int] = {}
        sas_seq = 0

        lobby_units: List[dict] = []
        for sp in spines:
            _check_cancel()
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
                audio_keys = [ak for ak in (_resolve_voice_clip(char_aid, m) for m in mks) if ak]
                if not audio_keys and len(char_aid) == 6:
                    alt_aid = char_aid[:4] + "01"
                    audio_keys = [ak for ak in (_resolve_voice_clip(alt_aid, m) for m in mks) if ak]

                cat = (
                    "motion"
                    if sp_type in (2, 3, 4)
                    else ("idle" if sp_type == 5 else ("birthday" if sp_type == 6 else ("seasonal" if sp_type == 7 else "normal")))
                )
                lbl = motion_label_map.get(mk) or (voice_labels.get(mk) or {}).get("label") or mk or "Home"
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
                        "anim": motion_anim_map.get(sp_type, ""),
                        "audioKeys": audio_keys,
                    }
                )
            built_speeches.sort(key=lambda s: (0 if s["category"] == "motion" else (1 if s["category"] == "normal" else 2), s["id"]))

            ch_info = chars_by_asset.get(char_aid) if char_aid else None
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
            thumb_k = ""
            for tc in thumb_cands:
                if tc and tc in resolved_keys:
                    thumb_k = tc
                    break

            bg_aid = (bases.get(bid_s) or {}).get("bgAssetId") or ""
            default_bg = f"TAB/{bg_aid}" if bg_aid and f"TAB/{bg_aid}" in resolved_keys else (home_bgs[0]["key"] if home_bgs else "")

            title_str = f"{sp['label']} [{var_title}]" if var_title and var_title not in sp["label"] else sp["label"]
            if pref == "SCS":
                if built_speeches:
                    kind_val = "character"
                    cat_lbl = "Character"
                else:
                    kind_val = "costume"
                    cat_lbl = "Outfit"
                    outfit_counts[sp["label"]] = outfit_counts.get(sp["label"], 0) + 1
                    ord_n = outfit_counts[sp["label"]]
                    if not var_title:
                        var_title = f"Outfit {ord_n}"
                        title_str = f"{sp['label']} · {var_title}"
            elif pref == "SAS":
                kind_val = "sas"
                cat_lbl = "Title Screen"
                sas_seq += 1
                if title_str == sp["stem"]:
                    title_str = f"Title Screen {sas_seq}"
            elif pref == "SBSX":
                kind_val = "sbsx"
                cat_lbl = "Event CG"
                if title_str == sp["stem"]:
                    title_str = f"Event Scene {sp['stem']}"
            else:
                kind_val = "sbc"
                cat_lbl = "Animated Card"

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

        # Static Lobby Artwork (Memory Cards, H-CG Stills, Story/Scenario Art — excluding robots/enemies/chibi/icons)
        seen_static_lobby: set = set()
        for ill in illustrations:
            _check_cancel()
            ikey = ill.get("key") or ""
            ipref = ill.get("prefix") or ""
            igrp = ill.get("group") or ""
            isub = ill.get("subGroup") or ""
            if not ikey or ikey in seen_static_lobby:
                continue
            if igrp in ("enemy", "portrait", "bg", "collectible") or isub in ("enemy_sprite", "npc_portrait", "standing_portrait", "battle_bg", "adventure_bg", "stage_banner", "feature_banner"):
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
            ill_sq = mc_group_by_asset.get(ill.get("stem") or "") if ipref == "TMB" else None
            s_team_id = (ill_sq[0] if ill_sq else ((ill_hub or {}).get("teamId") or ""))
            s_team_name = (ill_sq[1] if ill_sq else ((ill_hub or {}).get("teamName") or ill.get("subLabel") or s_cat))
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

        kind_order.setdefault("MEMORY_ART", 6)
        kind_order.setdefault("HCG_ART", 7)
        kind_order.setdefault("STORY_ART", 8)
        lobby_units.sort(key=lambda u: (kind_order.get(u["kind"].upper(), 9), *_char_rank(u.get("baseId")), _natural_sort_key(u["spineKey"])))

        named_categories = {
            "teams": sorted(
                [t for t in teams.values() if any(h["teamId"] == str(t["id"]) for h in character_hubs)],
                key=lambda t: int(t["id"]) if str(t["id"]).isdigit() else 999999,
            ),
            "chapters": sorted(chapters.values(), key=lambda c: c["id"]),
            "subChapters": sub_chapters_list,
            "events": events_list,
            "guides": md.get("guides", []),
            "districts": md.get("districts", []),
            "mecha": sorted(md.get("mecha", {}).values(), key=lambda m: m["id"]),
            "npcs": npcs_list,
            "enemyCount": len(enemy_assets) + sum(1 for s in spines if s.get("isEnemy")),
            "ambientSpines": [s for s in spines if not s["baseId"] and not s.get("isEnemy") and not s.get("isNpc")],
        }

        stats = {
            "totalResolvedKeys": len(resolved_keys),
            "spineCount": len(spines),
            "sceneCount": len(scenes_list),
            "fullScriptSceneCount": sum(1 for s in scenes_list if s["hasFullScript"]),
            "audioSceneCount": sum(1 for s in scenes_list if s["audioCount"] > 0),
            "homeScenarioCount": len(home_scenarios_list),
            "characterHubCount": len(character_hubs),
            "illustrationCount": len(illustrations),
            "collectiblesCount": len(collectibles),
            "lobbyUnitCount": len(lobby_units),
            "bgmCount": len(bgm_list),
            "voiceGroupCount": len(voice_groups),
            "voiceSubtitleCount": len(voice_subtitles),
            "talkCount": len(talks_summary),
            "guideCount": len(md.get("guides", [])),
            "districtCount": len(md.get("districts", [])),
            "directCacheCount": len(direct_files),
            "masterVersion": md.get("master_version", ""),
            "masterFile": md.get("master_file", ""),
            "catalogs": cat_stats,
        }

        payload = {
            "schemaVersion": self.SCHEMA_VERSION,
            "needsImport": False,
            "hasImportedData": True,
            "dataDir": str(self.data_dir),
            "stats": stats,
            "characterHubs": character_hubs,
            "memoryCards": sorted(all_memory_cards, key=lambda m: _natural_sort_key(str(m.get("id") or ""))),
            "namedCategories": named_categories,
            "episodeCatalog": episode_catalog,
            "spines": spines,
            "scenes": scenes_list,
            "homeScenarios": home_scenarios_list,
            "lobbyUnits": lobby_units,
            "homeBackgrounds": home_bgs,
            "illustrations": illustrations,
            "collectibles": collectibles,
            "bgm": bgm_list,
            "voiceGroups": voice_groups,
            "voiceSubtitles": voice_subtitles,
            "talks": talks_summary,
            "directCache": direct_files,
        }
        # Publish the fully built generation once (no early live-state mutation).
        registry = self.snapshot.asset_registry
        if save_persistent:
            self.save_persistent_metadata(
                ui_payload=payload,
                master_data=md,
                asset_registry=registry,
            )
        self.publish(
            ui_payload=payload,
            master_data=md,
            resolved_keys=resolved_keys,
            asset_registry=registry,
            has_imported_data=True,
        )

        return payload

    def save_persistent_metadata(
        self,
        *,
        ui_payload: Optional[Dict[str, Any]] = None,
        master_data: Optional[Dict[str, Any]] = None,
        asset_registry: Optional[Dict[str, Dict[str, Any]]] = None,
    ) -> None:
        snap = self.snapshot
        ui_payload = snap.ui_payload if ui_payload is None else ui_payload
        master_data = snap.master_data if master_data is None else master_data
        asset_registry = snap.asset_registry if asset_registry is None else asset_registry

        # Serialize everything up front so a serialization failure cannot leave a
        # half-updated metadata set behind.
        ui_bytes = json.dumps(ui_payload, ensure_ascii=False).encode("utf-8")
        md_raw = json.dumps(master_data, ensure_ascii=False).encode("utf-8")
        gz_bio = io.BytesIO()
        with gzip.GzipFile(filename="master_data.json", mode="wb", fileobj=gz_bio, compresslevel=5, mtime=0) as gz:
            gz.write(md_raw)
        md_gz_bytes = gz_bio.getvalue()
        reg_bytes = json.dumps(asset_registry, ensure_ascii=False).encode("utf-8")

        targets = [
            (self.meta_dir / "ui_index.json", ui_bytes),
            (self.meta_dir / "master_data.json.gz", md_gz_bytes),
            (self.meta_dir / "asset_registry.json", reg_bytes),
        ]

        self.meta_dir.mkdir(parents=True, exist_ok=True)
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
            # Restore the previous coherent metadata set if any write fails.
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

    def load_persistent(self) -> Dict[str, Any]:
        """
        Load strictly from persistent GGXView/data/meta/ without touching unity_data/ or local_data/.
        If no data has been imported yet, returns a clean needsImport payload.
        """
        ui_file = self.meta_dir / "ui_index.json"
        md_file = self.meta_dir / "master_data.json.gz"
        reg_file = self.meta_dir / "asset_registry.json"

        if ui_file.is_file() and md_file.is_file() and reg_file.is_file():
            try:
                payload = json.loads(ui_file.read_text(encoding="utf-8"))
                with gzip.open(md_file, "rb") as gz:
                    md = json.loads(gz.read().decode("utf-8"))
                reg = json.loads(reg_file.read_text(encoding="utf-8"))
                payload["needsImport"] = False
                payload["hasImportedData"] = True
                payload["dataDir"] = str(self.data_dir)
                registry = {
                    "spine": reg.get("spine") or {},
                    "images": reg.get("images") or {},
                    "audio": reg.get("audio") or {},
                    "direct": reg.get("direct") or {},
                }
                # Populate resolved_keys from persistent registry so scene/talk key existence checks work offline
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
                self.publish(
                    ui_payload=payload,
                    master_data=md,
                    resolved_keys=rkeys,
                    asset_registry=registry,
                    has_imported_data=True,
                )
                return payload
            except Exception as exc:
                print(f"[GGXIndex] Failed to load persistent data: {exc}")

        payload = self._empty_payload()
        self.publish(
            ui_payload=payload,
            master_data={},
            resolved_keys={},
            asset_registry=_empty_asset_registry(),
            has_imported_data=False,
        )
        return payload

    def get_bundle_path(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Path]:
        snap = snapshot or self.snapshot
        p = snap.resolved_keys.get(key)
        if not p:
            return None
        path_obj = Path(p)
        return path_obj if path_obj.is_file() else None

    def resolve_persistent_spine(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[dict]:
        snap = snapshot or self.snapshot
        entry = snap.asset_registry.get("spine", {}).get(key)
        if not entry:
            return None
        rel_manifest = entry if isinstance(entry, str) else entry.get("manifest")
        if not rel_manifest:
            return None
        mpath = (self.data_dir / rel_manifest).resolve()
        if not mpath.is_file():
            return None
        try:
            return json.loads(mpath.read_text(encoding="utf-8"))
        except Exception:
            return None

    def resolve_persistent_image(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Path]:
        snap = snapshot or self.snapshot
        rel = snap.asset_registry.get("images", {}).get(key)
        if not rel:
            return None
        rel_str = rel if isinstance(rel, str) else rel.get("path", "")
        if not rel_str:
            return None
        p = (self.data_dir / rel_str).resolve()
        return p if p.is_file() else None

    def resolve_persistent_audio(
        self, key: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Tuple[str, Path, dict]]:
        snap = snapshot or self.snapshot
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
            p = (self.data_dir / rel_str).resolve()
            if p.is_file():
                meta = entry if isinstance(entry, dict) else {"path": rel_str, "mediaType": media_type_for_path(p)}
                return cand, p, meta
        return None

    def resolve_persistent_direct(
        self, rel_path: str, snapshot: Optional[IndexSnapshot] = None
    ) -> Optional[Tuple[Path, str]]:
        snap = snapshot or self.snapshot
        norm_rel = rel_path.replace("\\", "/").lstrip("/")
        entry = snap.asset_registry.get("direct", {}).get(norm_rel)
        if not entry:
            return None
        rel_str = entry if isinstance(entry, str) else entry.get("path", "")
        if not rel_str:
            return None
        base = (self.data_dir / "direct").resolve()
        target = (self.data_dir / rel_str).resolve()
        if base not in target.parents and target != base:
            raise PermissionError("Path escapes persistent direct directory")
        if not target.is_file():
            return None
        mtype = entry.get("mediaType") if isinstance(entry, dict) else media_type_for_path(target)
        return target, mtype or media_type_for_path(target)