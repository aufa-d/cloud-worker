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


if __name__ == "__main__":
    unittest.main(verbosity=2)
