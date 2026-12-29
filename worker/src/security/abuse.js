/**
 * Honeypot-only abuse guard, canary telemetry persistence, and lightweight per-IP rate limits.
 */
import { TIER3_BLOCK_MS, TIER2_RETENTION_MS, MAX_ISOLATE_CACHE_ENTRIES } from "../config.js";
import { s3Request } from "../storage/s3.js";

const _profileCache = new Map(); // ipHash -> { profile, loadedAt, dirty, lastFlushAt }
const _stateRateMap = new Map(); // ipHash -> { count, windowStart }
const _syncRateMap = new Map(); // ipHash -> { count, windowStart }

function createEmptyProfile(ipHash, subnetHash, asn, country, nowMs) {
  return {
    v: 1,
    ipHash,
    subnetHash,
    asn: Number(asn || 0),
    country: String(country || ""),
    firstSeen: new Date(nowMs).toISOString(),
    lastSeen: new Date(nowMs).toISOString(),
    tier: "normal",
    score: 0,
    tags: [],
    blockedUntil: 0,
    flaggedUntil: 0,
    canaryHits: 0,
  };
}

export function evaluateRiskProfile(profile, nowMs = Date.now()) {
  const canaryHits = Number(profile?.canaryHits || 0);
  const activeBlock = Boolean(profile?.blockedUntil && profile.blockedUntil > nowMs);

  if (canaryHits > 0 || activeBlock) {
    if (profile && typeof profile === "object") {
      if (!profile.blockedUntil || profile.blockedUntil < nowMs) {
        profile.blockedUntil = nowMs + TIER3_BLOCK_MS;
      }
      profile.flaggedUntil = Math.max(profile.flaggedUntil || 0, nowMs + TIER2_RETENTION_MS);
      profile.score = 100;
      profile.tier = "blocked";
      profile.tags = ["honeypot_hit"];
    }
    return {
      tier: "blocked",
      score: 100,
      tags: ["honeypot_hit"],
      counters: { canaryHits },
    };
  }

  if (profile && typeof profile === "object") {
    profile.score = 0;
    profile.tier = "normal";
    profile.tags = [];
  }
  return {
    tier: "normal",
    score: 0,
    tags: [],
    counters: { canaryHits: 0 },
  };
}

export function getIsolateBlockUntil(ipHash, nowMs) {
  const cached = _profileCache.get(ipHash);
  if (!cached || !cached.profile) return 0;
  return cached.profile.blockedUntil > nowMs ? cached.profile.blockedUntil : 0;
}

async function updateSuspectsSummary(env, bucket, flagRecord) {
  let summary = { updatedAt: new Date().toISOString(), items: {} };
  try {
    const res = await s3Request(env, "GET", bucket, "abuse/suspects_summary.json");
    if (res.ok) {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && parsed.items && typeof parsed.items === "object") {
        summary = parsed;
      }
    }
  } catch (_) {}

  summary.items[flagRecord.ipHash] = flagRecord;
  // Cap summary at newest 500 flagged entries so it stays tiny (<200 KB) for 1-subrequest admin reads
  const entries = Object.entries(summary.items);
  if (entries.length > 500) {
    entries.sort((a, b) => String(b[1]?.lastSeen || "").localeCompare(String(a[1]?.lastSeen || "")));
    summary.items = Object.fromEntries(entries.slice(0, 500));
  }
  summary.updatedAt = new Date().toISOString();
  await s3Request(env, "PUT", bucket, "abuse/suspects_summary.json", JSON.stringify(summary));
}

export async function recordCanaryHit(env, id, nowMs = Date.now()) {
  let entry = _profileCache.get(id.ipHash);
  if (!entry) {
    if (_profileCache.size >= MAX_ISOLATE_CACHE_ENTRIES) {
      const oldestKey = _profileCache.keys().next().value;
      if (oldestKey) _profileCache.delete(oldestKey);
    }
    entry = {
      profile: createEmptyProfile(id.ipHash, id.subnetHash, id.asn, id.country, nowMs),
      loadedAt: nowMs,
      dirty: true,
      lastFlushAt: 0,
    };
    _profileCache.set(id.ipHash, entry);
  }
  const p = entry.profile;
  p.asn = Number(id.asn || p.asn || 0);
  p.country = String(id.country || p.country || "");
  p.lastSeen = new Date(nowMs).toISOString();
  p.canaryHits = (p.canaryHits || 0) + 1;
  const ev = evaluateRiskProfile(p, nowMs);

  const bucket = String(env?.S3_PRIVATE_BUCKET || "").trim();
  if (!bucket || !String(env?.S3_ENDPOINT_URL || "").trim()) return ev;

  try {
    const flagRecord = {
      ipHash: p.ipHash,
      subnetHash: p.subnetHash,
      asn: p.asn,
      country: p.country,
      tier: ev.tier,
      score: ev.score,
      tags: ev.tags,
      counters: ev.counters,
      firstSeen: p.firstSeen,
      lastSeen: p.lastSeen,
      blockedUntil: p.blockedUntil ? new Date(p.blockedUntil).toISOString() : "",
      flaggedUntil: p.flaggedUntil ? new Date(p.flaggedUntil).toISOString() : "",
    };
    await s3Request(env, "PUT", bucket, `abuse/flagged/${p.ipHash}.json`, JSON.stringify(flagRecord));
    await updateSuspectsSummary(env, bucket, flagRecord);
  } catch (_) {
    // Non-fatal: never break user experience on transient R2 telemetry failure
  }
  return ev;
}

export function checkStateRateLimit(ipHash, nowMs) {
  const windowMs = 60 * 1000;
  const maxPerMin = 20;
  const cur = _stateRateMap.get(ipHash);
  if (!cur || nowMs - cur.windowStart >= windowMs) {
    if (_stateRateMap.size > 2000) _stateRateMap.clear();
    _stateRateMap.set(ipHash, { count: 1, windowStart: nowMs });
    return true;
  }
  cur.count += 1;
  return cur.count <= maxPerMin;
}

export function checkGithubSyncRateLimit(ipHash, nowMs) {
  const windowMs = 60 * 1000;
  const maxPerMin = 6;
  const cur = _syncRateMap.get(ipHash);
  if (!cur || nowMs - cur.windowStart >= windowMs) {
    if (_syncRateMap.size > 2000) _syncRateMap.clear();
    _syncRateMap.set(ipHash, { count: 1, windowStart: nowMs });
    return true;
  }
  cur.count += 1;
  return cur.count <= maxPerMin;
}
