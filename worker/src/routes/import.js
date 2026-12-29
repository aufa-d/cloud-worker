/**
 * Community delta import endpoints (/api/import/{state,prepare,commit,status/:id}) & strict relPath guard.
 */
import {
  ALLOWED_UNITY_RE,
  ALLOWED_CATALOG_RE,
  ALLOWED_HTTP_CACHE_RE,
  ALLOWED_DIRECT_RE,
  RESERVED_STAGING_PATHS_RE,
} from "../config.js";
import { isAllowedOrigin, corsHeaders, jsonResp, isAdminRequest } from "../utils/http.js";
import { presignS3Put, s3Request } from "../storage/s3.js";
import { verifyTurnstile, signCommitToken, verifyCommitToken, getClientIdentity } from "../security/auth.js";
import { checkStateRateLimit } from "../security/abuse.js";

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

function getDeltaLimits(env, isAdmin) {
  return {
    maxFiles: isAdmin ? 5000 : Number(env.MAX_DELTA_FILES || 300),
    maxBytes: isAdmin ? 2 * 1024 * 1024 * 1024 : Number(env.MAX_DELTA_BYTES || 524288000),
    maxSingleFile: isAdmin ? 256 * 1024 * 1024 : 80 * 1024 * 1024,
  };
}

export async function handleImportRoute(request, env, path, nowMs) {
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

    const { maxFiles, maxBytes, maxSingleFile } = getDeltaLimits(env, isAdmin);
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

    const { maxFiles, maxBytes, maxSingleFile } = getDeltaLimits(env, isAdmin);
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

    const { maxFiles, maxBytes, maxSingleFile } = getDeltaLimits(env, isAdmin);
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

  return null;
}
