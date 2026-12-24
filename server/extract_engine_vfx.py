"""
Data-driven Unity Engine VFX & Emotion Extractor for GGXView.
Reads directly from read-only Unity bundles (EmotionsIconVfx.prefab, EmotionEffect.bundle,
VE/ADV_* + VE/linesp + Addressables dependency bundles, and Scenario Curtain logo) and writes
pure data specs + textures under engine_assets/ so the web renderer has zero hardcoded guesses.
"""

from __future__ import annotations

import json
import math
import os
import struct
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import UnityPy

UnityPy.config.FALLBACK_UNITY_VERSION = "2022.3.50f1"

ROOT = Path(r"E:\Multi\GGXView")
SERVER_DIR = ROOT / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import catalog_parser
import indexer

# Exact bone mapping extracted directly from GameAssembly.dll
# Assets.Utilities.Spine.EmotionAnimator.TypeToBoneName (VA 0x185f1dfe0):
#   case 10 (Sigh) => "emotion_lower"
#   case 11 (Sparkle), case 15 (Inspiration) => "emotion_top_right"
#   default (1..9, 12..14) => "emotion_top_left"
EMOTION_TYPE_NAMES: Dict[int, str] = {
    1: "Note",
    2: "Shock",
    3: "Angry",
    4: "ExclamationMark",
    5: "Sweat1",
    6: "Sweat2",
    7: "Heart",
    8: "QuestionMark",
    9: "Surprise",
    10: "Sigh",
    11: "Sparkle",
    12: "Silence",
    13: "Laugh",
    14: "Dissatisfaction",
    15: "Inspiration",
}

EMOTION_BONE_MAP: Dict[int, str] = {
    i: (
        "emotion_lower"
        if i == 10
        else ("emotion_top_right" if i in (11, 15) else "emotion_top_left")
    )
    for i in range(1, 16)
}

SCREEN_VFX_NAMES: List[str] = [
    "ADV_Alert",
    "ADV_Beam1",
    "ADV_Beam2",
    "ADV_Bite",
    "ADV_Blow",
    "ADV_Blow2",
    "ADV_Bullet",
    "ADV_Current",
    "ADV_Explode1",
    "ADV_Explode2",
    "ADV_Flame",
    "ADV_Flash",
    "ADV_Hit1",
    "ADV_Hit2",
    "ADV_Hit3",
    "ADV_Lightning",
    "ADV_RifleHitLoop",
    "ADV_Scratch",
    "ADV_ShockWave",
    "ADV_Slash1",
    "ADV_Slash2",
    "ADV_Slash3",
    "ADV_Spark",
    "ADV_SpeedlineLeft",
    "ADV_SpeedlineRight",
    "ADV_Splash",
    "ADV_Swing",
    "Line",
    "line",
    "linesp",
    "windline",
]


def _quat_to_deg_z(q: Dict[str, Any]) -> float:
    x = float(q.get("x", 0.0))
    y = float(q.get("y", 0.0))
    z = float(q.get("z", 0.0))
    w = float(q.get("w", 1.0))
    siny = 2.0 * (w * z + x * y)
    cosy = 1.0 - 2.0 * (y * y + z * z)
    return round(math.degrees(math.atan2(siny, cosy)), 3)


def _extract_minmax_curve(mc: Optional[Dict[str, Any]], rad_to_deg: bool = False) -> Any:
    if not mc:
        return {"mode": 0, "val": 0.0}
    state = int(mc.get("minMaxState", 0))
    sc = float(mc.get("scalar", 1.0))
    mult = (180.0 / math.pi) if rad_to_deg else 1.0
    if state == 0:
        return {"mode": 0, "val": round(sc * mult, 5)}
    if state == 3:
        min_sc = float(mc.get("minScalar", sc))
        return {
            "mode": 3,
            "min": round(min_sc * mult, 5),
            "max": round(sc * mult, 5),
        }
    max_c_obj = mc.get("maxCurve", {})
    curve = max_c_obj.get("m_Curve", [])
    post_inf = int(max_c_obj.get("m_PostInfinity", 2))
    pts = [
        [
            round(float(k.get("time", 0.0)), 4),
            round(float(k.get("value", 0.0)) * sc * mult, 5),
        ]
        for k in curve
    ]
    if state == 2:
        min_sc = float(mc.get("minScalar", sc))
        min_c_obj = mc.get("minCurve", {})
        min_curve = min_c_obj.get("m_Curve", [])
        min_post_inf = int(min_c_obj.get("m_PostInfinity", 2))
        min_pts = [
            [
                round(float(k.get("time", 0.0)), 4),
                round(float(k.get("value", 0.0)) * min_sc * mult, 5),
            ]
            for k in min_curve
        ]
        out_c: Dict[str, Any] = {"mode": 2, "pts": pts, "minPts": min_pts}
        if post_inf != 2:
            out_c["postInf"] = post_inf
        if min_post_inf != 2:
            out_c["minPostInf"] = min_post_inf
        return out_c
    out_c1: Dict[str, Any] = {"mode": 1, "pts": pts}
    if post_inf != 2:
        out_c1["postInf"] = post_inf
    return out_c1


def _extract_color_rgba(c: Optional[Dict[str, Any]]) -> List[float]:
    if not c:
        return [1.0, 1.0, 1.0, 1.0]
    return [
        round(float(c.get("r", 1.0)), 4),
        round(float(c.get("g", 1.0)), 4),
        round(float(c.get("b", 1.0)), 4),
        round(float(c.get("a", 1.0)), 4),
    ]


def _extract_gradient(grad: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    if not grad:
        return {"colors": [[0.0, 1.0, 1.0, 1.0]], "alphas": [[0.0, 1.0], [1.0, 1.0]]}
    nc = int(grad.get("m_NumColorKeys", 0))
    na = int(grad.get("m_NumAlphaKeys", 0))
    colors = []
    for i in range(nc):
        t = round(float(grad.get(f"ctime{i}", 0)) / 65535.0, 4)
        k = grad.get(f"key{i}", {})
        colors.append(
            [
                t,
                round(float(k.get("r", 1.0)), 4),
                round(float(k.get("g", 1.0)), 4),
                round(float(k.get("b", 1.0)), 4),
            ]
        )
    alphas = []
    for i in range(na):
        t = round(float(grad.get(f"atime{i}", 0)) / 65535.0, 4)
        k = grad.get(f"key{i}", {})
        alphas.append([t, round(float(k.get("a", 1.0)), 4)])
    # Fix Unity unused trailing alpha sentinel (e.g. ADV_Slash1/3 & ADV_Hit3 layer C:
    # flashes 0->1->0 at t=0.07..0.25, then trailing unused key at t=1.0 defaults to a=1.0).
    if (
        len(alphas) >= 3
        and alphas[-1][0] >= 0.99
        and alphas[-1][1] >= 0.99
        and alphas[-2][1] <= 0.01
        and alphas[-2][0] <= 0.35
    ):
        alphas[-1][1] = 0.0
    return {"colors": colors, "alphas": alphas}


def _extract_ps_data(ps: Dict[str, Any], psr: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    im = ps.get("InitialModule", {})
    em = ps.get("EmissionModule", {})
    sm = ps.get("SizeModule", {})
    vm = ps.get("VelocityModule", {})
    rm = ps.get("RotationModule", {})
    cm = ps.get("ColorModule", {})
    uvm = ps.get("UVModule", {})
    shm = ps.get("ShapeModule", {})

    bursts = []
    for b in em.get("m_Bursts", []):
        cc = b.get("countCurve", {})
        cnt = int(round(float(cc.get("scalar", b.get("minCount", 1)))))
        bursts.append(
            {
                "time": round(float(b.get("time", 0.0)), 4),
                "count": max(1, cnt),
                "cycles": int(b.get("cycleCount", 1) or 1),
                "interval": round(float(b.get("repeatInterval", 0.01)), 4),
            }
        )

    uv_info = None
    if uvm.get("enabled"):
        tx = max(1, int(uvm.get("tilesX", 1)))
        ty = max(1, int(uvm.get("tilesY", 1)))
        ft = _extract_minmax_curve(uvm.get("frameOverTime"))
        sf = _extract_minmax_curve(uvm.get("startFrame"))
        # Compute static tile index if constant frameOverTime
        tile_idx = None
        if ft.get("mode") == 0:
            tile_idx = min(tx * ty - 1, max(0, int(math.floor(ft["val"] * tx * ty + 1e-6))))
        uv_info = {
            "tilesX": tx,
            "tilesY": ty,
            "cycles": round(float(uvm.get("cycles", 1.0)), 3),
            "frameOverTime": ft,
            "startFrame": sf,
            "tile": tile_idx,
            "animType": int(uvm.get("animationType", 0)),
            "rowMode": int(uvm.get("rowMode", 0)),
            "rowIndex": int(uvm.get("rowIndex", 0)),
        }

    size_over_life = None
    if sm.get("enabled"):
        sep = bool(sm.get("separateAxes"))
        size_over_life = {
            "separateAxes": sep,
            "x": _extract_minmax_curve(sm.get("curve")),
            "y": _extract_minmax_curve(sm.get("y")) if sep else None,
        }

    vel_over_life = None
    if vm.get("enabled"):
        vel_over_life = {
            "x": _extract_minmax_curve(vm.get("x")),
            "y": _extract_minmax_curve(vm.get("y")),
            "z": _extract_minmax_curve(vm.get("z")),
            "speedMod": _extract_minmax_curve(vm.get("speedModifier")),
            "inWorldSpace": bool(vm.get("inWorldSpace")),
        }

    rot_over_life = None
    if rm.get("enabled"):
        rot_over_life = _extract_minmax_curve(rm.get("curve"), rad_to_deg=True)

    color_over_life = None
    if cm.get("enabled"):
        g = cm.get("gradient", {}).get("maxGradient", {})
        color_over_life = _extract_gradient(g)

    shape = None
    if shm.get("enabled"):
        sp = shm.get("m_Position", {})
        ss = shm.get("m_Scale", {})
        sr = shm.get("m_Rotation", {}) or {}
        rad_raw = shm.get("radius", 0.0)
        rad_val = rad_raw.get("value", 0.0) if isinstance(rad_raw, dict) else rad_raw
        arc_raw = shm.get("arc", 360.0)
        arc_val = arc_raw.get("value", 360.0) if isinstance(arc_raw, dict) else arc_raw
        arc_mode = int(arc_raw.get("mode", 0)) if isinstance(arc_raw, dict) else 0
        ang_raw = shm.get("angle", 25.0)
        ang_val = ang_raw.get("value", 25.0) if isinstance(ang_raw, dict) else ang_raw
        rt_raw = shm.get("radiusThickness")
        rad_thick = round(float(rt_raw), 4) if rt_raw is not None else 1.0
        shape = {
            "type": int(shm.get("type", 0)),
            "radius": round(float(rad_val or 0.0), 4),
            "radiusThickness": rad_thick,
            "angle": round(float(ang_val or 25.0), 3),
            "arc": round(float(arc_val or 360.0), 3),
            "arcMode": arc_mode,
            "pos": [round(float(sp.get("x", 0.0)), 4), round(float(sp.get("y", 0.0)), 4), round(float(sp.get("z", 0.0)), 4)],
            "rot": [round(float(sr.get("x", 0.0)), 3), round(float(sr.get("y", 0.0)), 3), round(float(sr.get("z", 0.0)), 3)],
            "scale": [round(float(ss.get("x", 1.0)), 4), round(float(ss.get("y", 1.0)), 4), round(float(ss.get("z", 1.0)), 4)],
            "randDir": round(float(shm.get("randomDirectionAmount", 0.0) or 0.0), 4),
            "randPos": round(float(shm.get("randomPositionAmount", 0.0) or 0.0), 4),
        }

    limit_vel = None
    lm = ps.get("ClampVelocityModule") or {}
    if lm.get("enabled"):
        limit_vel = {
            "limit": _extract_minmax_curve(lm.get("magnitude") or lm.get("x")),
            "dampen": round(float(lm.get("dampen", 0.0) or 0.0), 4),
        }

    fixed_seed = None
    if not bool(ps.get("autoRandomSeed", True)):
        fixed_seed = int(ps.get("randomSeed", 0) or 0) & 0xFFFFFFFF

    sc_mod = im.get("startColor", {})
    start_color_mode = int(sc_mod.get("minMaxState", 0))
    start_color = _extract_color_rgba(sc_mod.get("maxColor"))
    start_color_min = _extract_color_rgba(sc_mod.get("minColor")) if start_color_mode in (2, 3) else None

    piv = (psr or {}).get("m_Pivot", {})
    flip = (psr or {}).get("m_Flip", {})
    return {
        "duration": round(float(ps.get("lengthInSec", 1.0)), 4),
        "looping": bool(ps.get("looping")),
        "prewarm": bool(ps.get("prewarm")),
        "fixedSeed": fixed_seed,
        "scalingMode": int(ps.get("scalingMode", 0)),
        "simSpace": int(ps.get("moveWithTransform", 0)),
        "startDelay": _extract_minmax_curve(im.get("startDelay")),
        "startLifetime": _extract_minmax_curve(im.get("startLifetime")),
        "startSpeed": _extract_minmax_curve(im.get("startSpeed")),
        "size3D": bool(im.get("size3D")),
        "startSize": _extract_minmax_curve(im.get("startSize")),
        "startSizeY": _extract_minmax_curve(im.get("startSizeY")) if im.get("size3D") else None,
        "startRotZ": _extract_minmax_curve(im.get("startRotation"), rad_to_deg=True),
        "startColor": start_color,
        "startColorMin": start_color_min,
        "gravity": _extract_minmax_curve(im.get("gravityModifier")),
        "emitEnabled": bool(em.get("enabled", True)),
        "rateOverTime": _extract_minmax_curve(em.get("rateOverTime")),
        "bursts": bursts,
        "shape": shape,
        "velOverLife": vel_over_life,
        "limitVel": limit_vel,
        "sizeOverLife": size_over_life,
        "rotOverLife": rot_over_life,
        "colorOverLife": color_over_life,
        "uv": uv_info,
        "renderMode": int((psr or {}).get("m_RenderMode", 0)),
        "lengthScale": round(float((psr or {}).get("m_LengthScale", 2.0)), 4),
        "velocityScale": round(float((psr or {}).get("m_VelocityScale", 0.0)), 4),
        "pivot": [round(float(piv.get("x", 0.0)), 4), round(float(piv.get("y", 0.0)), 4)],
        "flip": [round(float(flip.get("x", 0.0)), 4), round(float(flip.get("y", 0.0)), 4)],
        "sortingOrder": int((psr or {}).get("m_SortingOrder", 0)),
        "sortingFudge": round(float((psr or {}).get("m_SortingFudge", 0.0)), 4),
    }


def extract_emotions() -> Dict[str, Any]:
    # 1. Read exact clip stopTimes from EmotionEffect bundle
    clip_stops: Dict[str, float] = {}
    ee_bundle = ROOT / "engine_assets" / "StreamingAssets" / "aa" / "StandaloneWindows64" / "7a8a1d5e8c31e106281c12449d0a7e99.bundle"
    env_ee = UnityPy.load(str(ee_bundle))
    for o in env_ee.objects:
        if o.type.name == "AnimationClip":
            d = o.read_typetree()
            nm = d.get("m_Name", "")
            st = float(d.get("m_MuscleClip", {}).get("m_StopTime", 0.0))
            if nm in EMOTION_TYPE_NAMES.values() and st > 0:
                clip_stops[nm] = round(st, 4)

    # 2. Read EmotionsIconVfx.prefab directly from active unity_data bundle (fallback to ROOT/unity_data)
    rel_emo = Path(r"9badc97ad0e5916128869722fa55c0d2\e8822d9b6a1c175345c2f613fa1ef814\__data")
    vfx_bundle = ROOT / "unity_data" / rel_emo
    cfg_p = ROOT / "data" / "meta" / "import_config.json"
    if cfg_p.exists():
        try:
            u_cfg = Path(json.loads(cfg_p.read_text(encoding="utf-8")).get("unityDataDir", ""))
            if (u_cfg / rel_emo).exists():
                vfx_bundle = u_cfg / rel_emo
        except Exception:
            pass
    env = UnityPy.load(str(vfx_bundle))
    gos, tfs, pss, psrs = {}, {}, {}, {}
    atlas_w, atlas_h = 1024, 1024
    for o in env.objects:
        t = o.type.name
        if t == "GameObject":
            gos[o.path_id] = o.read_typetree()
        elif t in ("Transform", "RectTransform"):
            tfs[o.path_id] = o.read_typetree()
        elif t == "ParticleSystem":
            d = o.read_typetree()
            pss[d["m_GameObject"]["m_PathID"]] = d
        elif t == "ParticleSystemRenderer":
            d = o.read_typetree()
            psrs[d["m_GameObject"]["m_PathID"]] = d
        elif t == "Texture2D":
            tex = o.read()
            if "SymbolEmotion" in tex.m_Name:
                atlas_w, atlas_h = int(tex.m_Width), int(tex.m_Height)
                out_atlas = ROOT / "engine_assets" / "UI" / "symbol_emotion_atlas.png"
                out_atlas.parent.mkdir(parents=True, exist_ok=True)
                if not out_atlas.exists():
                    tex.image.save(out_atlas)

    tf_by_go = {d["m_GameObject"]["m_PathID"]: d for d in tfs.values()}
    pos_scale = 5.0
    emotions: Dict[str, Any] = {}
    for go_pid, go in gos.items():
        nm = go.get("m_Name", "")
        if nm == "Position":
            tf = tf_by_go.get(go_pid, {})
            pos_scale = round(float(tf.get("m_LocalScale", {}).get("x", 5.0)), 4)
        if nm.isdigit():
            eid = int(nm)
            if 1 <= eid <= 15 and go_pid in pss:
                tf = tf_by_go.get(go_pid, {})
                lp = tf.get("m_LocalPosition", {})
                lr = tf.get("m_LocalRotation", {})
                ls = tf.get("m_LocalScale", {})
                ps_data = _extract_ps_data(pss[go_pid], psrs.get(go_pid))
                ename = EMOTION_TYPE_NAMES[eid]
                emotions[str(eid)] = {
                    "id": eid,
                    "name": ename,
                    "bone": EMOTION_BONE_MAP[eid],
                    "stopTime": clip_stops.get(ename, 2.0),
                    "localPos": [round(float(lp.get("x", 0.0)), 4), round(float(lp.get("y", 0.0)), 4)],
                    "localRotDeg": _quat_to_deg_z(lr),
                    "localScale": [round(float(ls.get("x", 1.0)), 4), round(float(ls.get("y", 1.0)), 4)],
                    "ps": ps_data,
                }

    spec = {
        "source": "EmotionsIconVfx.prefab + EmotionEffect.bundle + EmotionAnimator.TypeToBoneName",
        "atlas": "/engine/UI/symbol_emotion_atlas.png",
        "atlasSize": [atlas_w, atlas_h],
        "tilesX": 4,
        "tilesY": 4,
        "positionScale": pos_scale,
        "spinePixelsPerUnit": 100.0,
        "cockpitEmotionScale": 100.0,
        "cockpitBoxSize": 520.0,
        "emotions": emotions,
    }
    out_path = ROOT / "engine_assets" / "UI" / "emotion_vfx_spec.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(spec, indent=2), encoding="utf-8")
    print(f"[Emotions] Wrote {len(emotions)} emotion ParticleSystems -> {out_path}")
    return spec


def _get_active_source_dirs() -> Tuple[Path, Path]:
    cfg_path = ROOT / "data" / "meta" / "import_config.json"
    if cfg_path.is_file():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            u = Path(cfg.get("unityDataDir") or "")
            l = Path(cfg.get("localDataDir") or "")
            if u.is_dir() and l.is_dir():
                return u, l
        except Exception:
            pass
    return ROOT / "unity_data", ROOT / "local_data"


def _collect_all_dep_bundles_for_keys(target_keys: Set[str]) -> Dict[str, List[str]]:
    """Use Addressables catalog.bin dep_locs (ALL deps, not just first!) to map key -> all bundle paths."""
    u_dir, l_dir = _get_active_source_dirs()
    disk_idx = catalog_parser.build_disk_bundle_index(
        u_dir, ROOT / "engine_assets" / "StreamingAssets" / "aa"
    )
    key_deps: Dict[str, List[str]] = {}
    bins: List[Path] = []
    aa_dir = l_dir / "com.unity.addressables"
    if aa_dir.is_dir():
        bins.extend(sorted(aa_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime))
    sa_bin = ROOT / "engine_assets" / "StreamingAssets" / "aa" / "catalog.bin"
    if sa_bin.is_file():
        bins.append(sa_bin)

    for bin_path in bins:
        data = bin_path.read_bytes()
        if len(data) < 36:
            continue
        header = struct.unpack_from("<9I", data, 0)
        magic, ver, keys_off, loc_id_off = header[0], header[1], header[2], header[3]
        if magic != catalog_parser.MAGIC or ver != catalog_parser.EXPECTED_VERSION:
            continue
        entries_end = loc_id_off - 4
        table = struct.unpack_from(f"<{(entries_end - keys_off) // 4}I", data, keys_off)
        for i in range(0, len(table) - 1, 2):
            key_rec_off = table[i]
            locs_off = table[i + 1]
            if key_rec_off + 8 > len(data) or locs_off < 4 or locs_off > len(data):
                continue
            _, key_val_ptr = struct.unpack_from("<II", data, key_rec_off)
            if key_val_ptr + 4 > len(data):
                continue
            key_str_off = struct.unpack_from("<I", data, key_val_ptr)[0]
            key_str = catalog_parser.read_catalog_str(data, key_str_off)
            if not key_str or key_str not in target_keys:
                continue
            locs_len = struct.unpack_from("<I", data, locs_off - 4)[0]
            if locs_len == 0 or locs_off + locs_len > len(data):
                continue
            loc_offsets = struct.unpack_from(f"<{locs_len // 4}I", data, locs_off)
            found_paths: List[str] = []
            for lo in loc_offsets:
                if lo + 28 > len(data):
                    continue
                _, _, _, deps_off, _, _, _ = struct.unpack_from("<7I", data, lo)
                if deps_off == 0xFFFFFFFF or deps_off < 4 or deps_off > len(data):
                    continue
                dlen = struct.unpack_from("<I", data, deps_off - 4)[0]
                if dlen < 4 or deps_off + dlen > len(data):
                    continue
                dep_locs = struct.unpack_from(f"<{dlen // 4}I", data, deps_off)
                for dl in dep_locs:
                    if dl < 4 or dl + 8 > len(data):
                        continue
                    dpk_off, diid_off = struct.unpack_from("<II", data, dl)
                    dpk = catalog_parser.read_catalog_str(data, dpk_off) or ""
                    diid = catalog_parser.read_catalog_str(data, diid_off) or ""
                    hints = []
                    if dpk:
                        hints.append(os.path.basename(dpk.replace("\\", "/")))
                    if diid:
                        hints.append(os.path.basename(diid.replace("\\", "/")))
                    dep_data_off = struct.unpack_from("<I", data, dl - 4)[0]
                    bname, h128 = "", ""
                    if dep_data_off != 0xFFFFFFFF and dep_data_off + 8 <= len(data):
                        hash_off, bname_off = struct.unpack_from("<II", data, dep_data_off)
                        if hash_off + 16 <= len(data):
                            h128 = data[hash_off : hash_off + 16].hex()
                            bname = catalog_parser.read_catalog_str(data, bname_off) or ""
                    bp = catalog_parser.resolve_bundle_path(
                        unity_data_dir=u_dir,
                        streaming_aa_dir=ROOT / "engine_assets" / "StreamingAssets" / "aa",
                        bname=bname,
                        h128=h128,
                        primary_key=dpk,
                        internal_id=diid,
                        dep_hints=hints,
                        disk_index=disk_idx,
                    )
                    if bp and bp not in found_paths:
                        found_paths.append(bp)
            if found_paths:
                key_deps[key_str] = found_paths
    return key_deps


def _mat4_mul(a: List[List[float]], b: List[List[float]]) -> List[List[float]]:
    out = [[0.0] * 4 for _ in range(4)]
    for i in range(4):
        for j in range(4):
            out[i][j] = (
                a[i][0] * b[0][j]
                + a[i][1] * b[1][j]
                + a[i][2] * b[2][j]
                + a[i][3] * b[3][j]
            )
    return out


def _trs_mat4(tf: Dict[str, Any]) -> List[List[float]]:
    lp = tf.get("m_LocalPosition", {})
    lr = tf.get("m_LocalRotation", {})
    ls = tf.get("m_LocalScale", {})
    tx, ty, tz = float(lp.get("x", 0.0)), float(lp.get("y", 0.0)), float(lp.get("z", 0.0))
    qx, qy, qz, qw = float(lr.get("x", 0.0)), float(lr.get("y", 0.0)), float(lr.get("z", 0.0)), float(lr.get("w", 1.0))
    sx, sy, sz = float(ls.get("x", 1.0)), float(ls.get("y", 1.0)), float(ls.get("z", 1.0))
    # Quaternion to 3x3 rotation matrix
    xx, yy, zz = qx * qx, qy * qy, qz * qz
    xy, xz, yz = qx * qy, qx * qz, qy * qz
    wx, wy, wz = qw * qx, qw * qy, qw * qz
    r00 = 1.0 - 2.0 * (yy + zz)
    r01 = 2.0 * (xy - wz)
    r02 = 2.0 * (xz + wy)
    r10 = 2.0 * (xy + wz)
    r11 = 1.0 - 2.0 * (xx + zz)
    r12 = 2.0 * (yz - wx)
    r20 = 2.0 * (xz - wy)
    r21 = 2.0 * (yz + wx)
    r22 = 1.0 - 2.0 * (xx + yy)
    return [
        [r00 * sx, r01 * sy, r02 * sz, tx],
        [r10 * sx, r11 * sy, r12 * sz, ty],
        [r20 * sx, r21 * sy, r22 * sz, tz],
        [0.0, 0.0, 0.0, 1.0],
    ]


def _compute_world_3d(tf_pid: int, tfs: Dict[int, Dict[str, Any]], parent_map: Dict[int, int]) -> Tuple[List[float], List[List[float]], float, List[float]]:
    chain = []
    cur = tf_pid
    while cur in tfs:
        chain.append(tfs[cur])
        cur = parent_map.get(cur)
    chain.reverse()
    m = [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
    for tf in chain:
        m = _mat4_mul(m, _trs_mat4(tf))
    wpos = [round(m[0][3], 4), round(m[1][3], 4), round(m[2][3], 4)]
    wmat = [
        [round(m[0][0], 5), round(m[0][1], 5), round(m[0][2], 5)],
        [round(m[1][0], 5), round(m[1][1], 5), round(m[1][2], 5)],
        [round(m[2][0], 5), round(m[2][1], 5), round(m[2][2], 5)],
    ]
    sx_mag = math.sqrt(m[0][0] ** 2 + m[1][0] ** 2 + m[2][0] ** 2) or 1.0
    sy_mag = math.sqrt(m[0][1] ** 2 + m[1][1] ** 2 + m[2][1] ** 2) or 1.0
    sz_mag = math.sqrt(m[0][2] ** 2 + m[1][2] ** 2 + m[2][2] ** 2) or 1.0
    ax_x, ax_y = m[0][0], m[1][0]
    wrot = math.degrees(math.atan2(ax_y, ax_x)) if math.hypot(ax_x, ax_y) > 1e-4 else 0.0
    return wpos, wmat, round(wrot, 3), [round(sx_mag, 4), round(sy_mag, 4), round(sz_mag, 4)]


def extract_screen_vfx() -> Dict[str, Any]:
    target_keys = {f"VE/{fn}" for fn in SCREEN_VFX_NAMES}
    key_deps = _collect_all_dep_bundles_for_keys(target_keys)
    print(f"[ScreenVFX] Resolved catalog dep lists for {len(key_deps)}/{len(target_keys)} VE keys")

    # Load ALL unique dependency bundles into a single CAB -> SerializedFile index!
    all_bundles: Set[str] = set()
    for bps in key_deps.values():
        all_bundles.update(bps)
    # Also include 7a8a1d5e and eb3449a2 just in case
    for extra in (
        ROOT / "engine_assets" / "StreamingAssets" / "aa" / "StandaloneWindows64" / "7a8a1d5e8c31e106281c12449d0a7e99.bundle",
        ROOT / "engine_assets" / "StreamingAssets" / "aa" / "StandaloneWindows64" / "eb3449a214af84d46c179dbe6bc1b3d0.bundle",
    ):
        if extra.is_file():
            all_bundles.add(str(extra))

    cab_objects: Dict[str, Dict[int, Any]] = {}
    cab_externals: Dict[str, List[str]] = {}
    loaded_envs = []
    for bp in sorted(all_bundles):
        try:
            env = UnityPy.load(bp)
            loaded_envs.append(env)
            for bf in env.files.values():
                if not hasattr(bf, "files"):
                    continue
                for cab_name, sf in bf.files.items():
                    if not hasattr(sf, "objects"):
                        continue
                    cab_objects[cab_name] = sf.objects
                    cab_externals[cab_name] = [
                        (e.path.split("/")[1] if e.path.startswith("archive:/") else e.path)
                        for e in getattr(sf, "externals", [])
                    ]
        except Exception as exc:
            print(f"  WARN loading {bp}: {exc}")

    print(f"[ScreenVFX] Indexed {len(cab_objects)} CAB serialized files from {len(all_bundles)} dep bundles")

    tex_out_dir = ROOT / "engine_assets" / "VFX" / "textures"
    tex_out_dir.mkdir(parents=True, exist_ok=True)
    saved_tex_urls: Dict[Tuple[str, int], str] = {}
    used_filenames: Set[str] = set()

    def resolve_pptr(cur_cab: str, pptr: Optional[Dict[str, Any]]) -> Tuple[Optional[str], Optional[Any]]:
        if not pptr:
            return None, None
        fid = int(pptr.get("m_FileID", 0))
        pid = int(pptr.get("m_PathID", 0))
        if pid == 0:
            return None, None
        if fid == 0:
            tcab = cur_cab
        else:
            exts = cab_externals.get(cur_cab, [])
            if fid - 1 >= len(exts):
                return None, None
            tcab = exts[fid - 1]
        objs = cab_objects.get(tcab)
        if not objs or pid not in objs:
            return tcab, None
        return tcab, objs[pid]

    def save_texture_obj(tcab: str, tex_obj: Any) -> Optional[str]:
        key = (tcab, tex_obj.path_id)
        if key in saved_tex_urls:
            return saved_tex_urls[key]
        try:
            t = tex_obj.read()
            if int(t.m_Width) <= 0 or int(t.m_Height) <= 0:
                return None
            safe = "".join(ch if (ch.isalnum() or ch in ("_", "-")) else "_" for ch in (t.m_Name or "tex"))
            fname = f"{safe}.png"
            if fname in used_filenames:
                fname = f"{safe}_{abs(tex_obj.path_id) % 100000}.png"
            used_filenames.add(fname)
            t.image.save(tex_out_dir / fname)
            url = f"/engine/VFX/textures/{fname}"
            saved_tex_urls[key] = url
            return url
        except Exception as exc:
            print(f"  WARN saving tex {tex_obj.path_id}: {exc}")
            return None

    def resolve_material(cur_cab: str, mat_pptr: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        mcab, mobj = resolve_pptr(cur_cab, mat_pptr)
        if not mobj or mobj.type.name != "Material":
            return {"name": "default", "texture": None, "additive": True, "tint": [1.0, 1.0, 1.0, 1.0]}
        d = mobj.read_typetree()
        mname = d.get("m_Name", "")
        sp = d.get("m_SavedProperties", {})
        floats = dict(sp.get("m_Floats", []))
        colors = {n: c for n, c in sp.get("m_Colors", [])}
        tex_envs = sp.get("m_TexEnvs", [])

        # Determine additive vs alpha blending from Unity Material shader/blend props.
        # In URP Particle / ShaderGraph (EFshader_GeneralTexNormal, EFMat_General*, EFMat_Slash*,
        # EFMat_BomberTex2W), luminous combat attack layers render additively with HDR glow;
        # only smoke/cloud/bite/dust materials use standard alpha blending.
        dst_blend = float(floats.get("_DstBlend", 10.0))
        blend_mode = float(floats.get("_Blend", 0.0))
        ml = mname.lower()
        is_opaque_alpha = any(w in ml for w in ("cloud", "smoke", "dust", "shadow", "dark", "black", "howlling", "bite"))
        is_additive = (
            abs(dst_blend - 1.0) < 0.01
            or abs(blend_mode - 2.0) < 0.01
            or (
                not is_opaque_alpha
                and any(w in ml for w in ("add", "glow", "flash", "fla", "spar", "barst", "ring", "general", "slash", "bomber"))
            )
        )
        if is_opaque_alpha and abs(dst_blend - 1.0) > 0.01:
            is_additive = False

        # Pick tint color & true HDR emission gain (ShaderGraph Color_* / _Color / _TintColor)
        tint = [1.0, 1.0, 1.0, 1.0]
        hdr_gain = 1.0
        for ck, c in colors.items():
            if ck.startswith("Color_") or ck in ("_Color", "_TintColor", "_MainColor"):
                r, g, b = float(c.get("r", 0)), float(c.get("g", 0)), float(c.get("b", 0))
                pk = max(r, g, b)
                if pk > hdr_gain:
                    hdr_gain = min(8.0, pk)
        for ck in ("_Color", "_TintColor", "_MainColor", "_BaseColor"):
            if ck in colors:
                c = colors[ck]
                r, g, b, a = float(c.get("r", 1)), float(c.get("g", 1)), float(c.get("b", 1)), float(c.get("a", 1))
                if ck != "_BaseColor" and abs(r - 1.0) < 0.01 and abs(g - 1.0) < 0.01 and abs(b - 1.0) < 0.01:
                    continue
                peak = max(1.0, r, g, b)
                tint = [round(r / peak, 4), round(g / peak, 4), round(b / peak, 4), round(max(0.0, min(1.0, a if a > 0.01 else 1.0)), 4)]
                break

        # Find primary Texture2D (prefer _MainTex / _BaseMap / Texture2D_* over secondary masks/noise)
        tex_url = None
        tex_scale = [1.0, 1.0]
        tex_offset = [0.0, 0.0]
        def _tex_priority(tn: str) -> int:
            tl = tn.lower()
            if tl in ("_maintex", "_basemap"):
                return 0
            if tl.startswith("texture2d_"):
                return 1
            if any(w in tl for w in ("noise", "mask", "dissolve", "bump", "normal", "ramp")):
                return 9
            return 3
        for tname, tinfo in sorted(tex_envs, key=lambda kv: _tex_priority(kv[0])):
            if tname.startswith("unity_"):
                continue
            tpptr = tinfo.get("m_Texture")
            tcab, tobj = resolve_pptr(mcab, tpptr)
            if tobj and tobj.type.name == "Texture2D":
                u = save_texture_obj(tcab, tobj)
                if u:
                    tex_url = u
                    sc = tinfo.get("m_Scale", {})
                    of = tinfo.get("m_Offset", {})
                    tex_scale = [round(float(sc.get("x", 1.0)), 4), round(float(sc.get("y", 1.0)), 4)]
                    tex_offset = [round(float(of.get("x", 0.0)), 4), round(float(of.get("y", 0.0)), 4)]
                    break

        return {
            "name": mname,
            "texture": tex_url,
            "additive": is_additive,
            "tint": tint,
            "hdrGain": round(float(hdr_gain), 3),
            "texScale": tex_scale,
            "texOffset": tex_offset,
            "speed": round(float(floats.get("_Speed", 0.0)), 3) if "_Speed" in floats else None,
            "centerScale": [round(float(colors["_CenterScale"].get("r", 0.0)), 4), round(float(colors["_CenterScale"].get("g", 0.5)), 4)] if "_CenterScale" in colors else None,
        }

    effects_out: Dict[str, Any] = {}
    for fn in SCREEN_VFX_NAMES:
        key = f"VE/{fn}"
        bps = key_deps.get(key, [])
        if not bps:
            print(f"  WARN: no bundle for {key}")
            continue
        env = UnityPy.load(bps[0])
        # Determine primary CAB name
        prim_cab = None
        for bf in env.files.values():
            if hasattr(bf, "files"):
                for cname in bf.files:
                    if hasattr(bf.files[cname], "objects"):
                        prim_cab = cname
                        break
        gos, tfs, pss, psrs, srs = {}, {}, {}, {}, {}
        ps_pid_to_go: Dict[int, int] = {}
        for o in env.objects:
            t = o.type.name
            if t == "GameObject":
                gos[o.path_id] = o.read_typetree()
            elif t in ("Transform", "RectTransform"):
                tfs[o.path_id] = o.read_typetree()
            elif t == "ParticleSystem":
                d = o.read_typetree()
                gpid = d["m_GameObject"]["m_PathID"]
                pss[gpid] = d
                ps_pid_to_go[o.path_id] = gpid
            elif t == "ParticleSystemRenderer":
                d = o.read_typetree()
                psrs[d["m_GameObject"]["m_PathID"]] = d
            elif t == "SpriteRenderer":
                d = o.read_typetree()
                srs[d["m_GameObject"]["m_PathID"]] = d

        tf_by_go = {d["m_GameObject"]["m_PathID"]: pid for pid, d in tfs.items()}
        parent_map: Dict[int, int] = {}
        for pid, d in tfs.items():
            for ch in d.get("m_Children", []):
                parent_map[ch["m_PathID"]] = pid

        def resolve_mesh_meta(mesh_pptr: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
            if not mesh_pptr or not mesh_pptr.get("m_PathID"):
                return None
            mpid = int(mesh_pptr.get("m_PathID", 0))
            mc, mo = resolve_pptr(prim_cab, mesh_pptr) if prim_cab else (None, None)
            if mo and mo.type.name == "Mesh":
                mt = mo.read_typetree()
                ab = mt.get("m_LocalAABB", {})
                ex = ab.get("m_Extent", {})
                ct = ab.get("m_Center", {})
                return {
                    "name": mt.get("m_Name", ""),
                    "ext": [round(float(ex.get("x", 0.5)), 4), round(float(ex.get("y", 0.5)), 4), round(float(ex.get("z", 0.0)), 4)],
                    "ctr": [round(float(ct.get("x", 0.0)), 4), round(float(ct.get("y", 0.0)), 4), round(float(ct.get("z", 0.0)), 4)],
                }
            if mpid == 10210:
                return {"name": "Quad", "ext": [0.5, 0.5, 0.0], "ctr": [0.0, 0.0, 0.0]}
            if mpid == 10207:
                return {"name": "Sphere", "ext": [0.5, 0.5, 0.5], "ctr": [0.0, 0.0, 0.0]}
            return None

        layers = []
        go_to_layer_idx: Dict[int, int] = {}
        raw_sub_refs: Dict[int, List[int]] = {}
        max_dur = 0.0
        for go_pid, ps in pss.items():
            go = gos.get(go_pid, {})
            if not go.get("m_IsActive", True):
                continue
            tf_pid = tf_by_go.get(go_pid)
            wpos, wmat, wrot, wscale = _compute_world_3d(tf_pid, tfs, parent_map) if tf_pid else ([0.0, 0.0, 0.0], [[1,0,0],[0,1,0],[0,0,1]], 0.0, [1.0, 1.0, 1.0])
            tf_self = tfs.get(tf_pid, {}) if tf_pid else {}
            lsc = tf_self.get("m_LocalScale", {})
            local_scale = [round(float(lsc.get("x", 1.0)), 4), round(float(lsc.get("y", 1.0)), 4), round(float(lsc.get("z", 1.0)), 4)]
            psr = psrs.get(go_pid)
            ps_data = _extract_ps_data(ps, psr)
            if ps_data.get("renderMode") == 4:
                m_meta = resolve_mesh_meta((psr or {}).get("m_Mesh"))
                if m_meta:
                    ps_data["mesh"] = m_meta
            mats = (psr or {}).get("m_Materials", [])
            mat_info = resolve_material(prim_cab, mats[0] if mats else None) if prim_cab else {"name": "none", "texture": None, "additive": True, "tint": [1, 1, 1, 1]}
            # Estimate effective duration (for non-looping one-shots)
            life_max = ps_data["startLifetime"].get("max", ps_data["startLifetime"].get("val", 0.5))
            delay_max = ps_data["startDelay"].get("max", ps_data["startDelay"].get("val", 0.0))
            if ps_data["bursts"]:
                last_b = max(b["time"] + max(0, b["cycles"] - 1) * b["interval"] for b in ps_data["bursts"])
                eff_dur = delay_max + last_b + life_max
            else:
                eff_dur = delay_max + min(ps_data["duration"], 1.8) + life_max
            if not ps_data["looping"]:
                max_dur = max(max_dur, eff_dur)
            # Track Unity SubModule sub-emitter references
            sub_mod = ps.get("SubModule", {})
            if sub_mod.get("enabled"):
                sub_gos = []
                for se in sub_mod.get("subEmitters", []):
                    se_pid = (se.get("emitter") or {}).get("m_PathID", 0)
                    se_go = ps_pid_to_go.get(se_pid)
                    if se_go and se_go not in sub_gos:
                        sub_gos.append(se_go)
                if sub_gos:
                    raw_sub_refs[go_pid] = sub_gos
            layer_obj = {
                "_goPid": go_pid,
                "name": go.get("m_Name", "ps"),
                "worldPos": [wpos[0], wpos[1]],
                "worldPos3": wpos,
                "worldMat": wmat,
                "worldRotDeg": wrot,
                "worldScale": [wscale[0], wscale[1]],
                "localScale": local_scale,
                "ps": ps_data,
                "material": mat_info,
            }
            layers.append(layer_obj)

        layers.sort(key=lambda l: (l["ps"]["sortingOrder"], -l["ps"]["sortingFudge"]))
        for idx_l, lobj in enumerate(layers):
            go_to_layer_idx[lobj["_goPid"]] = idx_l
        sub_target_indices: Set[int] = set()
        for idx_l, lobj in enumerate(layers):
            sub_gos = raw_sub_refs.get(lobj["_goPid"], [])
            if sub_gos:
                sub_idxs = [go_to_layer_idx[g] for g in sub_gos if g in go_to_layer_idx]
                if sub_idxs:
                    lobj["subEmitters"] = sub_idxs
                    sub_target_indices.update(sub_idxs)
        for idx_l, lobj in enumerate(layers):
            if idx_l in sub_target_indices:
                lobj["isSubEmitter"] = True
            lobj.pop("_goPid", None)

        # Capture SpriteRenderer shader params (e.g. VE/linesp EFMat_saturated_lineworkWi)
        sprite_shader = None
        for sr_go, sr in srs.items():
            smats = sr.get("m_Materials", [])
            if smats and prim_cab:
                sminfo = resolve_material(prim_cab, smats[0])
                if sminfo.get("name"):
                    sprite_shader = sminfo
                    break

        effects_out[fn] = {
            "name": fn,
            "looping": any(l["ps"]["looping"] for l in layers) or fn == "linesp",
            "duration": round(max(0.45, min(3.0, max_dur if max_dur > 0 else 1.2)), 3),
            "layers": layers,
        }
        if sprite_shader:
            effects_out[fn]["spriteShader"] = sprite_shader
        tex_hits = sum(1 for l in layers if l["material"].get("texture"))
        print(f"  VE/{fn:15s}: {len(layers):2d} layers, {tex_hits:2d} textured, dur={effects_out[fn]['duration']:.2f}s")

    out_path = ROOT / "engine_assets" / "VFX" / "screen_vfx_spec.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({"effects": effects_out}, indent=2), encoding="utf-8")
    print(f"[ScreenVFX] Wrote {len(effects_out)} VFX specs & {len(saved_tex_urls)} unique textures -> {out_path}")
    return effects_out


def extract_curtain_logo() -> None:
    # From eb3449a2 Curtain MB: FileID 2 -> 7a8a1d5e8c31e106281c12449d0a7e99.bundle
    # normalLogoTexture PathID=6777291070958465709, ratedLogoTexture PathID=-2275029951905106839
    bp = ROOT / "engine_assets" / "StreamingAssets" / "aa" / "StandaloneWindows64" / "7a8a1d5e8c31e106281c12449d0a7e99.bundle"
    env = UnityPy.load(str(bp))
    out_dir = ROOT / "engine_assets" / "UI"
    out_dir.mkdir(parents=True, exist_ok=True)
    targets = {
        6777291070958465709: "curtain_logo.png",
        -2275029951905106839: "curtain_logo_rated.png",
    }
    for o in env.objects:
        if o.path_id in targets and o.type.name == "Texture2D":
            tex = o.read()
            dst = out_dir / targets[o.path_id]
            tex.image.save(dst)
            print(f"[Curtain] Saved {tex.m_Name} ({tex.m_Width}x{tex.m_Height}) -> {dst}")


if __name__ == "__main__":
    extract_emotions()
    extract_screen_vfx()
    extract_curtain_logo()
