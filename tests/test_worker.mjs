import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";

import worker, {
  isAllowedRelPath,
  isAllowedOrigin,
  signCommitToken,
  verifyCommitToken,
  evaluateRiskProfile,
  fnv1a32,
  canonicalAudioShardKey,
  shardIdForKey,
  normalizePublicGitRepoUrl,
  parseGitSmartHttpRefSha,
} from "../worker/src/index.js";

function makeMockEnv() {
  return {
    ALLOWED_ORIGIN: "https://ggxview.pages.dev",
    S3_ENDPOINT_URL: "https://mock.r2.cloudflarestorage.com",
    S3_REGION: "auto",
    S3_PUBLIC_BUCKET: "ggx-public",
    S3_PRIVATE_BUCKET: "ggx-private",
    S3_ACCESS_KEY_ID: "test-ak",
    S3_SECRET_ACCESS_KEY: "test-sk-super-secret",
    TURNSTILE_SECRET_KEY: "test-ts-secret",
    GITHUB_REPO: "owner/repo",
    GITHUB_BRANCH: "main",
    SCENES_REPO_URL: "https://github.com/takoyune/GardenSandbox-Scenes",
    SCENES_REPO_BRANCH: "main",
    SCENES_REPO_DIR: "scenes",
    GITHUB_DISPATCH_TOKEN: "ghp_mock",
    ADMIN_BYPASS_TOKEN: "admin-secret-xyz",
    MAX_DELTA_FILES: "100",
    MAX_DELTA_BYTES: "524288000",
  };
}

function withMockFetch(fn) {
  const store = new Map();
  const remoteRefs = new Map();
  let ghDispatches = 0;
  let lastDispatchUrl = "";
  let lastDispatchBody = null;
  let refAuthSeen = false;
  let r2Puts = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "challenges.cloudflare.com") {
      const bodyStr = String(opts.body || "");
      const ok = bodyStr.includes("response=valid-ts");
      return new Response(JSON.stringify({ success: ok }), { status: 200 });
    }
    if (u.hostname === "api.github.com") {
      ghDispatches += 1;
      lastDispatchUrl = String(url);
      try {
        lastDispatchBody = JSON.parse(String(opts.body || "{}"));
      } catch (_) {
        lastDispatchBody = null;
      }
      return new Response(null, { status: 204 });
    }
    if (u.pathname.endsWith("/info/refs") && u.searchParams.get("service") === "git-upload-pack") {
      const hdrs = opts.headers || {};
      if (hdrs.Authorization || hdrs.authorization) refAuthSeen = true;
      const key = `${u.origin}${u.pathname}`;
      const sha = remoteRefs.get(key) || "eba301699c353b7b412a2ab999bc28a82037693c";
      const pkt =
        "001e# service=git-upload-pack\n" +
        `00000040${sha} HEAD\x00multi_ack\n` +
        `003d${sha} refs/heads/main\n0000`;
      return new Response(pkt, { status: 200 });
    }
    if (u.hostname === "mock.r2.cloudflarestorage.com") {
      const key = u.pathname;
      const method = (opts.method || "GET").toUpperCase();
      if (method === "PUT") {
        r2Puts += 1;
        const text =
          typeof opts.body === "string"
            ? opts.body
            : new TextDecoder().decode(opts.body || new Uint8Array());
        store.set(key, text);
        return new Response("", { status: 200 });
      }
      if (method === "GET") {
        if (!store.has(key)) return new Response("Not Found", { status: 404 });
        return new Response(store.get(key), { status: 200 });
      }
    }
    return new Response("Unhandled mock URL: " + url, { status: 500 });
  };

  return Promise.resolve()
    .then(() =>
      fn({
        store,
        remoteRefs,
        getGhDispatches: () => ghDispatches,
        getLastDispatch: () => ({ url: lastDispatchUrl, body: lastDispatchBody }),
        getRefAuthSeen: () => refAuthSeen,
        getR2Puts: () => r2Puts,
      })
    )
    .finally(() => {
      globalThis.fetch = origFetch;
    });
}

test("isAllowedRelPath blocks reserved baselines, .etag.txt, and traversal", () => {
  assert.equal(isAllowedRelPath("unity_data/my_bundle/0123456789abcdef0123456789abcdef/__data"), true);
  assert.equal(isAllowedRelPath("local_data/com.unity.addressables/catalog_1.2.bin"), true);
  assert.equal(isAllowedRelPath("local_data/com.Tivadar.Best.HTTP.v3/LocalCache/Content/abcd1234/content.cache"), true);
  assert.equal(isAllowedRelPath("local_data/DirectCache/movies/op.mp4"), true);

  // Blocked critical bypass paths
  assert.equal(isAllowedRelPath("local_data/com.unity.addressables/baseline_catalog.bin"), false);
  assert.equal(isAllowedRelPath("local_data/com.unity.addressables/sub/baseline_catalog.bin"), false);
  assert.equal(
    isAllowedRelPath("local_data/com.Tivadar.Best.HTTP.v3/LocalCache/Content/00000000000000000000000000000000/content.cache"),
    false
  );
  assert.equal(isAllowedRelPath("local_data/DirectCache/a/b/file.etag.txt"), false);
  assert.equal(isAllowedRelPath("local_data/DirectCache/../secret.txt"), false);
  assert.equal(isAllowedRelPath("local_data/com.Tivadar.Best.HTTP.v3/LocalCache/Content/a/headers.cache"), false);
});

test("isAllowedOrigin blocks localhost prefix bypasses", () => {
  const env = makeMockEnv();
  assert.equal(isAllowedOrigin("https://ggxview.pages.dev", env), true);
  assert.equal(isAllowedOrigin("http://localhost:9000", env), true);
  assert.equal(isAllowedOrigin("http://127.0.0.1:8080", env), true);
  assert.equal(isAllowedOrigin("http://localhost.attacker.com", env), false);
  assert.equal(isAllowedOrigin("http://127.0.0.1.attacker.com", env), false);
  assert.equal(isAllowedOrigin("https://evil.pages.dev", env), false);
});

test("commitToken prevents unauthenticated /api/import/commit & job replay", async () => {
  await withMockFetch(async ({ getGhDispatches }) => {
    const env = makeMockEnv();
    const files = [
      { relPath: "local_data/com.unity.addressables/catalog_new.bin", size: 1024, lastModified: 1700000000000 },
    ];

    // 1. Float size rejected
    const badFloat = await worker.fetch(
      new Request("https://worker.test/api/import/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
        body: JSON.stringify({ turnstileToken: "valid-ts", files: [{ relPath: files[0].relPath, size: 100.5 }] }),
      }),
      env
    );
    assert.equal(badFloat.status, 400);

    // 2. Duplicate relPath rejected
    const badDup = await worker.fetch(
      new Request("https://worker.test/api/import/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
        body: JSON.stringify({ turnstileToken: "valid-ts", files: [files[0], files[0]] }),
      }),
      env
    );
    assert.equal(badDup.status, 400);

    // 3. Valid prepare mints commitToken
    const prepRes = await worker.fetch(
      new Request("https://worker.test/api/import/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
        body: JSON.stringify({ turnstileToken: "valid-ts", files }),
      }),
      env
    );
    assert.equal(prepRes.status, 200);
    const prep = await prepRes.json();
    assert.ok(prep.jobId && prep.commitToken);

    // 4. Commit without commitToken -> 403
    const noTokRes = await worker.fetch(
      new Request("https://worker.test/api/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: prep.jobId, files }),
      }),
      env
    );
    assert.equal(noTokRes.status, 403);
    assert.equal(getGhDispatches(), 0);

    // 5. Commit with valid commitToken -> 200 & dispatches workflow
    const okCommit = await worker.fetch(
      new Request("https://worker.test/api/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: prep.jobId, commitToken: prep.commitToken, files }),
      }),
      env
    );
    assert.equal(okCommit.status, 200);
    assert.equal(getGhDispatches(), 1);

    // 6. Replay same commit -> 409 (status is now "queued", not "uploading")
    const replayRes = await worker.fetch(
      new Request("https://worker.test/api/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: prep.jobId, commitToken: prep.commitToken, files }),
      }),
      env
    );
    assert.equal(replayRes.status, 409);
    assert.equal(getGhDispatches(), 1);
  });
});

test("Bulk load/save remains unrestricted for visitors while honeypots block immediately", async () => {
  await withMockFetch(async ({ store, getR2Puts }) => {
    const env = makeMockEnv();
    const normalIp = "203.0.113.21";
    const scraperIp = "203.0.113.99";

    const sRes = await worker.fetch(
      new Request("https://worker.test/api/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://ggxview.pages.dev",
          "CF-Connecting-IP": normalIp,
          "User-Agent": "Mozilla/5.0 NormalBrowser",
        },
        body: "{}",
      }),
      env
    );
    assert.equal(sRes.status, 200);
    const { token: normalTok } = await sRes.json();

    // Heavy browsing & repeated downloads remain unblocked with 0 R2 abuse writes
    const auditEvents = [
      ...Array.from({ length: 80 }, (_, i) => ({ bucket: "img", key: `ICV/100${i}` })),
    ];
    const audRes = await worker.fetch(
      new Request("https://worker.test/api/media/audit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://ggxview.pages.dev",
          "CF-Connecting-IP": normalIp,
          "User-Agent": "Mozilla/5.0 NormalBrowser",
          "X-GGX-Session": normalTok,
        },
        body: JSON.stringify({ events: auditEvents }),
      }),
      env
    );
    assert.equal(audRes.status, 200);
    const audData = await audRes.json();
    assert.equal(audData.tier, "normal");

    for (let i = 0; i < 30; i++) {
      const dlRes = await worker.fetch(
        new Request("https://worker.test/api/media/download", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://ggxview.pages.dev",
            "CF-Connecting-IP": normalIp,
            "User-Agent": "Mozilla/5.0 NormalBrowser",
            "X-GGX-Session": normalTok,
          },
          body: JSON.stringify({ key: `ICV/100${i}`, kind: "image", dwellMs: 100, listIdx: i }),
        }),
        env
      );
      assert.equal(dlRes.status, 200);
      const d = await dlRes.json();
      assert.equal(d.tier, "normal");
    }
    assert.equal(getR2Puts(), 0);

    // Canary key still triggers immediate block & admin flag
    const sRes2 = await worker.fetch(
      new Request("https://worker.test/api/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://ggxview.pages.dev",
          "CF-Connecting-IP": scraperIp,
          "User-Agent": "Mozilla/5.0 BotProbe",
        },
        body: "{}",
      }),
      env
    );
    const { token: scraperTok } = await sRes2.json();

    const canaryRes = await worker.fetch(
      new Request("https://worker.test/api/media/download", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://ggxview.pages.dev",
          "CF-Connecting-IP": scraperIp,
          "User-Agent": "Mozilla/5.0 BotProbe",
          "X-GGX-Session": scraperTok,
        },
        body: JSON.stringify({ key: "ICV/__canary_990001", kind: "image" }),
      }),
      env
    );
    assert.equal(canaryRes.status, 403);
    assert.ok(store.has("/ggx-private/abuse/suspects_summary.json"));

    const unauthAdm = await worker.fetch(new Request("https://worker.test/api/admin/suspects"), env);
    assert.equal(unauthAdm.status, 401);

    const okAdm = await worker.fetch(
      new Request("https://worker.test/api/admin/suspects", {
        headers: { "X-Admin-Token": "admin-secret-xyz" },
      }),
      env
    );
    assert.equal(okAdm.status, 200);
    const admData = await okAdm.json();
    assert.equal(admData.count, 1);
    assert.equal(admData.suspects[0].tier, "blocked");
    assert.ok(admData.suspects[0].tags.includes("honeypot_hit"));
  });
});

test("evaluateRiskProfile allows heavy bulk browsing/saving and blocks only honeypot hits", () => {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);

  const heavyUser = {
    days: { [today]: { save: 250, img: 4000, spine: 400, audio: 9000, scene: 300, lightbox: 250 } },
    save1h: 100,
    burst1m: { save: 30, img: 1200, spine: 50, audio: 500, scene: 30 },
    maxSeqStreak: 80,
    saveIntervals: Array.from({ length: 16 }, () => 500),
    instantSaves: 50,
    sessionMints1h: 25,
    asn: 16509,
    canaryHits: 0,
  };
  const heavyEv = evaluateRiskProfile(heavyUser, now);
  assert.equal(heavyEv.tier, "normal");
  assert.equal(heavyEv.score, 0);

  const botHit = { canaryHits: 1 };
  const botEv = evaluateRiskProfile(botHit, now);
  assert.equal(botEv.tier, "blocked");
  assert.equal(botEv.score, 100);
  assert.ok(botEv.tags.includes("honeypot_hit"));
});

test("hash_worker.js pure-JS MD5 matches Node crypto across boundary lengths", () => {
  const hwSrc = fs.readFileSync(new URL("../web/hash_worker.js", import.meta.url), "utf8");
  const fnMatch = hwSrc.match(/function md5BytesPure\([\s\S]*?\n\}/);
  assert.ok(fnMatch, "md5BytesPure not found");
  const md5BytesPure = eval("(" + fnMatch[0] + ")");
  for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 128, 4096]) {
    const buf = crypto.randomBytes(len);
    const expected = crypto.createHash("md5").update(buf).digest("hex");
    assert.equal(md5BytesPure(new Uint8Array(buf)), expected, `Mismatch at len=${len}`);
  }
});

test("Private sharded resolution (/api/index, /api/media/resolve, /api/media/spine, /api/media/scene, /m/i)", async () => {
  await withMockFetch(async ({ store }) => {
    const env = makeMockEnv();
    const ver = "20261225T000000Z_test";

    // Seed mock ggx-private sharded release & ggx-public blob
    store.set("/ggx-private/state/latest_release.json", JSON.stringify({ version: ver, publishedAt: "2026-12-25T00:00:00Z" }));
    store.set(`/ggx-private/releases/${ver}/ui_index.json.gz`, JSON.stringify({ stats: { ok: 1 } }));

    const imgKey = "ICV/100201";
    const imgShard = shardIdForKey("img", imgKey).toString(16).padStart(2, "0");
    store.set(`/ggx-private/releases/${ver}/idx/img/${imgShard}.json`, JSON.stringify({ [imgKey]: "abc123.png" }));

    const audStored = "ASA/40000102/1.ogg";
    const audAlias = "40000102/1";
    assert.equal(shardIdForKey("audio", audStored), shardIdForKey("audio", audAlias));
    const audShard = shardIdForKey("audio", audStored).toString(16).padStart(2, "0");
    store.set(`/ggx-private/releases/${ver}/idx/audio/${audShard}.json`, JSON.stringify({ [audStored]: ["aud999.ogg", 2.5] }));

    const spKey = "SCS/100201";
    const spShard = shardIdForKey("spine", spKey).toString(16).padStart(2, "0");
    store.set(`/ggx-private/releases/${ver}/idx/spine/${spShard}.json`, JSON.stringify({ [spKey]: { s: "sk.skel", a: "at.atlas", b: 1, p: 0, t: { "p.png": "tex.png" } } }));
    store.set(`/ggx-private/releases/${ver}/idx/scenes.json`, JSON.stringify({ "100101": "sc111.json" }));
    store.set("/ggx-public/blobs/abc123.png", "PNGDATA");

    // Unauthenticated /api/index rejected (401)
    const noSessIdx = await worker.fetch(new Request("https://worker.test/api/index"), env);
    assert.equal(noSessIdx.status, 401);

    // Mint session
    const sRes = await worker.fetch(
      new Request("https://worker.test/api/session", {
        method: "POST",
        headers: { Origin: "https://ggxview.pages.dev", "CF-Connecting-IP": "198.51.100.55", "User-Agent": "TestUA" },
        body: "{}",
      }),
      env
    );
    const { token } = await sRes.json();
    const hdrs = {
      "Content-Type": "application/json",
      Origin: "https://ggxview.pages.dev",
      "CF-Connecting-IP": "198.51.100.55",
      "User-Agent": "TestUA",
      "X-GGX-Session": token,
    };

    // Authenticated /api/index streams gzipped index + release header
    const idxRes = await worker.fetch(new Request("https://worker.test/api/index", { headers: hdrs }), env);
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers.get("content-encoding"), "gzip");
    assert.equal(idxRes.headers.get("x-ggx-release"), ver);

    // Batch resolve img & audio alias
    const rImg = await worker.fetch(
      new Request("https://worker.test/api/media/resolve", { method: "POST", headers: hdrs, body: JSON.stringify({ bucket: "img", keys: [imgKey, "ICV/missing"] }) }),
      env
    );
    assert.equal(rImg.status, 200);
    const rImgData = await rImg.json();
    assert.equal(rImgData.map[imgKey], "abc123.png");
    assert.equal(rImgData.map["ICV/missing"], undefined);

    const rAud = await worker.fetch(
      new Request("https://worker.test/api/media/resolve", { method: "POST", headers: hdrs, body: JSON.stringify({ bucket: "audio", keys: [audAlias] }) }),
      env
    );
    assert.equal(rAud.status, 200);
    const rAudData = await rAud.json();
    assert.deepEqual(rAudData.map[audAlias], ["aud999.ogg", 2.5]);

    // Sharded Spine & Scene resolution
    const rSp = await worker.fetch(new Request(`https://worker.test/api/media/spine?key=${encodeURIComponent(spKey)}`, { headers: hdrs }), env);
    assert.equal(rSp.status, 200);
    const rSpData = await rSp.json();
    assert.equal(rSpData.entry.s, "sk.skel");

    const rSc = await worker.fetch(new Request("https://worker.test/api/media/scene/100101", { headers: hdrs }), env);
    assert.equal(rSc.status, 200);
    const rScData = await rSc.json();
    assert.equal(rScData.blob, "sc111.json");

    // Synchronous fallback /m/i streams directly with CORS (no 302 redirect!)
    const fbRes = await worker.fetch(
      new Request(`https://worker.test/m/i?k=${encodeURIComponent(imgKey)}&t=${encodeURIComponent(token)}`, {
        headers: { Origin: "https://ggxview.pages.dev", "CF-Connecting-IP": "198.51.100.55", "User-Agent": "TestUA" },
      }),
      env
    );
    assert.equal(fbRes.status, 200);
    assert.equal(fbRes.headers.get("access-control-allow-origin"), "https://ggxview.pages.dev");
    assert.equal(await fbRes.text(), "PNGDATA");

    // Canary key in /api/media/resolve -> instant 403 block!
    const canRes = await worker.fetch(
      new Request("https://worker.test/api/media/resolve", { method: "POST", headers: hdrs, body: JSON.stringify({ bucket: "img", keys: ["ICV/__canary_990001"] }) }),
      env
    );
    assert.equal(canRes.status, 403);

    // Subsequent resolve from same blocked IP -> 429!
    const blockedRes = await worker.fetch(
      new Request("https://worker.test/api/media/resolve", { method: "POST", headers: hdrs, body: JSON.stringify({ bucket: "img", keys: [imgKey] }) }),
      env
    );
    assert.equal(blockedRes.status, 429);
  });
});

test("normalizePublicGitRepoUrl and parseGitSmartHttpRefSha validate modular Git URLs and refs", () => {
  assert.equal(
    normalizePublicGitRepoUrl("https://github.com/takoyune/GardenSandbox-Scenes.git/"),
    "https://github.com/takoyune/GardenSandbox-Scenes"
  );
  assert.equal(normalizePublicGitRepoUrl("http://github.com/a/b"), "");
  assert.equal(normalizePublicGitRepoUrl("file:///etc/passwd"), "");
  assert.equal(normalizePublicGitRepoUrl("https://user:pass@github.com/a/b"), "");
  assert.equal(normalizePublicGitRepoUrl("--upload-pack=sh"), "");

  const pkt =
    "001e# service=git-upload-pack\n" +
    "00000159eba301699c353b7b412a2ab999bc28a82037693c HEAD\x00multi_ack\n" +
    "003deba301699c353b7b412a2ab999bc28a82037693c refs/heads/main\n" +
    "003d1111111111111111111111111111111111111111 refs/heads/dev\n0000";
  assert.equal(parseGitSmartHttpRefSha(pkt, "main"), "eba301699c353b7b412a2ab999bc28a82037693c");
  assert.equal(parseGitSmartHttpRefSha(pkt, "dev"), "1111111111111111111111111111111111111111");
});

test("POST /api/import/sync-github performs anonymous pre-check, lock reuse, up-to-date short-circuit, modular switch, and rate limit", async () => {
  await withMockFetch(async ({ store, remoteRefs, getGhDispatches, getLastDispatch, getRefAuthSeen, getR2Puts }) => {
    const env = makeMockEnv();
    const sha1 = "eba301699c353b7b412a2ab999bc28a82037693c";
    remoteRefs.set("https://github.com/takoyune/GardenSandbox-Scenes.git/info/refs", sha1);

    const makeReq = (ip = "198.51.100.77", origin = "https://ggxview.pages.dev") =>
      new Request("https://worker.test/api/import/sync-github", {
        method: "POST",
        headers: { Origin: origin, "CF-Connecting-IP": ip },
      });

    // Disallowed origin rejected
    const badOrigin = await worker.fetch(makeReq("198.51.100.77", "https://evil.pages.dev"), env);
    assert.equal(badOrigin.status, 403);

    // 1. Initial sync dispatches sync-github-scenes.yml anonymously with modular inputs
    const r1 = await worker.fetch(makeReq("198.51.100.77"), env);
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.ok, true);
    assert.equal(d1.status, "queued");
    assert.ok(d1.jobId);
    assert.equal(getGhDispatches(), 1);
    assert.equal(getRefAuthSeen(), false);
    const disp1 = getLastDispatch();
    assert.ok(disp1.url.includes("/workflows/sync-github-scenes.yml/dispatches"));
    assert.equal(disp1.body.inputs.repo_url, "https://github.com/takoyune/GardenSandbox-Scenes");
    assert.equal(disp1.body.inputs.repo_branch, "main");
    assert.equal(disp1.body.inputs.scenes_dir, "scenes");

    // 2. Concurrent click from another visitor reuses active job (no duplicate dispatch)
    const r2 = await worker.fetch(makeReq("198.51.100.78"), env);
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.reused, true);
    assert.equal(d2.jobId, d1.jobId);
    assert.equal(getGhDispatches(), 1);

    // 3. Simulate pipeline completion for sha1 -> next click short-circuits up_to_date with 0 R2 PUTs & 0 dispatches
    store.set(
      "/ggx-private/state/github_scenes_sync.json",
      JSON.stringify({
        repoUrl: "https://github.com/takoyune/GardenSandbox-Scenes",
        branch: "main",
        scenesDir: "scenes",
        parserVersion: 4,
        lastCheckedCommitSha: sha1,
        lastSyncedCommitSha: sha1,
        lastSyncedAt: "2026-12-25T06:00:00Z",
        sceneCount: 1127,
        activeJobId: "",
        activeJobStartedAt: "",
      })
    );
    const putsBefore = getR2Puts();
    const r3 = await worker.fetch(makeReq("198.51.100.79"), env);
    assert.equal(r3.status, 200);
    const d3 = await r3.json();
    assert.equal(d3.status, "up_to_date");
    assert.equal(d3.sceneCount, 1127);
    assert.equal(getGhDispatches(), 1);
    assert.equal(getR2Puts(), putsBefore);

    // 4. Modular repo URL change triggers fresh sync even if commit SHA matches
    const envSwitched = { ...env, SCENES_REPO_URL: "https://codeberg.org/other/alt-scenes" };
    remoteRefs.set("https://codeberg.org/other/alt-scenes.git/info/refs", sha1);
    const r4 = await worker.fetch(makeReq("198.51.100.80"), envSwitched);
    assert.equal(r4.status, 200);
    const d4 = await r4.json();
    assert.equal(d4.status, "queued");
    assert.equal(getGhDispatches(), 2);
    assert.equal(getLastDispatch().body.inputs.repo_url, "https://codeberg.org/other/alt-scenes");

    // 5. Per-IP burst limit (6/min): 7th call from fresh IP returns 429
    for (let i = 0; i < 6; i++) {
      const okR = await worker.fetch(makeReq("198.51.100.90"), env);
      assert.equal(okR.status, 200);
    }
    const limited = await worker.fetch(makeReq("198.51.100.90"), env);
    assert.equal(limited.status, 429);
  });
});

test("Frontend cockpit audio-sync never fabricates random volume on unvoiced lines", () => {
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  assert.equal(appSrc.includes("startRandomVoice"), false, "startRandomVoice fallback must be removed");
  assert.equal(appSrc.includes("_randomVoiceActive"), false, "_randomVoiceActive fake state must be removed");
  assert.match(
    appSrc,
    /sampleVoiceVolume\s*\([^)]*\)\s*\{[\s\S]*?if\s*\(\s*!this\.isPlaying[\s\S]*?return 0;/,
    "sampleVoiceVolume must return 0 when audio is not playing"
  );
  assert.match(
    appSrc,
    /function _syncCockpitHighlight\(\)\s*\{[\s\S]*?vnStage\.lipSyncAllowed\s*&&\s*vnAudio\.isPlaying/,
    "_syncCockpitHighlight must require vnStage.lipSyncAllowed and vnAudio.isPlaying"
  );
});

test("Frontend performance, Home digital-timer progress, and Dark Mode scene buttons invariants", () => {
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const cssSrc = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");

  // WebGL & rAF optimizations
  assert.equal(appSrc.includes("preserveDrawingBuffer: true"), false, "preserveDrawingBuffer must be false");
  assert.equal(appSrc.includes("preserveDrawingBuffer: false"), true, "preserveDrawingBuffer: false expected");
  assert.equal(appSrc.includes("_ensureGL()"), true, "lazy WebGL _ensureGL expected");
  assert.equal(appSrc.includes("function _syncActiveStageLoops"), true, "tab/visibility stage loop controller expected");
  assert.equal(appSrc.includes("(function _bgmMeterLoop()"), false, "unconditional 60fps _bgmMeterLoop must be removed");
  assert.equal(appSrc.includes("function _syncBgmMeterLoop()"), true, "on-demand _syncBgmMeterLoop expected");

  // Home digital-timer WAAPI progress indicator
  assert.equal(appSrc.includes('transform: "translate3d(-100%, 0, 0)"'), true, "WAAPI translate3d progress expected");
  assert.equal(cssSrc.includes("width: 48px;"), true, "widened active squad dot expected");

  // Dark Mode Scene action button semantic colors & specificity fixes
  assert.equal(cssSrc.includes('html[data-theme="dark"] .adv-icon-btn.active'), true);
  assert.equal(cssSrc.includes('html[data-theme="dark"] .adv-icon-btn.adv-hud-toggle'), true);
  assert.equal(cssSrc.includes('html[data-theme="dark"] .adv-log-btn.jump'), true);
  assert.equal(cssSrc.includes('html[data-theme="dark"] .cue-actions .c-dup:hover'), true);
  assert.equal(cssSrc.includes('html[data-theme="dark"] .cue-actions .c-del:hover'), true);
  assert.equal(cssSrc.includes('html[data-theme="dark"] #btn-comp-export'), true);
  assert.equal(cssSrc.includes('html[data-theme="dark"] #btn-comp-import'), true);

  // CSS brace balance & no backdrop-filter on high-count .gal-tag-pill
  const openBraces = (cssSrc.match(/\{/g) || []).length;
  const closeBraces = (cssSrc.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, "CSS braces must be balanced");
  const galTagMatch = cssSrc.match(/\.gal-tag-pill\s*\{[^}]*\}/);
  assert.ok(galTagMatch, ".gal-tag-pill rule must exist");
  assert.equal(galTagMatch[0].includes("backdrop-filter"), false, ".gal-tag-pill must not use backdrop-filter");
});

test("Indonesian UI localization has 100% key, placeholder, HTML, and JS parity with English", () => {
  const htmlSrc = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const cloudSrc = fs.readFileSync(new URL("../web/cloud_adapter.js", import.meta.url), "utf8");
  const headersSrc = fs.readFileSync(new URL("../web/_headers", import.meta.url), "utf8");
  const idPack = JSON.parse(fs.readFileSync(new URL("../web/locales/id.json", import.meta.url), "utf8"));

  assert.equal(idPack.code, "id");
  assert.equal(idPack.label, "Bahasa Indonesia");
  assert.ok(idPack.ui && typeof idPack.ui === "object");

  assert.equal(htmlSrc.includes('<option value="id">Bahasa Indonesia</option>'), true, "id option must be present in language dropdown");
  assert.equal(headersSrc.includes("/locales/*"), true, "_headers must include /locales/* cache rule");
  assert.equal(appSrc.includes('fetch("./locales/id.json?v=5")'), true, "app.js must lazy-load ./locales/id.json?v=5");

  // Extract en.ui object literal from web/app.js
  const enUiMatch = appSrc.match(/code:\s*"en",\s*label:\s*"English",\s*ui:\s*(\{[\s\S]*?\n\s*\}),\s*strings:\s*null/);
  assert.ok(enUiMatch, "en.ui block not found in web/app.js");
  const enUi = new Function(`return (${enUiMatch[1]});`)();
  const idUi = idPack.ui;

  const enKeys = Object.keys(enUi);
  const idKeys = Object.keys(idUi);
  assert.ok(enKeys.length >= 500, `Expected 500+ UI keys, got ${enKeys.length}`);

  const missingInId = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(idUi, k));
  const missingInEn = idKeys.filter((k) => !Object.prototype.hasOwnProperty.call(enUi, k));
  assert.deepEqual(missingInId, [], `Keys in en.ui missing from id.json: ${missingInId.join(", ")}`);
  assert.deepEqual(missingInEn, [], `Keys in id.json missing from en.ui: ${missingInEn.join(", ")}`);

  const extractVars = (str) => [...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const k of enKeys) {
    assert.ok(typeof enUi[k] === "string" && enUi[k].trim().length > 0, `Empty en.ui[${k}]`);
    assert.ok(typeof idUi[k] === "string" && idUi[k].trim().length > 0, `Empty id.json[${k}]`);
    assert.deepEqual(extractVars(idUi[k]), extractVars(enUi[k]), `Placeholder mismatch for key ${k}`);
  }

  // Every data-i18n* attribute in index.html must exist in both en.ui and id.json
  const htmlKeys = new Set();
  for (const m of htmlSrc.matchAll(/data-i18n(?:-(?:placeholder|title|aria-label|label))?="([^"]+)"/g)) {
    htmlKeys.add(m[1]);
  }
  const missingHtml = [...htmlKeys].filter((k) => !Object.prototype.hasOwnProperty.call(enUi, k) || !Object.prototype.hasOwnProperty.call(idUi, k));
  assert.deepEqual(missingHtml, [], `HTML data-i18n keys missing from dictionaries: ${missingHtml.join(", ")}`);

  // Every static _uiText("...") / _t("...") key in app.js & cloud_adapter.js must exist in both dictionaries
  const jsKeys = new Set();
  for (const src of [appSrc, cloudSrc]) {
    for (const m of src.matchAll(/\b(?:_uiText|_t)\(\s*"([a-z0-9_.-]+)"/g)) {
      jsKeys.add(m[1]);
    }
  }
  const missingJs = [...jsKeys].filter((k) => !Object.prototype.hasOwnProperty.call(enUi, k) || !Object.prototype.hasOwnProperty.call(idUi, k));
  assert.deepEqual(missingJs, [], `JS _uiText/_t keys missing from dictionaries: ${missingJs.join(", ")}`);
});

test("Isolated locale overlay endpoints (/api/locale/:lang/index, /scene/:id, /talk/:id) degrade gracefully and serve published overlays", async () => {
  await withMockFetch(async ({ store }) => {
    const env = makeMockEnv();
    const sRes = await worker.fetch(
      new Request("https://worker.test/api/session", {
        method: "POST",
        headers: { Origin: "https://ggxview.pages.dev", "CF-Connecting-IP": "198.51.100.66", "User-Agent": "TestUA" },
        body: "{}",
      }),
      env
    );
    const { token } = await sRes.json();
    const hdrs = {
      Origin: "https://ggxview.pages.dev",
      "CF-Connecting-IP": "198.51.100.66",
      "User-Agent": "TestUA",
      "X-GGX-Session": token,
    };

    // Unauthenticated rejected (401)
    const unauth = await worker.fetch(new Request("https://worker.test/api/locale/id/index"), env);
    assert.equal(unauth.status, 401);

    // Before locale push: returns 200 { available: false } cleanly (no 404 console spam)
    const preIdx = await worker.fetch(new Request("https://worker.test/api/locale/ja/index", { headers: hdrs }), env);
    assert.equal(preIdx.status, 200);
    assert.equal((await preIdx.json()).available, false);

    const preSc = await worker.fetch(new Request("https://worker.test/api/locale/ja/scene/10010101", { headers: hdrs }), env);
    assert.equal(preSc.status, 200);
    assert.equal((await preSc.json()).available, false);

    // Seed published isolated Indonesian overlay in ggx-private/locales/id/
    const tver = "20261225T130000Z_id_abcd1234";
    store.set("/ggx-private/locales/id/latest.json", JSON.stringify({ translationVersion: tver, lang: "id" }));
    store.set(`/ggx-private/locales/id/releases/${tver}/index_overlay.json.gz`, JSON.stringify({ v: 1, lang: "id", speakerMap: { Commander: "Komandan" }, domains: {} }));
    store.set(`/ggx-private/locales/id/releases/${tver}/idx/scenes.json`, JSON.stringify({ "40000102": "hcg_blob_id.json" }));
    store.set(`/ggx-private/locales/id/releases/${tver}/idx/talks.json`, JSON.stringify({ "100001": "talk_blob_id.json" }));

    const liveIdx = await worker.fetch(new Request("https://worker.test/api/locale/id/index", { headers: hdrs }), env);
    assert.equal(liveIdx.status, 200);
    assert.equal(liveIdx.headers.get("content-encoding"), "gzip");
    assert.equal(liveIdx.headers.get("x-ggx-locale-version"), tver);

    const liveSc = await worker.fetch(new Request("https://worker.test/api/locale/id/scene/40000102", { headers: hdrs }), env);
    assert.equal(liveSc.status, 200);
    const scJson = await liveSc.json();
    assert.equal(scJson.available, true);
    assert.equal(scJson.blob, "hcg_blob_id.json");

    const missSc = await worker.fetch(new Request("https://worker.test/api/locale/id/scene/99999999", { headers: hdrs }), env);
    assert.equal(missSc.status, 200);
    assert.equal((await missSc.json()).available, false);

    const liveTk = await worker.fetch(new Request("https://worker.test/api/locale/id/talk/100001", { headers: hdrs }), env);
    assert.equal(liveTk.status, 200);
    assert.equal((await liveTk.json()).blob, "talk_blob_id.json");
  });
});

test("Home Banner avatar/hero consistency, safe non-adult visuals, and multi-owner Memory Card modal logic", () => {
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const cloudSrc = fs.readFileSync(new URL("../web/cloud_adapter.js", import.meta.url), "utf8");

  // 1. Home Banner pickAvatarKey prefers SSR variant iconKey & pickHeroVisual never selects adult TCBX/TSTX
  const sliderBlock = appSrc.slice(appSrc.indexOf("function _renderHomeSquadSlider"), appSrc.indexOf("for (const [teamName, members] of byTeam.entries())"));
  assert.ok(sliderBlock.length > 200, "_renderHomeSquadSlider helper block must exist");
  assert.equal(sliderBlock.includes("heroVar.iconKey"), true, "pickAvatarKey must prefer primary SSR variant iconKey");
  assert.equal(sliderBlock.includes('i.prefix === "TMB" && i.group === "char" && !i.isAdult'), true, "pickHeroVisual must fall back to safe non-adult TMB char art for variants=[] characters");
  assert.equal(sliderBlock.includes('(i.prefix === "TCBX" || i.prefix === "TSTX")'), false, "pickHeroVisual must never pick adult TCBX/TSTX for Home Banner");

  // 2. Boot preloader matches safe Home Banner avatar + hero art (no TCBX/TSTX preloads)
  const bootBlock = cloudSrc.slice(cloudSrc.indexOf("function _collectInitialBootImageKeys"), cloudSrc.indexOf("async function ensureBoot"));
  assert.ok(bootBlock.length > 200, "_collectInitialBootImageKeys block must exist");
  assert.equal(bootBlock.includes("heroVar?.iconKey"), true, "boot preload must include primary SSR variant iconKey");
  assert.equal(bootBlock.includes('i.prefix === "TMB" && i.group === "char" && !i.isAdult'), true, "boot preload must include safe TMB char key art");
  assert.equal(bootBlock.includes('i.prefix === "TCBX" || i.prefix === "TSTX"'), false, "boot preload must not preload adult TCBX/TSTX");

  // 3. openCharacterHub preloads variant iconKey/cardArtKey & memoryCard artKey (not stale avatarKey/imageKey)
  const hubBlock = appSrc.slice(appSrc.indexOf("function openCharacterHub"), appSrc.indexOf("const squadMembers = state.index.characterHubs.filter"));
  assert.equal(hubBlock.includes("v?.iconKey"), true, "openCharacterHub must preload v.iconKey");
  assert.equal(hubBlock.includes("m?.artKey"), true, "openCharacterHub must preload m.artKey");
  assert.equal(hubBlock.includes("v?.avatarKey"), false, "stale v.avatarKey preload typo must be gone");
  assert.equal(hubBlock.includes("m?.imageKey"), false, "stale m.imageKey preload typo must be gone");

  // 4. openMemoryCardDetail resolves all owners / duoLabel instead of blindly printing clicked hub.name
  const mcStart = appSrc.indexOf("function openMemoryCardDetail");
  const mcModalBlock = appSrc.slice(mcStart, appSrc.indexOf("const stSec = $(\"#cd-stats-section\")", mcStart));
  assert.ok(mcModalBlock.length > 200, "openMemoryCardDetail block must exist");
  assert.equal(mcModalBlock.includes("isMultiOwner"), true, "openMemoryCardDetail must detect multi-owner / duo cards");
  assert.equal(mcModalBlock.includes("mc.duoLabel"), true, "openMemoryCardDetail must honor mc.duoLabel");
  assert.equal(mcModalBlock.includes("card.duoMemory"), true, "openMemoryCardDetail must tag multi-owner duo cards cleanly");
});

test("Dark Mode active states, softened borders, music fullscreen transitions, and natural Indonesian UI labels", () => {
  const cssSrc = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const idPack = JSON.parse(fs.readFileSync(new URL("../web/locales/id.json", import.meta.url), "utf8"));

  // Dark Mode active/selected states & softened divider borders
  assert.equal(cssSrc.includes('html[data-theme="dark"] .anim-btn.active'), true, "Spine anim-btn active dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .sub-chips .chip.active'), true, "Gallery sub-chip active dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .ep-part-btn.active'), true, "Episodes part active dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .sd-holo-tab.active'), true, "Smart Device tab active dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .about-legal-points'), true, "About divider border dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .wiki-cr-legal'), true, "Copyright divider border dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .tile-head'), true, "Spine tile divider dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .gallery-sub-row'), true, "Gallery sub-row divider dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .picker-track-row'), true, "Picker track border dark style expected");
  assert.equal(cssSrc.includes('html[data-theme="dark"] .adv-log-actions'), true, "ADV log actions dark style expected");

  // Music Player fullscreen open/close transition
  assert.equal(appSrc.includes("_bgmFsCloseTimer"), true, "cancellable close timer expected");
  assert.equal(appSrc.includes("void ov.offsetWidth"), true, "forced reflow before open transition expected");
  assert.equal(appSrc.includes('ov.addEventListener("transitionend"'), true, "transitionend cleanup on close expected");

  // Indonesian translation naturalness (no Sblm/Bktnya abbreviations, Save PNG localized)
  assert.equal(idPack.ui["scene.prevTop"], "◀ Sebelumnya");
  assert.equal(idPack.ui["scene.nextTop"], "Berikutnya ▶");
  assert.equal(idPack.ui["spine.savePng"], "Simpan PNG");
  assert.equal(idPack.ui["scene.savePng"], "Simpan PNG");
  for (const [k, v] of Object.entries(idPack.ui)) {
    assert.equal(/\b(sblm|bktnya|sblmnya|brkt)\b/i.test(v), false, `Abbreviated nav term found in id.json[${k}]: ${v}`);
    assert.equal(/\bskuad\b/i.test(v), false, `Expected 'Skuat' instead of 'Skuad' in id.json[${k}]: ${v}`);
  }
  assert.equal(appSrc.includes('label: "Home",'), false, "No hardcoded English Home breadcrumb labels should remain");
});

test("ADV shot emotions preserve exact BoneFollower X and Smart Device waits until assets load", () => {
  const vfxSrc = fs.readFileSync(new URL("../web/vfx_engine.js", import.meta.url), "utf8");
  const htmlSrc = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const cssSrc = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

  // ADV shot emotions must NOT apply sideReachPx + 0.04*W left clamp (which pushes left-temple emotions across the face)
  assert.equal(vfxSrc.includes("const shotMinOx = 12 * (W / 1920);"), true, "vfx_engine must preserve left-temple BoneFollower X for ADV shot emotions");
  assert.equal(vfxSrc.includes("(isShot ? 0.04 : 0.025) * W"), false, "oversized 0.04*W horizontal margin must not exist for full-width shot canvas");

  // Smart Device waiting state hides tablet shell behind Zartum loader until UI chrome + initial portraits decode
  assert.equal(htmlSrc.includes('id="sd-stage-loader"'), true, "Smart Device stage loader element expected");
  assert.equal(htmlSrc.includes('class="sd-tablet-unit is-loading" id="talk-device-shell"'), true, "Smart Device shell must start in is-loading state");
  assert.equal(cssSrc.includes(".sd-tablet-unit.is-loading"), true, "CSS must hide Smart Device shell while is-loading");
  assert.equal(appSrc.includes("SMART_DEVICE_UI_ASSETS"), true, "app.js must preload Smart Device UI frame/chrome assets");
  assert.equal(appSrc.includes("function _ensureSmartDeviceReady"), true, "app.js must gate Smart Device reveal on _ensureSmartDeviceReady");
});

test("Layered selection guard and click-safe scene cursor auto-hide", () => {
  const cssSrc = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

  // 3-layer CSS selection guard: Layer 3 global base + raw text allowlist, Layer 2 buttons, Layer 1 images
  assert.equal(cssSrc.includes("LAYERED SELECTION GUARD"), true, "Layered selection guard section expected in styles.css");
  assert.equal(/button,\r?\nbutton \*,/.test(cssSrc), true, "Layer 2 must disable selection inside all buttons");
  assert.equal(/img,\r?\npicture,\r?\nsvg,\r?\ncanvas,/.test(cssSrc), true, "Layer 1 must disable image/media selection & drag");
  assert.equal(cssSrc.includes("#vn-stage.stage-cursor-hidden"), true, "Windowed scene stage cursor-hide rule expected");

  // JS drag/select guards
  assert.equal(appSrc.includes('document.addEventListener("dragstart"'), true, "JS dragstart guard for images/buttons expected");
  assert.equal(appSrc.includes('document.addEventListener("selectstart"'), true, "JS selectstart guard for images/buttons expected");

  // Cursor auto-hide must NOT wake cursor or reset timer on stationary clicks
  const ctrlStart = appSrc.indexOf("const _fsCursorCtrl = (() => {");
  const ctrlEnd = appSrc.indexOf("return { sync };", ctrlStart);
  const ctrlBlock = appSrc.slice(ctrlStart, ctrlEnd);
  assert.ok(ctrlBlock.length > 500, "_fsCursorCtrl block must exist");
  assert.equal(ctrlBlock.includes('addEventListener("pointerdown", onPointerActivity'), false, "pointerdown must not wake cursor via onPointerActivity");
  assert.equal(ctrlBlock.includes('addEventListener("pointerdown", onPointerDown'), true, "pointerdown must use click-safe onPointerDown handler");
  assert.equal(ctrlBlock.includes("if (!isHidden && !timer)"), true, "stationary clicks must preserve hidden state and running countdown");
  assert.equal(ctrlBlock.includes("WAKE_MOVE_PX"), true, "cursor wake must ignore tiny click micro-jitter");
});

test("Save PNG ADV shadows match live browser 13-layer CSS text-shadow stacks", () => {
  const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const cssSrc = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");

  const spkMatch = appSrc.match(/const ADV_SPEAKER_SHADOW_LAYERS\s*=\s*(\[[\s\S]*?\]);/);
  const bodyMatch = appSrc.match(/const ADV_BODY_SHADOW_LAYERS\s*=\s*(\[[\s\S]*?\]);/);
  assert.ok(spkMatch, "ADV_SPEAKER_SHADOW_LAYERS must be defined in web/app.js");
  assert.ok(bodyMatch, "ADV_BODY_SHADOW_LAYERS must be defined in web/app.js");
  const spkLayers = new Function(`return (${spkMatch[1]});`)();
  const bodyLayers = new Function(`return (${bodyMatch[1]});`)();
  assert.equal(spkLayers.length, 13, "Speaker/Team shadow stack must replicate all 13 CSS text-shadow layers");
  assert.equal(bodyLayers.length, 13, "Dialogue body shadow stack must replicate all 13 CSS text-shadow layers");

  // Verify key signature values stay in sync with live CSS
  assert.equal(cssSrc.includes("0 0.042em 0.18em rgba(0, 0, 0, 0.86)"), true);
  assert.deepEqual(bodyLayers[12], [0, 0.042, 0.18, "rgba(0, 0, 0, 0.86)"]);
  assert.equal(cssSrc.includes("0 0.0275em 0.12em rgba(0, 0, 0, 0.74)"), true);
  assert.deepEqual(spkLayers[12], [0, 0.0275, 0.12, "rgba(0, 0, 0, 0.74)"]);

  // Verify captureStageNative1080 wires both shadow stacks and stage drop-shadows
  assert.equal(appSrc.includes("shadowLayers: ADV_SPEAKER_SHADOW_LAYERS"), true);
  assert.equal(appSrc.includes("shadowLayers: ADV_BODY_SHADOW_LAYERS"), true);
  assert.equal(appSrc.includes('ctx.shadowColor = "rgba(6, 16, 36, 0.45)"'), true, "Cockpit box drop-shadow expected in capture");
  assert.equal(appSrc.includes('ctx.shadowColor = "rgba(0, 0, 0, 0.55)"'), true, "ADV item drop-shadow expected in capture");
});
