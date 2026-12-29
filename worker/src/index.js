/**
 * GGXView API Worker (Cloudflare Worker)
 * Zero external runtime dependencies (Web Crypto SigV4 & HMAC).
 */

const ALLOWED_UNITY_RE = /^unity_data\/[A-Za-z0-9._ ()+-]{1,200}\/[0-9a-fA-F]{32}\/__data$/;
const ALLOWED_CATALOG_RE = /^local_data\/com\.unity\.addressables\/[A-Za-z0-9._/-]{1,200}\.bin$/i;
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

const SESSION_TTL_SEC = 1800; // 30 minutes
const TIER3_BLOCK_MS = 24 * 3600 * 1000; // 24h block (honeypot/canary hits only)
const TIER2_RETENTION_MS = 7 * 24 * 3600 * 1000; // 7d flagged retention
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
const _syncRateMap = new Map(); // ipHash -> { count, windowStart }
const _ghRefCache = new Map(); // `${repoUrl}#${branch}` -> { sha, loadedAt }
const _shardCache = new Map(); // `${ver}:${relPath}` -> { data, loadedAt }
let _latestReleaseCache = null; // { data, loadedAt }

const GITHUB_SYNC_STATE_KEY = "state/github_scenes_sync.json";
const GITHUB_SCENES_PARSER_VERSION = 8;
const GITHUB_SYNC_LOCK_TTL_MS = 15 * 60 * 1000;
const GITHUB_REF_CACHE_TTL_MS = 45 * 1000;
const DEFAULT_SCENES_REPO_URL = "https://github.com/takoyune/GardenSandbox-Scenes";
const DEFAULT_SCENES_REPO_BRANCH = "main";
const DEFAULT_SCENES_REPO_DIR = "scenes";
const DEFAULT_SCENES_JP_REPO_DIR = "scenes-jp";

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
    "Access-Control-Expose-Headers": "X-GGX-Release, X-GGX-Published-At, X-GGX-Max-Files, X-GGX-Max-Bytes, X-GGX-Max-Single-File",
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

// ==================== HONEYPOT-ONLY ABUSE GUARD ====================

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

function getIsolateBlockUntil(ipHash, nowMs) {
  const cached = _profileCache.get(ipHash);
  if (!cached || !cached.profile) return 0;
  return cached.profile.blockedUntil > nowMs ? cached.profile.blockedUntil : 0;
}

async function recordCanaryHit(env, id, nowMs = Date.now()) {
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

function checkGithubSyncRateLimit(ipHash, nowMs) {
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

export function normalizePublicGitRepoUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.startsWith("-") || /\s/.test(s)) return "";
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    return "";
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) return "";
  if (parsed.username || parsed.password || parsed.host.includes("@")) return "";
  if (parsed.search || parsed.hash) return "";
  let p = parsed.pathname.replace(/\/+$/, "");
  if (p.endsWith(".git")) p = p.slice(0, -4);
  const segs = p.split("/").filter(Boolean);
  if (segs.length < 2 || segs.some((seg) => seg === "." || seg === "..")) return "";
  return `https://${parsed.host}/${segs.join("/")}`;
}

function normalizeScenesDir(rawDir) {
  const s = String(rawDir == null ? "" : rawDir).trim();
  if (s.includes("\\") || s.startsWith("/")) return "";
  if (!s || s === ".") return ".";
  const segs = s.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (segs.length === 0 || segs.some((seg) => seg === "..")) return "";
  return segs.join("/");
}

export function parseGitSmartHttpRefSha(pktText, branch = "main") {
  const text = String(pktText || "");
  if (!text) return "";
  const safeBranch = String(branch || "main").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const branchRe = new RegExp(`([0-9a-f]{40})\\s+refs/heads/${safeBranch}(?:[\\0\\r\\n]|$)`, "i");
  const mBranch = text.match(branchRe);
  if (mBranch) return mBranch[1].toLowerCase();
  const mHead = text.match(/([0-9a-f]{40})\s+HEAD(?:[\0\r\n]|$)/i);
  return mHead ? mHead[1].toLowerCase() : "";
}

async function fetchRemoteGitHeadSha(repoUrl, branch, nowMs) {
  const cacheKey = `${repoUrl}#${branch}`;
  const cached = _ghRefCache.get(cacheKey);
  if (cached && nowMs - cached.loadedAt < GITHUB_REF_CACHE_TTL_MS) {
    return cached.sha;
  }
  // Strictly anonymous public Git Smart HTTP ref advertisement (0 auth headers, 0 GitHub REST API quota)
  const res = await fetch(`${repoUrl}.git/info/refs?service=git-upload-pack`, {
    method: "GET",
    headers: { "User-Agent": "git/2.45.0" },
  });
  if (!res.ok) return "";
  const text = await res.text();
  const sha = parseGitSmartHttpRefSha(text, branch);
  if (sha) {
    if (_ghRefCache.size > 64) _ghRefCache.clear();
    _ghRefCache.set(cacheKey, { sha, loadedAt: nowMs });
  }
  return sha;
}

const _localeLatestCache = new Map(); // lang -> { data, loadedAt }
const _localeIdxCache = new Map(); // `${lang}:${tver}:${kind}` -> { data, loadedAt }
const LOCALE_LATEST_TTL_MS = 60 * 1000;
const LOCALE_IDX_TTL_MS = 15 * 60 * 1000;

async function getLocaleLatest(env, lang, nowMs) {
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

async function getLocaleIndexMap(env, lang, tver, kind, nowMs) {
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
        await recordCanaryHit(env, id, nowMs);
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
        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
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
        const uniqueKeys = [...new Set(rawKeys.map((k) => String(k || "").trim()).filter(Boolean))].slice(0, 160);
        if (uniqueKeys.length === 0) {
          return jsonResp(request, env, { ok: true, map: {} });
        }

        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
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
            await recordCanaryHit(env, id, nowMs);
            return jsonResp(request, env, { ok: false, action: "blocked", tier: "blocked" }, 403);
          }
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) {
          return jsonResp(request, env, { error: "Private release not initialized." }, 503);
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

        return jsonResp(request, env, {
          ok: true,
          map: outMap,
          tier: isAdmin ? "admin" : "normal",
          score: 0,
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

        if (!isAdmin && CANARY_KEY_RE.test(key)) {
          await recordCanaryHit(env, id, nowMs);
          return jsonResp(request, env, { ok: false, action: "blocked" }, 403);
        }
        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
          return jsonResp(request, env, { ok: false, action: "blocked", retryAfterSec: retryAfter }, 429, {
            "Retry-After": String(retryAfter),
          });
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        const hex = shardIdForKey("spine", key).toString(16).padStart(2, "0");
        const sm = (await getPrivateShard(env, latest.version, `spine/${hex}.json`, nowMs)) || {};
        const sp = sm[key];
        if (!sp) return jsonResp(request, env, { detail: `Spine not found: ${key}` }, 404);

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

        if (!isAdmin && CANARY_KEY_RE.test(itemId)) {
          await recordCanaryHit(env, id, nowMs);
          return jsonResp(request, env, { ok: false, action: "blocked" }, 403);
        }
        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
          return jsonResp(request, env, { ok: false, action: "blocked", retryAfterSec: retryAfter }, 429, {
            "Retry-After": String(retryAfter),
          });
        }

        const latest = await getLatestRelease(env, nowMs);
        if (!latest || !latest.version) return jsonResp(request, env, { error: "Private release not initialized." }, 503);
        const idxFile = kind === "scene" ? "scenes.json" : "talks.json";
        const idxMap = (await getPrivateShard(env, latest.version, idxFile, nowMs)) || {};
        const blob = idxMap[itemId];
        if (blob) {
          return jsonResp(request, env, { ok: true, id: itemId, blob, sourceLocale: "en" });
        }

        // Isolated JP fallback for JP-only scenes (absent from official EN idx/scenes.json -> served from locales/jp/blobs/)
        if (kind === "scene") {
          const jpLatest = await getLocaleLatest(env, "jp", nowMs);
          if (jpLatest && jpLatest.translationVersion) {
            const jpPlayMap = (await getLocaleIndexMap(env, "jp", jpLatest.translationVersion, "playable_scenes", nowMs)) || {};
            const jpBlob = jpPlayMap[itemId];
            if (jpBlob) {
              return jsonResp(request, env, {
                ok: true,
                id: itemId,
                blob: jpBlob,
                blobPrefix: "locales/jp/blobs/",
                sourceLocale: "jp",
                version: String(jpLatest.translationVersion),
              });
            }
          }
        }

        return jsonResp(request, env, { detail: `${kind} not found: ${itemId}` }, 404);
      }

      // 0F-2. Isolated Locale Overlay APIs (GET /api/locale/:lang/index, /scene/:id, /talk/:id)
      const localeIdxMatch = path.match(/^\/api\/locale\/([a-z]{2,8})\/index$/);
      if (localeIdxMatch && request.method === "GET") {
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
        const lang = localeIdxMatch[1];
        const latest = await getLocaleLatest(env, lang, nowMs);
        if (!latest || !latest.translationVersion) {
          return jsonResp(request, env, { ok: true, available: false, lang }, 200);
        }
        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
        const gzRes = await s3Request(
          env,
          "GET",
          privBucket,
          `locales/${lang}/releases/${latest.translationVersion}/index_overlay.json.gz`
        );
        if (gzRes.status === 404) {
          return jsonResp(request, env, { ok: true, available: false, lang }, 200);
        }
        if (!gzRes.ok) {
          return jsonResp(request, env, { error: `Failed to load locale index (${gzRes.status})` }, 502);
        }
        return new Response(gzRes.body, {
          status: 200,
          encodeBody: "manual",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Encoding": "gzip",
            "Cache-Control": "private, max-age=120",
            "X-GGX-Locale-Version": String(latest.translationVersion),
            ...corsHeaders(request, env),
          },
        });
      }

      const localeItemMatch = path.match(/^\/api\/locale\/([a-z]{2,8})\/(scene|talk)\/([^/]+)$/);
      if (localeItemMatch && request.method === "GET") {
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
        const lang = localeItemMatch[1];
        const kind = localeItemMatch[2];
        const itemId = decodeURIComponent(localeItemMatch[3]);
        const latest = await getLocaleLatest(env, lang, nowMs);
        if (!latest || !latest.translationVersion) {
          return jsonResp(request, env, { ok: true, available: false, lang, id: itemId }, 200);
        }
        const idxMap = (await getLocaleIndexMap(env, lang, latest.translationVersion, kind, nowMs)) || {};
        const blob = idxMap[itemId];
        if (!blob) {
          return jsonResp(request, env, { ok: true, available: false, lang, id: itemId }, 200);
        }
        return jsonResp(request, env, {
          ok: true,
          available: true,
          lang,
          id: itemId,
          blob,
          version: String(latest.translationVersion),
        });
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

        if (!isAdmin && CANARY_KEY_RE.test(key)) {
          await recordCanaryHit(env, id, nowMs);
          return jsonResp(request, env, { error: "Forbidden" }, 403);
        }
        if (!isAdmin && getIsolateBlockUntil(id.ipHash, nowMs) > nowMs) {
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

      // 1. Session bootstrap (zero-friction for normal visitors; honeypot blocks enforced)
      if (path === "/api/session" && request.method === "POST") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }

        const id = await getClientIdentity(request, env);
        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        const nowSec = Math.floor(nowMs / 1000);
        const token = await mintSessionToken(env, {
          sid: crypto.randomUUID().replace(/-/g, "").slice(0, 16),
          ipp: id.ipPrefix,
          uah: id.uaHash,
          iat: nowSec,
          exp: nowSec + SESSION_TTL_SEC,
        });

        return jsonResp(request, env, {
          ok: true,
          token,
          expiresIn: SESSION_TTL_SEC,
          tier: isAdmin ? "admin" : "normal",
        });
      }

      // 2. Download gate (session + honeypot check only; unrestricted for normal visitors)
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
        if (!isAdmin && CANARY_KEY_RE.test(key)) {
          await recordCanaryHit(env, id, nowMs);
          return jsonResp(request, env, { ok: false, action: "blocked", tier: "blocked" }, 403);
        }

        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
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
          tier: isAdmin ? "admin" : "normal",
          score: 0,
        });
      }

      // 3. Lightweight audit endpoint (no load caps; canary trap check only)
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

        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
          return jsonResp(
            request,
            env,
            { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter },
            429,
            { "Retry-After": String(retryAfter) }
          );
        }

        const events = Array.isArray(body?.events) ? body.events.slice(0, 80) : [];
        for (const evItem of events) {
          if (!evItem || typeof evItem !== "object") continue;
          const k = String(evItem.key || "");
          if (!isAdmin && CANARY_KEY_RE.test(k)) {
            await recordCanaryHit(env, id, nowMs);
            return jsonResp(request, env, { ok: false, action: "blocked", tier: "blocked" }, 403);
          }
        }

        return jsonResp(request, env, {
          ok: true,
          tier: isAdmin ? "admin" : "normal",
          score: 0,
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

      // 4B. Anonymous External Git Scenes Sync (modular repo config + 2-layer crosscheck + job dedup)
      if (path === "/api/import/sync-github" && request.method === "POST") {
        const isAdmin = isAdminRequest(request, env);
        const reqOrigin = request.headers.get("Origin") || "";
        const allowed = String(env?.ALLOWED_ORIGIN || "").trim();
        if (!isAdmin && allowed && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
          return jsonResp(request, env, { error: "Origin not allowed." }, 403);
        }

        const id = await getClientIdentity(request, env);
        const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
        if (blockedUntil > nowMs) {
          const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
          return jsonResp(request, env, { error: "Temporarily blocked." }, 429, { "Retry-After": String(retryAfter) });
        }
        if (!isAdmin && !checkGithubSyncRateLimit(id.ipHash, nowMs)) {
          return jsonResp(request, env, { error: "Too many sync checks. Please wait a minute." }, 429, {
            "Retry-After": "60",
          });
        }

        const repoUrl = normalizePublicGitRepoUrl(env.SCENES_REPO_URL || DEFAULT_SCENES_REPO_URL);
        const branch = String(env.SCENES_REPO_BRANCH || DEFAULT_SCENES_REPO_BRANCH).trim();
        const scenesDir = normalizeScenesDir(env.SCENES_REPO_DIR || DEFAULT_SCENES_REPO_DIR);
        const rawJpDirCfg = env.SCENES_JP_REPO_DIR !== undefined ? String(env.SCENES_JP_REPO_DIR).trim() : DEFAULT_SCENES_JP_REPO_DIR;
        const jpScenesDir = rawJpDirCfg ? normalizeScenesDir(rawJpDirCfg) : "";
        if (!repoUrl || !branch || !/^[A-Za-z0-9._/-]{1,120}$/.test(branch) || !scenesDir || (rawJpDirCfg && !jpScenesDir)) {
          return jsonResp(request, env, { error: "Invalid SCENES_REPO configuration." }, 500);
        }

        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
        let syncState = {};
        try {
          const stRes = await s3Request(env, "GET", privBucket, GITHUB_SYNC_STATE_KEY);
          if (stRes.ok) {
            const parsed = await stRes.json();
            if (parsed && typeof parsed === "object") syncState = parsed;
          }
        } catch (_) {}

        // Reuse active sync job if one is already queued or running (prevents duplicate Actions runs)
        const activeId = String(syncState.activeJobId || "").replace(/[^a-fA-F0-9]/g, "");
        const activeStartedMs = Date.parse(String(syncState.activeJobStartedAt || ""));
        if (activeId && Number.isFinite(activeStartedMs) && nowMs - activeStartedMs < GITHUB_SYNC_LOCK_TTL_MS) {
          try {
            const jobRes = await s3Request(env, "GET", privBucket, `jobs/${activeId}.json`);
            if (jobRes.ok) {
              const job = await jobRes.json();
              if (job && (job.status === "queued" || job.status === "running")) {
                return jsonResp(request, env, {
                  ok: true,
                  status: job.status,
                  jobId: activeId,
                  phase: job.phase || "Syncing scenes",
                  reused: true,
                });
              }
            }
          } catch (_) {}
        }

        const remoteSha = await fetchRemoteGitHeadSha(repoUrl, branch, nowMs);
        if (!remoteSha) {
          return jsonResp(request, env, { error: "Failed to check remote Git repository." }, 502);
        }

        // Layer 1 crosscheck: instant up_to_date when modular repo config, parserVersion & HEAD SHA unchanged
        if (
          syncState.repoUrl === repoUrl &&
          syncState.branch === branch &&
          syncState.scenesDir === scenesDir &&
          String(syncState.jpScenesDir ?? "") === jpScenesDir &&
          Number(syncState.parserVersion || 1) === GITHUB_SCENES_PARSER_VERSION &&
          syncState.lastCheckedCommitSha === remoteSha
        ) {
          return jsonResp(request, env, {
            ok: true,
            status: "up_to_date",
            commitSha: remoteSha,
            sceneCount: Number(syncState.sceneCount || 0),
            jpSceneCount: Number(syncState.jpSceneCount || 0),
            lastSyncedAt: String(syncState.lastSyncedAt || ""),
          });
        }

        const jobId = crypto.randomUUID().replace(/-/g, "");
        const nowIso = new Date(nowMs).toISOString();

        const putJob = await s3Request(
          env,
          "PUT",
          privBucket,
          `jobs/${jobId}.json`,
          JSON.stringify({
            jobId,
            source: "github_scenes",
            status: "queued",
            phase: "Queued for Git sync",
            repoUrl,
            branch,
            scenesDir,
            targetCommit: remoteSha,
            updatedAt: nowIso,
          })
        );
        if (!putJob.ok) {
          return jsonResp(request, env, { error: `Failed to initialize sync job (${putJob.status})` }, 502);
        }

        const lockedState = {
          ...syncState,
          activeJobId: jobId,
          activeJobStartedAt: nowIso,
        };
        await s3Request(env, "PUT", privBucket, GITHUB_SYNC_STATE_KEY, JSON.stringify(lockedState));

        const ghUrl = `https://api.github.com/repos/${String(env.GITHUB_REPO || "").trim()}/actions/workflows/sync-github-scenes.yml/dispatches`;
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
            inputs: {
              job_id: jobId,
              repo_url: repoUrl,
              repo_branch: branch,
              scenes_dir: scenesDir,
              jp_scenes_dir: jpScenesDir,
              expected_commit: remoteSha,
              dry_run: "false",
            },
          }),
        });
        if (!ghRes.ok) {
          const detail = await ghRes.text();
          // Release lock immediately so future clicks aren't stuck
          await s3Request(
            env,
            "PUT",
            privBucket,
            GITHUB_SYNC_STATE_KEY,
            JSON.stringify({ ...syncState, activeJobId: "", activeJobStartedAt: "" })
          );
          await s3Request(
            env,
            "PUT",
            privBucket,
            `jobs/${jobId}.json`,
            JSON.stringify({
              jobId,
              source: "github_scenes",
              status: "error",
              error: `Dispatch failed (${ghRes.status})`,
              updatedAt: new Date().toISOString(),
            })
          );
          return jsonResp(request, env, { error: `GitHub dispatch failed (${ghRes.status}): ${detail}` }, 502);
        }

        return jsonResp(request, env, {
          ok: true,
          status: "queued",
          jobId,
          commitSha: remoteSha,
          reused: false,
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

        const maxFiles = isAdmin ? 5000 : Number(env.MAX_DELTA_FILES || 300);
        const maxBytes = isAdmin ? 2 * 1024 * 1024 * 1024 : Number(env.MAX_DELTA_BYTES || 524288000);
        const maxSingleFile = isAdmin ? 256 * 1024 * 1024 : 80 * 1024 * 1024;
        const limitHeaders = {
          "X-GGX-Max-Files": String(maxFiles),
          "X-GGX-Max-Bytes": String(maxBytes),
          "X-GGX-Max-Single-File": String(maxSingleFile),
        };

        const res = await s3Request(env, "GET", String(env.S3_PRIVATE_BUCKET || "").trim(), "state/diff_state.json");
        if (res.status === 404) {
          return jsonResp(
            request,
            env,
            {
              masterVersion: "",
              lastRelease: "",
              catalogKeyCount: 0,
              knownHashes: {},
            },
            200,
            limitHeaders
          );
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
            ...limitHeaders,
          },
        });
      }

      // 6. Community Import Prepare (hardened path allowlist, integer size, dedup, signed commitToken)
      if (path === "/api/import/prepare" && request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch (_) {
          return jsonResp(request, env, { error: "Invalid JSON body.", code: "ERR_INVALID_BODY", turnstileConsumed: false }, 400);
        }
        const isAdmin = isAdminRequest(request, env);

        // Validate payload BEFORE consuming single-use Turnstile token so 400 validation errors never burn Turnstile!
        const files = Array.isArray(body?.files) ? body.files : [];
        if (files.length === 0) {
          return jsonResp(request, env, { error: "No delta files provided.", code: "ERR_NO_FILES", turnstileConsumed: false }, 400);
        }

        const maxFiles = isAdmin ? 5000 : Number(env.MAX_DELTA_FILES || 300);
        const maxBytes = isAdmin ? 2 * 1024 * 1024 * 1024 : Number(env.MAX_DELTA_BYTES || 524288000);
        const maxSingleFile = isAdmin ? 256 * 1024 * 1024 : 80 * 1024 * 1024;

        if (files.length > maxFiles) {
          return jsonResp(
            request,
            env,
            {
              error: `Delta exceeds max file cap (${files.length} > ${maxFiles}).`,
              code: "ERR_MAX_FILES",
              count: files.length,
              limit: maxFiles,
              turnstileConsumed: false,
            },
            400
          );
        }

        let totalBytes = 0;
        const validatedFiles = [];
        const seenPaths = new Set();

        for (const f of files) {
          const relPath = String(f?.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
          const size = Number(f?.size || 0);
          if (!isAllowedRelPath(relPath)) {
            return jsonResp(
              request,
              env,
              { error: `Disallowed path: ${relPath}`, code: "ERR_DISALLOWED_PATH", path: relPath, turnstileConsumed: false },
              400
            );
          }
          if (seenPaths.has(relPath)) {
            return jsonResp(
              request,
              env,
              { error: `Duplicate path in delta: ${relPath}`, code: "ERR_DUPLICATE_PATH", path: relPath, turnstileConsumed: false },
              400
            );
          }
          seenPaths.add(relPath);
          if (!Number.isInteger(size) || size <= 0 || size > maxSingleFile) {
            return jsonResp(
              request,
              env,
              {
                error: `Invalid file size for ${relPath} (${size} bytes)`,
                code: "ERR_INVALID_SIZE",
                path: relPath,
                size,
                limit: maxSingleFile,
                turnstileConsumed: false,
              },
              400
            );
          }
          totalBytes += size;
          if (totalBytes > maxBytes) {
            return jsonResp(
              request,
              env,
              {
                error: `Delta exceeds max total size (${maxBytes} bytes).`,
                code: "ERR_MAX_BYTES",
                totalBytes,
                limit: maxBytes,
                turnstileConsumed: false,
              },
              400
            );
          }
          validatedFiles.push({
            relPath,
            size,
            lastModified: Number(f?.lastModified || 0),
          });
        }

        if (!isAdmin) {
          const ip = request.headers.get("CF-Connecting-IP") || "";
          const ok = await verifyTurnstile(env, body?.turnstileToken, ip);
          if (!ok) {
            return jsonResp(
              request,
              env,
              { error: "Turnstile verification failed.", code: "ERR_TURNSTILE", turnstileConsumed: true },
              403
            );
          }
        }

        const jobId = crypto.randomUUID().replace(/-/g, "");
        const uploads = [];
        const privBucket = String(env.S3_PRIVATE_BUCKET || "").trim();
        for (const vf of validatedFiles) {
          const putUrl = await presignS3Put(env, privBucket, `staging/${jobId}/${vf.relPath}`, vf.size, 3600);
          uploads.push({
            relPath: vf.relPath,
            size: vf.size,
            lastModified: vf.lastModified,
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
        let body;
        try {
          body = await request.json();
        } catch (_) {
          return jsonResp(request, env, { error: "Invalid JSON body.", code: "ERR_INVALID_BODY" }, 400);
        }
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
