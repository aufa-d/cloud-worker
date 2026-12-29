/**
 * GGXView API Worker (Cloudflare Worker — Modular Entry Router)
 * Zero external runtime dependencies (Web Crypto SigV4 & HMAC).
 */
import { corsHeaders, jsonResp } from "./utils/http.js";
import { handleAdminOrDecoyRoute } from "./routes/admin.js";
import { handleMediaRoute } from "./routes/media.js";
import { handleLocaleRoute } from "./routes/locale.js";
import { handleGithubSyncRoute } from "./routes/github-sync.js";
import { handleImportRoute } from "./routes/import.js";

// Re-export pure helpers so unit tests and callers maintain 100% API compatibility
export {
  fnv1a32,
  canonicalAudioShardKey,
  shardIdForKey,
  resolveAudioEntryInMap,
} from "./storage/shards.js";
export { isLocalhostOrigin, isAllowedOrigin } from "./utils/http.js";
export {
  signCommitToken,
  verifyCommitToken,
  extractIpPrefix,
  mintSessionToken,
  verifySessionToken,
} from "./security/auth.js";
export { evaluateRiskProfile } from "./security/abuse.js";
export { isAllowedRelPath } from "./routes/import.js";
export { normalizePublicGitRepoUrl, parseGitSmartHttpRefSha } from "./routes/github-sync.js";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const nowMs = Date.now();

    try {
      const res =
        (await handleAdminOrDecoyRoute(request, env, url, path, nowMs)) ||
        (await handleMediaRoute(request, env, url, path, nowMs)) ||
        (await handleLocaleRoute(request, env, path, nowMs)) ||
        (await handleGithubSyncRoute(request, env, path, nowMs)) ||
        (await handleImportRoute(request, env, path, nowMs));

      return res || jsonResp(request, env, { error: "Not found" }, 404);
    } catch (err) {
      return jsonResp(request, env, { error: String(err?.message || err) }, 500);
    }
  },
};
