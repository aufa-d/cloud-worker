import gzip
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import lz4.block
import msgpack

ROOT_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = ROOT_DIR / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))


def _pack_scene_bin(rows, *, use_lz4: bool = True) -> bytes:
    inner = msgpack.packb(rows, use_bin_type=True)
    if not use_lz4:
        return inner
    compressed = lz4.block.compress(inner, store_size=False)
    sizes_ext = msgpack.ExtType(98, msgpack.packb(len(inner)))
    return msgpack.packb([sizes_ext, compressed], use_bin_type=True)


class FakeS3:
    def __init__(self):
        self.public_bucket = "ggx-public"
        self.private_bucket = "ggx-private"
        self.store = {}
        self.public_writes = []
        self.private_writes = []

    def get_bytes(self, bucket, key):
        return self.store.get((bucket, key))

    def get_json(self, bucket, key, gzipped=False):
        raw = self.store.get((bucket, key))
        if raw is None:
            return None
        if gzipped:
            raw = gzip.decompress(raw)
        return json.loads(raw.decode("utf-8"))

    def put_json(self, bucket, key, data, *, gzipped=False, cache_control=None):
        raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if gzipped:
            raw = gzip.compress(raw, compresslevel=6)
        self.store[(bucket, key)] = raw
        (self.public_writes if bucket == self.public_bucket else self.private_writes).append(key)

    def put_bytes(self, bucket, key, raw, **kwargs):
        self.store[(bucket, key)] = raw
        (self.public_writes if bucket == self.public_bucket else self.private_writes).append(key)

    def upload_many_bytes(self, bucket, items):
        for key, raw in items:
            self.put_bytes(bucket, key, raw)

    def list_keys(self, bucket, prefix=""):
        return [k for (b, k) in self.store.keys() if b == bucket and k.startswith(prefix)]

    def delete_keys_detailed(self, bucket, keys):
        removed = 0
        for k in keys:
            if (bucket, k) in self.store:
                del self.store[(bucket, k)]
                removed += 1
        return removed, set()


class TestGithubScenesSync(unittest.TestCase):
    def test_validate_public_git_url_and_scenes_dir(self):
        import github_scenes_sync as gss

        self.assertEqual(
            gss.validate_public_git_url("https://github.com/takoyune/GardenSandbox-Scenes.git/"),
            "https://github.com/takoyune/GardenSandbox-Scenes",
        )
        self.assertEqual(
            gss.validate_public_git_url("https://codeberg.org/org/repo"),
            "https://codeberg.org/org/repo",
        )
        for bad_url in [
            "",
            "http://github.com/a/b",
            "file:///etc/passwd",
            "ssh://git@github.com/a/b.git",
            "git@github.com:a/b.git",
            "https://user:token@github.com/a/b",
            "--upload-pack=sh",
            "https://github.com/a/b with space",
        ]:
            with self.assertRaises(ValueError, msg=f"Should reject {bad_url!r}"):
                gss.validate_public_git_url(bad_url)

        self.assertEqual(gss.validate_scenes_dir("scenes"), "scenes")
        self.assertEqual(gss.validate_scenes_dir("data/episode_scenes/"), "data/episode_scenes")
        self.assertEqual(gss.validate_scenes_dir("."), ".")
        for bad_dir in ["../outside", "/abs/path", "scenes\\..\\x", "a/../b"]:
            with self.assertRaises(ValueError, msg=f"Should reject {bad_dir!r}"):
                gss.validate_scenes_dir(bad_dir)

    def test_build_anonymous_git_env_scrubs_credentials(self):
        import github_scenes_sync as gss

        with mock.patch.dict(
            os.environ,
            {
                "GITHUB_TOKEN": "ghs_secret_123",
                "GH_TOKEN": "ghp_secret_456",
                "GIT_ASKPASS": "/bin/askpass",
                "SSH_ASKPASS": "/bin/sshpass",
                "GIT_CONFIG_PARAMETERS": "'credential.helper=store'",
                "GIT_CONFIG_COUNT": "1",
            },
            clear=False,
        ):
            env = gss.build_anonymous_git_env()
            for forbidden in (
                "GITHUB_TOKEN",
                "GH_TOKEN",
                "GIT_ASKPASS",
                "SSH_ASKPASS",
                "GIT_CONFIG_PARAMETERS",
                "GIT_CONFIG_COUNT",
            ):
                self.assertNotIn(forbidden, env)
            self.assertEqual(env.get("GIT_TERMINAL_PROMPT"), "0")
            self.assertEqual(env.get("GIT_CONFIG_NOSYSTEM"), "1")
            self.assertEqual(env.get("GIT_CONFIG_GLOBAL"), os.devnull)

    def test_parse_scene_bin_bytes_normal_and_non_dialog_row0(self):
        import masterdata_parser

        # Row 0 has only ScreenEffect/Se (no Phrase/Background/Character1); row 1 has Phrase
        rows = [
            [2, 10000101, None, None, json.dumps({"Phrase": {"Text": "Hello"}})],
            [1, 10000101, None, None, json.dumps({"ScreenEffect": {"Type": 1}})],
        ]
        packed = _pack_scene_bin(rows, use_lz4=True)
        parsed = masterdata_parser.parse_scene_bin_bytes(packed, fallback_scene_id="10000101")
        self.assertIsNotNone(parsed)
        sid, frames = parsed
        self.assertEqual(sid, "10000101")
        self.assertEqual([f["order"] for f in frames], [1, 2])
        self.assertEqual(frames[1]["config"]["Phrase"]["Text"], "Hello")

        # Corrupt bytes return None safely
        self.assertIsNone(masterdata_parser.parse_scene_bin_bytes(b"not valid msgpack", fallback_scene_id="999"))
        # Non-scene payload returns None
        self.assertIsNone(
            masterdata_parser.parse_scene_bin_bytes(msgpack.packb({"hello": "world"}), fallback_scene_id="999")
        )

        # Gzip-wrapped SceneFrameMaster (.bin starting with 1f 8b) decodes cleanly
        gz_packed = gzip.compress(packed)
        gz_parsed = masterdata_parser.parse_scene_bin_bytes(gz_packed, fallback_scene_id="10000101")
        self.assertIsNotNone(gz_parsed)
        self.assertEqual(gz_parsed[0], "10000101")
        self.assertEqual(len(gz_parsed[1]), 2)

        # Gzip bomb beyond max_bytes cap is rejected cleanly
        big_gz = gzip.compress(b"A" * 2048)
        with self.assertRaises(ValueError):
            masterdata_parser._safe_gunzip(big_gz, max_bytes=1024)

    def test_merge_scene_frames_with_crosscheck_rules(self):
        import github_scenes_sync as gss

        f1 = [{"order": 1, "sceneMasterId": "1001", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "A"}}}]
        f2 = [
            {"order": 1, "sceneMasterId": "1002", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Old1"}}},
            {"order": 2, "sceneMasterId": "1002", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Old2"}}},
        ]
        f3 = [{"order": 1, "sceneMasterId": "1003", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Old3"}}}]
        f_local_only = [{"order": 1, "sceneMasterId": "9999", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Local"}}}]

        existing = {"1001": f1, "1002": f2, "1003": f3, "9999": f_local_only}
        incoming = {
            "1001": list(f1),  # identical -> unchanged
            "1002": [f2[0]],  # shorter than existing (1 < 2) -> skipped_shorter
            "1003": [
                {"order": 1, "sceneMasterId": "1003", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "New3"}}},
                {"order": 2, "sceneMasterId": "1003", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Extra"}}},
            ],  # longer/updated -> updated
            "1004": [{"order": 1, "sceneMasterId": "1004", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "BrandNew"}}}],
        }

        merged, summary = gss.merge_scene_frames_with_crosscheck(existing, incoming)
        self.assertEqual(summary["added"], 1)
        self.assertEqual(summary["updated"], 1)
        self.assertEqual(summary["unchanged"], 1)
        self.assertEqual(summary["skipped_shorter"], 1)
        self.assertEqual(summary["preserved_local_only"], 1)
        self.assertEqual(len(merged), 5)
        self.assertIn("9999", merged)
        self.assertEqual(len(merged["1002"]), 2)
        self.assertEqual(merged["1003"][0]["config"]["Phrase"]["Text"], "New3")
        self.assertIn("1004", merged)

    def test_run_sync_zero_changes_skips_database_publish(self):
        import github_scenes_sync as gss

        s3 = FakeS3()
        existing_frame = [{"order": 1, "sceneMasterId": "10000101", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Same"}}}]
        s3.put_json(s3.private_bucket, "state/scene_frames_archive.json.gz", {"10000101": existing_frame}, gzipped=True)
        s3.put_json(s3.private_bucket, "state/baseline_meta.json", {"masterVersion": "1", "catalogKeyCount": 100})
        s3.put_json(s3.private_bucket, "state/latest_release.json", {"version": "old_rel"})
        s3.put_json(s3.private_bucket, gss.SYNC_STATE_KEY, {"activeJobId": "job00000000000001", "activeJobStartedAt": "2026-12-25T00:00:00Z"})
        s3.public_writes.clear()
        s3.private_writes.clear()

        def fake_clone(repo_url, branch, dest_dir):
            sc_dir = dest_dir / "scenes"
            sc_dir.mkdir(parents=True, exist_ok=True)
            rows = [[1, 10000101, 0, 0, json.dumps({"Phrase": {"Text": "Same"}})]]
            (sc_dir / "10000101.bin").write_bytes(_pack_scene_bin(rows))
            return "a" * 40

        with mock.patch.object(gss, "clone_repo_anonymously", side_effect=fake_clone):
            res = gss.run_github_scenes_sync(
                "job00000000000001",
                "https://github.com/takoyune/GardenSandbox-Scenes",
                "main",
                "scenes",
                s3=s3,
            )

        self.assertFalse(res["changed"])
        self.assertEqual(res["added"], 0)
        self.assertEqual(res["updated"], 0)
        self.assertEqual(s3.public_writes, [])
        self.assertEqual(s3.get_json(s3.private_bucket, "state/latest_release.json")["version"], "old_rel")
        sync_st = s3.get_json(s3.private_bucket, gss.SYNC_STATE_KEY)
        self.assertEqual(sync_st["lastCheckedCommitSha"], "a" * 40)
        self.assertEqual(sync_st["activeJobId"], "")
        job_st = s3.get_json(s3.private_bucket, "jobs/job00000000000001.json")
        self.assertEqual(job_st["status"], "completed")
        self.assertFalse(job_st["changed"])
        # Ordering guarantee: sync state MUST be persisted BEFORE final job status="completed"
        last_sync_idx = len(s3.private_writes) - 1 - s3.private_writes[::-1].index(gss.SYNC_STATE_KEY)
        last_job_idx = len(s3.private_writes) - 1 - s3.private_writes[::-1].index("jobs/job00000000000001.json")
        self.assertLess(last_sync_idx, last_job_idx)

    def test_run_sync_with_new_scene_publishes_and_clears_lock(self):
        import github_scenes_sync as gss

        s3 = FakeS3()
        existing_frame = [{"order": 1, "sceneMasterId": "10000101", "branchId": 0, "branchSelectionId": 0, "config": {"Phrase": {"Text": "Old"}}}]
        s3.put_json(s3.private_bucket, "state/scene_frames_archive.json.gz", {"10000101": existing_frame}, gzipped=True)
        s3.put_json(s3.private_bucket, "state/baseline_meta.json", {"masterVersion": "1", "catalogKeyCount": 2})
        s3.put_json(s3.private_bucket, "state/cloud_registry.json", {"images": {"ICV/1": "i1.png"}, "spine": {}, "audio": {}, "direct": {}})
        s3.put_bytes(s3.private_bucket, "state/baseline_catalog.bin", b"dummy")
        s3.put_bytes(s3.private_bucket, "state/baseline_masterdata.cache", b"dummy")
        s3.put_json(s3.private_bucket, gss.SYNC_STATE_KEY, {"activeJobId": "job00000000000002", "activeJobStartedAt": "2026-12-25T00:00:00Z"})
        s3.public_writes.clear()
        s3.private_writes.clear()

        def fake_clone(repo_url, branch, dest_dir):
            sc_dir = dest_dir / "scenes"
            sc_dir.mkdir(parents=True, exist_ok=True)
            (sc_dir / "10000101.bin").write_bytes(_pack_scene_bin([[1, 10000101, 0, 0, json.dumps({"Phrase": {"Text": "Old"}})]]))
            (sc_dir / "10000201.bin").write_bytes(_pack_scene_bin([[1, 10000201, 0, 0, json.dumps({"Phrase": {"Text": "New"}})]]))
            return "b" * 40

        class FakeSnap:
            def __init__(self, merged_frames):
                self.resolved_keys = {"ICV/1": "virtual://images/ICV/1", "ICV/2": "virtual://images/ICV/2"}
                self.master_data = {
                    "master_version": "1",
                    "characters_base": {"1": {}},
                    "scenes": {"10000101": {}, "10000201": {}},
                    "scene_frames": merged_frames,
                    "talks": {},
                }

        class FakeIndex:
            def __init__(self, root_dir):
                self.data_dir = None
                self.meta_dir = None
                self.snapshot = None

            def set_source_dirs(self, u, l):
                pass

            def rebuild(self, **kwargs):
                mf = kwargs["existing_scene_frames"]
                self.snapshot = FakeSnap(mf)
                return {
                    "stats": {"fullScriptSceneCount": len(mf)},
                    "scenes": [{"id": sid} for sid in sorted(mf.keys())],
                    "talks": [],
                    "directCache": [],
                    "characterHubs": [],
                }

        with mock.patch.object(gss, "clone_repo_anonymously", side_effect=fake_clone), \
             mock.patch.object(gss, "GGXIndex", FakeIndex):
            res = gss.run_github_scenes_sync(
                "job00000000000002",
                "https://github.com/takoyune/GardenSandbox-Scenes",
                "main",
                "scenes",
                s3=s3,
            )

        self.assertTrue(res["changed"])
        self.assertEqual(res["added"], 1)
        self.assertEqual(res["totalScenes"], 2)
        self.assertTrue(any(k.startswith("blobs/") and k.endswith(".json") for k in s3.public_writes))
        self.assertIn("state/latest_release.json", s3.private_writes)
        sync_st = s3.get_json(s3.private_bucket, gss.SYNC_STATE_KEY)
        self.assertEqual(sync_st["lastSyncedCommitSha"], "b" * 40)
        self.assertEqual(sync_st["sceneCount"], 2)
        self.assertEqual(sync_st["activeJobId"], "")
        job_st = s3.get_json(s3.private_bucket, "jobs/job00000000000002.json")
        self.assertEqual(job_st["status"], "completed")
        self.assertTrue(job_st["changed"])
        last_sync_idx = len(s3.private_writes) - 1 - s3.private_writes[::-1].index(gss.SYNC_STATE_KEY)
        last_job_idx = len(s3.private_writes) - 1 - s3.private_writes[::-1].index("jobs/job00000000000002.json")
        self.assertLess(last_sync_idx, last_job_idx)

    def test_run_sync_error_always_clears_lock(self):
        import github_scenes_sync as gss

        s3 = FakeS3()
        s3.put_json(s3.private_bucket, gss.SYNC_STATE_KEY, {"activeJobId": "job00000000000003", "activeJobStartedAt": "2026-12-25T00:00:00Z"})

        with mock.patch.object(gss, "clone_repo_anonymously", side_effect=RuntimeError("clone boom")):
            with self.assertRaises(RuntimeError):
                gss.run_github_scenes_sync(
                    "job00000000000003",
                    "https://github.com/takoyune/GardenSandbox-Scenes",
                    "main",
                    "scenes",
                    s3=s3,
                )

        sync_st = s3.get_json(s3.private_bucket, gss.SYNC_STATE_KEY)
        self.assertEqual(sync_st["activeJobId"], "")
        job_st = s3.get_json(s3.private_bucket, "jobs/job00000000000003.json")
        self.assertEqual(job_st["status"], "error")


if __name__ == "__main__":
    unittest.main(verbosity=2)
