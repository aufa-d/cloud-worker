/**
 * Private sharded index & media resolution routes (/api/index, /api/media/*, /m/{i,a,d}).
 */
import { CANARY_KEY_RE } from "../config.js";
import { contentTypeForBlob, isAllowedOrigin, corsHeaders, jsonResp, isAdminRequest } from "../utils/http.js";
import { s3Request } from "../storage/s3.js";
import {
  shardIdForKey,
  resolveAudioEntryInMap,
  getLatestRelease,
  getPrivateShard,
  getLocaleLatest,
  getLocaleIndexMap,
} from "../storage/shards.js";
import { verifySessionToken, getClientIdentity } from "../security/auth.js";
import { getIsolateBlockUntil, recordCanaryHit } from "../security/abuse.js";

function blockedResponse(request, env, blockedUntil, nowMs, includeTier = true) {
  const retryAfter = Math.max(60, Math.ceil((blockedUntil - nowMs) / 1000));
  const payload = includeTier
    ? { ok: false, action: "blocked", tier: "blocked", retryAfterSec: retryAfter }
    : { ok: false, action: "blocked", retryAfterSec: retryAfter };
  return jsonResp(request, env, payload, 429, { "Retry-After": String(retryAfter) });
}

function checkOrigin(request, env, isAdmin) {
  const reqOrigin = request.headers.get("Origin") || "";
  if (!isAdmin && reqOrigin && !isAllowedOrigin(reqOrigin, env)) {
    return jsonResp(request, env, { error: "Origin not allowed." }, 403);
  }
  return null;
}

async function authenticateMedia(request, env, isAdmin) {
  const id = await getClientIdentity(request, env);
  const sessToken = String(request.headers.get("X-GGX-Session") || "").trim();
  const sess = await verifySessionToken(env, sessToken, id.ipPrefix, id.uaHash);
  if (!isAdmin && !sess) {
    return { id, err: jsonResp(request, env, { ok: false, action: "session_required" }, 401) };
  }
  return { id, err: null };
}

export async function handleMediaRoute(request, env, url, path, nowMs) {
  // 0B. Private gzipped ui_index.json stream (requires valid X-GGX-Session; 0 JSON.parse in Worker)
  if (path === "/api/index" && request.method === "GET") {
    const isAdmin = isAdminRequest(request, env);
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    const { id, err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;
    const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
    if (blockedUntil > nowMs) return blockedResponse(request, env, blockedUntil, nowMs, true);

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
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      return jsonResp(request, env, { error: "Invalid JSON body." }, 400);
    }

    const { id, err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;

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
    if (blockedUntil > nowMs) return blockedResponse(request, env, blockedUntil, nowMs, true);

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
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    const { id, err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;
    const key = String(url.searchParams.get("key") || "").trim();
    if (!key) return jsonResp(request, env, { error: "Missing key" }, 400);

    if (!isAdmin && CANARY_KEY_RE.test(key)) {
      await recordCanaryHit(env, id, nowMs);
      return jsonResp(request, env, { ok: false, action: "blocked" }, 403);
    }
    const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
    if (blockedUntil > nowMs) return blockedResponse(request, env, blockedUntil, nowMs, false);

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
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    const { err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;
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
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    const { id, err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;
    const kind = mediaSceneMatch[1];
    const itemId = decodeURIComponent(mediaSceneMatch[2]);

    if (!isAdmin && CANARY_KEY_RE.test(itemId)) {
      await recordCanaryHit(env, id, nowMs);
      return jsonResp(request, env, { ok: false, action: "blocked" }, 403);
    }
    const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
    if (blockedUntil > nowMs) return blockedResponse(request, env, blockedUntil, nowMs, false);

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

  // 2. Download gate (session + honeypot check only; unrestricted for normal visitors)
  if (path === "/api/media/download" && request.method === "POST") {
    const isAdmin = isAdminRequest(request, env);
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      return jsonResp(request, env, { error: "Invalid JSON body." }, 400);
    }

    const { id, err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;

    const key = String(body?.key || "").trim();
    if (!isAdmin && CANARY_KEY_RE.test(key)) {
      await recordCanaryHit(env, id, nowMs);
      return jsonResp(request, env, { ok: false, action: "blocked", tier: "blocked" }, 403);
    }

    const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
    if (blockedUntil > nowMs) return blockedResponse(request, env, blockedUntil, nowMs, true);

    return jsonResp(request, env, {
      ok: true,
      tier: isAdmin ? "admin" : "normal",
      score: 0,
    });
  }

  // 3. Lightweight audit endpoint (no load caps; canary trap check only)
  if (path === "/api/media/audit" && request.method === "POST") {
    const isAdmin = isAdminRequest(request, env);
    const originErr = checkOrigin(request, env, isAdmin);
    if (originErr) return originErr;
    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      return jsonResp(request, env, { error: "Invalid JSON body." }, 400);
    }

    const { id, err } = await authenticateMedia(request, env, isAdmin);
    if (err) return err;

    const blockedUntil = !isAdmin ? getIsolateBlockUntil(id.ipHash, nowMs) : 0;
    if (blockedUntil > nowMs) return blockedResponse(request, env, blockedUntil, nowMs, true);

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

  return null;
}
