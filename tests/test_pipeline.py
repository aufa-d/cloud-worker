import io
import json
import sys
import tempfile
import typing
import unittest
from pathlib import Path

import msgpack
from PIL import Image

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = ROOT_DIR / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import cloud_pipeline
import cloud_state
import extractor
import indexer
import masterdata_parser
import release_builder


class DummyMaterialObj:
    def __init__(self, valid_kw, invalid_kw, floats=None):
        self._tree = {
            "m_ValidKeywords": valid_kw,
            "m_InvalidKeywords": invalid_kw,
            "m_SavedProperties": {"m_Floats": floats or []},
        }

    def read_typetree(self):
        return self._tree


class DummyS3PartialFail:
    public_bucket = "ggx-public"
    private_bucket = "ggx-private"

    def __init__(self, fail_keys):
        self.fail_keys = set(fail_keys)

    def delete_keys_detailed(self, bucket, keys):
        key_list = list(keys)
        failed = {k for k in key_list if k in self.fail_keys}
        return len(key_list) - len(failed), failed


class TestGGXPipelineHardening(unittest.TestCase):
    def test_lz4_decompression_bomb_rejected(self):
        bomb = msgpack.packb([msgpack.ExtType(98, msgpack.packb(10**9)), b"abc"])
        with self.assertRaises(ValueError):
            masterdata_parser.decode_msgpack_lz4(bomb)

    def test_natural_sort_key_unicode_superscripts(self):
        for s in ["²", "1²2", "3³", "Test ²", "١٢٣", ""]:
            self.assertIsInstance(masterdata_parser._natural_sort_key(s), list)
            self.assertIsInstance(indexer._natural_sort_key(s), list)

    def test_direct_magic_validation_strict(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            # Fake WEBP (RIFF + AVI) must fail; real RIFF+WEBP must pass
            bad_webp = d / "bad.webp"
            bad_webp.write_bytes(b"RIFF\x00\x00\x00\x00AVI ")
            self.assertFalse(cloud_pipeline._validate_direct_file_magic(bad_webp))

            ok_webp = d / "ok.webp"
            ok_webp.write_bytes(b"RIFF\x00\x00\x00\x00WEBP")
            self.assertTrue(cloud_pipeline._validate_direct_file_magic(ok_webp))

            # Fake WAV (RIFF + WEBP) must fail; real RIFF+WAVE must pass
            bad_wav = d / "bad.wav"
            bad_wav.write_bytes(b"RIFF\x00\x00\x00\x00WEBP")
            self.assertFalse(cloud_pipeline._validate_direct_file_magic(bad_wav))

            ok_wav = d / "ok.wav"
            ok_wav.write_bytes(b"RIFF\x00\x00\x00\x00WAVE")
            self.assertTrue(cloud_pipeline._validate_direct_file_magic(ok_wav))

            # Invalid JSON must fail; valid JSON must pass
            bad_json = d / "bad.json"
            bad_json.write_text("{not json", encoding="utf-8")
            self.assertFalse(cloud_pipeline._validate_direct_file_magic(bad_json))

            ok_json = d / "ok.json"
            ok_json.write_text('{"ok":true}', encoding="utf-8")
            self.assertTrue(cloud_pipeline._validate_direct_file_magic(ok_json))

            # Non-UTF8 binary disguised as .txt must fail
            bad_txt = d / "bad.txt"
            bad_txt.write_bytes(b"\xff\xfe\x80\x81")
            self.assertFalse(cloud_pipeline._validate_direct_file_magic(bad_txt))

    def test_mirrored_path_safety_and_no_dot_truncation(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td).resolve()
            # Whitespace '.' must NEVER resolve to base itself
            p_dot = extractor._mirrored_path(base, " . ", "")
            self.assertNotEqual(p_dot, base)
            self.assertIn(base, p_dot.parents)

            # Non-extension dots in stem must NOT collide
            p1 = extractor._mirrored_path(base, "TI/ch_1.2", ".png")
            p2 = extractor._mirrored_path(base, "TI/ch_1.3", ".png")
            self.assertNotEqual(p1, p2)
            self.assertEqual(p1.name, "ch_1.2.png")
            self.assertEqual(p2.name, "ch_1.3.png")

            # Known extension IS replaced cleanly
            p_dds = extractor._mirrored_path(base, "Direct/bg.dds", ".png")
            self.assertEqual(p_dds.name, "bg.png")

            # Windows reserved names escaped
            p_con = extractor._mirrored_path(base, "TI/CON", ".png")
            self.assertTrue(p_con.name.startswith("_CON"))

    def test_pma_ignores_invalid_keywords(self):
        # _STRAIGHT_ALPHA_INPUT in m_InvalidKeywords (disabled!) must NOT force Straight Alpha (False)
        mat_pma = DummyMaterialObj(
            valid_kw=["_PREMULTIPLY_ALPHA"],
            invalid_kw=["_STRAIGHT_ALPHA_INPUT"],
        )
        self.assertIs(extractor._detect_pma_from_material(mat_pma), True)

        mat_straight = DummyMaterialObj(
            valid_kw=["_STRAIGHT_ALPHA_INPUT"],
            invalid_kw=["_PREMULTIPLY_ALPHA"],
        )
        self.assertIs(extractor._detect_pma_from_material(mat_straight), False)

    def test_16bit_tiff_scaling_not_washed_white(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            src = d / "sample16.tif"
            Image.new("I;16", (4, 4), 1000).save(src)
            entry, rel_out, _, _ = extractor.import_direct_file_persistent(src, "sample16.tif", d / "data")
            self.assertEqual(entry["ext"], ".png")
            with Image.open(d / "data" / rel_out) as out_im:
                px = out_im.getpixel((0, 0))
                self.assertEqual(px, (3, 3, 3, 255))

    def test_gc_retains_failed_deletes(self):
        st = cloud_state.CloudState(
            active_blobs={"a.png", "b.png"},
            gc_queue={"a.png": 100.0, "b.png": 100.0},
        )
        s3 = DummyS3PartialFail(fail_keys={"blobs/b.png"})
        _, deleted = cloud_state.update_gc_and_sweep(
            s3, st, new_active_blobs=set(), now_ts=100.0 + 90000.0, grace_seconds=86400
        )
        self.assertEqual(deleted, 1)
        self.assertNotIn("a.png", st.gc_queue)
        self.assertIn("b.png", st.gc_queue)

    def test_indexer_type_hints_and_load_persistent_spine_keys(self):
        # Set import must resolve cleanly under typing.get_type_hints
        hints = typing.get_type_hints(indexer.GGXIndex.rebuild)
        self.assertIn("existing_cloud_keys", hints)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            meta = root / "data" / "meta"
            meta.mkdir(parents=True, exist_ok=True)
            (meta / "ui_index.json").write_text(json.dumps({"stats": {}}), encoding="utf-8")
            import gzip
            (meta / "master_data.json.gz").write_bytes(gzip.compress(b"{}"))
            (meta / "asset_registry.json").write_text(
                json.dumps({
                    "spine": {"SCS/100201": {"slug": "SCS_100201", "manifest": "spine/SCS_100201/manifest.json"}},
                    "images": {"ICV/100201": "images/ICV/100201.png"},
                    "audio": {},
                    "direct": {},
                }),
                encoding="utf-8",
            )
            idx = indexer.GGXIndex(root)
            idx.load_persistent()
            self.assertEqual(idx.snapshot.resolved_keys["SCS/100201"], "spine/SCS_100201/manifest.json")

    def test_private_release_shards_roundtrip_and_audio_alias_parity(self):
        import gzip
        sample_rel = {
            "ui_index.json": json.dumps({"stats": {"ok": 1}}).encode("utf-8"),
            "reg_images.json": json.dumps({"ICV/100201": "a1.png", "TAB/10010": "b2.png"}).encode("utf-8"),
            "reg_spine.json": json.dumps({"SCS/100201": {"s": "s.skel", "a": "a.atlas", "b": 1, "p": 0, "t": {}}}).encode("utf-8"),
            "reg_audio.json": json.dumps({"ASA/40000102/1.ogg": ["v1.ogg", 1.5], "ASCM/100201/001.ogg": ["v2.ogg", 2.0]}).encode("utf-8"),
            "reg_direct.json": json.dumps({"op.mp4": "d1.mp4"}).encode("utf-8"),
            "reg_scenes.json": json.dumps({"1001": "sc1.json"}).encode("utf-8"),
            "reg_talks.json": json.dumps({"2001": "tk1.json"}).encode("utf-8"),
        }
        shards = release_builder.build_private_release_shards(sample_rel)
        # 1 gz + 16 img + 16 spine + 128 audio + direct + scenes + talks = 164 objects
        self.assertEqual(len(shards), 164)
        self.assertEqual(json.loads(gzip.decompress(shards["ui_index.json.gz"]).decode("utf-8")), {"stats": {"ok": 1}})
        # Alias keys map to identical audio shard
        self.assertEqual(
            release_builder.shard_id_for_key("audio", "ASA/40000102/1.ogg"),
            release_builder.shard_id_for_key("audio", "40000102/1"),
        )
        self.assertEqual(
            release_builder.shard_id_for_key("audio", "ASCM/100201/001.ogg"),
            release_builder.shard_id_for_key("audio", "c100201/001"),
        )
        sid = release_builder.shard_id_for_key("audio", "40000102/1")
        shard_obj = json.loads(shards[f"idx/audio/{sid:02x}.json"].decode("utf-8"))
        self.assertIn("ASA/40000102/1.ogg", shard_obj)

    def test_indexer_imports_without_unitypy_or_pil(self):
        import subprocess
        code = (
            "import sys\n"
            "class BlockHeavy:\n"
            "    def find_spec(self, fullname, path, target=None):\n"
            "        if fullname.split('.')[0] in ('UnityPy', 'PIL', 'fmod_toolkit'):\n"
            "            raise ImportError('Blocked heavy dep: ' + fullname)\n"
            "        return None\n"
            "sys.meta_path.insert(0, BlockHeavy())\n"
            f"sys.path.insert(0, {str(SERVER_DIR)!r})\n"
            "import media_utils, indexer\n"
            "assert media_utils.native_filename_for_key('ICV/100201', '.png') == '100201.png'\n"
            "assert hasattr(indexer, 'GGXIndex')\n"
        )
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr or proc.stdout)

    def test_scene_voice_resolution_case_variant_suffix_and_dot_joined(self):
        resolved_keys = {
            "ASCM/105301/fear_2.ogg": "virtual://audio/fear2",
            "ASCM/118302/Happiness_2.ogg": "virtual://audio/hap2",
            "ASCM/129301/Surprised.ogg": "virtual://audio/surp",
            "ASCM/n10002/Confused.ogg": "virtual://audio/npc_conf",
            "ASA/10260401/4.ogg": "virtual://audio/s4",
            "ASA/10260401/5.ogg": "virtual://audio/s5",
        }
        master_data = {
            "scene_frames": {
                "10260401": [
                    {"order": 1, "sceneMasterId": "10260401", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "A", "VoiceAssetIds": ["c105301/Fear_2"]}}},
                    {"order": 2, "sceneMasterId": "10260401", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "B", "VoiceAssetIds": ["c118301/Happiness_2"]}}},
                    {"order": 3, "sceneMasterId": "10260401", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "C", "VoiceAssetIds": ["c129301/Surprised_2"]}}},
                    {"order": 4, "sceneMasterId": "10260401", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "D", "VoiceAssetIds": ["cn10002/Confused_2"]}}},
                    {"order": 5, "sceneMasterId": "10260401", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "E", "VoiceAssetIds": ["10260401/4.5"]}}},
                    {"order": 6, "sceneMasterId": "10260401", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "F", "VoiceAssetIds": ["c199301/Surprised_2"]}}},
                ]
            }
        }
        ui_payload = {"scenes": [{"id": "10260401", "title": "Test"}]}
        detail = release_builder.build_scene_detail("10260401", ui_payload, master_data, resolved_keys)
        frames = detail["frames"]
        self.assertEqual(frames[0]["voiceKeys"], ["ASCM/105301/fear_2.ogg"])
        self.assertEqual(frames[1]["voiceKeys"], ["ASCM/118302/Happiness_2.ogg"])
        self.assertEqual(frames[2]["voiceKeys"], ["ASCM/129301/Surprised.ogg"])
        self.assertEqual(frames[3]["voiceKeys"], ["ASCM/n10002/Confused.ogg"])
        self.assertEqual(frames[4]["voiceKeys"], ["ASA/10260401/4.ogg", "ASA/10260401/5.ogg"])
        self.assertEqual(frames[5]["voiceKeys"], [])

    def test_indexer_ssr_avatars_memory_card_dedup_and_merged_base_cleanup(self):
        from unittest import mock
        import indexer

        resolved_keys = {
            # Sirius Sugar (100..104) with both SR 201 & SSR 301 icons
            "ICS/100201": "v://100201", "ICS/100301": "v://100301", "ICV/100201": "v://icv100201", "TMB/100301": "v://tmb100301",
            "ICS/101201": "v://101201", "ICS/101301": "v://101301", "ICV/101201": "v://icv101201", "TMB/101301": "v://tmb101301",
            "ICS/102201": "v://102201", "ICS/102301": "v://102301", "ICV/102201": "v://icv102201", "TMB/102301": "v://tmb102301",
            "ICS/103201": "v://103201", "ICS/103301": "v://103301", "ICV/103201": "v://icv103201", "TMB/103301": "v://tmb103301",
            "ICS/104201": "v://104201", "ICS/104301": "v://104301", "ICV/104201": "v://icv104201", "TMB/104301": "v://tmb104301",
            # Chaos Maiden (110, 111)
            "ICS/110301": "v://110301", "ICV/110301": "v://icv110301", "TMB/110301": "v://tmb110301",
            "ICS/111301": "v://111301", "ICV/111301": "v://icv111301", "TMB/111301": "v://tmb111301",
            # Krasna (143, 144, 147) + internal duo 500 & alt 155
            "ICS/143301": "v://143301", "ICV/143301": "v://icv143301", "TMB/143301": "v://tmb143301",
            "ICS/144301": "v://144301", "ICV/144301": "v://icv144301", "TMB/144301": "v://tmb144301",
            "ICS/147301": "v://147301", "ICV/147301": "v://icv147301", "TMB/147301": "v://tmb147301",
            "ICS/500301": "v://500301", "ICV/500301": "v://icv500301", "ICV/500302": "v://icv500302", "TMB/500301": "v://tmb500301",
            "TCBX/c500302": "v://c500302", "SBSX/c500302": "v://sbsx500302",
            "SCS/155001c": "v://scs155", "ASCB/155301/BattleStart.ogg": "v://vo155",
            # Memory Cards & H-CGs
            "TMB/10002": "v://tmb10002", "SBSX/s200002": "v://s200002", "TSTX/s200002": "v://tst200002",
            "TMB/10009": "v://tmb10009", "SBSX/s200005": "v://s200005", "TSTX/s200005": "v://tst200005",
            "TMB/10012": "v://tmb10012", "SBSX/s200008": "v://s200008", "TSTX/s200008": "v://tst200008",
            "TMB/10015": "v://tmb10015", "SBSX/s200012": "v://s200012", "TSTX/s200012": "v://tst200012",
            "TMB/30053": "v://tmb30053",
        }

        def _mk_fr(bg_aid, spk_aid, spk_name):
            return {
                "order": 1, "sceneMasterId": "0", "branchId": 0, "branchSelectionId": 0,
                "config": {
                    "Background": {"Type": 4, "AssetId": bg_aid} if bg_aid else {},
                    "Phrase": {"SpeakerName": spk_name, "LogCharacterAssetId": spk_aid, "Text": "Hi"},
                },
            }

        fake_md = {
            "master_version": "test_v4",
            "master_file": "test",
            "teams": {
                "101": {"id": 101, "name": "Sirius Sugar", "description": "", "emblemAssetId": "", "bgAssetId": ""},
                "103": {"id": 103, "name": "Chaos Maiden", "description": "", "emblemAssetId": "", "bgAssetId": ""},
                "109": {"id": 109, "name": "Krasna", "description": "", "emblemAssetId": "", "bgAssetId": ""},
            },
            "characters_base": {
                "100": {"id": 100, "name": "Meru Momozono", "teamId": 101},
                "101": {"id": 101, "name": "Nanairo Narutaki", "teamId": 101},
                "102": {"id": 102, "name": "Chiyuru Tsukigase", "teamId": 101},
                "103": {"id": 103, "name": "Rami Kuchiba", "teamId": 101},
                "104": {"id": 104, "name": "Shirona Ichijo", "teamId": 101},
                "110": {"id": 110, "name": "Julia Barnes", "teamId": 103},
                "111": {"id": 111, "name": "Liu Cuilan", "teamId": 103},
                "143": {"id": 143, "name": "Olga Volkova", "teamId": 109},
                "144": {"id": 144, "name": "Nadja Volkova", "teamId": 109},
                "147": {"id": 147, "name": "Nina Mishina (Nina / Gina)", "teamId": 109},
                "155": {"id": 155, "name": "Gina Mishina (Alt)", "teamId": 109},
                "500": {"id": 500, "name": "Olga & Nadja", "teamId": 109},
            },
            "characters": {
                "100301": {"id": 100301, "baseId": 100, "name": "Meru Momozono", "variantTitle": "SSR", "assetId": "100301", "rarity": "SSR", "raw": []},
                "100201": {"id": 100201, "baseId": 100, "name": "Meru Momozono", "variantTitle": "SR", "assetId": "100201", "rarity": "SR", "raw": []},
                "104301": {"id": 104301, "baseId": 104, "name": "Shirona Ichijo", "variantTitle": "SSR", "assetId": "104301", "rarity": "SSR", "raw": []},
                "500301": {"id": 500301, "baseId": 500, "name": "Olga & Nadja", "variantTitle": "Duo", "assetId": "500301", "rarity": "SSR", "raw": []},
            },
            "episodes": {
                "200708": {"id": 200708, "chapterId": 200007, "title": "NY", "subtitle": "Here's to a Good Year!", "order": 8, "thumbAssetId": "m10015", "assetId": "", "raw": []},
                "500003": {"id": 500003, "chapterId": 0, "title": "Flawed Stars", "subtitle": "Group Photo Memories", "order": 1, "thumbAssetId": "", "assetId": "10002", "raw": [500003, 0, "", "", 0, None, None, 10002]},
                "500007": {"id": 500007, "chapterId": 0, "title": "Halloween", "subtitle": "Result of a Misunderstanding", "order": 5, "thumbAssetId": "", "assetId": "10005", "raw": [500007, 0, "", "", 0, None, None, 10005]},
                "500013": {"id": 500013, "chapterId": 0, "title": "Onsen", "subtitle": "Liu Is Julia's…", "order": 11, "thumbAssetId": "", "assetId": "10008", "raw": [500013, 0, "", "", 0, None, None, 10008]},
                "500018": {"id": 500018, "chapterId": 0, "title": "NY", "subtitle": "See You Anew", "order": 16, "thumbAssetId": "", "assetId": "10012", "raw": [500018, 0, "", "", 0, None, None, 10012]},
                "500041": {"id": 500041, "chapterId": 0, "title": "Lady", "subtitle": "Etiquette Lessons", "order": 35, "thumbAssetId": "", "assetId": "30031", "raw": []},
            },
            "scenes": {
                "20070801": {"id": "20070801", "episodeId": 200708, "isAdult": False, "title": "Here's to a Good Year!"},
                "50000301": {"id": "50000301", "episodeId": 500003, "isAdult": False, "title": "Group Photo Memories"},
                "50000302": {"id": "50000302", "episodeId": 500003, "isAdult": True, "title": "Group Photo Memories"},
                "50000701": {"id": "50000701", "episodeId": 500007, "isAdult": False, "title": "Result of a Misunderstanding"},
                "50000702": {"id": "50000702", "episodeId": 500007, "isAdult": True, "title": "Result of a Misunderstanding"},
                "50001301": {"id": "50001301", "episodeId": 500013, "isAdult": False, "title": "Liu Is Julia's…"},
                "50001302": {"id": "50001302", "episodeId": 500013, "isAdult": True, "title": "Liu Is Julia's…"},
                "50001801": {"id": "50001801", "episodeId": 500018, "isAdult": False, "title": "See You Anew"},
                "50001802": {"id": "50001802", "episodeId": 500018, "isAdult": True, "title": "See You Anew"},
                "50004003": {"id": "50004003", "episodeId": 500041, "isAdult": False, "title": "Etiquette Story"},
                "50004004": {"id": "50004004", "episodeId": 500041, "isAdult": True, "title": "Etiquette CG"},
            },
            "adult_cgs": {
                "1": {"id": 1, "episodeId": 500003, "assetId": "s200002", "isAdult": True},
                "2": {"id": 2, "episodeId": 500007, "assetId": "s200005", "isAdult": True},
                "3": {"id": 3, "episodeId": 500013, "assetId": "s200008", "isAdult": True},
                "4": {"id": 4, "episodeId": 500018, "assetId": "s200012", "isAdult": True},
            },
            "memory_cards": {
                "10002": {"id": "10002", "rarity": 1, "title": "Group Photo Memories", "quote": "I just remembered.", "assetId": "10002", "singleBaseId": 0, "baseIds": []},
                "10005": {"id": "10005", "rarity": 1, "title": "Result of a Misunderstanding", "quote": "Your heart racing.", "assetId": "10009", "singleBaseId": 0, "baseIds": []},
                "10008": {"id": "10008", "rarity": 1, "title": "Liu Is Julia's…", "quote": "How long are you going to squeeze?", "assetId": "10012", "singleBaseId": 0, "baseIds": []},
                "10012": {"id": "10012", "rarity": 1, "title": "See You Anew", "quote": "They'll slowly get to know the real me…", "assetId": "10015", "singleBaseId": 0, "baseIds": []},
                "20092": {"id": "20092", "rarity": 2, "title": "A New Power", "quote": "Together!", "assetId": "500301", "singleBaseId": 500, "baseIds": [500]},
                "30040": {"id": "30040", "rarity": 3, "title": "Krasna", "quote": "A team led by Olga.", "assetId": "30053", "singleBaseId": 0, "baseIds": []},
            },
            "scene_frames": {
                # Verified full H-CG script for 10002 starring only Meru (100)
                "50000302": [_mk_fr("", "100301", "Meru")] * 3,
                # Event story frames with multi-speaker group chatter over TMB/10002, TMB/10015, TMB/10012, TMB/10009
                "20070801": [
                    _mk_fr("10015", "102301", "Chiyuru"),
                    _mk_fr("10015", "103301", "Rami"),
                    _mk_fr("10015", "101301", "Nanairo"),
                    _mk_fr("10015", "100301", "Meru"),
                    _mk_fr("10015", "104301", "Shirona"),
                    _mk_fr("10002", "100301", "Meru"),
                    _mk_fr("10002", "102301", "Chiyuru"),
                    _mk_fr("10012", "110301", "Julia"),
                    _mk_fr("10012", "111301", "Liu Cuilan"),
                    _mk_fr("10009", "100301", "Meru"),
                    _mk_fr("10009", "102301", "Chiyuru"),
                ],
            },
            "chapters": {}, "sub_chapters": {}, "events": {}, "backgrounds": {}, "locations": {},
            "soundtracks": {}, "memories": {}, "date_memory_map": {}, "stage_banners": {},
            "npc_profiles": {}, "alt_forms": {}, "minigame_chars": {}, "home_scenarios": {},
            "home_scenario_lines": {}, "home_speeches": {}, "trophies": {}, "profile_frames": {},
            "items": {}, "relics": {}, "artifacts": {}, "mg_gears": {}, "battle_ranks": {},
            "player_avatars": {}, "talks": {}, "talk_messages": {}, "voice_labels": {},
        }

        with tempfile.TemporaryDirectory() as tmp:
            idx = indexer.GGXIndex(Path(tmp))
            with mock.patch.object(indexer, "load_all_catalogs", return_value=({}, {})), \
                 mock.patch.object(indexer, "parse_master_and_scenes", return_value=fake_md):
                ui = idx.rebuild(save_persistent=False, existing_cloud_keys=set(resolved_keys.keys()))

        hub_by_bid = {h["baseId"]: h for h in ui["characterHubs"]}
        mc_by_id = {str(m["id"]): m for m in ui["memoryCards"]}
        ill_by_key = {i["key"]: i for i in ui["illustrations"]}
        valid_bids = set(hub_by_bid.keys())

        # 1. Consistent SSR 301 avatarKey (Meru picks ICS/100301 instead of SR ICS/100201)
        self.assertEqual(hub_by_bid["100"]["avatarKey"], "ICS/100301")
        self.assertEqual(hub_by_bid["104"]["avatarKey"], "ICS/104301")

        # 2. "See You Anew" (10012) belongs ONLY to Shirona (104), NEVER duplicated to Meru/Chiyuru/Rami/Nanairo
        self.assertEqual(mc_by_id["10012"]["baseIds"], ["104"])
        self.assertIn("10012", [str(m["id"]) for m in hub_by_bid["104"]["memoryCards"]])
        for other_bid in ("100", "101", "102", "103"):
            self.assertNotIn("10012", [str(m["id"]) for m in hub_by_bid[other_bid]["memoryCards"]])
            self.assertNotIn("TMB/10015", [i["key"] for i in hub_by_bid[other_bid]["illustrations"]])
            self.assertNotIn("SBSX/s200012", [s["key"] for s in hub_by_bid[other_bid]["spines"]])

        # 3. "Liu Is Julia's…" (10008) belongs ONLY to Liu Cuilan (111), NEVER Julia (110)
        self.assertEqual(mc_by_id["10008"]["baseIds"], ["111"])
        self.assertNotIn("10008", [str(m["id"]) for m in hub_by_bid["110"]["memoryCards"]])

        # 4. Ambiguous multi-speaker event still (10005) does NOT falsely duplicate onto event speakers
        self.assertEqual(mc_by_id["10005"]["baseIds"], [])

        # 5. Verified Memory Card illustration TMB/10002 is NOT polluted by Event Story side speakers (Chiyuru 102)
        self.assertEqual(ill_by_key["TMB/10002"]["baseIds"], ["100"])
        self.assertNotIn("TMB/10002", [i["key"] for i in hub_by_bid["102"]["illustrations"]])

        # 6. Krasna squad card (30040 / TMB/30053) excludes internal duo base "500"
        self.assertNotIn("500", mc_by_id["30040"]["baseIds"])
        self.assertNotIn("500", ill_by_key["TMB/30053"]["baseIds"])

        # 7. Stale merged bases ("500", "155") are normalized to real Character Hub baseIds everywhere
        self.assertEqual(mc_by_id["20092"]["baseIds"], ["143", "144"])
        self.assertEqual(mc_by_id["20092"].get("duoLabel"), "Olga & Nadja")
        self.assertEqual(ill_by_key["ICV/500302"]["baseIds"], ["143"])
        for ill in ui["illustrations"]:
            for b in ill.get("baseIds") or []:
                self.assertIn(b, valid_bids, f"Stale baseId {b} on illustration {ill['key']}")
        for sp in ui["spines"]:
            if sp.get("baseId"):
                self.assertIn(sp["baseId"], valid_bids, f"Stale baseId {sp['baseId']} on spine {sp['key']}")
        for vg in ui["voiceGroups"]:
            if vg.get("baseId"):
                self.assertIn(vg["baseId"], valid_bids, f"Stale baseId {vg['baseId']} on voiceGroup {vg['groupId']}")

        # 8. Adult scene detection catches non-*02 adult scenes (ep 500041 -> cgStorySceneId 50004004)
        ep500041 = next((e for e in ui["episodeCatalog"]["memoryCardEpisodes"] if e["episodeId"] == 500041), None)
        self.assertIsNotNone(ep500041)
        self.assertEqual(ep500041["cgStorySceneId"], "50004004")


if __name__ == "__main__":
    unittest.main(verbosity=2)
