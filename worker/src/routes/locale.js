/**
 * Isolated locale overlay APIs (/api/locale/:lang/index, /scene/:id, /talk/:id).
 */
import { isAllowedOrigin, corsHeaders, jsonResp, isAdminRequest } from "../utils/http.js";
import { s3Request } from "../storage/s3.js";
import { getLocaleLatest, getLocaleIndexMap } from "../storage/shards.js";
import { verifySessionToken, getClientIdentity } from "../security/auth.js";

async function authenticateLocale(request, env) {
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
  return null;
}

export async function handleLocaleRoute(request, env, path, nowMs) {
  const localeIdxMatch = path.match(/^\/api\/locale\/([a-z]{2,8})\/index$/);
  if (localeIdxMatch && request.method === "GET") {
    const authErr = await authenticateLocale(request, env);
    if (authErr) return authErr;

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
    const authErr = await authenticateLocale(request, env);
    if (authErr) return authErr;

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

  return null;
}
