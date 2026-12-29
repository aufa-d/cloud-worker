"""Automatic PNG palette sampling for character nameplates (TCNP) and squad emblems (TTE/TTL)."""

from __future__ import annotations

import colorsys
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple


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


def extract_asset_palette(
    asset_key: str,
    fallback_color: str,
    *,
    resolved_keys: Dict[str, str],
    data_dir: Path,
    tcnp_palette_cache: Optional[Dict[str, List[str]]] = None,
    blob_bytes_loader: Optional[Callable[[str], Optional[bytes]]] = None,
    for_emblem: bool = False,
) -> Tuple[str, str]:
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

            img_path = extract_image(asset_key, bp, data_dir)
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
