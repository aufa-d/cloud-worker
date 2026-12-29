/**
 * Anonymous External Git Scenes Sync (/api/import/sync-github) with Git Smart HTTP pre-check & lock dedup.
 */
import {
  GITHUB_SYNC_STATE_KEY,
  GITHUB_SCENES_PARSER_VERSION,
  GITHUB_SYNC_LOCK_TTL_MS,
  GITHUB_REF_CACHE_TTL_MS,
  DEFAULT_SCENES_REPO_URL,
  DEFAULT_SCENES_REPO_BRANCH,
  DEFAULT_SCENES_REPO_DIR,
  DEFAULT_SCENES_JP_REPO_DIR,
} from "../config.js";
import { isAllowedOrigin, jsonResp, isAdminRequest } from "../utils/http.js";
import { s3Request } from "../storage/s3.js";
import { getClientIdentity } from "../security/auth.js";
import { getIsolateBlockUntil, checkGithubSyncRateLimit } from "../security/abuse.js";

const _ghRefCache = new Map(); // `${repoUrl}#${branch}` -> { sha, loadedAt }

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

export async function handleGithubSyncRoute(request, env, path, nowMs) {
  if (path !== "/api/import/sync-github" || request.method !== "POST") {
    return null;
  }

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
