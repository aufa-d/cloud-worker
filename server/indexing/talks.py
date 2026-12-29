"""Stage 5a: Voice Subtitles (HomeSpeechMaster + CharacterVoiceMaster) & Tweety Talks indexing."""

from __future__ import annotations

from typing import Dict, List

from indexing.constants import _natural_sort_key
from indexing.context import BuildContext


def build_voice_subtitles_and_talks(ctx: BuildContext) -> None:
    ctx.check_cancel()
    md = ctx.md
    resolved_keys = ctx.resolved_keys
    hubs_map = ctx.hubs_map
    bases = ctx.bases
    chars_by_asset = ctx.chars_by_asset
    chars_by_id = ctx.chars_by_id

    voice_labels = md.get("voice_labels", {})
    voice_subtitles: Dict[str, dict] = {}
    for char_asset, entries in md.get("home_speeches", {}).items():
        ctx.check_cancel()
        for ent in entries:
            ctx.check_cancel()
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

    for vg in ctx.voice_groups:
        if vg["bucket"] not in ("ASCS", "ASS"):
            continue
        for ak in vg["tracks"]:
            if ak in voice_subtitles:
                continue
            stem = ak.rsplit("/", 1)[-1].rsplit(".", 1)[0]
            if stem in voice_labels:
                voice_subtitles[ak] = {"title": voice_labels[stem]["label"], "text": ""}

    ctx.voice_subtitles = voice_subtitles

    talks_summary: List[dict] = []
    npc_by_num_id = {np["id"]: np for np in ctx.npc_profiles.values() if isinstance(np.get("id"), int)}
    for tid, msgs in sorted(md.get("talks", {}).items(), key=lambda x: _natural_sort_key(x[0])):
        ctx.check_cancel()
        if not msgs:
            continue
        participant_bids: List[str] = []
        participant_names: List[str] = []
        preview = ""
        for m in msgs:
            ctx.check_cancel()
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

    ctx.talks_summary = talks_summary
