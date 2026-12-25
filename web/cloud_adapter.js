/**
 * GGXView Cloud Client & Import Adapter.
 */
(function () {
  "use strict";

  const cfg = window.GGX_CONFIG || {};
  const isCloud = true;

  const ASSETS_BASE = String(cfg.assetsBaseUrl || "https://assets.ggxview.cc").replace(/\/+$/, "");
  const API_BASE = String(cfg.apiBaseUrl || "https://api.ggxview.cc").replace(/\/+$/, "");
  const TURNSTILE_SITE_KEY = String(cfg.turnstileSiteKey || "").trim();

  const _t = (key, fallback = "", vars = null) => {
    if (window.GGXLocale && typeof window.GGXLocale.ui === "function") {
      return window.GGXLocale.ui(key, fallback, vars);
    }
    let out = String(fallback || key);
    if (vars && typeof vars === "object") {
      for (const [vk, vv] of Object.entries(vars)) {
        out = out.replace(new RegExp(`\\{${vk}\\}`, "g"), String(vv));
      }
    }
    return out;
  };

  const origFetch = window.fetch.bind(window);

  const state = {
    isCloud,
    version: "",
    latest: null,
    bootPromise: null,
    regImages: {},
    regSpine: {},
    regAudio: {},
    regDirect: {},
    regScenes: {},
    regTalks: {},
    missingImages: new Set(),
    missingAudio: new Set(),
    missingDirect: new Set(),
  };

  // ==================== SESSION & DOWNLOAD CONTROLLER ====================

  const SESSION_STORAGE_KEY = "ggx_sess_v1";
  let _sessionToken = "";
  let _sessionExpMs = 0;
  let _sessionPromise = null;

  function _loadStoredSession() {
    if (_sessionToken && _sessionExpMs - Date.now() > 60000) return _sessionToken;
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.token && Number(parsed.expMs || 0) - Date.now() > 60000) {
          _sessionToken = String(parsed.token);
          _sessionExpMs = Number(parsed.expMs);
          return _sessionToken;
        }
      }
    } catch (_) {}
    return "";
  }

  function _saveStoredSession(token, expiresInSec) {
    _sessionToken = String(token || "");
    _sessionExpMs = Date.now() + Math.max(60, Number(expiresInSec || 1800)) * 1000;
    try {
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({ token: _sessionToken, expMs: _sessionExpMs })
      );
    } catch (_) {}
  }

  function _clearStoredSession() {
    _sessionToken = "";
    _sessionExpMs = 0;
    try {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch (_) {}
  }

  async function ensureSession(forceRefresh = false, turnstileToken = "") {
    if (!isCloud || !API_BASE) return "";
    if (!forceRefresh) {
      const existing = _loadStoredSession();
      if (existing) return existing;
    }
    if (_sessionPromise && !turnstileToken) return _sessionPromise;

    const p = (async () => {
      try {
        const res = await origFetch(`${API_BASE}/api/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(turnstileToken ? { turnstileToken } : {}),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data && data.ok && data.token) {
          _saveStoredSession(data.token, data.expiresIn || 1800);
          return _sessionToken;
        }
        if (res.status === 403 && data?.action === "turnstile_required" && !turnstileToken) {
          const tsTok = await _promptTurnstileModal(
            _t("cloud.turnstile.browseSub", "Please complete verification to continue browsing.")
          );
          if (tsTok) {
            const retry = await origFetch(`${API_BASE}/api/session`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ turnstileToken: tsTok }),
            });
            const rData = await retry.json().catch(() => ({}));
            if (retry.ok && rData && rData.ok && rData.token) {
              _saveStoredSession(rData.token, rData.expiresIn || 1800);
              return _sessionToken;
            }
          }
        }
      } catch (_) {}
      return "";
    })();

    if (!turnstileToken) {
      _sessionPromise = p;
      p.finally(() => {
        if (_sessionPromise === p) _sessionPromise = null;
      });
    }
    return p;
  }

  // Silently refresh session token before expiry while tab stays open
  if (typeof window !== "undefined") {
    setInterval(() => {
      if (document.visibilityState === "visible" && _sessionExpMs && _sessionExpMs - Date.now() < 5 * 60 * 1000) {
        ensureSession(true);
      }
    }, 5 * 60 * 1000);
  }

  async function _workerAuthedFetch(pathAndQuery, init = {}) {
    let tok = await ensureSession(false);
    const buildInit = (t) => ({
      ...init,
      headers: {
        ...(init.headers || {}),
        ...(t ? { "X-GGX-Session": t } : {}),
      },
    });
    let res = await origFetch(`${API_BASE}${pathAndQuery}`, buildInit(tok));
    if (res.status === 401) {
      _clearStoredSession();
      tok = await ensureSession(true);
      if (tok) {
        res = await origFetch(`${API_BASE}${pathAndQuery}`, buildInit(tok));
      }
    }
    return res;
  }

  function trackAssetView() {
    // Passive view telemetry disabled so bulk browsing stays zero-friction and avoids extra Worker calls
  }

  function _showGuardToast(message, isError = false) {
    let el = document.getElementById("ggx-guard-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "ggx-guard-toast";
      el.style.cssText =
        "position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:10050;" +
        "padding:10px 18px;border-radius:10px;font-size:13px;font-weight:700;" +
        "box-shadow:0 8px 24px rgba(0,0,0,0.28);max-width:90vw;text-align:center;" +
        "transition:opacity 0.2s ease;pointer-events:none;";
      document.body.appendChild(el);
    }
    el.style.background = isError ? "#9e1c40" : "#12427d";
    el.style.color = "#ffffff";
    el.textContent = message;
    el.style.opacity = "1";
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.style.opacity = "0";
    }, 3600);
  }

  function _ensureTurnstileScript() {
    if (window.turnstile) return Promise.resolve(true);
    return new Promise((resolve) => {
      const existing = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
      if (existing) {
        if (window.turnstile) return resolve(true);
        existing.addEventListener("load", () => resolve(Boolean(window.turnstile)), { once: true });
        existing.addEventListener("error", () => resolve(false), { once: true });
        return;
      }
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.onload = () => resolve(Boolean(window.turnstile));
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
  }

  function _promptTurnstileModal(subtitle = "") {
    if (!TURNSTILE_SITE_KEY) return Promise.resolve("");
    const effectiveSubtitle = subtitle || _t("cloud.turnstile.sub", "Please complete verification to continue saving files.");
    return new Promise(async (resolve) => {
      const ok = await _ensureTurnstileScript();
      if (!ok || !window.turnstile) return resolve("");

      let overlay = document.getElementById("ggx-stepup-modal");
      if (overlay) overlay.remove();

      const isDark = document.documentElement.dataset.theme === "dark";
      overlay = document.createElement("div");
      overlay.id = "ggx-stepup-modal";
      overlay.style.cssText =
        "position:fixed;inset:0;z-index:10040;background:rgba(6,14,28,0.72);" +
        "display:flex;align-items:center;justify-content:center;padding:16px;";
      overlay.innerHTML = `
        <div style="background:${isDark ? "#121f36" : "#ffffff"};color:${isDark ? "#e6f0ff" : "#12253f"};border:1.5px solid ${isDark ? "#29436b" : "#cfe0f4"};border-radius:14px;padding:20px 22px;max-width:380px;width:100%;box-shadow:0 18px 48px rgba(0,0,0,0.42);text-align:center;">
          <div id="ggx-stepup-title" style="font-size:16px;font-weight:800;margin-bottom:6px;"></div>
          <div id="ggx-stepup-sub" style="font-size:13px;color:${isDark ? "#94add0" : "#4a607a"};margin-bottom:14px;"></div>
          <div id="ggx-stepup-widget" style="display:flex;justify-content:center;min-height:68px;margin-bottom:12px;"></div>
          <button type="button" id="ggx-stepup-cancel" style="padding:7px 16px;border-radius:8px;border:1px solid ${isDark ? "#2c466e" : "#cad8ea"};background:${isDark ? "#182946" : "#f4f8fd"};color:${isDark ? "#dce9ff" : "#274469"};font-weight:700;cursor:pointer;"></button>
        </div>
      `;
      document.body.appendChild(overlay);
      const titleEl = overlay.querySelector("#ggx-stepup-title");
      if (titleEl) titleEl.textContent = _t("cloud.turnstile.title", "Verification Required");
      const subEl = overlay.querySelector("#ggx-stepup-sub");
      if (subEl) subEl.textContent = effectiveSubtitle;
      const cancelEl = overlay.querySelector("#ggx-stepup-cancel");
      if (cancelEl) cancelEl.textContent = _t("modal.cancel", "Cancel");

      let settled = false;
      let widgetId = null;
      const done = (tok) => {
        if (settled) return;
        settled = true;
        if (widgetId !== null && window.turnstile) {
          try { window.turnstile.remove(widgetId); } catch (_) {}
        }
        overlay.remove();
        resolve(tok || "");
      };

      overlay.querySelector("#ggx-stepup-cancel")?.addEventListener("click", () => done(""));
      overlay.addEventListener("click", (ev) => {
        if (ev.target === overlay) done("");
      });

      try {
        widgetId = window.turnstile.render(overlay.querySelector("#ggx-stepup-widget"), {
          sitekey: TURNSTILE_SITE_KEY,
          theme: isDark ? "dark" : "light",
          callback: (tok) => done(tok),
          "error-callback": () => done(""),
        });
      } catch (_) {
        done("");
      }
    });
  }

  async function requestProtectedDownload(meta = {}) {
    if (!isCloud || !API_BASE) return { allowed: true };

    const sendReq = async (sessTok, turnstileTok = "") => {
      return origFetch(`${API_BASE}/api/media/download`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(sessTok ? { "X-GGX-Session": sessTok } : {}),
        },
        body: JSON.stringify({
          key: String(meta.key || meta.filename || ""),
          kind: String(meta.kind || "image"),
          filename: String(meta.filename || ""),
          dwellMs: Number(meta.dwellMs || 0),
          listIdx: typeof meta.listIdx === "number" ? meta.listIdx : -1,
          ...(turnstileTok ? { turnstileToken: turnstileTok } : {}),
        }),
      });
    };

    try {
      let tok = await ensureSession(false);
      if (!tok) return { allowed: true };

      let res = await sendReq(tok);
      if (res.status === 401) {
        _clearStoredSession();
        tok = await ensureSession(true);
        if (!tok) return { allowed: true };
        res = await sendReq(tok);
      }

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) return { allowed: true, data };

      if (res.status === 403 && data.action === "turnstile_required") {
        const tsTok = await _promptTurnstileModal(
          _t("cloud.turnstile.downloadSub", "Please verify you are human to continue downloading.")
        );
        if (!tsTok) {
          _showGuardToast(_t("cloud.download.cancelled", "Download cancelled."), false);
          return { allowed: false, reason: "cancelled" };
        }
        const retryRes = await sendReq(tok, tsTok);
        const retryData = await retryRes.json().catch(() => ({}));
        if (retryRes.ok && retryData.ok) return { allowed: true, data: retryData };
        if (retryData.action === "cooldown") {
          _showGuardToast(
            _t("cloud.download.cooldown", "Please wait {sec}s before saving another file.", { sec: retryData.retryAfterSec || 45 }),
            true
          );
          return { allowed: false, reason: "cooldown" };
        }
        _showGuardToast(_t("cloud.download.limitReached", "Download limit reached. Please try again later."), true);
        return { allowed: false, reason: retryData.action || "denied" };
      }

      if (res.status === 429 && data.action === "cooldown") {
        _showGuardToast(
          _t("cloud.download.cooldown", "Please wait {sec}s before saving another file.", { sec: data.retryAfterSec || 45 }),
          true
        );
        return { allowed: false, reason: "cooldown" };
      }

      if (res.status === 429 || res.status === 403) {
        _showGuardToast(_t("cloud.download.limitReached", "Download limit reached. Please try again later."), true);
        return { allowed: false, reason: data.action || "blocked" };
      }

      return { allowed: true };
    } catch (_) {
      return { allowed: true };
    }
  }

  // ==================== BATCH RESOLVER & BOOTSTRAP ====================

  function blobUrl(blobName) {
    return `${ASSETS_BASE}/blobs/${encodeURIComponent(blobName)}`;
  }

  const _inFlightResolve = new Map(); // `${bucket}:${key}` -> Promise

  async function _preloadBucket(bucket, keys) {
    if (!isCloud || !Array.isArray(keys) || keys.length === 0) return;
    const reg =
      bucket === "img" ? state.regImages : bucket === "audio" ? state.regAudio : state.regDirect;
    const missing =
      bucket === "img" ? state.missingImages : bucket === "audio" ? state.missingAudio : state.missingDirect;

    const needed = [];
    const seen = new Set();
    const waitPromises = [];
    for (const raw of keys) {
      let k = String(raw || "").trim();
      if (!k) continue;
      if (bucket === "direct") k = k.replace(/\\/g, "/").replace(/^\/+/, "");
      if (seen.has(k) || reg[k] || missing.has(k)) continue;
      seen.add(k);
      const flightKey = `${bucket}:${k}`;
      if (_inFlightResolve.has(flightKey)) {
        waitPromises.push(_inFlightResolve.get(flightKey));
      } else {
        needed.push(k);
      }
    }

    if (needed.length > 0) {
      // Keep audio chunks <=24 so cold-cache shard fetches stay well under Worker 50-subrequest cap
      const chunkSize = bucket === "audio" ? 24 : 120;
      const chunks = [];
      for (let i = 0; i < needed.length; i += chunkSize) {
        chunks.push(needed.slice(i, i + chunkSize));
      }

      const runChunk = async (chunk) => {
        try {
          const res = await _workerAuthedFetch("/api/media/resolve", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ bucket, keys: chunk }),
          });
          if (!res.ok) return;
          const data = await res.json();
          const map = (data && data.map) || {};
          for (const k of chunk) {
            if (map[k]) {
              reg[k] = map[k];
            } else {
              missing.add(k);
            }
          }
        } catch (_) {}
      };

      // Run up to 4 chunks concurrently for snappy bulk loading (e.g. Collectibles & Gallery)
      let idx = 0;
      const batchPromise = Promise.all(
        Array.from({ length: Math.min(4, chunks.length) }, async () => {
          while (idx < chunks.length) {
            const c = chunks[idx++];
            await runChunk(c);
          }
        })
      );

      for (const k of needed) {
        _inFlightResolve.set(`${bucket}:${k}`, batchPromise);
      }
      try {
        await batchPromise;
      } finally {
        for (const k of needed) {
          _inFlightResolve.delete(`${bucket}:${k}`);
        }
      }
    }

    if (waitPromises.length > 0) {
      await Promise.allSettled(waitPromises);
    }
  }

  function preloadImages(keys) {
    return _preloadBucket("img", keys);
  }

  function preloadAudio(keys) {
    return _preloadBucket("audio", keys);
  }

  function preloadDirect(rels) {
    return _preloadBucket("direct", rels);
  }

  function _collectInitialBootImageKeys(uiIndex) {
    const keys = [
      "TAB/10010",
      "Local/Ui Textures/attribute_aggressive.png",
      "Local/Ui Textures/attribute_smart.png",
      "Local/Ui Textures/attribute_shy.png",
      "Local/Ui Textures/attribute_cute.png",
      "Local/Ui Textures/attribute_comical.png",
      "Local/Ui Textures/attribute_clever.png",
    ];
    for (const tm of uiIndex?.namedCategories?.teams || []) {
      if (tm?.emblemKey) keys.push(tm.emblemKey);
      if (tm?.logoKey) keys.push(tm.logoKey);
    }
    const hubs = uiIndex?.characterHubs || [];
    const isSafeHero = (k) => Boolean(k && !/^(TCBX|TSTX)\//i.test(String(k)));
    for (const h of hubs) {
      if (h?.avatarKey) keys.push(h.avatarKey);
      if (h?.coverImage) keys.push(h.coverImage);
      if (h?.nameplateKey) keys.push(h.nameplateKey);
      if (h?.emblemKey) keys.push(h.emblemKey);
      if (h?.logoKey) keys.push(h.logoKey);
      const variants = h?.variants || [];
      const heroVar =
        variants.find((v) => v && v.iconKey && v.keyArtKey && isSafeHero(v.keyArtKey)) ||
        variants.find((v) => v && v.iconKey);
      if (heroVar?.iconKey) keys.push(heroVar.iconKey);
      const ics = (h?.illustrations || []).find((i) => i && i.prefix === "ICS");
      if (ics?.key) keys.push(ics.key);
      const safeVarKa = variants.find((v) => v && v.keyArtKey && isSafeHero(v.keyArtKey));
      if (safeVarKa?.keyArtKey) {
        keys.push(safeVarKa.keyArtKey);
      } else {
        const safeCharTmbs = (h?.illustrations || []).filter(
          (i) => i && i.prefix === "TMB" && i.group === "char" && !i.isAdult && isSafeHero(i.key)
        );
        const heroTmb = (h?.baseId && safeCharTmbs.find((i) => i.key === `TMB/${h.baseId}301`)) || safeCharTmbs[0];
        if (heroTmb?.key) keys.push(heroTmb.key);
      }
    }
    return keys;
  }

  async function ensureBoot() {
    if (!isCloud) return null;
    if (state.bootPromise) return state.bootPromise;

    state.bootPromise = (async () => {
      const idxRes = await _workerAuthedFetch("/api/index", { method: "GET" });
      if (!idxRes.ok) throw new Error(`HTTP ${idxRes.status} for /api/index`);
      const relVer = idxRes.headers.get("X-GGX-Release") || "";
      const pubAt = idxRes.headers.get("X-GGX-Published-At") || "";
      const uiIndex = await idxRes.json();

      state.version = relVer;
      state.latest = { version: relVer, publishedAt: pubAt };

      const bootImgKeys = _collectInitialBootImageKeys(uiIndex);
      await preloadImages(bootImgKeys);

      const heroBlob = state.regImages["TAB/10010"];
      if (heroBlob) {
        document.documentElement.style.setProperty("--ggx-hero-bg", `url("${blobUrl(heroBlob)}")`);
      }
      return uiIndex;
    })().catch((err) => {
      state.bootPromise = null;
      throw err;
    });
    return state.bootPromise;
  }

  async function ensureAudioRegistry() {
    if (!isCloud) return null;
    await ensureBoot();
    return state.regAudio;
  }

  async function ensureDirectRegistry() {
    if (!isCloud) return null;
    await ensureBoot();
    return state.regDirect;
  }

  /**
   * Exact JS port of server/indexer.py:resolve_persistent_audio(key) against local cache
   */
  function resolvePersistentAudio(key) {
    const map = state.regAudio;
    if (!map || !key) return null;
    const k = String(key);
    const kLow = k.toLowerCase();
    const hasAudioExt = kLow.endsWith(".ogg") || kLow.endsWith(".wav") || kLow.endsWith(".m4a");
    const cands = [k];
    if (k.startsWith("c") && k.includes("/")) {
      cands.push(`ASCM/${k.slice(1)}`);
      if (!hasAudioExt) cands.push(`ASCM/${k.slice(1)}.ogg`);
    }
    cands.push(
      `ASA/${k}`,
      `ASASE/${k}`,
      `SE/${k}`,
      `ASS/${k}`,
      `ASCM/${k}`,
      `Local/SoundEffects/${k}`
    );
    if (!hasAudioExt) {
      cands.push(
        `${k}.ogg`,
        `ASA/${k}.ogg`,
        `ASASE/${k}.ogg`,
        `SE/${k}.ogg`,
        `ASCM/${k}.ogg`,
        `Local/SoundEffects/${k}.ogg`,
        `ASS/${k}.ogg`,
        `${k}.wav`,
        `SE/${k}.wav`
      );
    }
    for (const cand of cands) {
      const entry = map[cand];
      if (!entry) continue;
      if (Array.isArray(entry)) {
        return { key: cand, blob: entry[0], durationSec: Number(entry[1] || 0) };
      }
      if (typeof entry === "string") {
        return { key: cand, blob: entry, durationSec: 0 };
      }
    }
    const candLow = new Set(cands.map((c) => c.toLowerCase()));
    for (const mk of Object.keys(map)) {
      if (!candLow.has(mk.toLowerCase())) continue;
      const entry = map[mk];
      if (Array.isArray(entry)) {
        return { key: mk, blob: entry[0], durationSec: Number(entry[1] || 0) };
      }
      if (typeof entry === "string") {
        return { key: mk, blob: entry, durationSec: 0 };
      }
    }
    return null;
  }

  function imgUrl(key) {
    if (!key) return "";
    if (!isCloud) return `/api/image?key=${encodeURIComponent(key)}`;
    const k = String(key);
    const blob = state.regImages[k];
    if (blob) return blobUrl(blob);
    if (state.missingImages.has(k)) return "";
    const tok = _loadStoredSession();
    return tok ? `${API_BASE}/m/i?k=${encodeURIComponent(k)}&t=${encodeURIComponent(tok)}` : "";
  }

  function audioUrl(key) {
    if (!key) return "";
    if (!isCloud) return `/api/audio?key=${encodeURIComponent(key)}`;
    const k = String(key);
    const hit = resolvePersistentAudio(k);
    if (hit && hit.blob) return blobUrl(hit.blob);
    if (state.missingAudio.has(k)) return "";
    const tok = _loadStoredSession();
    return tok ? `${API_BASE}/m/a?k=${encodeURIComponent(k)}&t=${encodeURIComponent(tok)}` : "";
  }

  function directUrl(rel) {
    if (!rel) return "";
    if (!isCloud) return `/api/direct?rel=${encodeURIComponent(rel)}`;
    const norm = String(rel).replace(/\\/g, "/").replace(/^\/+/, "");
    const blob = state.regDirect[norm];
    if (blob) return blobUrl(blob);
    if (state.missingDirect.has(norm)) return "";
    const tok = _loadStoredSession();
    return tok ? `${API_BASE}/m/d?k=${encodeURIComponent(norm)}&t=${encodeURIComponent(tok)}` : "";
  }

  function engineUrl(path) {
    if (!path) return "";
    const p = String(path).startsWith("/") ? String(path) : `/${path}`;
    if (!isCloud) return p;
    if (p.startsWith("/engine/")) return `${ASSETS_BASE}${p}`;
    return p;
  }

  function buildSpineManifestFromEntry(key, entry) {
    if (!entry || !entry.s || !entry.a) return null;
    const texMap = {};
    for (const [pageName, bname] of Object.entries(entry.t || {})) {
      if (pageName && bname) texMap[pageName] = blobUrl(bname);
    }
    const hasTexMap = Object.keys(texMap).length > 0;
    return {
      key,
      slug: key.replace(/[^A-Za-z0-9_-]+/g, "_"),
      skeletonUrl: blobUrl(entry.s),
      atlasUrl: blobUrl(entry.a),
      isBinary: Boolean(entry.b),
      premultipliedAlpha: Boolean(entry.p),
      textureMap: hasTexMap ? texMap : undefined,
      textureUrls: Object.values(texMap),
      spineVersion: "4.2",
    };
  }

  function makeJsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // Intercept /api/* and /engine/* fetch() calls in Cloud mode
  if (isCloud) {
    window.fetch = async function (input, init) {
      const rawUrl = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      let u;
      try {
        u = new URL(rawUrl, window.location.origin);
      } catch (_) {
        return origFetch(input, init);
      }

      if (u.origin === window.location.origin) {
        const p = u.pathname;

        if (p === "/api/index") {
          const uiIndex = await ensureBoot();
          return makeJsonResponse(uiIndex, 200);
        }

        if (p === "/api/spine") {
          await ensureBoot();
          const key = u.searchParams.get("key") || "";
          if (state.regSpine[key]) {
            const man = buildSpineManifestFromEntry(key, state.regSpine[key]);
            if (man) return makeJsonResponse(man, 200);
          }
          const res = await _workerAuthedFetch(`/api/media/spine?key=${encodeURIComponent(key)}`, { method: "GET" });
          if (!res.ok) return makeJsonResponse({ detail: `Spine not found: ${key}` }, res.status);
          const data = await res.json();
          if (!data || !data.entry) return makeJsonResponse({ detail: `Spine not found: ${key}` }, 404);
          state.regSpine[key] = data.entry;
          const man = buildSpineManifestFromEntry(key, data.entry);
          if (!man) return makeJsonResponse({ detail: `Spine invalid: ${key}` }, 404);
          return makeJsonResponse(man, 200);
        }

        if (p === "/api/audio-info") {
          await ensureBoot();
          const key = u.searchParams.get("key") || "";
          const cached = resolvePersistentAudio(key);
          if (cached) return makeJsonResponse({ key: cached.key, durationSec: cached.durationSec }, 200);
          const res = await _workerAuthedFetch(`/api/media/audio-info?key=${encodeURIComponent(key)}`, { method: "GET" });
          if (!res.ok) return makeJsonResponse({ detail: `Audio not found: ${key}` }, res.status);
          const data = await res.json();
          if (data && data.blob) {
            state.regAudio[data.key || key] = [data.blob, Number(data.durationSec || 0)];
            state.regAudio[key] = [data.blob, Number(data.durationSec || 0)];
          }
          return makeJsonResponse({ key: data.key || key, durationSec: Number(data.durationSec || 0) }, 200);
        }

        if (p === "/api/audio") {
          await ensureBoot();
          const key = u.searchParams.get("key") || "";
          await preloadAudio([key]);
          const hit = resolvePersistentAudio(key);
          if (!hit) return makeJsonResponse({ detail: `Audio not found: ${key}` }, 404);
          return origFetch(blobUrl(hit.blob), init);
        }

        if (p === "/api/image") {
          await ensureBoot();
          const key = u.searchParams.get("key") || "";
          await preloadImages([key]);
          const blob = state.regImages[key];
          if (!blob) return makeJsonResponse({ detail: `Image not found: ${key}` }, 404);
          return origFetch(blobUrl(blob), init);
        }

        if (p === "/api/direct") {
          await ensureBoot();
          const rel = (u.searchParams.get("rel") || "").replace(/\\/g, "/").replace(/^\/+/, "");
          await preloadDirect([rel]);
          const blob = state.regDirect[rel];
          if (!blob) return makeJsonResponse({ detail: `Direct file not found: ${rel}` }, 404);
          return origFetch(blobUrl(blob), init);
        }

        if (p.startsWith("/api/scene/")) {
          await ensureBoot();
          const sid = decodeURIComponent(p.slice("/api/scene/".length));
          let blob = state.regScenes[sid];
          if (!blob) {
            const res = await _workerAuthedFetch(`/api/media/scene/${encodeURIComponent(sid)}`, { method: "GET" });
            if (!res.ok) return makeJsonResponse({ detail: `Scene not found: ${sid}` }, res.status);
            const data = await res.json();
            blob = data?.blob || "";
            if (blob) state.regScenes[sid] = blob;
          }
          if (!blob) return makeJsonResponse({ detail: `Scene not found: ${sid}` }, 404);
          const scRes = await origFetch(blobUrl(blob), init);
          if (!scRes.ok) return scRes;
          const detail = await scRes.json();
          // Pre-resolve every image & audio referenced by this scene in batch -> direct R2 in VN player!
          const imgKeys = [];
          const audKeys = [];
          for (const bg of detail.discoveredBgs || []) if (bg) imgKeys.push(bg);
          for (const fr of detail.frames || []) {
            if (fr.bgKey) imgKeys.push(fr.bgKey);
            if (fr.item1?.imageKey) imgKeys.push(fr.item1.imageKey);
            if (fr.hiddenCharacter?.portraitKey) imgKeys.push(fr.hiddenCharacter.portraitKey);
            if (fr.bgmKey) audKeys.push(fr.bgmKey);
            if (fr.seKey) audKeys.push(fr.seKey);
            for (const vk of fr.voiceKeys || []) if (vk) audKeys.push(vk);
          }
          await Promise.all([preloadImages(imgKeys), preloadAudio(audKeys)]);
          return makeJsonResponse(detail, 200);
        }

        if (p.startsWith("/api/talk/")) {
          await ensureBoot();
          const tid = decodeURIComponent(p.slice("/api/talk/".length));
          let blob = state.regTalks[tid];
          if (!blob) {
            const res = await _workerAuthedFetch(`/api/media/talk/${encodeURIComponent(tid)}`, { method: "GET" });
            if (!res.ok) return makeJsonResponse({ detail: `Talk not found: ${tid}` }, res.status);
            const data = await res.json();
            blob = data?.blob || "";
            if (blob) state.regTalks[tid] = blob;
          }
          if (!blob) return makeJsonResponse({ detail: `Talk not found: ${tid}` }, 404);
          const tkRes = await origFetch(blobUrl(blob), init);
          if (!tkRes.ok) return tkRes;
          const detail = await tkRes.json();
          const avatarKeys = [];
          for (const m of detail.messages || []) {
            if (m?.senderAvatar) avatarKeys.push(m.senderAvatar);
          }
          for (const pt of detail.participants || []) {
            if (pt?.avatar) avatarKeys.push(pt.avatar);
          }
          await preloadImages(avatarKeys);
          return makeJsonResponse(detail, 200);
        }

        if (p.startsWith("/engine/")) {
          return origFetch(`${ASSETS_BASE}${p}`, init);
        }

        if (p === "/api/import/status") {
          return makeJsonResponse(
            {
              running: false,
              phase: "",
              progress: 0,
              cloudMode: true,
              lastImportAt: state.latest?.publishedAt || "",
            },
            200
          );
        }
        if (p === "/api/import/config") {
          return makeJsonResponse(
            {
              cloudMode: true,
              lastRelease: state.version,
              lastImportAt: state.latest?.publishedAt || "",
            },
            200
          );
        }
      }

      return origFetch(input, init);
    };

    // Rewrite static /engine/* img tags in web/index.html as soon as DOM is ready
    const rewriteStaticEngineAssets = () => {
      document.querySelectorAll('img[src^="/engine/"]').forEach((img) => {
        const src = img.getAttribute("src");
        if (src && src.startsWith("/engine/")) {
          img.crossOrigin = "anonymous";
          img.setAttribute("src", `${ASSETS_BASE}${src}`);
        }
      });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", rewriteStaticEngineAssets, { once: true });
    } else {
      rewriteStaticEngineAssets();
    }
  }

  // ==================== CLOUD LOGINLESS COMMUNITY /import UI CONTROLLER ====================

  const ALLOWED_UNITY_RE = /^[A-Za-z0-9._ ()+-]{1,200}\/[0-9a-fA-F]{32}\/__data$/;
  const ALLOWED_CATALOG_RE = /^com\.unity\.addressables\/(?!.*(?:^|\/)baseline_catalog\.bin$)[A-Za-z0-9._/-]{1,200}\.bin$/i;
  const ALLOWED_HTTP_RE =
    /^com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/(?!0{32}(?:\/|$))(?!.*(?:headers\.cache|\.headers|\.meta|\.tmp)$)[A-Za-z0-9._/-]{1,200}$/i;
  const ALLOWED_DIRECT_RE =
    /^DirectCache\/(?!.*\.etag\.txt$)[A-Za-z0-9._/-]{1,240}\.(mp4|webm|dds|bmp|tga|tif|tiff|png|jpg|jpeg|webp|ogg|wav|m4a|mp3|json|txt)$/i;

  class ImportCodeError extends Error {
    constructor(code, userHint = "") {
      super(String(code || "ERR_UNKNOWN"));
      this.code = String(code || "ERR_UNKNOWN");
      this.userHint = userHint;
    }
  }

  function normalizeSubPath(webkitRelativePath) {
    const parts = String(webkitRelativePath || "").replace(/\\/g, "/").split("/");
    return parts.length > 1 ? parts.slice(1).join("/") : parts.join("/");
  }

  function formatElapsed(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function injectCloudImportStyles() {
    if (document.getElementById("ggx-cloud-import-css")) return;
    const style = document.createElement("style");
    style.id = "ggx-cloud-import-css";
    style.textContent = `
      .import-copy-path {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 8px;
        background: #eef6ff;
        border: 1px solid #d4e5f8;
        cursor: pointer;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .import-copy-path:hover {
        border-color: #8cc2f6;
        background: #e6f2ff;
      }
      .import-copy-path code {
        font-size: 12px;
        color: #1b4d91;
        background: transparent;
        padding: 0;
        border: 0;
        word-break: break-all;
        user-select: all;
        flex: 1;
        min-width: 0;
      }
      .import-copy-btn {
        flex-shrink: 0;
        font-family: "GGXDisplay", sans-serif;
        font-size: 11px;
        font-weight: 700;
        padding: 3px 9px;
        border-radius: 6px;
        border: 1px solid #bcd9f7;
        background: #ffffff;
        color: #1678d6;
        cursor: pointer;
        transition: background 0.15s ease, color 0.15s ease;
      }
      .import-copy-btn:hover {
        background: #1678d6;
        color: #ffffff;
        border-color: #1678d6;
      }
      .import-copy-btn.copied {
        background: #0e8a38;
        color: #ffffff;
        border-color: #0e8a38;
      }
    `;
    document.head.appendChild(style);
  }

  function createHashPool(size = 2) {
    const workers = [];
    let seq = 0;
    const pending = new Map();
    for (let i = 0; i < size; i++) {
      const w = new Worker("./hash_worker.js");
      w.onmessage = (ev) => {
        const { id, ok, md5 } = ev.data || {};
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        if (ok) p.resolve(md5);
        else p.reject(new ImportCodeError("ERR_HASH"));
      };
      w.onerror = () => {
        for (const [k, p] of pending.entries()) {
          pending.delete(k);
          p.reject(new ImportCodeError("ERR_HASH"));
        }
      };
      workers.push(w);
    }
    return {
      size: workers.length,
      hash(file) {
        const id = ++seq;
        const w = workers[id % workers.length];
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          w.postMessage({ id, file });
        });
      },
      terminate() {
        workers.forEach((w) => w.terminate());
      },
    };
  }

  let _cloudSyncImportBtn = null;

  function initCloudImportModal() {
    if (!isCloud) return;
    const modalBody = document.querySelector("#import-modal .import-modal-body");
    if (!modalBody || modalBody.dataset.cloudWired === "1") return;
    modalBody.dataset.cloudWired = "1";

    injectCloudImportStyles();

    const UNITY_DEFAULT_PATH = "%USERPROFILE%\\AppData\\LocalLow\\Unity\\KMS_マブラヴ・ガールズガーデン";
    const LOCAL_DEFAULT_PATH = "%USERPROFILE%\\AppData\\LocalLow\\KMS\\マブラヴ・ガールズガーデン";

    modalBody.innerHTML = `
      <div class="import-field-card">
        <div class="import-field-head">
          <label class="import-field-label" for="cloud-inp-unity" data-i18n="cloud.import.unityLabel">1. Unity Data Folder</label>
          <span class="import-val-pill" id="cloud-unity-pill"></span>
        </div>
        <div class="import-copy-path" data-copy-path="${UNITY_DEFAULT_PATH}" title="Click to copy path" data-i18n-title="cloud.import.copyTip">
          <code>${UNITY_DEFAULT_PATH}</code>
          <button type="button" class="import-copy-btn" data-i18n="cloud.import.copy">Copy</button>
        </div>
        <input type="file" id="cloud-inp-unity" webkitdirectory multiple class="field" />
      </div>

      <div class="import-field-card">
        <div class="import-field-head">
          <label class="import-field-label" for="cloud-inp-local" data-i18n="cloud.import.localLabel">2. Local Data Folder</label>
          <span class="import-val-pill" id="cloud-local-pill"></span>
        </div>
        <div class="import-copy-path" data-copy-path="${LOCAL_DEFAULT_PATH}" title="Click to copy path" data-i18n-title="cloud.import.copyTip">
          <code>${LOCAL_DEFAULT_PATH}</code>
          <button type="button" class="import-copy-btn" data-i18n="cloud.import.copy">Copy</button>
        </div>
        <input type="file" id="cloud-inp-local" webkitdirectory multiple class="field" />
      </div>

      <div id="cloud-turnstile-wrap" style="display:flex;justify-content:center;align-items:center;width:100%;margin:6px 0;"></div>

      <div class="import-progress-box hidden" id="cloud-progress-box">
        <div class="import-prog-head">
          <span class="import-phase-lbl" id="cloud-phase-lbl" data-i18n="cloud.import.preparing">Preparing...</span>
          <span class="import-pct-lbl" id="cloud-pct-lbl">0%</span>
        </div>
        <div class="import-bar-track">
          <div class="import-bar-fill" id="cloud-bar-fill" style="width:0%"></div>
        </div>
        <div class="import-prog-sub">
          <span class="import-cur-item" id="cloud-cur-item"></span>
          <span class="import-time-meta" id="cloud-time-meta">00:00</span>
        </div>
        <div class="import-error-msg hidden" id="cloud-error-msg"></div>
      </div>
    `;
    if (window.GGXLocale && typeof window.GGXLocale.applyUiTranslations === "function") {
      window.GGXLocale.applyUiTranslations(modalBody);
    }

    modalBody.querySelectorAll(".import-copy-path").forEach((box) => {
      const copyText = box.getAttribute("data-copy-path") || "";
      const btn = box.querySelector(".import-copy-btn");
      const doCopy = async () => {
        try {
          await navigator.clipboard.writeText(copyText);
        } catch (_) {
          const ta = document.createElement("textarea");
          ta.value = copyText;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand("copy"); } catch (__) {}
          ta.remove();
        }
        if (btn) {
          btn.textContent = _t("cloud.import.copied", "Copied!");
          btn.classList.add("copied");
          setTimeout(() => {
            btn.textContent = _t("cloud.import.copy", "Copy");
            btn.classList.remove("copied");
          }, 1400);
        }
      };
      box.addEventListener("click", (ev) => {
        ev.preventDefault();
        doCopy();
      });
    });

    const inpUnity = document.getElementById("cloud-inp-unity");
    const inpLocal = document.getElementById("cloud-inp-local");
    const pillUnity = document.getElementById("cloud-unity-pill");
    const pillLocal = document.getElementById("cloud-local-pill");
    const progBox = document.getElementById("cloud-progress-box");
    const phaseLbl = document.getElementById("cloud-phase-lbl");
    const pctLbl = document.getElementById("cloud-pct-lbl");
    const barFill = document.getElementById("cloud-bar-fill");
    const curItemEl = document.getElementById("cloud-cur-item");
    const timeMetaEl = document.getElementById("cloud-time-meta");
    const errMsgEl = document.getElementById("cloud-error-msg");
    const btnImport = document.getElementById("btn-import-start");

    let validUnityCount = 0;
    let validLocalCount = 0;
    let isRunning = false;
    let timerId = null;
    let startTs = 0;
    let turnstileToken = "";
    let turnstileWidgetId = null;
    let cachedScanSig = "";
    let cachedDeltaFiles = null;

    function syncImportButton() {
      if (!btnImport) return;
      btnImport.disabled = isRunning || (validUnityCount + validLocalCount === 0);
    }
    _cloudSyncImportBtn = syncImportButton;

    if (TURNSTILE_SITE_KEY) {
      const wrap = document.getElementById("cloud-turnstile-wrap");
      const renderWidget = () => {
        if (window.turnstile && wrap && !wrap.dataset.rendered) {
          wrap.dataset.rendered = "1";
          turnstileWidgetId = window.turnstile.render(wrap, {
            sitekey: TURNSTILE_SITE_KEY,
            theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
            callback: (tok) => {
              turnstileToken = tok;
            },
            "expired-callback": () => {
              turnstileToken = "";
            },
          });
        }
      };
      _ensureTurnstileScript().then((ok) => {
        if (ok) renderWidget();
      });
    }

    function setProgress(pct, phase, detail = "") {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      progBox.classList.remove("hidden");
      phaseLbl.textContent = phase;
      pctLbl.textContent = `${clamped}%`;
      barFill.style.width = `${clamped}%`;
      curItemEl.textContent = detail;
    }

    function showSanitizedError(code, hint = "") {
      progBox.classList.remove("hidden");
      errMsgEl.classList.remove("hidden");
      errMsgEl.textContent = hint
        ? _t("cloud.import.errHint", "{hint} (Code: {code})", { hint, code })
        : _t("cloud.import.errCode", "Import error (Code: {code})", { code });
    }

    function clearError() {
      errMsgEl.classList.add("hidden");
      errMsgEl.textContent = "";
    }

    function startTimer() {
      startTs = Date.now();
      timeMetaEl.textContent = "00:00";
      if (timerId) clearInterval(timerId);
      timerId = setInterval(() => {
        timeMetaEl.textContent = formatElapsed(Date.now() - startTs);
      }, 1000);
    }

    function stopTimer() {
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
      if (startTs) {
        timeMetaEl.textContent = formatElapsed(Date.now() - startTs);
      }
    }

    function renderSelectionPills() {
      if (validUnityCount > 0) {
        pillUnity.textContent = _t("cloud.import.bundlesDetected", "{count} bundles detected", { count: validUnityCount.toLocaleString() });
        pillUnity.className = "import-val-pill ok";
      } else if (inpUnity.files && inpUnity.files.length > 0) {
        pillUnity.textContent = _t("cloud.import.noValidBundles", "No valid bundles");
        pillUnity.className = "import-val-pill err";
      } else {
        pillUnity.textContent = "";
        pillUnity.className = "import-val-pill";
      }

      if (validLocalCount > 0) {
        pillLocal.textContent = _t("cloud.import.validFilesDetected", "{count} valid files detected", { count: validLocalCount.toLocaleString() });
        pillLocal.className = "import-val-pill ok";
      } else if (inpLocal.files && inpLocal.files.length > 0) {
        pillLocal.textContent = _t("cloud.import.noValidCache", "No valid cache files");
        pillLocal.className = "import-val-pill err";
      } else {
        pillLocal.textContent = "";
        pillLocal.className = "import-val-pill";
      }
    }

    window.addEventListener("ggx:languagechange", () => {
      if (window.GGXLocale && typeof window.GGXLocale.applyUiTranslations === "function") {
        window.GGXLocale.applyUiTranslations(modalBody);
      }
      renderSelectionPills();
    });

    inpUnity.addEventListener("change", () => {
      cachedScanSig = "";
      cachedDeltaFiles = null;
      const valid = [...inpUnity.files].filter((f) => ALLOWED_UNITY_RE.test(normalizeSubPath(f.webkitRelativePath)));
      validUnityCount = valid.length;
      renderSelectionPills();
      syncImportButton();
    });

    inpLocal.addEventListener("change", () => {
      cachedScanSig = "";
      cachedDeltaFiles = null;
      const valid = [...inpLocal.files].filter((f) => {
        const rel = normalizeSubPath(f.webkitRelativePath);
        return ALLOWED_CATALOG_RE.test(rel) || ALLOWED_HTTP_RE.test(rel) || ALLOWED_DIRECT_RE.test(rel);
      });
      validLocalCount = valid.length;
      renderSelectionPills();
      syncImportButton();
    });

    async function runCloudImport() {
      if (isRunning) return;
      isRunning = true;
      syncImportButton();
      clearError();
      startTimer();

      const workerCount = Math.min(4, Math.max(2, navigator.hardwareConcurrency || 2));
      const pool = createHashPool(workerCount);
      let shouldResetTurnstile = true;

      try {
        const candidates = [];
        for (const f of inpUnity.files || []) {
          const sub = normalizeSubPath(f.webkitRelativePath);
          if (ALLOWED_UNITY_RE.test(sub)) {
            candidates.push({ relPath: `unity_data/${sub}`, file: f });
          }
        }
        for (const f of inpLocal.files || []) {
          const sub = normalizeSubPath(f.webkitRelativePath);
          if (ALLOWED_CATALOG_RE.test(sub) || ALLOWED_HTTP_RE.test(sub) || ALLOWED_DIRECT_RE.test(sub)) {
            candidates.push({ relPath: `local_data/${sub}`, file: f });
          }
        }
        if (candidates.length === 0) {
          throw new ImportCodeError("ERR_NO_FILES");
        }

        const scanSig = `${candidates.length}:${candidates[0]?.relPath}:${candidates[candidates.length - 1]?.relPath}:${state.version}`;
        let deltaFiles;

        if (cachedDeltaFiles && cachedScanSig === scanSig) {
          deltaFiles = cachedDeltaFiles;
          setProgress(
            40,
            _t("cloud.import.scanReady", "Scan ready"),
            _t("cloud.import.newChanged", "{count} new/changed files", { count: deltaFiles.length.toLocaleString() })
          );
        } else {
          setProgress(
            5,
            _t("cloud.import.checkingState", "Checking archive state..."),
            _t("cloud.import.comparing", "Comparing local files with archive")
          );
          let stateRes;
          try {
            stateRes = await origFetch(`${API_BASE}/api/import/state`, { cache: "no-store" });
          } catch (_) {
            throw new ImportCodeError("ERR_NETWORK");
          }
          if (!stateRes.ok) {
            throw new ImportCodeError(stateRes.status);
          }
          const remoteState = await stateRes.json();
          const knownHashes = remoteState?.knownHashes || {};

          deltaFiles = [];
          let nextIdx = 0;
          let checkedCount = 0;
          let hashErr = null;
          const totalCand = candidates.length;

          const runHasher = async () => {
            while (!hashErr) {
              const myIdx = nextIdx++;
              if (myIdx >= totalCand) break;
              const c = candidates[myIdx];
              let md5;
              try {
                md5 = await pool.hash(c.file);
              } catch (e) {
                hashErr = e;
                throw e;
              }
              if (knownHashes[c.relPath] !== md5) {
                deltaFiles.push({
                  relPath: c.relPath,
                  file: c.file,
                  size: c.file.size,
                  lastModified: c.file.lastModified || Date.now(),
                  md5,
                });
              }
              checkedCount += 1;
              if (checkedCount % 12 === 0 || checkedCount === totalCand) {
                setProgress(
                  5 + Math.round((checkedCount / totalCand) * 35),
                  _t("cloud.import.scanning", "Scanning local files..."),
                  _t("cloud.import.checked", "{done} / {total} files checked", {
                    done: checkedCount.toLocaleString(),
                    total: totalCand.toLocaleString(),
                  })
                );
              }
            }
          };

          await Promise.all(Array.from({ length: Math.min(workerCount, totalCand) }, runHasher));
          cachedScanSig = scanSig;
          cachedDeltaFiles = deltaFiles;
        }

        if (deltaFiles.length === 0) {
          setProgress(
            100,
            _t("cloud.import.upToDate", "Up to date"),
            _t("cloud.import.noNewFiles", "No new or changed files detected.")
          );
          return;
        }

        if (TURNSTILE_SITE_KEY && !turnstileToken) {
          shouldResetTurnstile = false;
          throw new ImportCodeError(
            "ERR_CAPTCHA",
            _t(
              "cloud.import.captchaHint",
              "Scan complete! Please verify Turnstile above, then click Import again (no re-scan needed)."
            )
          );
        }

        setProgress(
          42,
          _t("cloud.import.preparingUpload", "Preparing upload..."),
          _t("cloud.import.newChanged", "{count} new/changed files", { count: deltaFiles.length.toLocaleString() })
        );
        let prepRes;
        try {
          prepRes = await origFetch(`${API_BASE}/api/import/prepare`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              turnstileToken,
              files: deltaFiles.map((d) => ({
                relPath: d.relPath,
                size: d.size,
                lastModified: d.lastModified,
              })),
            }),
          });
        } catch (_) {
          throw new ImportCodeError("ERR_NETWORK");
        }
        if (!prepRes.ok) {
          throw new ImportCodeError(prepRes.status);
        }
        const prep = await prepRes.json();

        const byRel = new Map(deltaFiles.map((d) => [d.relPath, d]));
        let uploadedCount = 0;
        let uploadAborted = false;
        const uploadQueue = [...(prep.uploads || [])];
        const totalUploads = uploadQueue.length;
        const abortCtrl = new AbortController();

        const runWorker = async () => {
          while (!uploadAborted && uploadQueue.length > 0) {
            const u = uploadQueue.shift();
            if (!u) break;
            const item = byRel.get(u.relPath);
            let lastErr = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              if (uploadAborted) return;
              try {
                const putRes = await origFetch(u.putUrl, {
                  method: "PUT",
                  body: item.file,
                  signal: abortCtrl.signal,
                });
                if (putRes.ok) {
                  lastErr = null;
                  break;
                }
                lastErr = new ImportCodeError(`UPLOAD_${putRes.status}`);
                if (putRes.status >= 400 && putRes.status < 500 && putRes.status !== 408 && putRes.status !== 429) {
                  break;
                }
              } catch (_) {
                lastErr = new ImportCodeError("ERR_UPLOAD_NET");
              }
              if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
              }
            }
            if (lastErr) {
              uploadAborted = true;
              try { abortCtrl.abort(); } catch (_) {}
              throw lastErr;
            }
            uploadedCount += 1;
            setProgress(
              45 + Math.round((uploadedCount / Math.max(1, totalUploads)) * 35),
              _t("cloud.import.uploading", "Uploading files..."),
              _t("cloud.import.uploaded", "{done} / {total} uploaded", {
                done: uploadedCount.toLocaleString(),
                total: totalUploads.toLocaleString(),
              })
            );
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, uploadQueue.length) }, runWorker));

        setProgress(
          82,
          _t("cloud.import.starting", "Starting import..."),
          _t("cloud.import.submitting", "Submitting update")
        );
        let commitRes;
        try {
          commitRes = await origFetch(`${API_BASE}/api/import/commit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jobId: prep.jobId,
              commitToken: prep.commitToken || "",
              files: deltaFiles.map((d) => ({
                relPath: d.relPath,
                size: d.size,
                lastModified: d.lastModified,
                md5: d.md5,
              })),
            }),
          });
        } catch (_) {
          throw new ImportCodeError("ERR_NETWORK");
        }
        if (!commitRes.ok) {
          throw new ImportCodeError(commitRes.status);
        }

        cachedScanSig = "";
        cachedDeltaFiles = null;

        for (let tick = 0; tick < 600; tick++) {
          await new Promise((r) => setTimeout(r, 5000));
          let stRes;
          try {
            stRes = await origFetch(`${API_BASE}/api/import/status/${encodeURIComponent(prep.jobId)}`, {
              cache: "no-store",
            });
          } catch (_) {
            continue;
          }
          if (!stRes.ok) continue;
          const st = await stRes.json();
          if (st.status === "completed") {
            setProgress(
              100,
              _t("cloud.import.complete", "Import complete!"),
              _t("cloud.import.reloading", "Reloading archive...")
            );
            setTimeout(() => window.location.reload(), 1800);
            return;
          }
          if (st.status === "error") {
            throw new ImportCodeError("ERR_JOB_FAILED");
          }
          const rawPhase = String(st.phase || st.status || "").toLowerCase();
          let safeDetail = _t("cloud.import.processing", "Processing update...");
          if (rawPhase.includes("queue")) safeDetail = _t("cloud.import.queued", "Queued for processing...");
          else if (rawPhase.includes("download") || rawPhase.includes("receiv") || rawPhase.includes("load") || rawPhase.includes("prepar")) safeDetail = _t("cloud.import.prepFiles", "Preparing update files...");
          else if (rawPhase.includes("validat") || rawPhase.includes("verif")) safeDetail = _t("cloud.import.verifying", "Verifying file integrity...");
          else if (rawPhase.includes("index")) safeDetail = _t("cloud.import.updatingIdx", "Updating archive index...");
          else if (rawPhase.includes("extract") || rawPhase.includes("direct") || rawPhase.includes("media")) safeDetail = _t("cloud.import.extracting", "Extracting archive assets...");
          else if (rawPhase.includes("build") || rawPhase.includes("final")) safeDetail = _t("cloud.import.finalizing", "Finalizing archive data...");
          else if (rawPhase.includes("upload") || rawPhase.includes("publish")) safeDetail = _t("cloud.import.publishing", "Publishing update...");
          setProgress(88, _t("cloud.import.processing", "Processing update..."), safeDetail);
        }
        throw new ImportCodeError("ERR_TIMEOUT");
      } catch (err) {
        const code = err instanceof ImportCodeError ? err.code : "ERR_UNKNOWN";
        const hint = err instanceof ImportCodeError ? err.userHint : "";
        phaseLbl.textContent =
          code === "ERR_CAPTCHA"
            ? _t("cloud.import.verifyNeeded", "Verification needed")
            : _t("cloud.import.failed", "Import failed");
        showSanitizedError(code, hint);
      } finally {
        stopTimer();
        pool.terminate();
        isRunning = false;
        syncImportButton();
        if (shouldResetTurnstile) {
          turnstileToken = "";
          if (window.turnstile && turnstileWidgetId !== null) {
            try { window.turnstile.reset(turnstileWidgetId); } catch (_) {}
          }
        }
      }
    }

    if (btnImport) {
      btnImport.addEventListener(
        "click",
        (ev) => {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          runCloudImport();
        },
        true
      );
      syncImportButton();
    }
  }

  let _ghSyncRunning = false;

  async function runGithubScenesSync() {
    if (!isCloud || !API_BASE || _ghSyncRunning) return;
    const btn = document.getElementById("btn-sync-github-scenes");
    const statusEl = document.getElementById("about-sync-status");

    const setStatus = (text, kind = "busy") => {
      if (!statusEl) return;
      statusEl.textContent = text;
      statusEl.classList.remove("hidden", "is-ok", "is-err", "is-busy");
      statusEl.classList.add(kind === "ok" ? "is-ok" : kind === "err" ? "is-err" : "is-busy");
    };

    _ghSyncRunning = true;
    if (btn) {
      btn.disabled = true;
      btn.classList.add("is-syncing");
    }
    setStatus(_t("cloud.sync.checking", "Checking Git scenes repository..."), "busy");

    try {
      let res;
      try {
        res = await origFetch(`${API_BASE}/api/import/sync-github`, { method: "POST" });
      } catch (_) {
        setStatus(_t("cloud.sync.netErr", "Network error while contacting sync server."), "err");
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (res.status === 429) {
        setStatus(_t("cloud.sync.rateLimit", "Please wait a minute before checking again."), "err");
        return;
      }
      if (!res.ok || !data.ok) {
        setStatus(_t("cloud.sync.failedCheck", "Sync check failed. Please try again later."), "err");
        return;
      }

      if (data.status === "up_to_date") {
        const cnt = Number(data.sceneCount || 0);
        setStatus(
          cnt > 0
            ? _t("cloud.sync.upToDateCount", "Already up to date ({count} scenes).", { count: cnt.toLocaleString() })
            : _t("cloud.sync.upToDate", "Already up to date."),
          "ok"
        );
        return;
      }

      const jobId = String(data.jobId || "").trim();
      if (!jobId) {
        setStatus(_t("cloud.sync.completed", "Sync check completed."), "ok");
        return;
      }

      setStatus(
        data.reused
          ? _t("cloud.sync.joining", "Joining active Git scenes sync...")
          : _t("cloud.sync.queued", "Queued Git scenes sync..."),
        "busy"
      );

      for (let tick = 0; tick < 240; tick++) {
        await new Promise((r) => setTimeout(r, 3000));
        let stRes;
        try {
          stRes = await origFetch(`${API_BASE}/api/import/status/${encodeURIComponent(jobId)}`, {
            cache: "no-store",
          });
        } catch (_) {
          continue;
        }
        if (!stRes.ok) continue;
        const st = await stRes.json().catch(() => ({}));

        if (st.status === "completed") {
          const total = Number(st.totalScenes || 0);
          if (st.changed) {
            const added = Number(st.added || 0);
            const updated = Number(st.updated || 0);
            const parts = [];
            if (added > 0) parts.push(_t("cloud.sync.newPart", "+{count} new", { count: added.toLocaleString() }));
            if (updated > 0) parts.push(_t("cloud.sync.updPart", "{count} updated", { count: updated.toLocaleString() }));
            const detail = parts.length ? parts.join(", ") : _t("cloud.sync.updWord", "updated");
            setStatus(
              _t("cloud.sync.syncedReload", "Synced ({detail}; {total} total scenes). Reloading...", {
                detail,
                total: total.toLocaleString(),
              }),
              "ok"
            );
            setTimeout(() => window.location.reload(), 1500);
          } else {
            setStatus(
              total > 0
                ? _t("cloud.sync.noChangesCount", "Already up to date — no scene changes ({count} scenes).", {
                    count: total.toLocaleString(),
                  })
                : _t("cloud.sync.noChanges", "Already up to date — no scene changes."),
              "ok"
            );
          }
          return;
        }

        if (st.status === "error") {
          setStatus(_t("cloud.sync.failed", "Scene sync failed. Please try again later."), "err");
          return;
        }

        const rawPhase = String(st.phase || st.status || "").toLowerCase();
        let phaseText = _t("cloud.sync.syncing", "Syncing scenes from Git...");
        if (rawPhase.includes("queue")) phaseText = _t("cloud.sync.queuedPhase", "Queued for Git sync...");
        else if (rawPhase.includes("fetch") || rawPhase.includes("clone")) phaseText = _t("cloud.sync.fetching", "Fetching Git repository...");
        else if (rawPhase.includes("cross") || rawPhase.includes("check")) phaseText = _t("cloud.sync.crosschecking", "Crosschecking scene files...");
        else if (rawPhase.includes("index")) phaseText = _t("cloud.sync.updatingIdx", "Updating archive index...");
        else if (rawPhase.includes("final")) phaseText = _t("cloud.sync.finalizing", "Finalizing archive data...");
        else if (rawPhase.includes("publish")) phaseText = _t("cloud.sync.publishing", "Publishing archive update...");
        setStatus(phaseText, "busy");
      }

      setStatus(
        _t("cloud.sync.timeout", "Sync timed out while waiting for server. Refresh page shortly to check."),
        "err"
      );
    } finally {
      _ghSyncRunning = false;
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("is-syncing");
      }
    }
  }

  function initGithubScenesSyncButton() {
    const btn = document.getElementById("btn-sync-github-scenes");
    if (!btn || btn.dataset.ggxBound === "1") return;
    btn.dataset.ggxBound = "1";
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      runGithubScenesSync();
    });
  }

  if (isCloud) {
    const bootUiHooks = () => {
      initCloudImportModal();
      initGithubScenesSyncButton();
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootUiHooks, { once: true });
    } else {
      bootUiHooks();
    }
  }

  const _localeIndexCache = new Map(); // lang -> overlay obj | null
  const _localeItemCache = new Map(); // `${lang}:${kind}:${id}` -> overlay obj | null

  async function fetchLocaleIndex(lang) {
    const code = String(lang || "").trim().toLowerCase();
    if (!isCloud || !code || code === "en") return null;
    if (_localeIndexCache.has(code)) return _localeIndexCache.get(code);
    try {
      const res = await _workerAuthedFetch(`/api/locale/${encodeURIComponent(code)}/index`, { method: "GET" });
      if (!res.ok) {
        _localeIndexCache.set(code, null);
        return null;
      }
      const data = await res.json().catch(() => null);
      if (!data || data.available === false) {
        _localeIndexCache.set(code, null);
        return null;
      }
      _localeIndexCache.set(code, data);
      return data;
    } catch (_) {
      return null;
    }
  }

  async function _fetchLocaleItem(lang, kind, itemId) {
    const code = String(lang || "").trim().toLowerCase();
    const idStr = String(itemId || "").trim();
    if (!isCloud || !code || code === "en" || !idStr) return null;
    const ck = `${code}:${kind}:${idStr}`;
    if (_localeItemCache.has(ck)) return _localeItemCache.get(ck);
    try {
      const res = await _workerAuthedFetch(
        `/api/locale/${encodeURIComponent(code)}/${kind}/${encodeURIComponent(idStr)}`,
        { method: "GET" }
      );
      if (!res.ok) {
        _localeItemCache.set(ck, null);
        return null;
      }
      const meta = await res.json().catch(() => null);
      if (!meta || !meta.available || !meta.blob) {
        _localeItemCache.set(ck, null);
        return null;
      }
      const blobRes = await origFetch(`${ASSETS_BASE}/locales/${encodeURIComponent(code)}/blobs/${encodeURIComponent(meta.blob)}`);
      if (!blobRes.ok) {
        _localeItemCache.set(ck, null);
        return null;
      }
      const overlay = await blobRes.json().catch(() => null);
      _localeItemCache.set(ck, overlay);
      return overlay;
    } catch (_) {
      return null;
    }
  }

  window.GGXCloud = {
    isCloud,
    assetsBaseUrl: ASSETS_BASE,
    apiBaseUrl: API_BASE,
    ensureBoot,
    ensureAudioRegistry,
    ensureDirectRegistry,
    ensureSession,
    preloadImages,
    preloadAudio,
    preloadDirect,
    trackAssetView,
    requestProtectedDownload,
    resolvePersistentAudio,
    imgUrl,
    audioUrl,
    directUrl,
    engineUrl,
    fetchLocaleIndex,
    fetchLocaleScene: (lang, sid) => _fetchLocaleItem(lang, "scene", sid),
    fetchLocaleTalk: (lang, tid) => _fetchLocaleItem(lang, "talk", tid),
    initCloudImportModal,
    syncGithubScenes: runGithubScenesSync,
    syncImportButton: () => {
      if (typeof _cloudSyncImportBtn === "function") _cloudSyncImportBtn();
    },
  };
})();
