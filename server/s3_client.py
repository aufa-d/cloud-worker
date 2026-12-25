"""
S3-agnostic storage client for GGXView Cloud (works identically with Backblaze B2 and Cloudflare R2).
"""
from __future__ import annotations

import concurrent.futures
import gzip
import json
import mimetypes
import os
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Set, Tuple

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError

MIME_OVERRIDES: Dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".json": "application/json; charset=utf-8",
    ".atlas": "text/plain; charset=utf-8",
    ".skel": "application/octet-stream",
    ".gz": "application/gzip",
    ".txt": "text/plain; charset=utf-8",
}


def content_type_for_key(key: str) -> str:
    ext = Path(key).suffix.lower()
    if ext in MIME_OVERRIDES:
        return MIME_OVERRIDES[ext]
    guess, _ = mimetypes.guess_type(key)
    return guess or "application/octet-stream"


def cache_control_for_key(key: str) -> str:
    if key == "latest.json" or key.startswith("jobs/"):
        return "no-cache, max-age=0, must-revalidate"
    if key.startswith(("blobs/", "releases/")):
        return "public, max-age=31536000, immutable"
    if key.startswith("engine/"):
        return "public, max-age=3600, must-revalidate"
    return "public, max-age=300"


class S3Storage:
    def __init__(
        self,
        *,
        endpoint_url: Optional[str] = None,
        access_key: Optional[str] = None,
        secret_key: Optional[str] = None,
        region: Optional[str] = None,
        public_bucket: Optional[str] = None,
        private_bucket: Optional[str] = None,
    ) -> None:
        self.endpoint_url = (endpoint_url or os.environ.get("S3_ENDPOINT_URL", "")).strip()
        self.access_key = (access_key or os.environ.get("S3_ACCESS_KEY_ID", "")).strip()
        self.secret_key = (secret_key or os.environ.get("S3_SECRET_ACCESS_KEY", "")).strip()
        self.region = (region or os.environ.get("S3_REGION", "auto")).strip() or "auto"
        self.public_bucket = (public_bucket or os.environ.get("S3_PUBLIC_BUCKET", "ggx-public")).strip()
        self.private_bucket = (private_bucket or os.environ.get("S3_PRIVATE_BUCKET", "ggx-private")).strip()

        if not self.endpoint_url or not self.access_key or not self.secret_key:
            raise ValueError(
                "Missing S3 credentials. Set S3_ENDPOINT_URL, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY."
            )

        self.client = boto3.client(
            "s3",
            endpoint_url=self.endpoint_url,
            aws_access_key_id=self.access_key,
            aws_secret_access_key=self.secret_key,
            region_name=self.region,
            config=BotoConfig(
                signature_version="s3v4",
                retries={"max_attempts": 5, "mode": "standard"},
                max_pool_connections=32,
            ),
        )

    def list_keys(self, bucket: str, prefix: str = "") -> Set[str]:
        keys: Set[str] = set()
        paginator = self.client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
            for obj in page.get("Contents") or []:
                k = obj.get("Key")
                if k:
                    keys.add(k)
        return keys

    def get_bytes(self, bucket: str, key: str) -> Optional[bytes]:
        try:
            resp = self.client.get_object(Bucket=bucket, Key=key)
            return resp["Body"].read()
        except ClientError as exc:
            code = str((exc.response or {}).get("Error", {}).get("Code", ""))
            if code in ("NoSuchKey", "404", "NotFound"):
                return None
            raise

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
        kwargs: Dict[str, Any] = {
            "Bucket": bucket,
            "Key": key,
            "Body": data,
            "ContentType": content_type or content_type_for_key(key),
        }
        cc = cache_control if cache_control is not None else cache_control_for_key(key)
        if cc:
            kwargs["CacheControl"] = cc
        self.client.put_object(**kwargs)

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
            raw = gzip.compress(raw, compresslevel=6)
            ct = "application/gzip"
        else:
            ct = "application/json; charset=utf-8"
        self.put_bytes(bucket, key, raw, content_type=ct, cache_control=cache_control)

    def put_file(
        self,
        bucket: str,
        key: str,
        file_path: Path,
        *,
        content_type: Optional[str] = None,
        cache_control: Optional[str] = None,
    ) -> None:
        data = file_path.read_bytes()
        self.put_bytes(bucket, key, data, content_type=content_type, cache_control=cache_control)

    def download_file(self, bucket: str, key: str, dest: Path) -> bool:
        raw = self.get_bytes(bucket, key)
        if raw is None:
            return False
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)
        return True

    def delete_keys_detailed(self, bucket: str, keys: Iterable[str]) -> Tuple[int, Set[str]]:
        key_list = [k for k in keys if k]
        if not key_list:
            return 0, set()
        deleted = 0
        failed: Set[str] = set()
        for i in range(0, len(key_list), 1000):
            batch_keys = key_list[i : i + 1000]
            batch = [{"Key": k} for k in batch_keys]
            resp = self.client.delete_objects(Bucket=bucket, Delete={"Objects": batch, "Quiet": True}) or {}
            errs = resp.get("Errors") or []
            err_keys = {str(e.get("Key") or "") for e in errs if e.get("Key")}
            failed.update(err_keys)
            deleted += max(0, len(batch_keys) - len(err_keys))
        return deleted, failed

    def delete_keys(self, bucket: str, keys: Iterable[str]) -> int:
        deleted, _ = self.delete_keys_detailed(bucket, keys)
        return deleted

    def upload_many_bytes(
        self,
        bucket: str,
        items: List[Tuple[str, bytes]],
        *,
        max_workers: int = 12,
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int:
        if not items:
            return 0
        total = len(items)
        done = 0

        def _upload_one(pair: Tuple[str, bytes]) -> None:
            k, data = pair
            for attempt in range(4):
                try:
                    self.put_bytes(bucket, k, data)
                    return
                except Exception:
                    if attempt == 3:
                        raise
                    time.sleep(0.5 * (2 ** attempt))

        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_upload_one, pair) for pair in items]
            for fut in concurrent.futures.as_completed(futs):
                fut.result()
                done += 1
                if progress_cb and (done % 25 == 0 or done == total):
                    progress_cb(done, total)
        return done

    def upload_many_files(
        self,
        bucket: str,
        items: List[Tuple[str, Path]],
        *,
        max_workers: int = 12,
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int:
        if not items:
            return 0
        total = len(items)
        done = 0

        def _upload_one(pair: Tuple[str, Path]) -> None:
            k, path = pair
            for attempt in range(4):
                try:
                    self.put_file(bucket, k, path)
                    return
                except Exception:
                    if attempt == 3:
                        raise
                    time.sleep(0.5 * (2 ** attempt))

        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_upload_one, pair) for pair in items]
            for fut in concurrent.futures.as_completed(futs):
                fut.result()
                done += 1
                if progress_cb and (done % 25 == 0 or done == total):
                    progress_cb(done, total)
        return done
