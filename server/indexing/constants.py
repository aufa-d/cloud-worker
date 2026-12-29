"""Shared constants, regex patterns, snapshot types, and pure helpers for GGXIndex."""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any, Dict, List, Optional, Tuple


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

SPINE_PREFIX_ORDER = {
    "SCS": 0,
    "SCBS": 1,
    "SBSX": 2,
    "SBC": 3,
    "SBCV": 4,
    "SBM": 5,
    "SBES": 6,
    "SSD": 7,
}

RARITY_RANK = {"SSR": 0, "SR": 1, "R": 2}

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
