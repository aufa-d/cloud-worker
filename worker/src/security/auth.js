/**
 * Turnstile verification, HMAC commit tokens, stateless session tokens, and client identity hashing.
 */
import {
  toBase64Url,
  fromBase64Url,
  timingSafeEqualStr,
  sha256Hex,
  hmacHex,
  deriveSecret,
} from "../utils/crypto.js";
import { isLocalhostOrigin } from "../utils/http.js";

export async function verifyTurnstile(env, token, remoteIp) {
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

export async function getClientIdentity(request, env) {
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
