/**
 * GGXView Import Gatekeeper (Cloudflare Worker)
 * Zero external runtime dependencies: pure Web Crypto API (crypto.subtle) AWS SigV4.
 *
 * Endpoints:
 *   GET  /api/health
 *   GET  /api/import/state            -> returns remote MD5 diff index from ggx-private/state/diff_state.json
 *   POST /api/import/prepare          -> verifies Turnstile (or X-Admin-Token), enforces delta caps & path allowlist,
 *                                        returns jobId + SigV4 presigned PUT URLs (exact Content-Length signed)
 *   POST /api/import/commit           -> writes staging/<jobId>/manifest.json and dispatches GitHub Actions workflow
 *   GET  /api/import/status/:jobId    -> returns job progress JSON from ggx-private/jobs/<jobId>.json
 */

const ALLOWED_UNITY_RE = /^unity_data\/[A-Za-z0-9._ ()+-]{1,200}\/[0-9a-fA-F]{32}\/__data$/;
const ALLOWED_CATALOG_RE = /^local_data\/com\.unity\.addressables\/[A-Za-z0-9._/-]{1,200}\.bin$/;
const ALLOWED_HTTP_CACHE_RE =
  /^local_data\/com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/(?!.*(?:headers\.cache|\.headers|\.meta|\.tmp)$)[A-Za-z0-9._/-]{1,200}$/i;
const ALLOWED_DIRECT_RE =
  /^local_data\/DirectCache\/[A-Za-z0-9._/-]{1,240}\.(mp4|webm|dds|bmp|tga|tif|tiff|png|jpg|jpeg|webp|ogg|wav|m4a|mp3|json|txt)$/i;

const enc = new TextEncoder();

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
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

async function getSigningKey(secretKey, dateStamp, region, service = "s3") {
  const kDate = await hmacRaw("AWS4" + secretKey, dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, service);
  return hmacRaw(kService, "aws4_request");
}

function encodeS3Path(key) {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()))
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
  const endpoint = new URL(String(env.S3_ENDPOINT_URL || '').trim());
  const region = String(env.S3_REGION || '').trim() || "auto";
  const { amzDate, dateStamp } = isoTimestamps();
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = `/${bucket}/${encodeS3Path(key)}`;

  const queryParams = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${String(env.S3_ACCESS_KEY_ID || '').trim()}/${credentialScope}`],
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

  const signingKey = await getSigningKey(String(env.S3_SECRET_ACCESS_KEY || '').trim(), dateStamp, region, "s3");
  const signature = toHex(await hmacRaw(signingKey, stringToSign));

  return `${endpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Perform a SigV4-authenticated S3 GET or PUT from inside the Worker.
 */
async function s3Request(env, method, bucket, key, body = null, contentType = "application/json") {
  const endpoint = new URL(String(env.S3_ENDPOINT_URL || '').trim());
  const region = String(env.S3_REGION || '').trim() || "auto";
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

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, await sha256Hex(canonicalRequest)].join("\n");

  const signingKey = await getSigningKey(String(env.S3_SECRET_ACCESS_KEY || '').trim(), dateStamp, region, "s3");
  const signature = toHex(await hmacRaw(signingKey, stringToSign));
  const authHeader = `AWS4-HMAC-SHA256 Credential=${String(env.S3_ACCESS_KEY_ID || '').trim()}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchHeaders = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: authHeader,
  };
  if (method === "PUT") {
    fetchHeaders["content-type"] = contentType;
  }

  return fetch(`${endpoint.origin}${canonicalUri}`, {
    method,
    headers: fetchHeaders,
    body: method === "PUT" ? payloadBytes : undefined,
  });
}

function isAllowedRelPath(relPath) {
  if (!relPath || typeof relPath !== "string") return false;
  if (relPath.includes("..") || relPath.startsWith("/") || relPath.includes("\\")) return false;
  return (
    ALLOWED_UNITY_RE.test(relPath) ||
    ALLOWED_CATALOG_RE.test(relPath) ||
    ALLOWED_HTTP_CACHE_RE.test(relPath) ||
    ALLOWED_DIRECT_RE.test(relPath)
  );
}

async function verifyTurnstile(env, token, remoteIp) {
  if (!String(env.TURNSTILE_SECRET_KEY || '').trim()) return true; // allow local dev without Turnstile secret
  if (!token) return false;
  const form = new URLSearchParams();
  form.set("secret", String(env.TURNSTILE_SECRET_KEY || '').trim());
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

function corsHeaders(request, env) {
  const reqOrigin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  let allowOrigin = allowed || "*";
  if (allowed && reqOrigin && (reqOrigin === allowed || reqOrigin.startsWith("http://localhost") || reqOrigin.startsWith("http://127.0.0.1"))) {
    allowOrigin = reqOrigin;
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token",
    "Vary": "Origin",
  };
}

function jsonResp(request, env, obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request, env),
    },
  });
}

function isAdminRequest(request, env) {
  const expected = (env.ADMIN_BYPASS_TOKEN || "").trim();
  if (!expected) return false;
  const provided = (request.headers.get("X-Admin-Token") || "").trim();
  return provided.length > 0 && provided === expected;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/health" && request.method === "GET") {
        return jsonResp(request, env, { ok: true, service: "ggxview-import-gatekeeper" });
      }

      if (path === "/api/import/state" && request.method === "GET") {
        const res = await s3Request(env, "GET", String(env.S3_PRIVATE_BUCKET || '').trim(), "state/diff_state.json");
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
        const text = await res.text();
        return new Response(text, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...corsHeaders(request, env),
          },
        });
      }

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

        for (const f of files) {
          const relPath = String(f?.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
          const size = Number(f?.size || 0);
          if (!isAllowedRelPath(relPath)) {
            return jsonResp(request, env, { error: `Disallowed path: ${relPath}` }, 400);
          }
          if (!Number.isFinite(size) || size <= 0 || size > maxSingleFile) {
            return jsonResp(request, env, { error: `Invalid file size for ${relPath} (${size} bytes)` }, 400);
          }
          totalBytes += size;
          if (totalBytes > maxBytes) {
            return jsonResp(request, env, { error: `Delta exceeds max total size (${maxBytes} bytes).` }, 400);
          }
          const putUrl = await presignS3Put(env, String(env.S3_PRIVATE_BUCKET || '').trim(), `staging/${jobId}/${relPath}`, size, 3600);
          uploads.push({
            relPath,
            size,
            lastModified: Number(f?.lastModified || 0),
            putUrl,
          });
        }

        // Write initial job record
        await s3Request(
          env,
          "PUT",
          String(env.S3_PRIVATE_BUCKET || '').trim(),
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

        return jsonResp(request, env, { jobId, uploads, totalBytes });
      }

      if (path === "/api/import/commit" && request.method === "POST") {
        const body = await request.json();
        const jobId = String(body?.jobId || "").replace(/[^a-fA-F0-9]/g, "");
        const files = Array.isArray(body?.files) ? body.files : [];
        if (!jobId || files.length === 0) {
          return jsonResp(request, env, { error: "Missing jobId or files." }, 400);
        }

        const isAdmin = isAdminRequest(request, env);
        const manifest = {
          jobId,
          isAdmin,
          committedAt: new Date().toISOString(),
          files: files.map((f) => ({
            relPath: String(f.relPath || ""),
            size: Number(f.size || 0),
            lastModified: Number(f.lastModified || 0),
            md5: String(f.md5 || ""),
          })),
        };

        const putMan = await s3Request(
          env,
          "PUT",
          String(env.S3_PRIVATE_BUCKET || '').trim(),
          `staging/${jobId}/manifest.json`,
          JSON.stringify(manifest)
        );
        if (!putMan.ok) {
          return jsonResp(request, env, { error: `Failed to write staging manifest (${putMan.status})` }, 502);
        }

        // Dispatch GitHub Actions workflow_dispatch
        const ghUrl = `https://api.github.com/repos/${String(env.GITHUB_REPO || '').trim()}/actions/workflows/delta-import.yml/dispatches`;
        const ghRes = await fetch(ghUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${String(env.GITHUB_DISPATCH_TOKEN || '').trim()}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "GGXView-Worker",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({
            ref: String(env.GITHUB_BRANCH || '').trim() || "main",
            inputs: { job_id: jobId, dry_run: "false" },
          }),
        });
        if (!ghRes.ok) {
          const detail = await ghRes.text();
          return jsonResp(request, env, { error: `GitHub dispatch failed (${ghRes.status}): ${detail}` }, 502);
        }

        await s3Request(
          env,
          "PUT",
          String(env.S3_PRIVATE_BUCKET || '').trim(),
          `jobs/${jobId}.json`,
          JSON.stringify({
            jobId,
            status: "queued",
            phase: "Queued for processing",
            fileCount: files.length,
            updatedAt: new Date().toISOString(),
          })
        );

        return jsonResp(request, env, { ok: true, jobId, status: "queued" });
      }

      const statusMatch = path.match(/^\/api\/import\/status\/([a-fA-F0-9]{16,64})$/);
      if (statusMatch && request.method === "GET") {
        const jobId = statusMatch[1];
        const res = await s3Request(env, "GET", String(env.S3_PRIVATE_BUCKET || '').trim(), `jobs/${jobId}.json`);
        if (res.status === 404) {
          return jsonResp(request, env, { error: "Job not found" }, 404);
        }
        const text = await res.text();
        return new Response(text, {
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