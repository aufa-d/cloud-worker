/**
 * Web Crypto primitives (hex, base64url, constant-time compare, SHA-256, HMAC, key derivation).
 */
import { enc, dec } from "../config.js";

export function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function toBase64Url(str) {
  const bytes = typeof str === "string" ? enc.encode(str) : new Uint8Array(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(b64u) {
  const pad = b64u.length % 4 === 0 ? "" : "=".repeat(4 - (b64u.length % 4));
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return dec.decode(out);
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

export async function hmacRaw(key, msg) {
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

export async function hmacHex(key, msg) {
  return toHex(await hmacRaw(key, msg));
}

export async function deriveSecret(env, purpose) {
  const base =
    String(env.SESSION_SIGNING_SECRET || "").trim() ||
    String(env.S3_SECRET_ACCESS_KEY || "").trim() ||
    String(env.TURNSTILE_SECRET_KEY || "").trim() ||
    "ggxview-dev-fallback-secret";
  return hmacRaw(base, `ggxview:${purpose}`);
}
