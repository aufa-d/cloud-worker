/**
 * HTTP response helpers, strict Origin/CORS matching, admin bypass check, and blob MIME types.
 */
import { timingSafeEqualStr } from "./crypto.js";

export function contentTypeForBlob(blobName) {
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

export function corsHeaders(request, env) {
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
    "Access-Control-Expose-Headers":
      "X-GGX-Release, X-GGX-Published-At, X-GGX-Max-Files, X-GGX-Max-Bytes, X-GGX-Max-Single-File",
    Vary: "Origin",
  };
}

export function jsonResp(request, env, obj, status = 200, extraHeaders = null) {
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

export function isAdminRequest(request, env) {
  const expected = String(env?.ADMIN_BYPASS_TOKEN || "").trim();
  if (!expected) return false;
  const provided = String(request.headers.get("X-Admin-Token") || "").trim();
  return provided.length > 0 && timingSafeEqualStr(provided, expected);
}
