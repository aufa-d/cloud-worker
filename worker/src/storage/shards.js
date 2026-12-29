/**
 * Sharded private release index hashing (FNV-1a parity with Python) and isolate-local LRU caches.
 */
import {
  enc,
  SHARD_COUNTS,
  AUDIO_SHARD_PREFIXES,
  RELEASE_CACHE_TTL_MS,
  SHARD_CACHE_TTL_MS,
  MAX_SHARD_CACHE_ENTRIES,
  LOCALE_LATEST_TTL_MS,
  LOCALE_IDX_TTL_MS,
} from "../config.js";
import { s3Request } from "./s3.js";

const _shardCache = new Map(); // `${ver}:${relPath}` -> { data, loadedAt }
let _latestReleaseCache = null; // { data, loadedAt }
const _localeLatestCache = new Map(); // lang -> { data, loadedAt }
const _localeIdxCache = new Map(); // `${lang}:${tver}:${kind}` -> { data, loadedAt }

export function fnv1a32(str) {
  const bytes = enc.encode(String(str || ""));
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function canonicalAudioShardKey(key) {
  let s = String(key || "").trim();
  for (const pref of AUDIO_SHARD_PREFIXES) {
    if (s.startsWith(pref)) {
      s = s.slice(pref.length);
      break;
    }
  }
  if (s.startsWith("c") && s.includes("/")) {
    s = s.slice(1);
  }
  const low = s.toLowerCase();
  for (const ext of [".ogg", ".wav", ".m4a"]) {
    if (low.endsWith(ext)) {
      s = s.slice(0, -ext.length);
      break;
    }
  }
  return s.toLowerCase();
}

export function shardIdForKey(bucket, key) {
  const n = SHARD_COUNTS[bucket];
  const norm = bucket === "audio" ? canonicalAudioShardKey(key) : String(key || "");
  return fnv1a32(norm) & (n - 1);
}

export function resolveAudioEntryInMap(map, key) {
  if (!map || !key) return null;
  const k = String(key);
  const kLow = k.toLowerCase();
  const hasAudioExt = kLow.endsWith(".ogg") || kLow.endsWith(".wav") || kLow.endsWith(".m4a");
  const cands = [k];
  if (k.startsWith("c") && k.includes("/")) {
    cands.push(`ASCM/${k.slice(1)}`);
    if (!hasAudioExt) cands.push(`ASCM/${k.slice(1)}.ogg`);
  }
  cands.push(
    `ASA/${k}`,
    `ASASE/${k}`,
    `SE/${k}`,
    `ASS/${k}`,
    `ASCM/${k}`,
    `Local/SoundEffects/${k}`
  );
  if (!hasAudioExt) {
    cands.push(
      `${k}.ogg`,
      `ASA/${k}.ogg`,
      `ASASE/${k}.ogg`,
      `SE/${k}.ogg`,
      `ASCM/${k}.ogg`,
      `Local/SoundEffects/${k}.ogg`,
      `ASS/${k}.ogg`,
      `${k}.wav`,
      `SE/${k}.wav`
    );
  }
  for (const cand of cands) {
    const entry = map[cand];
    if (!entry) continue;
    if (Array.isArray(entry)) {
      return { key: cand, entry, blob: String(entry[0] || ""), durationSec: Number(entry[1] || 0) };
    }
    if (typeof entry === "string") {
      return { key: cand, entry: [entry, 0], blob: entry, durationSec: 0 };
    }
  }
  const candSet = new Set(cands.map((c) => c.toLowerCase()));
  for (const [mk, entry] of Object.entries(map)) {
    if (!entry || !candSet.has(mk.toLowerCase())) continue;
    if (Array.isArray(entry)) {
      return { key: mk, entry, blob: String(entry[0] || ""), durationSec: Number(entry[1] || 0) };
    }
    if (typeof entry === "string") {
      return { key: mk, entry: [entry, 0], blob: entry, durationSec: 0 };
    }
  }
  return null;
}

export async function getLatestRelease(env, nowMs) {
  if (_latestReleaseCache && nowMs - _latestReleaseCache.loadedAt < RELEASE_CACHE_TTL_MS) {
    return _latestReleaseCache.data;
  }
  const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
  const res = await s3Request(env, "GET", privBucket, "state/latest_release.json");
  if (!res.ok) return null;
  const data = await res.json();
  if (data && data.version) {
    _latestReleaseCache = { data, loadedAt: nowMs };
  }
  return data;
}

export async function getPrivateShard(env, version, relIdxPath, nowMs) {
  const cacheKey = `${version}:${relIdxPath}`;
  const cached = _shardCache.get(cacheKey);
  if (cached && nowMs - cached.loadedAt < SHARD_CACHE_TTL_MS) {
    return cached.data;
  }
  const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
  const res = await s3Request(env, "GET", privBucket, `releases/${version}/idx/${relIdxPath}`);
  if (!res.ok) return null;
  const data = await res.json();
  if (_shardCache.size >= MAX_SHARD_CACHE_ENTRIES) {
    const oldest = _shardCache.keys().next().value;
    if (oldest) _shardCache.delete(oldest);
  }
  _shardCache.set(cacheKey, { data, loadedAt: nowMs });
  return data;
}

export async function getLocaleLatest(env, lang, nowMs) {
  const cached = _localeLatestCache.get(lang);
  if (cached && nowMs - cached.loadedAt < LOCALE_LATEST_TTL_MS) {
    return cached.data;
  }
  const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
  const res = await s3Request(env, "GET", privBucket, `locales/${lang}/latest.json`);
  if (res.status === 404) {
    _localeLatestCache.set(lang, { data: null, loadedAt: nowMs });
    return null;
  }
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (_localeLatestCache.size > 32) _localeLatestCache.clear();
  _localeLatestCache.set(lang, { data, loadedAt: nowMs });
  return data;
}

export async function getLocaleIndexMap(env, lang, tver, kind, nowMs) {
  const ck = `${lang}:${tver}:${kind}`;
  const cached = _localeIdxCache.get(ck);
  if (cached && nowMs - cached.loadedAt < LOCALE_IDX_TTL_MS) {
    return cached.data;
  }
  const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
  const fname =
    kind === "scene"
      ? "scenes.json"
      : kind === "playable_scenes"
      ? "playable_scenes.json"
      : "talks.json";
  const res = await s3Request(env, "GET", privBucket, `locales/${lang}/releases/${tver}/idx/${fname}`);
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (_localeIdxCache.size > 64) _localeIdxCache.clear();
  _localeIdxCache.set(ck, { data, loadedAt: nowMs });
  return data;
}
