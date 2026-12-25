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
    GITHUB_DISPATCH_TOKEN: "ghp_mock",
    ADMIN_BYPASS_TOKEN: "admin-secret-xyz",
    MAX_DELTA_FILES: "100",
    MAX_DELTA_BYTES: "524288000",
  };
}

function withMockFetch(fn) {
  const store = new Map();
  let ghDispatches = 0;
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
      return new Response(null, { status: 204 });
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
    .then(() => fn({ store, getGhDispatches: () => ghDispatches, getR2Puts: () => r2Puts }))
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

test("Rate scoring separates normal load from bulk save and flags suspects", async () => {
  await withMockFetch(async ({ store, getR2Puts }) => {
    const env = makeMockEnv();
    const normalIp = "203.0.113.21";
    const scraperIp = "203.0.113.99";

    // Mint session for normal user (0 Turnstile friction)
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

    // Normal user loads 150 images + 200 audio + 10 scenes & saves 5 files -> Tier 0 normal, 0 R2 writes!
    const auditEvents = [
      ...Array.from({ length: 40 }, (_, i) => ({ bucket: "img", key: `ICV/100${i}` })),
      ...Array.from({ length: 30 }, (_, i) => ({ bucket: "audio", key: `ASA/1/${i}.ogg` })),
      ...Array.from({ length: 5 }, (_, i) => ({ bucket: "scene", key: `scene/${i}` })),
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

    for (let i = 0; i < 5; i++) {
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
          body: JSON.stringify({ key: `ICV/100${i}`, kind: "image", dwellMs: 4000, listIdx: i * 3 }),
        }),
        env
      );
      assert.equal(dlRes.status, 200);
      const d = await dlRes.json();
      assert.equal(d.tier, "normal");
    }
    // Normal visitor stays at 0 R2 Class A writes!
    assert.equal(getR2Puts(), 0);

    // Canary key triggers immediate block & flag
    const sRes2 = await worker.fetch(
      new Request("https://worker.test/api/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://ggxview.pages.dev",
          "CF-Connecting-IP": scraperIp,
          "User-Agent": "Mozilla/5.0 DisguisedScraper",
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
          "User-Agent": "Mozilla/5.0 DisguisedScraper",
          "X-GGX-Session": scraperTok,
        },
        body: JSON.stringify({ key: "ICV/__canary_990001", kind: "image" }),
      }),
      env
    );
    assert.equal(canaryRes.status, 403);
    assert.ok(store.has("/ggx-private/abuse/suspects_summary.json"));

    // Admin endpoint rejects unauthorized callers (401) and lists flagged scraper for admin (200)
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

test("evaluateRiskProfile accurately distinguishes high passive VIEW from disguised slow SAVE", () => {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);

  // Normal enthusiastic VN reader: 500 img, 900 audio, 40 spine, 25 scene, 12 saves -> normal!
  const fan = {
    days: { [today]: { save: 12, img: 500, spine: 40, audio: 900, scene: 25, lightbox: 35 } },
    save1h: 6,
    burst1m: { save: 1, img: 20, spine: 2, audio: 15, scene: 1 },
    maxSeqStreak: 5,
    saveIntervals: [15000, 42000, 9000],
    instantSaves: 0,
    sessionMints1h: 1,
    asn: 7713,
    canaryHits: 0,
  };
  const fanEv = evaluateRiskProfile(fan, now);
  assert.equal(fanEv.tier, "normal");

  // Slow disguised 1-by-1 saver: 90 saves in 24h, sequential gallery walk, high save ratio -> flagged_scraper!
  const slowScraper = {
    days: { [today]: { save: 90, img: 120, spine: 5, audio: 0, scene: 0, lightbox: 100 } },
    save1h: 20,
    burst1m: { save: 2, img: 5, spine: 0, audio: 0, scene: 0 },
    maxSeqStreak: 25,
    saveIntervals: Array.from({ length: 16 }, () => 5000),
    instantSaves: 0,
    sessionMints1h: 1,
    asn: 7713,
    canaryHits: 0,
  };
  const slowEv = evaluateRiskProfile(slowScraper, now);
  assert.ok(slowEv.tier === "flagged_scraper" || slowEv.tier === "blocked");
  assert.ok(slowEv.tags.includes("slow_bulk_saver_high"));
  assert.ok(slowEv.tags.includes("high_save_ratio"));
  assert.ok(slowEv.tags.includes("sequential_enum"));
  assert.ok(slowEv.tags.includes("robotic_cadence"));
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
