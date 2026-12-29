/**
 * Decoy/honeypot traps, health check, session bootstrap, and admin abuse inspection routes.
 */
import { HONEYPOT_PATHS, SESSION_TTL_SEC } from "../config.js";
import { isAllowedOrigin, corsHeaders, jsonResp, isAdminRequest } from "../utils/http.js";
import { s3Request } from "../storage/s3.js";
import { mintSessionToken, getClientIdentity } from "../security/auth.js";
import { getIsolateBlockUntil, recordCanaryHit } from "../security/abuse.js";

export async function handleAdminOrDecoyRoute(request, env, url, path, nowMs) {
  // 0. Decoy endpoints (matches any HTTP method)
  if (HONEYPOT_PATHS.has(path)) {
    const id = await getClientIdentity(request, env);
    await recordCanaryHit(env, id, nowMs);
    return jsonResp(request, env, { error: "Forbidden" }, 403);
  }

  if (path === "/api/health" && request.method === "GET") {
    return jsonResp(request, env, { ok: true, service: "ggxview-import-gatekeeper" });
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

  return null;
}
