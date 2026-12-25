/**
 * GGXView API Worker (Cloudflare Worker)
 * Zero external runtime dependencies (Web Crypto SigV4 & HMAC).
 */

const ALLOWED_UNITY_RE = /^unity_data\/[A-Za-z0-9._ ()+-]{1,200}\/[0-9a-fA-F]{32}\/__data$/;
const ALLOWED_CATALOG_RE = /^local_data\/com\.unity\.addressables\/[A-Za-z0-9._/-]{1,200}\.bin$/;
const ALLOWED_HTTP_CACHE_RE =
  /^local_data\/com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/(?!.*(?:headers\.cache|\.headers|\.meta|\.tmp)$)[A-Za-z0-9._/-]{1,200}$/i;
const ALLOWED_DIRECT_RE =
  /^local_data\/DirectCache\/(?!.*\.etag\.txt$)[A-Za-z0-9._/-]{1,240}\.(mp4|webm|dds|bmp|tga|tif|tiff|png|jpg|jpeg|webp|ogg|wav|m4a|mp3|json|txt)$/i;

const RESERVED_STAGING_PATHS_RE =
  /(?:^|\/)baseline_catalog\.bin$|^local_data\/com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/0{32}(?:\/|$)/i;

const HONEYPOT_PATHS = new Set([
  "/api/export/all",
  "/api/dump",
  "/api/media/dump",
  "/blobs/manifest.json",
  "/releases/latest/reg_all.json",
]);

const CANARY_KEY_RE = /(?:^|\/)__canary_[A-Za-z0-9_-]+/i;

// Curated set of major Cloud / VPS / Datacenter ASNs (boosts risk score; never blocks alone)
const DATACENTER_ASNS = new Set([
  16509, 14618, // AWS
  15169, 396982, // Google Cloud
  8075, // Microsoft Azure
  14061, // DigitalOcean
  24940, // Hetzner
  16276, // OVH
  20473, // Vultr / Choopa
  63949, // Linode / Akamai
  51167, // Contabo
  31898, // Oracle Cloud
  12876, // Scaleway
  45102, 37963, // Alibaba Cloud
  132203, 45090, // Tencent Cloud
  212238, 9009, 60068, // Datacamp / M247 / CDN77 VPNs
]);

// Rate & scoring thresholds per bucket
const THRESHOLDS = {
  save: {
    burst1m: 12,
    t1_1h: 25,
    t1_24h: 50,
    t1_7d: 150,
    t2_24h: 80,
    t2_7d: 250,
    t3_24h: 200,
    t3_7d: 500,
  },
  img: {
    burst1m: 450,
    t1_24h: 1200,
    t1_7d: 2200,
    t2_24h: 1800,
    t2_7d: 3000,
    t3_24h: 2500,
    t3_7d: 4500,
  },
  spine: {
    burst1m: 25,
    t1_24h: 150,
    t1_7d: 400,
    t2_24h: 300,
    t2_7d: 700,
    t3_24h: 500,
    t3_7d: 1100,
  },
  audio: {
    burst1m: 150,
    t1_24h: 3000,
    t1_7d: 9000,
    t2_24h: 6000,
    t2_7d: 18000,
    t3_24h: 12000,
    t3_7d: 35000,
  },
  scene: {
    burst1m: 15,
    t1_24h: 120,
    t1_7d: 350,
    t2_24h: 250,
    t2_7d: 600,
    t3_24h: 450,
    t3_7d: 900,
  },
};

const SESSION_TTL_SEC = 1800; // 30 minutes
const TIER2_COOLDOWN_MS = 45 * 1000; // 45s between saves for confirmed flagged_scraper
const TIER3_BLOCK_MS = 24 * 3600 * 1000; // 24h block
const TIER2_RETENTION_MS = 7 * 24 * 3600 * 1000; // 7d flagged retention
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000; // 5m isolate cache TTL
const MAX_ISOLATE_CACHE_ENTRIES = 2000;
const RELEASE_CACHE_TTL_MS = 60 * 1000; // 60s cache for latest_release.json
const SHARD_CACHE_TTL_MS = 15 * 60 * 1000; // 15m cache for immutable release shards
const MAX_SHARD_CACHE_ENTRIES = 220;

const SHARD_COUNTS = { img: 16, spine: 16, audio: 128 };
const AUDIO_SHARD_PREFIXES = [
  "Local/SoundEffects/",
  "ASASE/",
  "ASCM/",
  "ASBM/",
  "ASCS/",
  "ASCB/",
  "ASTM/",
  "ASA/",
  "ASS/",
  "SE/",
];

const enc = new TextEncoder();
const dec = new TextDecoder();

// Isolate-local LRU caches (fast burst protection & shard cache, zero R2 ops on warm hits)
const _profileCache = new Map(); // ipHash -> { profile, loadedAt, dirty, lastFlushAt }
const _stateRateMap = new Map(); // ipHash -> { count, windowStart }
const _shardCache = new Map(); // `${ver}:${relPath}` -> { data, loadedAt }
let _latestReleaseCache = null; // { data, loadedAt }

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(str) {
  const bytes = typeof str === "string" ? enc.encode(str) : new Uint8Array(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64u) {
  const pad = b64u.length % 4 === 0 ? "" : "=".repeat(4 - (b64u.length % 4));
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return dec.decode(out);
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

async function sha256Hex(data) {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

async function hmacRaw(key, msg) {
  const keyBytes = typeof key === "string" ? enc.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(msg)));
}

async function hmacHex(key, msg) {
  return toHex(await hmacRaw(key, msg));
}

async function deriveSecret(env, purpose) {
  const base =
    String(env.SESSION_SIGNING_SECRET || "").trim() ||
    String(env.S3_SECRET_ACCESS_KEY || "").trim() ||
    String(env.TURNSTILE_SECRET_KEY || "").trim() ||
    "ggxview-dev-fallback-secret";
  return hmacRaw(base, `ggxview:${purpose}`);
}

async function getSigningKey(secretKey, dateStamp, region, service = "s3") {
  const kDate = await hmacRaw("AWS4" + secretKey, dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, service);
  return hmacRaw(kService, "aws4_request");
}

function encodeS3Path(key) {
  return key
    .split("/")
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    )
    .join("/");
}

function isoTimestamps(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * Generate an AWS SigV4 presigned PUT URL with exact Content-Length signed.
 */
async function presignS3Put(env, bucket, key, contentLength, expiresSec = 3600) {
  const endpoint = new URL(String(env.S3_ENDPOINT_URL || "").trim());
  const region = String(env.S3_REGION || "").trim() || "auto";
  const { amzDate, dateStamp } = isoTimestamps();
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = `/${bucket}/${encodeS3Path(key)}`;

  const queryParams = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${String(env.S3_ACCESS_KEY_ID || "").trim()}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSec)],
    ["X-Amz-SignedHeaders", "content-length;host"],
  ];
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalHeaders = `content-length:${contentLength}\nhost:${endpoint.host}\n`;
  const canonicalRequest = [
    "PUT",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "content-length;host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = await getSigningKey(String(env.S3_SECRET_ACCESS_KEY || "").trim(), dateStamp, region, "s3");
  const signature = toHex(await hmacRaw(signingKey, stringToSign));

  return `${endpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Perform a SigV4-authenticated S3 GET or PUT from inside the Worker.
 */
async function s3Request(env, method, bucket, key, body = null, contentType = "application/json", rangeHeader = "") {
  const endpoint = new URL(String(env.S3_ENDPOINT_URL || "").trim());
  const region = String(env.S3_REGION || "").trim() || "auto";
  const { amzDate, dateStamp } = isoTimestamps();
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = `/${bucket}/${encodeS3Path(key)}`;

  const payloadBytes = body === null ? new Uint8Array(0) : typeof body === "string" ? enc.encode(body) : body;
  const payloadHash = await sha256Hex(payloadBytes);

  const headers = {
    host: endpoint.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (method === "PUT") {
    headers["content-type"] = contentType;
  }
  if (method === "GET" && rangeHeader) {
    headers["range"] = rangeHeader;
  }

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, await sha256Hex(canonicalRequest)].join("\n");

  const signingKey = await getSigningKey(String(env.S3_SECRET_ACCESS_KEY || "").trim(), dateStamp, region, "s3");
  const signature = toHex(await hmacRaw(signingKey, stringToSign));
  const authHeader = `AWS4-HMAC-SHA256 Credential=${String(env.S3_ACCESS_KEY_ID || "").trim()}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchHeaders = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: authHeader,
  };
  if (method === "PUT") {
    fetchHeaders["content-type"] = contentType;
  }
  if (method === "GET" && rangeHeader) {
    fetchHeaders["range"] = rangeHeader;
  }

  return fetch(`${endpoint.origin}${canonicalUri}`, {
    method,
    headers: fetchHeaders,
    body: method === "PUT" ? payloadBytes : undefined,
  });
}

// ==================== SHARDED PRIVATE INDEX HELPERS ====================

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
  return null;
}

async function getLatestRelease(env, nowMs) {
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

async function getPrivateShard(env, version, relIdxPath, nowMs) {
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

function contentTypeForBlob(blobName) {
  const low = String(blobName || "").toLowerCase();
  if (low.endsWith(".png")) return "image/png";
  if (low.endsWith(".jpg") || low.endsWith(".jpeg")) return "image/jpeg";
  if (low.endsWith(".webp")) return "image/webp";
  if (low.endsWith(".ogg")) return "audio/ogg";
  if (low.endsWith(".wav")) return "audio/wav";
  if (low.endsWith(".m4a")) return "audio/mp4";
  if (low.endsWith(".mp3")) return "audio/mpeg";
  if (low.endsWith(".mp4")) return "video/mp4";
  if (low.endsWith(".webm")) return "video/webm";
  if (low.endsWith(".json")) return "application/json; charset=utf-8";
  if (low.endsWith(".atlas")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

export function isAllowedRelPath(relPath) {
  if (!relPath || typeof relPath !== "string") return false;
  if (relPath.includes("..") || relPath.startsWith("/") || relPath.includes("\\")) return false;
  if (RESERVED_STAGING_PATHS_RE.test(relPath)) return false;
  return (
    ALLOWED_UNITY_RE.test(relPath) ||
    ALLOWED_CATALOG_RE.test(relPath) ||
    ALLOWED_HTTP_CACHE_RE.test(relPath) ||
    ALLOWED_DIRECT_RE.test(relPath)
  );
}

export function isLocalhostOrigin(originStr) {
  if (!originStr || typeof originStr !== "string") return false;
  try {
    const parsed = new URL(originStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch (_) {
    return false;
  }
}

export function isAllowedOrigin(reqOrigin, env) {
  const allowed = String(env?.ALLOWED_ORIGIN || "").trim();
  if (!reqOrigin) return false;
  if (allowed && reqOrigin === allowed) return true;
  if (isLocalhostOrigin(reqOrigin)) return true;
  return false;
}

function corsHeaders(request, env) {
  const reqOrigin = request.headers.get("Origin") || "";
  const allowed = String(env?.ALLOWED_ORIGIN || "").trim();
  let allowOrigin = allowed || "*";
  if (reqOrigin && isAllowedOrigin(reqOrigin, env)) {
    allowOrigin = reqOrigin;
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token, X-GGX-Session",
    "Access-Control-Expose-Headers": "X-GGX-Release, X-GGX-Published-At",
    Vary: "Origin",
  };
}

function jsonResp(request, env, obj, status = 200, extraHeaders = null) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request, env),
      ...(extraHeaders || {}),
    },
  });
}

function isAdminRequest(request, env) {
  const expected = String(env?.ADMIN_BYPASS_TOKEN || "").trim();
  if (!expected) return false;
  const provided = String(request.headers.get("X-Admin-Token") || "").trim();
  return provided.length > 0 && timingSafeEqualStr(provided, expected);
}

async function verifyTurnstile(env, token, remoteIp) {
  const secret = String(env?.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) {
    // Allow local dev only when ALLOWED_ORIGIN is empty or localhost; fail closed in production
    const allowed = String(env?.ALLOWED_ORIGIN || "").trim();
    return !allowed || isLocalhostOrigin(allowed);
  }
  if (!token || typeof token !== "string") return false;
  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", token);
  if (remoteIp) form.set("remoteip", remoteIp);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: form,
  });
  if (!res.ok) return false;
  const data = await res.json();
  return Boolean(data && data.success);
}

// ==================== COMMIT TOKEN HELPERS ====================

async function computeFilesDigest(files) {
  const canonical = files
    .map((f) => `${String(f.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "")}:${Number(f.size || 0)}`)
    .sort()
    .join("\n");
  return sha256Hex(canonical);
}

export async function signCommitToken(env, jobId, files, isAdmin) {
  const key = await deriveSecret(env, "commit-v1");
  const digest = await computeFilesDigest(files);
  return hmacHex(key, `${jobId}:${isAdmin ? "1" : "0"}:${digest}`);
}

export async function verifyCommitToken(env, token, jobId, files, isAdmin) {
  if (!token || typeof token !== "string") return false;
  const expected = await signCommitToken(env, jobId, files, isAdmin);
  return timingSafeEqualStr(token, expected);
}

// ==================== SESSION TOKEN & IP PREFIX HELPERS ====================

export function extractIpPrefix(ip) {
  const raw = String(ip || "").trim();
  if (!raw) return "unknown";
  if (raw.includes(".")) {
    const parts = raw.split(".");
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (raw.includes(":")) {
    const parts = raw.split(":");
    return `${parts.slice(0, 3).join(":")}::/48`;
  }
  return raw;
}

export async function mintSessionToken(env, payloadObj) {
  const key = await deriveSecret(env, "session-v1");
  const bodyB64 = toBase64Url(JSON.stringify(payloadObj));
  const sig = await hmacHex(key, bodyB64);
  return `v1.${bodyB64}.${sig}`;
}

export async function verifySessionToken(env, token, ipPrefix, uaHash, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const [, bodyB64, sig] = parts;
  const key = await deriveSecret(env, "session-v1");
  const expected = await hmacHex(key, bodyB64);
  if (!timingSafeEqualStr(sig, expected)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fromBase64Url(bodyB64));
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (typeof parsed.exp !== "number" || parsed.exp < nowSec) return null;
  if (ipPrefix && parsed.ipp && parsed.ipp !== ipPrefix) return null;
  if (uaHash && parsed.uah && parsed.uah !== uaHash) return null;
  return parsed;
}

// ==================== RATE & RISK SCORING ====================

function _dayBucket(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function _hourBucket(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 13);
}

function _minuteBucket(nowMs) {
  return Math.floor(nowMs / 60000);
}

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
    // Rolling daily buckets (last 7 days retained): { "YYYY-MM-DD": { save, img, spine, audio, scene, lightbox } }
    days: {},
    // Rolling current hour + minute burst counters
    curHourKey: _hourBucket(nowMs),
    save1h: 0,
    sessionMints1h: 0,
    curMinKey: _minuteBucket(nowMs),
    burst1m: { save: 0, img: 0, spine: 0, audio: 0, scene: 0 },
    // Behavioral pattern trackers
    lastSaveTs: 0,
    saveIntervals: [], // last 16 deltas in ms
    instantSaves: 0,
    lastIdxByBucket: {}, // { save: { idx, streak }, img: { idx, streak }, ... }
    maxSeqStreak: 0,
    lastVerifiedSaveCount: 0,
    totalSavesSinceFlush: 0,
    totalViewsSinceFlush: 0,
    canaryHits: 0,
  };
}

function pruneAndRollWindows(profile, nowMs) {
  const curDay = _dayBucket(nowMs);
  const curHour = _hourBucket(nowMs);
  const curMin = _minuteBucket(nowMs);
  const cutoffMs = nowMs - 7 * 24 * 3600 * 1000;
  const cutoffDay = _dayBucket(cutoffMs);

  if (!profile.days || typeof profile.days !== "object") profile.days = {};
  for (const d of Object.keys(profile.days)) {
    if (d < cutoffDay) delete profile.days[d];
  }
  if (!profile.days[curDay]) {
    profile.days[curDay] = { save: 0, img: 0, spine: 0, audio: 0, scene: 0, lightbox: 0 };
  }
  if (profile.curHourKey !== curHour) {
    profile.curHourKey = curHour;
    profile.save1h = 0;
    profile.sessionMints1h = 0;
  }
  if (profile.curMinKey !== curMin) {
    profile.curMinKey = curMin;
    profile.burst1m = { save: 0, img: 0, spine: 0, audio: 0, scene: 0 };
  }
  profile.lastSeen = new Date(nowMs).toISOString();
  return profile.days[curDay];
}

function sumRollingDays(profile, field, maxDays, nowMs) {
  const cutoff = _dayBucket(nowMs - (maxDays - 1) * 24 * 3600 * 1000);
  let total = 0;
  for (const [day, row] of Object.entries(profile.days || {})) {
    if (day >= cutoff && row && typeof row[field] === "number") {
      total += row[field];
    }
  }
  return total;
}

function calcStdDev(arr) {
  if (!Array.isArray(arr) || arr.length < 2) return Infinity;
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / arr.length;
  return Math.sqrt(variance);
}

export function evaluateRiskProfile(profile, nowMs = Date.now()) {
  const tags = new Set();
  let score = 0;

  if (profile.canaryHits > 0) {
    tags.add("honeypot_hit");
    score = 100;
  }

  // Counters across 24h (last 2 calendar days rolling approx) & 7d
  const save24h = sumRollingDays(profile, "save", 2, nowMs);
  const save7d = sumRollingDays(profile, "save", 7, nowMs);
  const img24h = sumRollingDays(profile, "img", 2, nowMs);
  const img7d = sumRollingDays(profile, "img", 7, nowMs);
  const spine24h = sumRollingDays(profile, "spine", 2, nowMs);
  const spine7d = sumRollingDays(profile, "spine", 7, nowMs);
  const audio24h = sumRollingDays(profile, "audio", 2, nowMs);
  const audio7d = sumRollingDays(profile, "audio", 7, nowMs);
  const scene24h = sumRollingDays(profile, "scene", 2, nowMs);
  const scene7d = sumRollingDays(profile, "scene", 7, nowMs);
  const lightbox24h = sumRollingDays(profile, "lightbox", 2, nowMs);

  const b1 = profile.burst1m || {};

  // 1. Explicit download bucket
  if (save24h >= THRESHOLDS.save.t3_24h || save7d >= THRESHOLDS.save.t3_7d) {
    score = Math.max(score, 90);
    tags.add("bulk_saver_extreme");
  } else if (save24h >= THRESHOLDS.save.t2_24h || save7d >= THRESHOLDS.save.t2_7d) {
    score += 65;
    tags.add("slow_bulk_saver_high");
  } else if (
    profile.save1h >= THRESHOLDS.save.t1_1h ||
    save24h >= THRESHOLDS.save.t1_24h ||
    save7d >= THRESHOLDS.save.t1_7d
  ) {
    score += 35;
    tags.add("slow_bulk_saver");
  }
  if ((b1.save || 0) > THRESHOLDS.save.burst1m) {
    score += 30;
    tags.add("save_burst");
  }

  // 2. View/load buckets
  const checkLoadBucket = (name, val24, val7, burstVal, th) => {
    if (val24 >= th.t3_24h || val7 >= th.t3_7d) {
      score = Math.max(score, 85);
      tags.add(`bulk_load_${name}_extreme`);
    } else if (val24 >= th.t2_24h || val7 >= th.t2_7d) {
      score += 60;
      tags.add(`bulk_load_${name}_high`);
    } else if (val24 >= th.t1_24h || val7 >= th.t1_7d) {
      score += 32;
      tags.add(`bulk_load_${name}`);
    }
    if (burstVal > th.burst1m) {
      score += 25;
      tags.add(`burst_${name}`);
    }
  };

  checkLoadBucket("img", img24h, img7d, b1.img || 0, THRESHOLDS.img);
  checkLoadBucket("spine", spine24h, spine7d, b1.spine || 0, THRESHOLDS.spine);
  checkLoadBucket("audio", audio24h, audio7d, b1.audio || 0, THRESHOLDS.audio);
  checkLoadBucket("scene", scene24h, scene7d, b1.scene || 0, THRESHOLDS.scene);

  // 3. Pattern signals
  const viewDenominator = lightbox24h >= 10 ? lightbox24h : img24h;
  if (save24h >= 20 && viewDenominator > 0 && save24h / viewDenominator > 0.65) {
    score += 25;
    tags.add("high_save_ratio");
  }
  if ((profile.maxSeqStreak || 0) >= 20) {
    score += 25;
    tags.add("sequential_enum");
  }
  if (Array.isArray(profile.saveIntervals) && profile.saveIntervals.length >= 15) {
    const sd = calcStdDev(profile.saveIntervals);
    if (sd < 800) {
      score += 20;
      tags.add("robotic_cadence");
    }
  }
  if ((profile.instantSaves || 0) >= 10) {
    score += 20;
    tags.add("instant_save");
  }
  if ((profile.sessionMints1h || 0) > 15) {
    score += 25;
    tags.add("session_reset_abuse");
  }
  if (profile.asn && DATACENTER_ASNS.has(Number(profile.asn))) {
    score += 25;
    tags.add("datacenter_asn");
  }

  score = Math.min(100, score);

  // Honor active sticky block / flagged retention
  let tier = "normal";
  if (score >= 85 || (profile.blockedUntil && profile.blockedUntil > nowMs)) {
    tier = "blocked";
    if (score >= 85 && (!profile.blockedUntil || profile.blockedUntil < nowMs)) {
      profile.blockedUntil = nowMs + TIER3_BLOCK_MS;
    }
    profile.flaggedUntil = Math.max(profile.flaggedUntil || 0, nowMs + TIER2_RETENTION_MS);
  } else if (score >= 60 || (profile.flaggedUntil && profile.flaggedUntil > nowMs && save24h >= 20)) {
    tier = "flagged_scraper";
    profile.flaggedUntil = Math.max(profile.flaggedUntil || 0, nowMs + TIER2_RETENTION_MS);
  } else if (score >= 30) {
    tier = "suspect";
  }

  profile.score = score;
  profile.tier = tier;
  profile.tags = [...tags];

  return {
    tier,
    score,
    tags: profile.tags,
    counters: {
      save1h: profile.save1h || 0,
      save24h,
      save7d,
      img24h,
      img7d,
      spine24h,
      spine7d,
      audio24h,
      audio7d,
      scene24h,
      scene7d,
    },
  };
}

function recordSequenceStep(profile, bucket, listIdx) {
  if (typeof listIdx !== "number" || !Number.isInteger(listIdx) || listIdx < 0) return;
  if (!profile.lastIdxByBucket || typeof profile.lastIdxByBucket !== "object") {
    profile.lastIdxByBucket = {};
  }
  const prev = profile.lastIdxByBucket[bucket];
  if (prev && Math.abs(listIdx - prev.idx) === 1) {
    prev.idx = listIdx;
    prev.streak = (prev.streak || 1) + 1;
    if (prev.streak > (profile.maxSeqStreak || 0)) {
      profile.maxSeqStreak = prev.streak;
    }
  } else {
    profile.lastIdxByBucket[bucket] = { idx: listIdx, streak: 1 };
  }
}

async function loadIpProfile(env, ipHash, subnetHash, asn, country, nowMs) {
  const cached = _profileCache.get(ipHash);
  if (cached && nowMs - cached.loadedAt < PROFILE_CACHE_TTL_MS) {
    return cached;
  }

  let profile = null;
  const bucket = String(env?.S3_PRIVATE_BUCKET || "").trim();
  if (bucket && String(env?.S3_ENDPOINT_URL || "").trim()) {
    try {
      const res = await s3Request(env, "GET", bucket, `abuse/ip/${ipHash}.json`);
      if (res.ok) {
        profile = await res.json();
      }
    } catch (_) {
      profile = null;
    }
  }

  if (!profile || typeof profile !== "object") {
    profile = createEmptyProfile(ipHash, subnetHash, asn, country, nowMs);
  } else {
    profile.asn = Number(asn || profile.asn || 0);
    profile.country = String(country || profile.country || "");
  }

  if (_profileCache.size >= MAX_ISOLATE_CACHE_ENTRIES) {
    const oldestKey = _profileCache.keys().next().value;
    if (oldestKey) _profileCache.delete(oldestKey);
  }
  const entry = { profile, loadedAt: nowMs, dirty: false, lastFlushAt: 0 };
  _profileCache.set(ipHash, entry);
  return entry;
}

async function persistProfileAndFlag(env, entry, evalResult, forceFlush = false, nowMs = Date.now()) {
  const bucket = String(env?.S3_PRIVATE_BUCKET || "").trim();
  if (!bucket || !String(env?.S3_ENDPOINT_URL || "").trim()) return;

  const p = entry.profile;
  const isFlagged = evalResult.tier !== "normal";
  const shouldFlush =
    forceFlush ||
    (isFlagged && nowMs - entry.lastFlushAt >= 30000) ||
    p.totalSavesSinceFlush >= 10 ||
    p.totalViewsSinceFlush >= 200;

  if (!shouldFlush) return;

  p.totalSavesSinceFlush = 0;
  p.totalViewsSinceFlush = 0;
  entry.lastFlushAt = nowMs;
  entry.dirty = false;

  try {
    await s3Request(env, "PUT", bucket, `abuse/ip/${p.ipHash}.json`, JSON.stringify(p));
    if (isFlagged) {
      const flagRecord = {
        ipHash: p.ipHash,
        subnetHash: p.subnetHash,
        asn: p.asn,
        country: p.country,
        tier: evalResult.tier,
        score: evalResult.score,
        tags: evalResult.tags,
        counters: evalResult.counters,
        firstSeen: p.firstSeen,
        lastSeen: p.lastSeen,
        blockedUntil: p.blockedUntil ? new Date(p.blockedUntil).toISOString() : "",
        flaggedUntil: p.flaggedUntil ? new Date(p.flaggedUntil).toISOString() : "",
      };
      await s3Request(env, "PUT", bucket, `abuse/flagged/${p.ipHash}.json`, JSON.stringify(flagRecord));
      await updateSuspectsSummary(env, bucket, flagRecord);
    }
  } catch (_) {
    // Non-fatal: never break user experience on transient R2 telemetry failure
  }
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

async function getClientIdentity(request, env) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
    "0.0.0.0";
  const ipPrefix = extractIpPrefix(ip);
  const ua = request.headers.get("User-Agent") || "";
  const salt = await deriveSecret(env, "ip-hash-v1");
  const ipHash = (await hmacHex(salt, ip)).slice(0, 32);
  const subnetHash = (await hmacHex(salt, ipPrefix)).slice(0, 24);
  const uaHash = (await sha256Hex(ua)).slice(0, 16);
  const asn = Number(request.cf?.asn || 0);
  const country = String(request.cf?.country || "");
  return { ip, ipPrefix, ipHash, subnetHash, uaHash, asn, country };
}

function checkStateRateLimit(ipHash, nowMs) {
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

// ==================== MAIN WORKER HANDLER ====================

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const nowMs = Date.now();

    try {
      // 0. Decoy endpoints
      if (HONEYPOT_PATHS.has(path)) {
        const id = await getClientIdentity(request, env);
        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        pruneAndRollWindows(entry.profile, nowMs);
        entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
        const ev = evaluateRiskProfile(entry.profile, nowMs);
        await persistProfileAndFlag(env, entry, ev, true, nowMs);
        return jsonResp(request, env, { error: "Forbidden" }, 403);
      }

      if (path === "/api/health" && request.method === "GET") {
        return jsonResp(request, env, { ok: true, service: "ggxview-import-gatekeeper" });
      }

      // 0B. Private gzipped ui_index.json stream (requires valid X-GGX-Session; 0 JSON.parse in Worker)
      if (path === "/api/index" && request.method === "GET") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }
        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }
        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const ev = evaluateRiskProfile(entry.profile, nowMs);
        if (!isAdmin && ev.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) {
          return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        }
        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
        const gzRes = await s3Request(env, "GET", privBucket, `releases/${latest.version}/ui_index.json.gz`);
        if (!gzRes.ok) {
          return jsonResp(request, env, { error: `Failed to load index (${gzRes.status})` }, 502);
        }
        return new Response(gzRes.body, {
          status: 200,
          encodeBody: "manual",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Encoding": "gzip",
            "Cache-Control": "private, max-age=120",
            "X-GGX-Release": String(latest.version),
            "X-GGX-Published-At": String(latest.publishedAt || ""),
            ...corsHeaders(request, env),
          },
        });
      }

      // 0C. Batched Sharded Key Resolution (POST /api/media/resolve) -> maps logical keys to R2 blob names
      if (path === "/api/media/resolve" && request.method === "POST") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }
        let body = {};
        try {
          body = await request.json();
        } catch (_) {
          return jsonResp(request, env, { error: "Invalid JSON body." }, 400);
        }

        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }

        const bucketType = String(body?.bucket || "").toLowerCase();
        if (!["img", "audio", "direct"].includes(bucketType)) {
          return jsonResp(request, env, { error: "Invalid bucket type." }, 400);
        }
        const rawKeys = Array.isArray(body?.keys) ? body.keys : [];
        const uniqueKeys = [...new Set(rawKeys.map((k) => String(k || "").trim()).filter(Boolean))].slice(0, 80);
        if (uniqueKeys.length === 0) {
          return jsonResp(request, env, { ok: true, map: {} });
        }

        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const dayRow = pruneAndRollWindows(entry.profile, nowMs);
        const prevEval = evaluateRiskProfile(entry.profile, nowMs);

        if (!isAdmin && prevEval.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        for (const k of uniqueKeys) {
          if (!isAdmin && CANARY_KEY_RE.test(k)) {
            entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
            const evCanary = evaluateRiskProfile(entry.profile, nowMs);
            await persistProfileAndFlag(env, entry, evCanary, true, nowMs);
            return jsonResp(request, env, { ok: false, action: "blocked", tier: "blocked" }, 403);
          }
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) {
          return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        }

        if (!isAdmin && prevEval.tier === "flagged_scraper") {
          await new Promise((r) => setTimeout(r, 1200));
        }

        const outMap = {};
        if (bucketType === "direct") {
          const directMap = (await getPrivateShard(env, latest.version, "direct.json", nowMs)) || {};
          for (const k of uniqueKeys) {
            const norm = k.replace(/\\/g, "/").replace(/^\/+/, "");
            if (directMap[norm]) outMap[norm] = directMap[norm];
          }
        } else {
          // Group by shardId to minimize R2 subrequests (cap cold shard fetches safely under 50 subreq limit)
          const byShard = new Map();
          for (const k of uniqueKeys) {
            const sid = shardIdForKey(bucketType, k);
            if (!byShard.has(sid)) byShard.set(sid, []);
            byShard.get(sid).push(k);
          }
          const shardIds = [...byShard.keys()].slice(0, 32);
          const loaded = await Promise.all(
            shardIds.map(async (sid) => {
              const hex = sid.toString(16).padStart(2, "0");
              const sm = await getPrivateShard(env, latest.version, `${bucketType}/${hex}.json`, nowMs);
              return [sid, sm || {}];
            })
          );
          for (const [sid, sm] of loaded) {
            for (const k of byShard.get(sid) || []) {
              if (bucketType === "img") {
                if (sm[k]) outMap[k] = sm[k];
              } else {
                const hit = resolveAudioEntryInMap(sm, k);
                if (hit) outMap[k] = hit.entry;
              }
            }
          }
        }

        // Update LOAD counters accurately (count only resolved keys)
        const resolvedCount = Object.keys(outMap).length;
        if (resolvedCount > 0) {
          const metricBucket = bucketType === "audio" ? "audio" : "img";
          dayRow[metricBucket] = (dayRow[metricBucket] || 0) + resolvedCount;
          entry.profile.burst1m[metricBucket] = (entry.profile.burst1m[metricBucket] || 0) + resolvedCount;
          entry.profile.totalViewsSinceFlush = (entry.profile.totalViewsSinceFlush || 0) + resolvedCount;
        }
        const nextEval = evaluateRiskProfile(entry.profile, nowMs);
        await persistProfileAndFlag(env, entry, nextEval, nextEval.tier !== prevEval.tier, nowMs);

        return jsonResp(request, env, {
          ok: true,
          map: outMap,
          tier: isAdmin ? "admin" : nextEval.tier,
          score: nextEval.score,
        });
      }

      // 0D. Spine manifest lookup (GET /api/media/spine?key=...)
      if (path === "/api/media/spine" && request.method === "GET") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }
        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }
        const key = String(url.searchParams.get("key") || "").trim();
        if (!key) return jsonResp(request, env, { error: "Missing key" }, 400);

        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const dayRow = pruneAndRollWindows(entry.profile, nowMs);
        const prevEval = evaluateRiskProfile(entry.profile, nowMs);
        if (!isAdmin && CANARY_KEY_RE.test(key)) {
          entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
          await persistProfileAndFlag(env, entry, evaluateRiskProfile(entry.profile, nowMs), true, nowMs);
          return jsonResp(request, env, { ok: false, action: "blocked" }, 403);
        }
        if (!isAdmin && prevEval.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          return jsonResp(request, env, { ok: false, action: "blocked", retryAfterSec: retryAfter }, 429, {
            "Retry-After": String(retryAfter),
          });
        }
        if (!isAdmin && prevEval.tier === "flagged_scraper") {
          await new Promise((r) => setTimeout(r, 1200));
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        const hex = shardIdForKey("spine", key).toString(16).padStart(2, "0");
        const sm = (await getPrivateShard(env, latest.version, `spine/${hex}.json`, nowMs)) || {};
        const sp = sm[key];
        if (!sp) return jsonResp(request, env, { detail: `Spine not found: ${key}` }, 404);

        dayRow.spine = (dayRow.spine || 0) + 1;
        entry.profile.burst1m.spine = (entry.profile.burst1m.spine || 0) + 1;
        entry.profile.totalViewsSinceFlush = (entry.profile.totalViewsSinceFlush || 0) + 1;
        const nextEval = evaluateRiskProfile(entry.profile, nowMs);
        await persistProfileAndFlag(env, entry, nextEval, nextEval.tier !== prevEval.tier, nowMs);

        return jsonResp(request, env, { ok: true, key, entry: sp });
      }

      // 0E. Audio info lookup (GET /api/media/audio-info?key=...)
      if (path === "/api/media/audio-info" && request.method === "GET") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }
        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }
        const key = String(url.searchParams.get("key") || "").trim();
        if (!key) return jsonResp(request, env, { error: "Missing key" }, 400);

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        const hex = shardIdForKey("audio", key).toString(16).padStart(2, "0");
        const sm = (await getPrivateShard(env, latest.version, `audio/${hex}.json`, nowMs)) || {};
        const hit = resolveAudioEntryInMap(sm, key);
        if (!hit) return jsonResp(request, env, { detail: `Audio not found: ${key}` }, 404);
        return jsonResp(request, env, { key: hit.key, blob: hit.blob, durationSec: hit.durationSec });
      }

      // 0F. Private Scene / Talk Blob Resolution (GET /api/media/scene/:id & /api/media/talk/:id)
      const mediaSceneMatch = path.match(/^\/api\/media\/(scene|talk)\/([^/]+)$/);
      if (mediaSceneMatch && request.method === "GET") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }
        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }
        const kind = mediaSceneMatch[1];
        const itemId = decodeURIComponent(mediaSceneMatch[2]);

        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const dayRow = pruneAndRollWindows(entry.profile, nowMs);
        const prevEval = evaluateRiskProfile(entry.profile, nowMs);
        if (!isAdmin && CANARY_KEY_RE.test(itemId)) {
          entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
          await persistProfileAndFlag(env, entry, evaluateRiskProfile(entry.profile, nowMs), true, nowMs);
          return jsonResp(request, env, { ok: false, action: "blocked" }, 403);
        }
        if (!isAdmin && prevEval.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          return jsonResp(request, env, { ok: false, action: "blocked", retryAfterSec: retryAfter }, 429, {
            "Retry-After": String(retryAfter),
          });
        }
        if (!isAdmin && prevEval.tier === "flagged_scraper") {
          await new Promise((r) => setTimeout(r, 1200));
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        const idxFile = kind === "scene" ? "scenes.json" : "talks.json";
        const idxMap = (await getPrivateShard(env, latest.version, idxFile, nowMs)) || {};
        const blob = idxMap[itemId];
        if (!blob) return jsonResp(request, env, { detail: `${kind} not found: ${itemId}` }, 404);

        dayRow.scene = (dayRow.scene || 0) + 1;
        entry.profile.burst1m.scene = (entry.profile.burst1m.scene || 0) + 1;
        entry.profile.totalViewsSinceFlush = (entry.profile.totalViewsSinceFlush || 0) + 1;
        const nextEval = evaluateRiskProfile(entry.profile, nowMs);
        await persistProfileAndFlag(env, entry, nextEval, nextEval.tier !== prevEval.tier, nowMs);

        return jsonResp(request, env, { ok: true, id: itemId, blob });
      }

      // 0G. Synchronous Fallback Passthrough Stream (/m/i, /m/a, /m/d) -> 0 redirects, 0 Origin:null CORS issues!
      const fallbackMediaMatch = path.match(/^\/m\/([iad])$/);
      if (fallbackMediaMatch && request.method === "GET") {
        const isAdmin = isAdminRequest(request, env);
        const id = await getClientIdentity(request, env);
        const sessToken = String(url.searchParams.get("t") || request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { error: "Session required" }, 401);
        }
        const key = String(url.searchParams.get("k") || "").trim();
        if (!key) return jsonResp(request, env, { error: "Missing key" }, 400);

        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const dayRow = pruneAndRollWindows(entry.profile, nowMs);
        const prevEval = evaluateRiskProfile(entry.profile, nowMs);
        if (!isAdmin && CANARY_KEY_RE.test(key)) {
          entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
          await persistProfileAndFlag(env, entry, evaluateRiskProfile(entry.profile, nowMs), true, nowMs);
          return jsonResp(request, env, { error: "Forbidden" }, 403);
        }
        if (!isAdmin && prevEval.tier === "blocked") {
          return jsonResp(request, env, { error: "Rate limit exceeded" }, 429);
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) return jsonResp(request, env, { error: "Release unavailable" }, 503);

        const kindChar = fallbackMediaMatch[1];
        let blobName = "";
        if (kindChar === "i") {
          const hex = shardIdForKey("img", key).toString(16).padStart(2, "0");
          const sm = (await getPrivateShard(env, latest.version, `img/${hex}.json`, nowMs)) || {};
          blobName = String(sm[key] || "");
        } else if (kindChar === "a") {
          const hex = shardIdForKey("audio", key).toString(16).padStart(2, "0");
          const sm = (await getPrivateShard(env, latest.version, `audio/${hex}.json`, nowMs)) || {};
          const hit = resolveAudioEntryInMap(sm, key);
          blobName = hit ? hit.blob : "";
        } else {
          const dm = (await getPrivateShard(env, latest.version, "direct.json", nowMs)) || {};
          const norm = key.replace(/\\/g, "/").replace(/^\/+/, "");
          blobName = String(dm[norm] || "");
        }
        if (!blobName) return jsonResp(request, env, { error: "Asset not found" }, 404);

        const metricBucket = kindChar === "a" ? "audio" : "img";
        dayRow[metricBucket] = (dayRow[metricBucket] || 0) + 1;
        entry.profile.burst1m[metricBucket] = (entry.profile.burst1m[metricBucket] || 0) + 1;
        entry.profile.totalViewsSinceFlush = (entry.profile.totalViewsSinceFlush || 0) + 1;
        const nextEval = evaluateRiskProfile(entry.profile, nowMs);
        await persistProfileAndFlag(env, entry, nextEval, nextEval.tier !== prevEval.tier, nowMs);

        const pubBucket = String(env.S3_PUBLIC_BUCKET || "ggx-public").trim();
        const rangeHdr = request.headers.get("Range") || "";
        const blobRes = await s3Request(env, "GET", pubBucket, `blobs/${blobName}`, null, "application/octet-stream", rangeHdr);
        if (!blobRes.ok && blobRes.status !== 206) {
          return jsonResp(request, env, { error: "Blob unavailable" }, blobRes.status === 404 ? 404 : 502);
        }
        const outHeaders = {
          "Content-Type": blobRes.headers.get("content-type") || contentTypeForBlob(blobName),
          "Cache-Control": "private, max-age=3600",
          "Accept-Ranges": "bytes",
          ...corsHeaders(request, env),
        };
        const cl = blobRes.headers.get("content-length");
        const cr = blobRes.headers.get("content-range");
        if (cl) outHeaders["Content-Length"] = cl;
        if (cr) outHeaders["Content-Range"] = cr;
        return new Response(blobRes.body, { status: blobRes.status, headers: outHeaders });
      }

      // 1. Session bootstrap (non-blocking for normal visitors; Turnstile step-up on abuse)
      if (path === "/api/session" && request.method === "POST") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }

        let body = {};
        try {
          body = await request.json();
        } catch (_) {
          body = {};
        }

        const id = await getClientIdentity(request, env);
        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        pruneAndRollWindows(entry.profile, nowMs);
        entry.profile.sessionMints1h = (entry.profile.sessionMints1h || 0) + 1;
        const ev = evaluateRiskProfile(entry.profile, nowMs);

        if (!isAdmin && ev.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          await persistProfileAndFlag(env, entry, ev, true, nowMs);
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: ev.tier, retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        if (!isAdmin && entry.profile.sessionMints1h > 15) {
          const okTs = await verifyTurnstile(env, body?.turnstileToken, id.ip);
          if (!okTs) {
            await persistProfileAndFlag(env, entry, ev, true, nowMs);
            return jsonResp(
              request,
              env,
              { ok: false, action: "turnstile_required", tier: ev.tier },
              403
            );
          }
        }

        const nowSec = Math.floor(nowMs / 1000);
        const token = await mintSessionToken(env, {
          sid: crypto.randomUUID().replace(/-/g, "").slice(0, 16),
          ipp: id.ipPrefix,
          uah: id.uaHash,
          iat: nowSec,
          exp: nowSec + SESSION_TTL_SEC,
        });

        if (entry.profile.sessionMints1h > 15 || ev.tier !== "normal") {
          await persistProfileAndFlag(env, entry, ev, false, nowMs);
        }

        return jsonResp(request, env, {
          ok: true,
          token,
          expiresIn: SESSION_TTL_SEC,
          tier: isAdmin ? "admin" : ev.tier,
        });
      }

      // 2. Download gate
      if (path === "/api/media/download" && request.method === "POST") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }

        let body = {};
        try {
          body = await request.json();
        } catch (_) {
          return jsonResp(request, env, { error: "Invalid JSON body." }, 400);
        }

        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }

        const key = String(body?.key || "").trim();
        const dwellMs = Number(body?.dwellMs || 0);
        const listIdx = typeof body?.listIdx === "number" ? body.listIdx : -1;

        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const dayRow = pruneAndRollWindows(entry.profile, nowMs);

        if (!isAdmin && CANARY_KEY_RE.test(key)) {
          entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
          const evCanary = evaluateRiskProfile(entry.profile, nowMs);
          await persistProfileAndFlag(env, entry, evCanary, true, nowMs);
          return jsonResp(request, env, { ok: false, action: "blocked", tier: "blocked" }, 403);
        }

        // Check existing block BEFORE incrementing counters
        const prevEval = evaluateRiskProfile(entry.profile, nowMs);
        if (!isAdmin && prevEval.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        // Check Tier 2 cooldown before accepting save
        if (!isAdmin && prevEval.tier === "flagged_scraper" && entry.profile.lastSaveTs > 0) {
          const elapsed = nowMs - entry.profile.lastSaveTs;
          if (elapsed < TIER2_COOLDOWN_MS) {
            const retryAfter = Math.max(1, Math.ceil((TIER2_COOLDOWN_MS - elapsed) / 1000));
            return jsonResp(
              request,
              env,
              {
                ok: false,
                action: "cooldown",
                tier: "flagged_scraper",
                retryAfterSec: retryAfter,
              },
              429,
              { "Retry-After": String(retryAfter) }
            );
          }
        }

        // Evaluate prospective save against Turnstile requirements BEFORE finalizing save
        const save24hNow = sumRollingDays(entry.profile, "save", 2, nowMs);
        const needsTurnstileTier2 = !isAdmin && prevEval.tier === "flagged_scraper";
        const needsTurnstileTier1 =
          !isAdmin &&
          prevEval.tier === "suspect" &&
          save24hNow - (entry.profile.lastVerifiedSaveCount || 0) >= 10;

        if (needsTurnstileTier2 || needsTurnstileTier1) {
          const okTs = await verifyTurnstile(env, body?.turnstileToken, id.ip);
          if (!okTs) {
            return jsonResp(
              request,
              env,
              { ok: false, action: "turnstile_required", tier: prevEval.tier, score: prevEval.score },
              403
            );
          }
          entry.profile.lastVerifiedSaveCount = save24hNow + 1;
        }

        // Record the explicit SAVE event & behavioral signals
        if (entry.profile.lastSaveTs > 0) {
          const delta = nowMs - entry.profile.lastSaveTs;
          if (delta >= 0 && delta < 300000) {
            if (!Array.isArray(entry.profile.saveIntervals)) entry.profile.saveIntervals = [];
            entry.profile.saveIntervals.push(delta);
            if (entry.profile.saveIntervals.length > 16) entry.profile.saveIntervals.shift();
          }
        }
        entry.profile.lastSaveTs = nowMs;
        if (Number.isFinite(dwellMs) && dwellMs > 0 && dwellMs < 500) {
          entry.profile.instantSaves = (entry.profile.instantSaves || 0) + 1;
        }
        recordSequenceStep(entry.profile, "save", listIdx);

        dayRow.save = (dayRow.save || 0) + 1;
        entry.profile.save1h = (entry.profile.save1h || 0) + 1;
        entry.profile.burst1m.save = (entry.profile.burst1m.save || 0) + 1;
        entry.profile.totalSavesSinceFlush = (entry.profile.totalSavesSinceFlush || 0) + 1;

        const nextEval = evaluateRiskProfile(entry.profile, nowMs);
        const tierEscalated = nextEval.tier !== prevEval.tier;
        await persistProfileAndFlag(env, entry, nextEval, tierEscalated, nowMs);

        if (!isAdmin && nextEval.tier === "blocked") {
          const retryAfter = Math.max(60, Math.ceil((entry.profile.blockedUntil - nowMs) / 1000));
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        return jsonResp(request, env, {
          ok: true,
          tier: isAdmin ? "admin" : nextEval.tier,
          score: nextEval.score,
          save24h: nextEval.counters.save24h,
        });
      }

      // 3. Batched LOAD / VIEW telemetry (separates passive browsing from explicit SAVE)
      if (path === "/api/media/audit" && request.method === "POST") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }

        let body = {};
        try {
          body = await request.json();
        } catch (_) {
          return jsonResp(request, env, { error: "Invalid JSON body." }, 400);
        }

        const id = await getClientIdentity(request, env);
        const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
        const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
        if (!isAdmin && !sess) {
          return jsonResp(request, env, { ok: false, action: "session_required" }, 401);
        }

        const events = Array.isArray(body?.events) ? body.events.slice(0, 80) : [];
        if (events.length === 0) {
          return jsonResp(request, env, { ok: true, tier: "normal" });
        }

        const entry = await loadIpProfile(env, id.ipHash, id.subnetHash, id.asn, id.country, nowMs);
        const dayRow = pruneAndRollWindows(entry.profile, nowMs);
        const prevTier = entry.profile.tier;

        const validBuckets = new Set(["img", "spine", "audio", "scene", "lightbox"]);
        for (const evItem of events) {
          if (!evItem || typeof evItem !== "object") continue;
          const b = String(evItem.bucket || "").toLowerCase();
          const k = String(evItem.key || "");
          if (!isAdmin && CANARY_KEY_RE.test(k)) {
            entry.profile.canaryHits = (entry.profile.canaryHits || 0) + 1;
            continue;
          }
          if (!validBuckets.has(b)) continue;
          dayRow[b] = (dayRow[b] || 0) + 1;
          if (b !== "lightbox") {
            entry.profile.burst1m[b] = (entry.profile.burst1m[b] || 0) + 1;
            entry.profile.totalViewsSinceFlush = (entry.profile.totalViewsSinceFlush || 0) + 1;
          }
          if (typeof evItem.listIdx === "number") {
            recordSequenceStep(entry.profile, b, evItem.listIdx);
          }
        }

        const nextEval = evaluateRiskProfile(entry.profile, nowMs);
        const tierEscalated = nextEval.tier !== prevTier;
        await persistProfileAndFlag(env, entry, nextEval, tierEscalated || entry.profile.canaryHits > 0, nowMs);

        return jsonResp(request, env, {
          ok: true,
          tier: isAdmin ? "admin" : nextEval.tier,
          score: nextEval.score,
        });
      }

      // 4. Admin audit list
      if (path === "/api/admin/suspects" && request.method === "GET") {
        if (!isAdminRequest(request, env)) {
          return jsonResp(request, env, { error: "Unauthorized" }, 401);
        }
        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
        const detailHash = String(url.searchParams.get("ipHash") || "").replace(/[^a-fA-F0-9]/g, "");
        if (detailHash) {
          const res = await s3Request(env, "GET", privBucket, `abuse/flagged/${detailHash}.json`);
          if (res.status === 404) return jsonResp(request, env, { error: "Not found" }, 404);
          if (!res.ok) return jsonResp(request, env, { error: `S3 error (${res.status})` }, 502);
          return new Response(res.body, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              ...corsHeaders(request, env),
            },
          });
        }

        const res = await s3Request(env, "GET", privBucket, "abuse/suspects_summary.json");
        if (res.status === 404) {
          return jsonResp(request, env, { updatedAt: "", count: 0, suspects: [] });
        }
        if (!res.ok) {
          return jsonResp(request, env, { error: `Failed to read suspects (${res.status})` }, 502);
        }
        const summary = await res.json();
        const tierFilter = String(url.searchParams.get("tier") || "").trim();
        let list = Object.values(summary?.items || {});
        if (tierFilter) {
          list = list.filter((x) => x && x.tier === tierFilter);
        }
        list.sort((a, b) => String(b?.lastSeen || "").localeCompare(String(a?.lastSeen || "")));
        return jsonResp(request, env, {
          updatedAt: summary?.updatedAt || "",
          count: list.length,
          suspects: list,
        });
      }

      // 5. Community Import State (streamed + Origin/rate-limit guard)
      if (path === "/api/import/state" && request.method === "GET") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        const allowed = String(env?.ALLOWED_ORIGIN || "").trim();
        if (!isAdmin && allowed && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }
        if (!isAdmin) {
          const id = await getClientIdentity(request, env);
          if (!checkStateRateLimit(id.ipHash, nowMs)) {
            return jsonResp(request, env, { error: "Too many state requests." }, 429, { "Retry-After": "60" });
          }
        }

        const res = await s3Request(env, "GET", String(env.S3_PRIVATE_BUCKET || "").trim(), "state/diff_state.json");
        if (res.status === 404) {
          return jsonResp(request, env, {
            masterVersion: "",
            lastRelease: "",
            catalogKeyCount: 0,
            knownHashes: {},
          });
        }
        if (!res.ok) {
          return jsonResp(request, env, { error: `Failed to read state (${res.status})` }, 502);
        }
        return new Response(res.body, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...corsHeaders(request, env),
          },
        });
      }

      // 6. Community Import Prepare (hardened path allowlist, integer size, dedup, signed commitToken)
      if (path === "/api/import/prepare" && request.method === "POST") {
        const body = await request.json();
        const isAdmin = isAdminRequest(request, env);
        if (!isAdmin) {
          const ip = request.headers.get("CF-Connecting-IP") || "";
          const ok = await verifyTurnstile(env, body?.turnstileToken, ip);
          if (!ok) {
            return jsonResp(request, env, { error: "Turnstile verification failed." }, 403);
          }
        }

        const files = Array.isArray(body?.files) ? body.files : [];
        if (files.length === 0) {
          return jsonResp(request, env, { error: "No delta files provided." }, 400);
        }

        const maxFiles = isAdmin ? 5000 : Number(env.MAX_DELTA_FILES || 300);
        const maxBytes = isAdmin ? 2 * 1024 * 1024 * 1024 : Number(env.MAX_DELTA_BYTES || 524288000);
        const maxSingleFile = isAdmin ? 256 * 1024 * 1024 : 80 * 1024 * 1024;

        if (files.length > maxFiles) {
          return jsonResp(request, env, { error: `Delta exceeds max file cap (${files.length} > ${maxFiles}).` }, 400);
        }

        let totalBytes = 0;
        const jobId = crypto.randomUUID().replace(/-/g, "");
        const uploads = [];
        const seenPaths = new Set();
        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();

        for (const f of files) {
          const relPath = String(f?.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
          const size = Number(f?.size || 0);
          if (!isAllowedRelPath(relPath)) {
            return jsonResp(request, env, { error: `Disallowed path: ${relPath}` }, 400);
          }
          if (seenPaths.has(relPath)) {
            return jsonResp(request, env, { error: `Duplicate path in delta: ${relPath}` }, 400);
          }
          seenPaths.add(relPath);
          if (!Number.isInteger(size) || size <= 0 || size > maxSingleFile) {
            return jsonResp(request, env, { error: `Invalid file size for ${relPath} (${size} bytes)` }, 400);
          }
          totalBytes += size;
          if (totalBytes > maxBytes) {
            return jsonResp(request, env, { error: `Delta exceeds max total size (${maxBytes} bytes).` }, 400);
          }
          const putUrl = await presignS3Put(env, privBucket, `staging/${jobId}/${relPath}`, size, 3600);
          uploads.push({
            relPath,
            size,
            lastModified: Number(f?.lastModified || 0),
            putUrl,
          });
        }

        const commitToken = await signCommitToken(env, jobId, uploads, isAdmin);

        // Write initial job record (check .ok!)
        const putJob = await s3Request(
          env,
          "PUT",
          privBucket,
          `jobs/${jobId}.json`,
          JSON.stringify({
            jobId,
            status: "uploading",
            phase: "Uploading files",
            fileCount: uploads.length,
            totalBytes,
            isAdmin,
            updatedAt: new Date().toISOString(),
          })
        );
        if (!putJob.ok) {
          return jsonResp(request, env, { error: `Failed to initialize job record (${putJob.status})` }, 502);
        }

        return jsonResp(request, env, { jobId, uploads, totalBytes, commitToken });
      }

      // 7. Community Import Commit (requires valid commitToken + job status === "uploading" + re-validated files)
      if (path === "/api/import/commit" && request.method === "POST") {
        const body = await request.json();
        const jobId = String(body?.jobId || "").replace(/[^a-fA-F0-9]/g, "");
        const files = Array.isArray(body?.files) ? body.files : [];
        if (!jobId || jobId.length < 16 || files.length === 0) {
          return jsonResp(request, env, { error: "Missing jobId or files." }, 400);
        }

        const isAdmin = isAdminRequest(request, env);
        const commitToken = String(body?.commitToken || "").trim();

        // Re-validate files strictly on commit too
        const maxFiles = isAdmin ? 5000 : Number(env.MAX_DELTA_FILES || 300);
        const maxBytes = isAdmin ? 2 * 1024 * 1024 * 1024 : Number(env.MAX_DELTA_BYTES || 524288000);
        const maxSingleFile = isAdmin ? 256 * 1024 * 1024 : 80 * 1024 * 1024;
        if (files.length > maxFiles) {
          return jsonResp(request, env, { error: `Delta exceeds max file cap (${files.length} > ${maxFiles}).` }, 400);
        }

        const normalizedFiles = [];
        const seenPaths = new Set();
        let totalBytes = 0;
        for (const f of files) {
          const relPath = String(f?.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
          const size = Number(f?.size || 0);
          if (!isAllowedRelPath(relPath)) {
            return jsonResp(request, env, { error: `Disallowed path: ${relPath}` }, 400);
          }
          if (seenPaths.has(relPath)) {
            return jsonResp(request, env, { error: `Duplicate path: ${relPath}` }, 400);
          }
          seenPaths.add(relPath);
          if (!Number.isInteger(size) || size <= 0 || size > maxSingleFile) {
            return jsonResp(request, env, { error: `Invalid file size for ${relPath}` }, 400);
          }
          totalBytes += size;
          if (totalBytes > maxBytes) {
            return jsonResp(request, env, { error: `Delta exceeds max total size.` }, 400);
          }
          normalizedFiles.push({
            relPath,
            size,
            lastModified: Number(f?.lastModified || 0),
            md5: String(f?.md5 || ""),
          });
        }

        if (!isAdmin) {
          const validTok = await verifyCommitToken(env, commitToken, jobId, normalizedFiles, false);
          if (!validTok) {
            return jsonResp(request, env, { error: "Invalid or missing commit token." }, 403);
          }
        }

        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();

        // Verify the job exists and is still awaiting commit (prevents replay / hijack)
        const jobRes = await s3Request(env, "GET", privBucket, `jobs/${jobId}.json`);
        if (jobRes.status === 404) {
          return jsonResp(request, env, { error: "Prepared job not found." }, 404);
        }
        if (!jobRes.ok) {
          return jsonResp(request, env, { error: `Failed to verify job state (${jobRes.status})` }, 502);
        }
        const jobRecord = await jobRes.json();
        if (!jobRecord || jobRecord.status !== "uploading") {
          return jsonResp(request, env, { error: `Job cannot be committed in state '${jobRecord?.status || "unknown"}'.` }, 409);
        }

        const manifest = {
          jobId,
          isAdmin: Boolean(isAdmin || jobRecord.isAdmin),
          committedAt: new Date().toISOString(),
          files: normalizedFiles,
        };

        const putMan = await s3Request(
          env,
          "PUT",
          privBucket,
          `staging/${jobId}/manifest.json`,
          JSON.stringify(manifest)
        );
        if (!putMan.ok) {
          return jsonResp(request, env, { error: `Failed to write staging manifest (${putMan.status})` }, 502);
        }

        // Dispatch GitHub Actions workflow_dispatch
        const ghUrl = `https://api.github.com/repos/${String(env.GITHUB_REPO || "").trim()}/actions/workflows/delta-import.yml/dispatches`;
        const ghRes = await fetch(ghUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${String(env.GITHUB_DISPATCH_TOKEN || "").trim()}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "GGXView-Worker",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({
            ref: String(env.GITHUB_BRANCH || "").trim() || "main",
            inputs: { job_id: jobId, dry_run: "false" },
          }),
        });
        if (!ghRes.ok) {
          const detail = await ghRes.text();
          return jsonResp(request, env, { error: `GitHub dispatch failed (${ghRes.status}): ${detail}` }, 502);
        }

        const putQueued = await s3Request(
          env,
          "PUT",
          privBucket,
          `jobs/${jobId}.json`,
          JSON.stringify({
            jobId,
            status: "queued",
            phase: "Queued for processing",
            fileCount: normalizedFiles.length,
            totalBytes,
            isAdmin: manifest.isAdmin,
            updatedAt: new Date().toISOString(),
          })
        );
        if (!putQueued.ok) {
          return jsonResp(request, env, { error: `Workflow queued, but failed to update job status (${putQueued.status})` }, 502);
        }

        return jsonResp(request, env, { ok: true, jobId, status: "queued" });
      }

      const statusMatch = path.match(/^\/api\/import\/status\/([a-fA-F0-9]{16,64})$/);
      if (statusMatch && request.method === "GET") {
        const jobId = statusMatch[1];
        const res = await s3Request(env, "GET", String(env.S3_PRIVATE_BUCKET || "").trim(), `jobs/${jobId}.json`);
        if (res.status === 404) {
          return jsonResp(request, env, { error: "Job not found" }, 404);
        }
        return new Response(res.body, {
          status: res.ok ? 200 : 502,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...corsHeaders(request, env),
          },
        });
      }

      return jsonResp(request, env, { error: "Not found" }, 404);
    } catch (err) {
      return jsonResp(request, env, { error: String(err?.message || err) }, 500);
    }
  },
};
