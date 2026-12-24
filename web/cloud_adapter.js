/**
 * GGXView Static Viewer & Loginless Delta Import Adapter.
 *
 * When running locally (localhost / 127.0.0.1 with mode="auto"), acts as a transparent pass-through
 * so local FastAPI (run_server.bat) keeps working with zero behavioral change.
 *
 * When deployed on Cloudflare Pages (mode="cloud" or non-localhost with mode="auto"):
 *   - Resolves latest.json -> releases/<ver>/ui_index.json + reg_images.json + reg_spine.json at boot
 *   - Lazy-loads reg_audio.json, reg_direct.json, reg_scenes.json, reg_talks.json on demand
 *   - Intercepts /api/index, /api/spine, /api/audio-info, /api/scene/*, /api/talk/*, /engine/*
 *   - Exposes imgUrl(), audioUrl(), directUrl(), engineUrl() for zero-overhead direct CDN URLs
 *   - Replaces local /import modal behavior with client-side webkitdirectory + MD5 Web Worker diff
 *     -> Cloudflare Turnstile -> Worker presigned PUT upload -> GitHub Actions dispatch & live polling.
 */
(function () {
  "use strict";

  const cfg = window.GGX_CONFIG || {};
  const isCloud = true;

  const ASSETS_BASE = String(cfg.assetsBaseUrl || "https://assets.ggxview.cc").replace(/\/+$/, "");
  const API_BASE = String(cfg.apiBaseUrl || "https://api.ggxview.cc").replace(/\/+$/, "");
  const TURNSTILE_SITE_KEY = String(cfg.turnstileSiteKey || "").trim();

  const origFetch = window.fetch.bind(window);

  const state = {
    isCloud,
    version: "",
    latest: null,
    bootPromise: null,
    regImages: null,
    regSpine: null,
    regAudio: null,
    regDirect: null,
    regScenes: null,
    regTalks: null,
    _audioPromise: null,
    _directPromise: null,
    _scenesPromise: null,
    _talksPromise: null,
  };

  function blobUrl(blobName) {
    return `${ASSETS_BASE}/blobs/${encodeURIComponent(blobName)}`;
  }

  function releaseUrl(fileName) {
    return `${ASSETS_BASE}/releases/${encodeURIComponent(state.version)}/${fileName}`;
  }

  async function fetchJsonRaw(url, opts) {
    const res = await origFetch(url, opts);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
  }

  async function ensureBoot() {
    if (!isCloud) return null;
    if (state.bootPromise) return state.bootPromise;
    state.bootPromise = (async () => {
      const latest = await fetchJsonRaw(`${ASSETS_BASE}/latest.json?t=${Date.now()}`, { cache: "no-store" });
      if (!latest || !latest.version) throw new Error("Invalid latest.json (missing version)");
      state.latest = latest;
      state.version = String(latest.version);

      // Load ui_index + all asset registries in parallel (eliminates any sync URL lookup race)
      const [uiIndex, regImages, regSpine, regAudio, regDirect] = await Promise.all([
        fetchJsonRaw(releaseUrl("ui_index.json")),
        fetchJsonRaw(releaseUrl("reg_images.json")),
        fetchJsonRaw(releaseUrl("reg_spine.json")),
        fetchJsonRaw(releaseUrl("reg_audio.json")),
        fetchJsonRaw(releaseUrl("reg_direct.json")),
      ]);
      state.regImages = regImages || {};
      state.regSpine = regSpine || {};
      state.regAudio = regAudio || {};
      state.regDirect = regDirect || {};
      const heroBlob = state.regImages["TAB/10010"];
      if (heroBlob) {
        document.documentElement.style.setProperty("--ggx-hero-bg", `url("${blobUrl(heroBlob)}")`);
      }
      return uiIndex;
    })();
    return state.bootPromise;
  }

  async function ensureAudioRegistry() {
    if (!isCloud) return null;
    if (state.regAudio) return state.regAudio;
    if (!state._audioPromise) {
      state._audioPromise = ensureBoot()
        .then(() => fetchJsonRaw(releaseUrl("reg_audio.json")))
        .then((d) => {
          state.regAudio = d || {};
          return state.regAudio;
        });
    }
    return state._audioPromise;
  }

  async function ensureDirectRegistry() {
    if (!isCloud) return null;
    if (state.regDirect) return state.regDirect;
    if (!state._directPromise) {
      state._directPromise = ensureBoot()
        .then(() => fetchJsonRaw(releaseUrl("reg_direct.json")))
        .then((d) => {
          state.regDirect = d || {};
          return state.regDirect;
        });
    }
    return state._directPromise;
  }

  async function ensureScenesRegistry() {
    if (!isCloud) return null;
    if (state.regScenes) return state.regScenes;
    if (!state._scenesPromise) {
      state._scenesPromise = ensureBoot()
        .then(() => fetchJsonRaw(releaseUrl("reg_scenes.json")))
        .then((d) => {
          state.regScenes = d || {};
          return state.regScenes;
        });
    }
    return state._scenesPromise;
  }

  async function ensureTalksRegistry() {
    if (!isCloud) return null;
    if (state.regTalks) return state.regTalks;
    if (!state._talksPromise) {
      state._talksPromise = ensureBoot()
        .then(() => fetchJsonRaw(releaseUrl("reg_talks.json")))
        .then((d) => {
          state.regTalks = d || {};
          return state.regTalks;
        });
    }
    return state._talksPromise;
  }

  /**
   * Exact JS port of server/indexer.py:resolve_persistent_audio(key)
   */
  function resolvePersistentAudio(key) {
    const map = state.regAudio;
    if (!map || !key) return null;
    const k = String(key);
    const cands = [k];
    if (k.startsWith("c") && k.includes("/")) {
      cands.push(`ASCM/${k.slice(1)}`);
      if (!k.endsWith(".ogg") && !k.endsWith(".wav")) {
        cands.push(`ASCM/${k.slice(1)}.ogg`);
      }
    }
    cands.push(
      `ASA/${k}`,
      `ASASE/${k}`,
      `SE/${k}`,
      `ASS/${k}`,
      `ASCM/${k}`,
      `Local/SoundEffects/${k}`
    );
    if (!k.endsWith(".ogg") && !k.endsWith(".wav")) {
      cands.push(
        `${k}.ogg`,
        `ASA/${k}.ogg`,
        `ASCM/${k}.ogg`,
        `Local/SoundEffects/${k}.ogg`,
        `ASS/${k}.ogg`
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
    return null;
  }

  function imgUrl(key) {
    if (!key) return "";
    if (!isCloud) return `/api/image?key=${encodeURIComponent(key)}`;
    const blob = state.regImages && state.regImages[key];
    return blob ? blobUrl(blob) : "";
  }

  function audioUrl(key) {
    if (!key) return "";
    if (!isCloud) return `/api/audio?key=${encodeURIComponent(key)}`;
    const hit = resolvePersistentAudio(key);
    return hit && hit.blob ? blobUrl(hit.blob) : "";
  }

  function directUrl(rel) {
    if (!rel) return "";
    if (!isCloud) return `/api/direct?rel=${encodeURIComponent(rel)}`;
    const norm = String(rel).replace(/\\/g, "/").replace(/^\/+/, "");
    const blob = state.regDirect && state.regDirect[norm];
    return blob ? blobUrl(blob) : "";
  }

  function engineUrl(path) {
    if (!path) return "";
    const p = String(path).startsWith("/") ? String(path) : `/${path}`;
    if (!isCloud) return p;
    if (p.startsWith("/engine/")) return `${ASSETS_BASE}${p}`;
    return p;
  }

  function resolveSpineManifest(key) {
    const entry = state.regSpine && state.regSpine[key];
    if (!entry) return null;
    const texMap = {};
    for (const [pageName, bname] of Object.entries(entry.t || {})) {
      texMap[pageName] = blobUrl(bname);
    }
    return {
      key,
      slug: key.replace(/[^A-Za-z0-9_-]+/g, "_"),
      skeletonUrl: blobUrl(entry.s),
      atlasUrl: blobUrl(entry.a),
      isBinary: Boolean(entry.b),
      premultipliedAlpha: Boolean(entry.p),
      textureMap: texMap,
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
          const man = resolveSpineManifest(key);
          if (!man) return makeJsonResponse({ detail: `Spine not found: ${key}` }, 404);
          return makeJsonResponse(man, 200);
        }

        if (p === "/api/audio-info") {
          await ensureAudioRegistry();
          const key = u.searchParams.get("key") || "";
          const hit = resolvePersistentAudio(key);
          if (!hit) return makeJsonResponse({ detail: `Audio not found: ${key}` }, 404);
          return makeJsonResponse({ key: hit.key, durationSec: hit.durationSec }, 200);
        }

        if (p === "/api/audio") {
          await ensureAudioRegistry();
          const key = u.searchParams.get("key") || "";
          const hit = resolvePersistentAudio(key);
          if (!hit) return makeJsonResponse({ detail: `Audio not found: ${key}` }, 404);
          return origFetch(blobUrl(hit.blob), init);
        }

        if (p === "/api/image") {
          await ensureBoot();
          const key = u.searchParams.get("key") || "";
          const blob = state.regImages && state.regImages[key];
          if (!blob) return makeJsonResponse({ detail: `Image not found: ${key}` }, 404);
          return origFetch(blobUrl(blob), init);
        }

        if (p === "/api/direct") {
          await ensureDirectRegistry();
          const rel = (u.searchParams.get("rel") || "").replace(/\\/g, "/").replace(/^\/+/, "");
          const blob = state.regDirect && state.regDirect[rel];
          if (!blob) return makeJsonResponse({ detail: `Direct file not found: ${rel}` }, 404);
          return origFetch(blobUrl(blob), init);
        }

        if (p.startsWith("/api/scene/")) {
          const sid = decodeURIComponent(p.slice("/api/scene/".length));
          const map = await ensureScenesRegistry();
          const blob = map && map[sid];
          if (!blob) return makeJsonResponse({ detail: `Scene not found: ${sid}` }, 404);
          return origFetch(blobUrl(blob), init);
        }

        if (p.startsWith("/api/talk/")) {
          const tid = decodeURIComponent(p.slice("/api/talk/".length));
          const map = await ensureTalksRegistry();
          const blob = map && map[tid];
          if (!blob) return makeJsonResponse({ detail: `Talk not found: ${tid}` }, 404);
          return origFetch(blobUrl(blob), init);
        }

        if (p.startsWith("/engine/")) {
          return origFetch(`${ASSETS_BASE}${p}`, init);
        }

        // Local import polling calls become harmless stubs in cloud mode (cloud import uses its own UI below)
        if (p === "/api/import/status") {
          return makeJsonResponse({ running: false, phase: "", progress: 0, cloudMode: true }, 200);
        }
        if (p === "/api/import/config") {
          return makeJsonResponse({ cloudMode: true, lastRelease: state.version }, 200);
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

  // ==================== CLOUD LOGINLESS /import UI CONTROLLER ====================

  const ALLOWED_UNITY_RE = /^[A-Za-z0-9._ ()+-]{1,200}\/[0-9a-fA-F]{32}\/__data$/;
  const ALLOWED_CATALOG_RE = /^com\.unity\.addressables\/[A-Za-z0-9._/-]{1,200}\.bin$/;
  const ALLOWED_HTTP_RE = /^com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/(?!.*(?:headers\.cache|\.headers|\.meta|\.tmp)$)[A-Za-z0-9._/-]{1,200}$/i;
  const ALLOWED_DIRECT_RE = /^DirectCache\/[A-Za-z0-9._/-]{1,240}\.(mp4|webm|dds|bmp|tga|tif|tiff|png|jpg|jpeg|webp|ogg|wav|m4a|mp3|json|txt)$/i;

  class ImportCodeError extends Error {
    constructor(code) {
      super(String(code || "ERR_UNKNOWN"));
      this.code = String(code || "ERR_UNKNOWN");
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
          <label class="import-field-label" for="cloud-inp-unity">1. Unity Data Folder</label>
          <span class="import-val-pill" id="cloud-unity-pill"></span>
        </div>
        <div class="import-copy-path" data-copy-path="${UNITY_DEFAULT_PATH}" title="Click to copy path">
          <code>${UNITY_DEFAULT_PATH}</code>
          <button type="button" class="import-copy-btn">Copy</button>
        </div>
        <input type="file" id="cloud-inp-unity" webkitdirectory multiple class="field" />
      </div>

      <div class="import-field-card">
        <div class="import-field-head">
          <label class="import-field-label" for="cloud-inp-local">2. Local Data Folder</label>
          <span class="import-val-pill" id="cloud-local-pill"></span>
        </div>
        <div class="import-copy-path" data-copy-path="${LOCAL_DEFAULT_PATH}" title="Click to copy path">
          <code>${LOCAL_DEFAULT_PATH}</code>
          <button type="button" class="import-copy-btn">Copy</button>
        </div>
        <input type="file" id="cloud-inp-local" webkitdirectory multiple class="field" />
      </div>

      <label class="import-force-replace" style="display:flex;align-items:center;gap:8px;font-size:12.5px;color:#3b4d68;cursor:pointer;user-select:none;padding:4px 2px;">
        <input type="checkbox" id="cloud-force-replace" style="width:15px;height:15px;accent-color:#1678d6;cursor:pointer;" />
        <span>Force replace / re-import selected files (even if unchanged)</span>
      </label>

      <div id="cloud-turnstile-wrap" style="display:flex;justify-content:center;align-items:center;width:100%;margin:6px 0;"></div>

      <div class="import-progress-box hidden" id="cloud-progress-box">
        <div class="import-prog-head">
          <span class="import-phase-lbl" id="cloud-phase-lbl">Preparing...</span>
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

    // Wire one-click copy for path boxes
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
          btn.textContent = "Copied!";
          btn.classList.add("copied");
          setTimeout(() => {
            btn.textContent = "Copy";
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

    function syncImportButton() {
      if (!btnImport) return;
      btnImport.disabled = isRunning || (validUnityCount + validLocalCount === 0);
    }

    if (TURNSTILE_SITE_KEY) {
      const wrap = document.getElementById("cloud-turnstile-wrap");
      const renderWidget = () => {
        if (window.turnstile && wrap && !wrap.dataset.rendered) {
          wrap.dataset.rendered = "1";
          turnstileWidgetId = window.turnstile.render(wrap, {
            sitekey: TURNSTILE_SITE_KEY,
            callback: (tok) => {
              turnstileToken = tok;
            },
            "expired-callback": () => {
              turnstileToken = "";
            },
          });
        }
      };
      if (window.turnstile) {
        renderWidget();
      } else {
        const s = document.createElement("script");
        s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        s.async = true;
        s.onload = renderWidget;
        document.head.appendChild(s);
      }
    }

    function setProgress(pct, phase, detail = "") {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      progBox.classList.remove("hidden");
      phaseLbl.textContent = phase;
      pctLbl.textContent = `${clamped}%`;
      barFill.style.width = `${clamped}%`;
      curItemEl.textContent = detail;
    }

    function showSanitizedError(code) {
      progBox.classList.remove("hidden");
      errMsgEl.classList.remove("hidden");
      errMsgEl.textContent = `Import error (Code: ${code})`;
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

    inpUnity.addEventListener("change", () => {
      const valid = [...inpUnity.files].filter((f) => ALLOWED_UNITY_RE.test(normalizeSubPath(f.webkitRelativePath)));
      validUnityCount = valid.length;
      if (validUnityCount > 0) {
        pillUnity.textContent = `${validUnityCount.toLocaleString()} bundles detected`;
        pillUnity.className = "import-val-pill ok";
      } else if (inpUnity.files.length > 0) {
        pillUnity.textContent = "No valid bundles";
        pillUnity.className = "import-val-pill err";
      } else {
        pillUnity.textContent = "";
        pillUnity.className = "import-val-pill";
      }
      syncImportButton();
    });

    inpLocal.addEventListener("change", () => {
      const valid = [...inpLocal.files].filter((f) => {
        const rel = normalizeSubPath(f.webkitRelativePath);
        return ALLOWED_CATALOG_RE.test(rel) || ALLOWED_HTTP_RE.test(rel) || ALLOWED_DIRECT_RE.test(rel);
      });
      validLocalCount = valid.length;
      if (validLocalCount > 0) {
        pillLocal.textContent = `${validLocalCount.toLocaleString()} valid files detected`;
        pillLocal.className = "import-val-pill ok";
      } else if (inpLocal.files.length > 0) {
        pillLocal.textContent = "No valid cache files";
        pillLocal.className = "import-val-pill err";
      } else {
        pillLocal.textContent = "";
        pillLocal.className = "import-val-pill";
      }
      syncImportButton();
    });

    async function runCloudImport() {
      if (isRunning) return;
      isRunning = true;
      syncImportButton();
      clearError();
      startTimer();

      const pool = createHashPool(Math.min(4, navigator.hardwareConcurrency || 2));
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

        setProgress(5, "Checking archive state...", "Comparing local files with archive");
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

        // Hash candidates locally in Web Workers and keep only novel/changed delta files
        const deltaFiles = [];
        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          if (i % 10 === 0 || i === candidates.length - 1) {
            setProgress(
              5 + Math.round((i / candidates.length) * 35),
              "Scanning local files...",
              `${(i + 1).toLocaleString()} / ${candidates.length.toLocaleString()} files checked`
            );
          }
          const forceReplace = Boolean(document.getElementById("cloud-force-replace")?.checked);
          const md5 = await pool.hash(c.file);
          if (forceReplace || knownHashes[c.relPath] !== md5) {
            deltaFiles.push({
              relPath: c.relPath,
              file: c.file,
              size: c.file.size,
              lastModified: c.file.lastModified || Date.now(),
              md5,
            });
          }
        }

        if (deltaFiles.length === 0) {
          setProgress(100, "Up to date", "No new or changed files detected.");
          return;
        }

        if (TURNSTILE_SITE_KEY && !turnstileToken) {
          throw new ImportCodeError("ERR_CAPTCHA");
        }

        setProgress(42, "Preparing upload...", `${deltaFiles.length.toLocaleString()} new/changed files`);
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
        const uploadQueue = [...(prep.uploads || [])];
        const totalUploads = uploadQueue.length;
        const runWorker = async () => {
          while (uploadQueue.length > 0) {
            const u = uploadQueue.shift();
            const item = byRel.get(u.relPath);
            let putRes;
            try {
              putRes = await origFetch(u.putUrl, {
                method: "PUT",
                body: item.file,
              });
            } catch (_) {
              throw new ImportCodeError("ERR_UPLOAD_NET");
            }
            if (!putRes.ok) {
              throw new ImportCodeError(`UPLOAD_${putRes.status}`);
            }
            uploadedCount += 1;
            setProgress(
              45 + Math.round((uploadedCount / Math.max(1, totalUploads)) * 35),
              "Uploading files...",
              `${uploadedCount.toLocaleString()} / ${totalUploads.toLocaleString()} uploaded`
            );
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, uploadQueue.length) }, runWorker));

        setProgress(82, "Starting import...", "Submitting update");
        let commitRes;
        try {
          commitRes = await origFetch(`${API_BASE}/api/import/commit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jobId: prep.jobId,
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

        // Poll job status until completed or error
        for (let tick = 0; tick < 360; tick++) {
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
            setProgress(100, "Import complete!", "Reloading archive...");
            setTimeout(() => window.location.reload(), 1800);
            return;
          }
          if (st.status === "error") {
            throw new ImportCodeError("ERR_JOB_FAILED");
          }
          const rawPhase = String(st.phase || st.status || "").toLowerCase();
          let safeDetail = "Processing update...";
          if (rawPhase.includes("queue")) safeDetail = "Queued for processing...";
          else if (rawPhase.includes("download") || rawPhase.includes("receiv") || rawPhase.includes("load") || rawPhase.includes("prepar")) safeDetail = "Preparing update files...";
          else if (rawPhase.includes("validat") || rawPhase.includes("verif")) safeDetail = "Verifying file integrity...";
          else if (rawPhase.includes("index")) safeDetail = "Updating archive index...";
          else if (rawPhase.includes("extract") || rawPhase.includes("direct") || rawPhase.includes("media")) safeDetail = "Extracting archive assets...";
          else if (rawPhase.includes("build") || rawPhase.includes("final")) safeDetail = "Finalizing archive data...";
          else if (rawPhase.includes("upload") || rawPhase.includes("publish")) safeDetail = "Publishing update...";
          setProgress(88, "Processing update...", safeDetail);
        }
        throw new ImportCodeError("ERR_TIMEOUT");
      } catch (err) {
        const code = err instanceof ImportCodeError ? err.code : "ERR_UNKNOWN";
        phaseLbl.textContent = "Import failed";
        showSanitizedError(code);
      } finally {
        stopTimer();
        pool.terminate();
        isRunning = false;
        syncImportButton();
        turnstileToken = "";
        if (window.turnstile && turnstileWidgetId !== null) {
          try { window.turnstile.reset(turnstileWidgetId); } catch (_) {}
        }
      }
    }

    // Intercept the modal footer's native "Import" button in capture phase so legacy local handler never runs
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

  if (isCloud) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initCloudImportModal, { once: true });
    } else {
      initCloudImportModal();
    }
  }

  window.GGXCloud = {
    isCloud,
    assetsBaseUrl: ASSETS_BASE,
    apiBaseUrl: API_BASE,
    ensureBoot,
    ensureAudioRegistry,
    ensureDirectRegistry,
    resolvePersistentAudio,
    imgUrl,
    audioUrl,
    directUrl,
    engineUrl,
    initCloudImportModal,
  };
})();