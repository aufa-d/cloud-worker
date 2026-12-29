"""Date / SpecialMemory (610xxx) owner resolution using tag=201 ground truth and structured fallbacks."""

from __future__ import annotations

import re
from typing import Optional, Tuple

from indexing.constants import _infer_base_id
from indexing.context import BuildContext


def _norm_alnum(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(s or "").lower())


def resolve_date_card_owner(
    ctx: BuildContext, ep_obj: dict, m_ref_s: str, ent_obj: dict
) -> Tuple[Optional[dict], str, str, str]:
    """Returns (ch_info, base_id, card_asset_id, parsed_variant_title)."""
    chars_by_id = ctx.chars_by_id
    chars_by_asset = ctx.chars_by_asset
    bases = ctx.bases
    hubs_map = ctx.hubs_map
    date_memory_map = ctx.md.get("date_memory_map", {})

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

    # 1. Direct assetId lookup ONLY if character name doesn't contradict ep_title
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
        if len(var_matches) > 1:
            for c_hit in var_matches:
                c_words = set(re.findall(r"[a-z]{3,}", str(c_hit.get("name") or "").lower()))
                if q_words & c_words:
                    return c_hit, str(c_hit["baseId"]), str(c_hit["assetId"]), c_hit.get("variantTitle") or q_var

    # 3. Ground truth from actual scene frames if cached
    sc_id_d = ent_obj.get("sceneId") or ""
    if sc_id_d:
        for fr_d in ctx.md.get("scene_frames", {}).get(sc_id_d, []):
            cfg_d = fr_d.get("config") or {}
            for ck_d in ("Character1", "Character2", "HiddenCharacter"):
                ca_d = str((cfg_d.get(ck_d) or {}).get("AssetId") or "").strip()
                m6 = re.match(r"^(\d{6})", ca_d)
                if m6 and m6.group(1) in chars_by_asset:
                    ch_hit = chars_by_asset[m6.group(1)]
                    return ch_hit, str(ch_hit["baseId"]), m6.group(1), ch_hit.get("variantTitle") or q_var

    # 4. Resolve character baseId from ep_title name
    best_bid = ""
    best_score = 0
    for b_k, h_o in hubs_map.items():
        h_nm = str(h_o.get("name") or "").strip()
        if not h_nm or "&" in h_nm:
            continue
        h_words = set(re.findall(r"[a-z]{3,}", h_nm.lower()))
        overlap = q_words & h_words
        if not overlap:
            if "tatiana" in q_words and "tatyana" in h_words:
                overlap = {"tatyana"}
            elif "nanasa" in q_words and "nanairo" in h_words:
                overlap = {"nanairo"}
        if overlap:
            sc_val = len(overlap) * 10 + (5 if _norm_alnum(h_nm) in q_name_norm else 0)
            h_tokens = re.findall(r"[a-z]{3,}", h_nm.lower())
            h_first = h_tokens[0] if h_tokens else ""
            if h_first and h_first in q_words:
                sc_val += 8
            if sc_val > best_score:
                best_score = sc_val
                best_bid = b_k

    if best_bid:
        if is_focus_ep:
            focus_ch = chars_by_asset.get(f"{best_bid}301") or next(
                (c for c in chars_by_asset.values() if str(c.get("baseId")) == best_bid), None
            )
            return focus_ch, best_bid, f"{best_bid}_focus", "Focus"
        cand_cards = [c for c in chars_by_asset.values() if str(c.get("baseId")) == best_bid]
        if cand_cards:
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
