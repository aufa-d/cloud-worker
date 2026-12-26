"""
Unit tests for GGXView Hybrid Local-First Localization Engine (server/locale_pipeline.py).
"""
from __future__ import annotations

import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

from locale_pipeline import (
    WORK_SCHEMA,
    compute_stats,
    extract_work_files,
    pack_to_dist,
    pull_from_r2,
    push_dist_to_r2,
    validate_work_files,
)


class _MockS3:
    def __init__(self) -> None:
        self.public_bucket = "ggx-public"
        self.private_bucket = "ggx-private"
        self.store: Dict[Tuple[str, str], bytes] = {}
        self.put_log: List[Tuple[str, str, Optional[str]]] = []

    def seed_json(self, bucket: str, key: str, obj: Any, *, gzipped: bool = False) -> None:
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if gzipped:
            raw = gzip.compress(raw)
        self.store[(bucket, key)] = raw

    def list_keys(self, bucket: str, prefix: str = "") -> Set[str]:
        return {k for (b, k) in self.store.keys() if b == bucket and k.startswith(prefix)}

    def get_bytes(self, bucket: str, key: str) -> Optional[bytes]:
        return self.store.get((bucket, key))

    def get_json(self, bucket: str, key: str, *, gzipped: bool = False) -> Optional[Any]:
        raw = self.get_bytes(bucket, key)
        if raw is None:
            return None
        if gzipped:
            raw = gzip.decompress(raw)
        return json.loads(raw.decode("utf-8"))

    def put_bytes(
        self,
        bucket: str,
        key: str,
        data: bytes,
        *,
        content_type: Optional[str] = None,
        cache_control: Optional[str] = None,
    ) -> None:
        self.store[(bucket, key)] = data
        self.put_log.append((bucket, key, cache_control))

    def put_json(
        self,
        bucket: str,
        key: str,
        obj: Any,
        *,
        gzipped: bool = False,
        cache_control: Optional[str] = None,
    ) -> None:
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if gzipped:
            raw = gzip.compress(raw)
        self.put_bytes(bucket, key, raw, cache_control=cache_control)


def _seed_sample_r2(s3: _MockS3) -> None:
    ver = "20261225T120000Z_test"
    s3.seed_json(s3.private_bucket, "state/latest_release.json", {"version": ver, "publishedAt": "2026-12-25T12:00:00Z"})

    ui_index = {
        "characterHubs": [
            {
                "baseId": "100",
                "name": "Meru Momozono",
                "teamName": "Sirius Sugar",
                "bio": "A cheerful ace student.",
                "hobby": "Stargazing",
                "variants": [{"id": "100301", "assetId": "100301", "title": "Sirius Ace", "skills": [{"name": "Star Slash", "description": "Deals 150% damage."}]}],
            }
        ],
        "memoryCards": [
            {"id": "mc1", "name": "Sunny Day", "description": "Warm afternoon.", "isAdult": False},
            {"id": "mc2", "name": "Secret Night", "description": "Intimate moment.", "isAdult": True, "hcgSpineKey": "SBSX/c5001"},
        ],
        "namedCategories": {
            "teams": [{"name": "Sirius Sugar", "description": "Elite first squad."}],
            "districts": [{"id": "1", "name": "Hiiragi", "description": "Main campus."}],
            "guides": [{"id": "1", "title": "Combat Basics", "description": "Learn formation tactics."}],
        },
        "episodeCatalog": {
            "chapters": [
                {
                    "id": 1,
                    "part": 1,
                    "order": 1,
                    "title": "Chapter 1",
                    "parts": [
                        {
                            "id": 101,
                            "code": "1-1",
                            "title": "First Sortie",
                            "episodes": [{"episodeId": 1001, "sceneId": "10010101", "title": "Ep 1", "isAdult": False}],
                        }
                    ],
                }
            ],
            "eventParts": [
                {"id": 201, "title": "Summer Fest", "episodes": [{"episodeId": 2001, "sceneId": "20010101", "title": "Beach Day", "isAdult": False}]}
            ],
            "characterEpisodes": [
                {"episodeId": 4001, "sceneId": "40000101", "altSceneIds": ["40000102"], "baseId": "100", "charName": "Meru Momozono", "teamName": "Sirius Sugar", "title": "Meru Story", "isAdult": False}
            ],
            "dateEpisodes": [],
            "memoryCardEpisodes": [
                {"episodeId": 5001, "sceneId": "50000101", "cgStorySceneId": "50000102", "title": "Mem Ep", "isAdult": False}
            ],
            "otherEpisodes": [],
        },
        "scenes": [
            {"id": "10010101", "title": "Departure", "episodeId": 1001, "isAdult": False},
            {"id": "20010101", "title": "Beach Day", "episodeId": 2001, "isAdult": False},
            {"id": "40000101", "title": "Private Tutor", "episodeId": 4001, "isAdult": False, "baseId": "100"},
            {"id": "40000102", "title": "After Hours", "episodeId": 4001, "isAdult": True, "baseId": "100"},
            {"id": "50000101", "title": "Group Photo", "episodeId": 5001, "isAdult": False},
            {"id": "50000102", "title": "Midnight Memory", "episodeId": 5001, "isAdult": True},
            {"id": "61001001", "title": "Unlinked Date", "episodeId": 0, "isAdult": False},
            {"id": "71000001", "title": "Ch1 Recap", "episodeId": 0, "isAdult": False},
        ],
        "homeScenarios": [
            {"id": "hs1", "charName": "Meru Momozono", "title": "Morning Call", "lines": [{"text": "Good morning, %username%!"}]}
        ],
        "lobbyUnits": [
            {"spineKey": "SCS/100301", "title": "Meru", "speeches": [{"id": 1, "label": "Greeting", "text": "Welcome back, Commander!"}]},
            {"spineKey": "SBSX/c100301", "title": "Meru HCG", "isAdult": True, "speeches": [{"id": 2, "label": "Whisper", "text": "Stay close..."}]},
        ],
        "voiceSubtitles": {"ASCS/100301/1.ogg": {"title": "Greet", "text": "Ready when you are!"}},
        "collectibles": [{"key": "item/1", "title": "Star Badge", "subLabel": "Badge", "description": "Awarded for bravery."}],
        "illustrations": [
            {"key": "TMB/100301", "title": "Meru Key Art", "isAdult": False},
            {"key": "TCBX/100301", "title": "Meru Special CG", "isAdult": True},
        ],
        "bgm": [{"key": "ASBM/001", "title": "Starlight Overture (DO NOT TRANSLATE)"}],
        "talks": [
            {"id": "100001", "category": "main", "title": "Squad Chat", "participants": ["Meru Momozono", "Commander"], "preview": "Hey everyone!"},
            {"id": "400001", "category": "solo", "title": "Meru Solo", "participants": ["Meru Momozono"], "preview": "Are you free?"},
        ],
    }

    scenes = {
        "10010101": {
            "episodeTitle": "Chapter 1 Ep 1",
            "sceneTitle": "Departure",
            "frames": [
                {"order": 1, "speaker": "Meru Momozono", "team": "Sirius Sugar", "text": "Wait for me, Commander!", "choices": [{"id": 11, "label": "Let's go together."}]},
                {"order": 2, "speaker": "Commander", "text": "Right behind you."},
            ],
            "discoveredSpines": ["SCS/100301"],
            "discoveredBgs": ["TAB/30012"],
        },
        "20010101": {"sceneTitle": "Beach Day", "frames": [{"order": 1, "speaker": "Meru Momozono", "text": "The ocean is sparkling!"}]},
        "40000101": {"sceneTitle": "Private Tutor", "frames": [{"order": 1, "speaker": "Meru Momozono", "text": "Help me study?"}], "discoveredSpines": ["SCS/100301"]},
        "40000102": {
            "sceneTitle": "After Hours",
            "scene": {"isAdult": True},
            "frames": [{"order": 1, "speaker": "Meru Momozono", "text": "Just the two of us tonight...", "primarySpine": "SBSX/c100301"}],
            "discoveredSpines": ["SBSX/c100301"],
            "discoveredBgs": ["TCBX/100301"],
        },
        "50000101": {"sceneTitle": "Group Photo", "frames": [{"order": 1, "speaker": "Meru Momozono", "text": "Say cheese!"}]},
        "50000102": {
            "sceneTitle": "Midnight Memory",
            "scene": {"isAdult": True},
            "frames": [{"order": 1, "speaker": "Meru Momozono", "text": "Hold my hand tightly..."}],
            "discoveredSpines": ["SBSX/c5001"],
        },
        "61001001": {"sceneTitle": "Unlinked Date", "frames": [{"order": 1, "speaker": "Meru Momozono", "text": "Shall we get coffee?"}], "discoveredSpines": ["SCS/100301s"]},
        "71000001": {"episodeTitle": "Ch1", "sceneTitle": "Ch1 Recap", "frames": [{"order": 1, "speaker": "", "text": "Previously on Zar'tum Island..."}]},
    }
    talks = {
        "100001": {
            "id": "100001",
            "title": "Squad Chat",
            "participants": ["Meru Momozono", "Commander"],
            "messages": [
                {"id": 101, "senderName": "Meru Momozono", "text": "Ready for drills, @Commander?", "choices": [{"id": 201, "text": "Always ready!"}]},
                {"id": 102, "senderName": "Commander", "text": "See you at the field."},
            ],
        },
        "400001": {
            "id": "400001",
            "title": "Meru Solo",
            "participants": ["Meru Momozono"],
            "messages": [{"id": 103, "senderName": "Meru Momozono", "text": "Are you free later?"}],
        },
    }

    idx_scenes: Dict[str, str] = {}
    for sid, sc in scenes.items():
        bname = f"sc_{sid}.json"
        idx_scenes[sid] = bname
        s3.seed_json(s3.public_bucket, f"blobs/{bname}", sc)

    idx_talks: Dict[str, str] = {}
    for tid, tk in talks.items():
        bname = f"tk_{tid}.json"
        idx_talks[tid] = bname
        s3.seed_json(s3.public_bucket, f"blobs/{bname}", tk)

    s3.seed_json(s3.private_bucket, f"releases/{ver}/ui_index.json.gz", ui_index, gzipped=True)
    s3.seed_json(s3.private_bucket, f"releases/{ver}/idx/scenes.json", idx_scenes)
    s3.seed_json(s3.private_bucket, f"releases/{ver}/idx/talks.json", idx_talks)


class TestLocalePipeline(unittest.TestCase):
    def test_pull_extract_hcg_isolation_and_bgm_exclusion(self) -> None:
        s3 = _MockS3()
        _seed_sample_r2(s3)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "id"
            pull_meta = pull_from_r2(s3, root, max_workers=4)
            self.assertEqual(pull_meta["sceneCount"], 8)
            self.assertEqual(pull_meta["talkCount"], 2)
            self.assertEqual(pull_meta["failed"], [])

            # Incremental pull skips all cached blobs
            pull_meta2 = pull_from_r2(s3, root, max_workers=4)
            self.assertEqual(pull_meta2["downloaded"], 0)
            self.assertEqual(pull_meta2["cachedSkipped"], 10)

            man = extract_work_files(root, lang="id")
            self.assertEqual(man["hcgOverlapCount"], 0)
            self.assertEqual(man["totals"]["nonHcgScenes"], 6)
            self.assertEqual(man["totals"]["hcgScenes"], 2)

            docs_by_id = {(d["kind"], d["id"]): d for d in man["documents"]}
            # Strict H-CG routing
            self.assertTrue(docs_by_id[("scene", "40000102")]["file"].startswith("04_hcg_stories/01_character_hcg/Meru_Momozono/"))
            self.assertTrue(docs_by_id[("scene", "50000102")]["file"].startswith("04_hcg_stories/02_memory_hcg/"))
            # Non-HCG smart grouping
            self.assertTrue(docs_by_id[("scene", "10010101")]["file"].startswith("02_stories/01_main_story_part1/"))
            self.assertTrue(docs_by_id[("scene", "40000101")]["file"].startswith("02_stories/04_character_stories/Sirius_Sugar/Meru_Momozono/"))
            self.assertTrue(docs_by_id[("scene", "61001001")]["file"].startswith("02_stories/05_date_stories/Meru_Momozono/"))
            self.assertTrue(docs_by_id[("scene", "71000001")]["file"].startswith("02_stories/07_recaps_and_prologues/"))
            # Tweety split
            self.assertTrue(docs_by_id[("talk", "100001")]["file"].startswith("03_tweety_talks/01_main_story_tweety/"))
            self.assertTrue(docs_by_id[("talk", "400001")]["file"].startswith("03_tweety_talks/02_character_tweety/Sirius_Sugar/"))

            # BGM title must NEVER appear anywhere in 02_work/
            all_work_text = "\n".join(p.read_text(encoding="utf-8") for p in (root / "02_work").rglob("*.json"))
            self.assertNotIn("Starlight Overture", all_work_text)

            # H-CG catalog items separated from 01_catalog into 04_hcg_stories/05_hcg_catalog_meta.json
            hcg_cat = (root / "02_work" / "04_hcg_stories" / "05_hcg_catalog_meta.json").read_text(encoding="utf-8")
            self.assertIn("Secret Night", hcg_cat)
            self.assertIn("Meru Special CG", hcg_cat)
            self.assertIn("Stay close...", hcg_cat)
            norm_mc = (root / "02_work" / "01_catalog" / "02_memory_cards.json").read_text(encoding="utf-8")
            self.assertIn("Sunny Day", norm_mc)
            self.assertNotIn("Secret Night", norm_mc)

            # Initial progress starts cleanly at 0.0%
            st = compute_stats(root)
            self.assertEqual(st["totals"]["done"], 0)

    def test_validate_preserves_manual_edits_and_pack_push_roundtrip(self) -> None:
        s3 = _MockS3()
        _seed_sample_r2(s3)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "id"
            pull_from_r2(s3, root, max_workers=2)
            man = extract_work_files(root, lang="id")
            docs_by_id = {(d["kind"], d["id"]): d for d in man["documents"]}

            # 1. Fully translate a Main Story scene + an isolated H-CG scene + a Tweety talk + a catalog file
            sc1_path = root / "02_work" / docs_by_id[("scene", "10010101")]["file"]
            sc1 = json.loads(sc1_path.read_text(encoding="utf-8"))
            for e in sc1["entries"]:
                if e["key"] == "f:1:text":
                    e["id"] = "Tunggu aku, Komandan!"
                    e["status"] = "reviewed"
                elif e["key"] == "f:1:choice:11":
                    e["id"] = "Ayo pergi bersama."
                    e["status"] = "translated"
                elif e["key"] == "f:2:text":
                    e["id"] = "Tepat di belakangmu."
                    e["status"] = "translated"
                else:
                    e["id"] = f"[ID] {e['en']}"
                    e["status"] = "translated"
            sc1_path.write_text(json.dumps(sc1, ensure_ascii=False, indent=2), encoding="utf-8")

            # Also partially translate scene 20010101 (leave 1 entry todo) -> MUST be excluded by strict pack!
            sc_partial_path = root / "02_work" / docs_by_id[("scene", "20010101")]["file"]
            sc_partial = json.loads(sc_partial_path.read_text(encoding="utf-8"))
            sc_partial["entries"][0]["id"] = "Hari di Pantai"
            sc_partial["entries"][0]["status"] = "translated"
            sc_partial_path.write_text(json.dumps(sc_partial, ensure_ascii=False, indent=2), encoding="utf-8")

            hcg_path = root / "02_work" / docs_by_id[("scene", "40000102")]["file"]
            hcg = json.loads(hcg_path.read_text(encoding="utf-8"))
            for e in hcg["entries"]:
                if e["key"] == "f:1:text":
                    e["id"] = "Hanya kita berdua malam ini..."
                else:
                    e["id"] = "Setelah Jam Pulang"
                e["status"] = "translated"
            hcg_path.write_text(json.dumps(hcg, ensure_ascii=False, indent=2), encoding="utf-8")

            tk_path = root / "02_work" / docs_by_id[("talk", "100001")]["file"]
            tk = json.loads(tk_path.read_text(encoding="utf-8"))
            for e in tk["entries"]:
                if e["key"] == "m:101:text":
                    e["id"] = "Siap latihan, @Commander?"
                elif e["key"] == "m:101:choice:201":
                    e["id"] = "Selalu siap!"
                elif e["key"] == "m:102:text":
                    e["id"] = "Sampai jumpa di lapangan."
                else:
                    e["id"] = "Obrolan Skuat"
                e["status"] = "translated"
            tk_path.write_text(json.dumps(tk, ensure_ascii=False, indent=2), encoding="utf-8")

            call_path = root / "02_work" / "01_catalog" / "05_smart_device_calls.json"
            calls = json.loads(call_path.read_text(encoding="utf-8"))
            for e in calls["entries"]:
                if e["key"] == "homeScenarios:hs1:lines:0":
                    e["id"] = "Selamat pagi, %username%!"
                else:
                    e["id"] = "Panggilan Pagi"
                e["status"] = "translated"
            call_path.write_text(json.dumps(calls, ensure_ascii=False, indent=2), encoding="utf-8")

            # Partial catalog file (only 1 entry translated) -> MUST be strictly skipped!
            char_path = root / "02_work" / "01_catalog" / "01_characters_profile.json"
            chars = json.loads(char_path.read_text(encoding="utf-8"))
            chars["entries"][0]["id"] = "Siswi unggulan yang ceria."
            chars["entries"][0]["status"] = "translated"
            char_path.write_text(json.dumps(chars, ensure_ascii=False, indent=2), encoding="utf-8")

            # Re-extract must preserve manual edits and reviewed status!
            extract_work_files(root, lang="id")
            sc1_after = json.loads(sc1_path.read_text(encoding="utf-8"))
            e_f1 = next(e for e in sc1_after["entries"] if e["key"] == "f:1:text")
            self.assertEqual(e_f1["id"], "Tunggu aku, Komandan!")
            self.assertEqual(e_f1["status"], "reviewed")

            # Validation passes with 0 errors and 0 @Commander false warnings
            val_ok = validate_work_files(root)
            self.assertTrue(val_ok["ok"], val_ok["errors"])
            self.assertEqual(val_ok["warningCount"], 0)

            # Inject forbidden slang & broken placeholder -> validation MUST fail!
            e_f1["id"] = "Tunggu gue dong!"
            sc1_path.write_text(json.dumps(sc1_after, ensure_ascii=False, indent=2), encoding="utf-8")
            val_bad = validate_work_files(root)
            self.assertFalse(val_bad["ok"])
            self.assertTrue(any(err["code"] == "FORBIDDEN_PRONOUN" for err in val_bad["errors"]))

            # Restore valid text & add a draft scene whose entries have id filled but status="todo" -> MUST be excluded!
            e_f1["id"] = "Tunggu aku, Komandan!"
            sc1_path.write_text(json.dumps(sc1_after, ensure_ascii=False, indent=2), encoding="utf-8")

            sc_todo_status_path = root / "02_work" / docs_by_id[("scene", "40000101")]["file"]
            sc_todo_status = json.loads(sc_todo_status_path.read_text(encoding="utf-8"))
            for e in sc_todo_status["entries"]:
                e["id"] = f"[ID] {e['en']}"
                e["status"] = "todo"
            sc_todo_status_path.write_text(json.dumps(sc_todo_status, ensure_ascii=False, indent=2), encoding="utf-8")

            packed = pack_to_dist(root, lang="id")
            self.assertTrue(packed["onlyComplete"])
            self.assertEqual(packed["coverage"]["scenesPacked"], 2)
            self.assertEqual(packed["coverage"]["hcgScenesPacked"], 1)
            self.assertEqual(packed["coverage"]["talksPacked"], 1)
            self.assertEqual(packed["coverage"]["catalogFilesPacked"], 1)
            self.assertGreater(packed["coverage"]["skippedIncompleteFiles"], 0)

            # Verify partial scene (20010101), todo-status scene (40000101), and partial catalog were NOT packed!
            idx_sc = json.loads((root / "03_dist" / "private" / "idx" / "scenes.json").read_text(encoding="utf-8"))
            self.assertIn("10010101", idx_sc)
            self.assertIn("40000102", idx_sc)
            self.assertNotIn("20010101", idx_sc)
            self.assertNotIn("40000101", idx_sc)
            hcg_blob = json.loads((root / "03_dist" / "public" / "blobs" / idx_sc["40000102"]).read_text(encoding="utf-8"))
            self.assertEqual(hcg_blob["id"], "40000102")
            self.assertEqual(hcg_blob["frames"]["1"]["text"], "Hanya kita berdua malam ini...")

            # Verify index_overlay includes complete catalog (homeScenarios) and excludes partial (characterHubs)
            idx_ov = json.loads(gzip.decompress((root / "03_dist" / "private" / "index_overlay.json.gz").read_bytes()).decode("utf-8"))
            self.assertEqual(idx_ov["speakerMap"]["Commander"], "Komandan")
            self.assertEqual(idx_ov["domains"]["homeScenarios"]["hs1"]["lines"]["0"], "Selamat pagi, %username%!")
            self.assertNotIn("characterHubs", idx_ov["domains"])

            # Re-packing with ZERO changes must yield identical deterministic contentSha256
            packed2 = pack_to_dist(root, lang="id")
            self.assertEqual(packed["contentSha256"], packed2["contentSha256"])

            # Dry-run push writes 0 keys
            dry = push_dist_to_r2(s3, root, lang="id", dry_run=True)
            self.assertEqual(dry["newBlobsToUpload"], 3)
            self.assertFalse(dry["unchanged"])
            self.assertEqual(len(s3.put_log), 0)

            # Real push writes ONLY under locales/id/ and flips latest.json strictly LAST
            live = push_dist_to_r2(s3, root, lang="id", dry_run=False)
            self.assertEqual(live["newBlobsToUpload"], 3)
            self.assertFalse(live["unchanged"])
            self.assertTrue(all(k.startswith("locales/id/") for (_, k, _) in s3.put_log))
            self.assertEqual(s3.put_log[-1][1], "locales/id/latest.json")
            # Public blobs got immutable cache header
            pub_puts = [(k, cc) for (b, k, cc) in s3.put_log if b == s3.public_bucket]
            self.assertEqual(len(pub_puts), 3)
            self.assertTrue(all("immutable" in (cc or "") for (_, cc) in pub_puts))

            # Second push with ZERO changes MUST skip completely (0 writes!)
            s3.put_log.clear()
            repush = push_dist_to_r2(s3, root, lang="id", dry_run=False)
            self.assertTrue(repush["unchanged"])
            self.assertEqual(repush["newBlobsToUpload"], 0)
            self.assertEqual(repush["skippedExistingBlobs"], 3)
            self.assertFalse(repush["releaseChanged"])
            self.assertEqual(len(s3.put_log), 0)

            # Edit ONLY 1 scene -> only that 1 changed MD5 blob is uploaded + release updated + glossary skipped
            e_f1["id"] = "Tunggu sebentar, Komandan!"
            sc1_path.write_text(json.dumps(sc1_after, ensure_ascii=False, indent=2), encoding="utf-8")
            packed3 = pack_to_dist(root, lang="id")
            self.assertNotEqual(packed3["contentSha256"], packed["contentSha256"])

            s3.put_log.clear()
            delta = push_dist_to_r2(s3, root, lang="id", dry_run=False)
            self.assertFalse(delta["unchanged"])
            self.assertEqual(delta["newBlobsToUpload"], 1)
            self.assertEqual(delta["skippedExistingBlobs"], 2)
            self.assertTrue(delta["releaseChanged"])
            self.assertNotIn("glossary.json", delta["stateFilesToUpload"])
            self.assertEqual(s3.put_log[-1][1], "locales/id/latest.json")

            # Revert scene back to previous text (MD5 already exists on R2) -> 0 blobs uploaded,
            # BUT releaseChanged=True because contentSha256 differs from active R2 latest.json!
            e_f1["id"] = "Tunggu aku, Komandan!"
            sc1_path.write_text(json.dumps(sc1_after, ensure_ascii=False, indent=2), encoding="utf-8")
            packed4 = pack_to_dist(root, lang="id")
            self.assertEqual(packed4["contentSha256"], packed["contentSha256"])

            s3.put_log.clear()
            revert_push = push_dist_to_r2(s3, root, lang="id", dry_run=False)
            self.assertFalse(revert_push["unchanged"])
            self.assertEqual(revert_push["newBlobsToUpload"], 0)
            self.assertTrue(revert_push["releaseChanged"])
            self.assertEqual(s3.put_log[-1][1], "locales/id/latest.json")

    def test_validate_allows_verbatim_en_name_stutter_lu(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "id"
            work_file = root / "02_work" / "02_stories" / "sample.json"
            work_file.parent.mkdir(parents=True, exist_ok=True)
            work_file.write_text(
                json.dumps(
                    {
                        "schema": WORK_SCHEMA,
                        "lang": "id",
                        "kind": "scene",
                        "id": "99999999",
                        "entries": [
                            {"key": "f:1:text", "en": "Lu… Lucie!", "id": "Lu… Lucie!", "status": "translated"},
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            rep = validate_work_files(root)
            self.assertTrue(rep["ok"], rep["errors"])


if __name__ == "__main__":
    unittest.main()
