/* GGXView — Muv-Luv Girls Garden X Interactive Archive */
(() => {
  "use strict";

  const VOICE_BUCKET_LABELS = {
    ASCS: "Home & Lounge",
    ASS: "Special",
    ASCB: "Battle",
    ASCM: "Expressions",
    ASTM: "Talk",
    ASA: "Scene",
    SE: "Sound Effects",
    ASASE: "Story SFX",
    LocalSFX: "System SFX",
  };
  const VOICE_BUCKET_I18N = {
    ASCS: "audio.homeLounge",
    ASS: "audio.special",
    ASCB: "audio.battle",
    ASCM: "audio.expressions",
    ASTM: "audio.talk",
    ASA: "modal.scene",
    SE: "audio.battleSfx",
    ASASE: "audio.storySfx",
    LocalSFX: "audio.systemSfx",
  };
  function _voiceBucketLabel(bucket) {
    const k = VOICE_BUCKET_I18N[bucket];
    return k ? _uiText(k, VOICE_BUCKET_LABELS[bucket] || bucket) : (VOICE_BUCKET_LABELS[bucket] || bucket);
  }
  const SPINE_ROLE_LABELS = {
    SCS: "Standing",
    SBSX: "H-CG",
    SCBS: "Back View",
    SBCV: "Cockpit",
    SBC: "Battle",
    SBM: "MG Unit",
    SBES: "Skill Cut-In",
    SSD: "Minigame Chibi",
    SAS: "Title",
  };
  const ILLUST_PREFIX_LABELS = {
    TCBX: "H-CG",
    TSTX: "Story Still",
    TMB: "Key Art",
    TMCB: "Episode Chapter Cover",
    TMGIB: "Stage Visual",
    TFB: "Event Visual",
    TQTB: "Quest Visual",
    TAB: "Background",
    BFA: "Battlefield",
    ICV: "Portrait",
  };

  const state = {
    index: null,

    hubMode: "chars",
    hubSearch: "",
    hubTeam: "ALL",
    activeHubBaseId: null,
    hubPlayerAudio: new Audio(),

    spineFilter: "ALL",
    spineTeam: "ALL",
    spineSearch: "",
    activeSpineKey: null,
    activeSpineMeta: null,

    sceneMode: "full",
    sceneSearch: "",
    activeSceneMeta: null,
    activeSceneDetail: null,
    activeHomeScenario: null,
    composerHeaderSpineOverride: false,
    autoPlayEnabled: false,
    fastForwardEnabled: false,
    typewriterTimer: null,
    typewriterDone: true,
    typewriterFullText: "",
    titleBannerTimer: null,
    activeBranchSelectionId: 0,
    choiceHistory: {},
    _lastVnBgKey: "",
    _lastVnBgTransform: "",
    _lastCueIndex: -1,
    scenePlayIndex: 0,
    scenePlayToken: 0,
    sceneSequenceRunning: false,
    sceneAdvanceTimer: null,
    fastForwardTimer: null,
    composerCues: [],
    spinePicker: {
      cueIndex: -1,
      prefix: "ALL",
      search: "",
    },
    bgmAudio: null,
    pendingSceneBgmKey: "",
    seAudio: new Audio(),
    audioDurationCache: {},
    picker: {
      cueIndex: -1,
      field: "audioKey",
      bank: "SUGGESTED",
      search: "",
      activeGroupId: null,
      previewKey: null,
    },

    galleryGroup: "all1080",
    gallerySubGroup: "ALL",
    galleryPrefix: "ALL",
    gallerySearch: "",
    galleryShowAdult: true,
    galleryLimit: 80,

    lobbyKind: "sbc",
    lobbySearch: "",
    lobbyTapMode: "all",
    lobbyActiveId: "",
    lobbyChar2Key: "",
    lobbyBgKey: "",
    lobbyBgmKey: "",
    lobbyIdleAuto: false,
    lobbySpeechToken: 0,
    lobbyLastSpeech: null,
    lobbyLastActorSlot: "Character1",
    lobbyTapIndices: {},
    lobbyInitialized: false,
    lobbyTypewriterTimer: null,
    lobbyTypewriterSpans: null,
    lobbyTypewriterDone: true,
    lobbyTypewriterFullText: "",
    lobbyIdleTimer: null,
    lobbyHideTimer: null,
    voiceDuckEnabled: true,

    collectibleGroup: "all",
    collectibleSearch: "",
    collectibleLimit: 120,
    collectiblesRendered: false,

    bgmSearch: "",
    bgmCategory: "all",
    audioBank: "ALL",
    voiceGroupSearch: "",
    voiceGroupLimit: 200,
    activeVoiceGroup: null,
    audioDeckQueue: [],
    audioDeckIndex: -1,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  function _debounce(fn, wait = 140) {
    let tid = 0;
    return function (...args) {
      if (tid) clearTimeout(tid);
      tid = setTimeout(() => {
        tid = 0;
        fn.apply(this, args);
      }, wait);
    };
  }

  // ==================== WEB AUDIO + REAL-TIME LIP-SYNC ====================
  // Exact Unity CockpitViewComponent::ApplyVolume (GameAssembly.dll 0x15eb3c0):
  // VolumeUpperThreshold = 0.004f, exponent = 0.6f, alpha = 0.2f + pow(clamp01(v / 0.004), 0.6) * 0.8f (0 when v <= 0).
  const COCKPIT_VOL_UPPER = 0.004;
  function calcCockpitHighlightAlpha(voiceVolume) {
    if (!(voiceVolume > 0)) return 0;
    const norm = Math.min(1, Math.max(0, voiceVolume / COCKPIT_VOL_UPPER));
    const curved = Math.min(1, Math.max(0, Math.pow(norm, 0.6)));
    return 0.2 + curved * 0.8;
  }

  class LipSyncAudio {
    constructor(options = {}) {
      this.ctx = null;
      this._volume = Math.max(0, Math.min(1, Number(options.volume ?? 1.0)));
      this.audio = new Audio();
      this.audio.crossOrigin = "anonymous";
      this.audio.loop = false;
      this.audio.volume = this._volume;
      this.srcNode = null;
      this.analyser = null;
      this.gainNode = null;
      this.trackAnalysers = [];
      this.buf = null;
      this.floatBuf = null;
      this.level = 0;
      this.isPlaying = false;
      this.onEnded = null;
      this._playSeq = 0;
      this._extraPool = [];
      this._activeSet = new Set();
      this._activeTrackIndices = new Set();
      this._totalTracksInPlay = 0;

      this._attachTrackEvents(this.audio, 0);
    }

    _attachTrackEvents(el, trackIdx) {
      el._trackIdx = trackIdx;
      const finishTrack = (fireCallback) => {
        if (el._seq !== this._playSeq) return;
        this._activeSet.delete(el);
        this._activeTrackIndices.delete(trackIdx);
        if (this._activeSet.size === 0) {
          this.isPlaying = false;
          this.level = 0;
          if (fireCallback && typeof this.onEnded === "function") {
            const cb = this.onEnded;
            this.onEnded = null;
            cb();
          }
        }
      };
      el.addEventListener("ended", () => finishTrack(true));
      el.addEventListener("error", () => finishTrack(this.isPlaying));
      el.addEventListener("pause", () => finishTrack(false));
      el.addEventListener("play", () => {
        if (el._seq !== this._playSeq) return;
        this._activeSet.add(el);
        this._activeTrackIndices.add(trackIdx);
        this.isPlaying = true;
      });
    }

    _ensureGraph() {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AudioCtx();
        // Keep element volume at 1.0 and apply user volume on post-analyser GainNode,
        // matching Unity's AudioSource.GetOutputData (pre-AudioMixer) so voice-reactive
        // lip-sync & cockpit highlight keep exact calibration regardless of volume slider.
        this.audio.volume = 1.0;
        this.srcNode = this.ctx.createMediaElementSource(this.audio);
        const t0Analyser = this.ctx.createAnalyser();
        t0Analyser.fftSize = 512;
        t0Analyser.smoothingTimeConstant = 0;
        this.trackAnalysers = [t0Analyser];
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 512;
        this.analyser.smoothingTimeConstant = 0.72;
        this.gainNode = this.ctx.createGain();
        this.gainNode.gain.value = this._volume;
        this.buf = new Uint8Array(this.analyser.fftSize);
        this.floatBuf = new Float32Array(512);
        this.srcNode.connect(t0Analyser);
        t0Analyser.connect(this.analyser);
        this.analyser.connect(this.gainNode);
        this.gainNode.connect(this.ctx.destination);
      }
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
    }

    unlock() {
      try {
        this._ensureGraph();
        if (this.ctx && this.ctx.state === "suspended") {
          this.ctx.resume().catch(() => {});
        }
      } catch (_) {}
    }

    setVolume(v) {
      this._volume = Math.max(0, Math.min(1, Number(v) || 0));
      if (this.gainNode) {
        this.gainNode.gain.value = this._volume;
        this.audio.volume = 1.0;
        for (const p of this._extraPool) {
          p.audio.volume = 1.0;
        }
      } else {
        this.audio.volume = this._volume;
        for (const p of this._extraPool) {
          p.audio.volume = this._volume;
        }
      }
    }

    _getTrackSlot(idx) {
      if (idx === 0) return this.audio;
      const poolIdx = idx - 1;
      while (this._extraPool.length <= poolIdx) {
        const nextTrackIdx = this._extraPool.length + 1;
        const a = new Audio();
        a.crossOrigin = "anonymous";
        a.loop = false;
        a.volume = this.gainNode ? 1.0 : this._volume;
        this._attachTrackEvents(a, nextTrackIdx);
        const src = this.ctx.createMediaElementSource(a);
        const trAn = this.ctx.createAnalyser();
        trAn.fftSize = 512;
        trAn.smoothingTimeConstant = 0;
        src.connect(trAn);
        trAn.connect(this.analyser);
        this.trackAnalysers[nextTrackIdx] = trAn;
        this._extraPool.push({ audio: a, src, analyser: trAn });
      }
      return this._extraPool[poolIdx].audio;
    }

    async playUrl(url, onEnded = null, loop = false) {
      return this.playUrls(url ? [url] : [], onEnded, loop);
    }

    async playUrls(urls, onEnded = null, loop = false) {
      const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
      this.stop();
      if (!list.length) {
        if (typeof onEnded === "function") onEnded();
        return;
      }
      const mySeq = ++this._playSeq;
      this._ensureGraph();
      if (this.ctx && this.ctx.state === "suspended") {
        try {
          await Promise.race([
            this.ctx.resume(),
            new Promise((r) => setTimeout(r, 140)),
          ]);
        } catch (_) {}
        if (mySeq !== this._playSeq) return;
      }
      this.onEnded = onEnded;
      this._totalTracksInPlay = list.length;
      const tracks = list.map((u, i) => {
        const el = this._getTrackSlot(i);
        el._seq = mySeq;
        el.loop = Boolean(loop);
        el.src = u;
        try {
          el.currentTime = 0;
        } catch (_) {}
        this._activeSet.add(el);
        this._activeTrackIndices.add(i);
        return el;
      });

      const results = await Promise.allSettled(tracks.map((el) => el.play()));
      if (mySeq !== this._playSeq) {
        tracks.forEach((el) => {
          try { el.pause(); } catch (_) {}
        });
        return;
      }

      let okCount = 0;
      let firstErr = null;
      results.forEach((res, i) => {
        if (res.status === "fulfilled") {
          okCount++;
        } else {
          this._activeSet.delete(tracks[i]);
          this._activeTrackIndices.delete(i);
          if (!firstErr) firstErr = res.reason;
        }
      });

      if (okCount === 0) {
        this.isPlaying = false;
        this.level = 0;
        this.onEnded = null;
        this._totalTracksInPlay = 0;
        if (firstErr && firstErr.name === "AbortError") return;
        if (firstErr) throw firstErr;
        return;
      }
      this.isPlaying = this._activeSet.size > 0;
    }

    stop() {
      this._playSeq++;
      this.onEnded = null;
      this._activeSet.clear();
      this._activeTrackIndices.clear();
      this._totalTracksInPlay = 0;
      const all = [this.audio, ...this._extraPool.map((p) => p.audio)];
      for (const a of all) {
        a._seq = -1;
        a.loop = false;
        try {
          a.pause();
          a.currentTime = 0;
        } catch (_) {}
      }
      this.isPlaying = false;
      this.level = 0;
    }

    sampleVoiceVolume(trackIdx = -1) {
      // Exact Unity VoiceSample::Update (0x1369aa0): 512-sample float PCM mean(|x|)
      if (!this.isPlaying || !this.analyser || !this.floatBuf || this._activeTrackIndices.size === 0) {
        return 0;
      }
      if (this.ctx && this.ctx.state !== "running") return 0;
      let targetAnalyser = this.analyser;
      if (trackIdx >= 0 && this._totalTracksInPlay > 1 && trackIdx < this._totalTracksInPlay) {
        if (!this._activeTrackIndices.has(trackIdx)) return 0;
        if (this.trackAnalysers[trackIdx]) targetAnalyser = this.trackAnalysers[trackIdx];
      } else if (this.trackAnalysers[0] && this._totalTracksInPlay === 1) {
        targetAnalyser = this.trackAnalysers[0];
      }
      targetAnalyser.getFloatTimeDomainData(this.floatBuf);
      let sumAbs = 0;
      const n = this.floatBuf.length;
      for (let i = 0; i < n; i++) {
        sumAbs += Math.abs(this.floatBuf[i]);
      }
      const meanAbs = sumAbs / n;
      // Ignore sub-1e-5 (-100 dBFS) browser codec denormal noise floor
      return meanAbs > 1e-5 ? meanAbs : 0;
    }

    sampleRms() {
      if (
        !this.isPlaying ||
        !this.analyser ||
        !this.buf ||
        this._activeTrackIndices.size === 0 ||
        (this.ctx && this.ctx.state !== "running")
      ) {
        this.level = 0;
        return 0;
      }
      this.analyser.getByteTimeDomainData(this.buf);
      let sum = 0;
      for (let i = 0; i < this.buf.length; i++) {
        const v = (this.buf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / this.buf.length);
      const scaled = Math.min(1, rms * 1.65);
      const k = scaled > this.level ? 0.34 : 0.18;
      this.level += (scaled - this.level) * k;
      return this.level;
    }
  }

  // ==================== SPINE 4.2 WEBGL STAGE ====================
  class Spine42Stage {
    constructor(canvasEl, lipAudio, options = {}) {
      this.canvas = canvasEl;
      this.lipAudio = lipAudio;
      this.lipThreshold = 0.08;
      this.lipSyncAllowed = true;
      this.frameMode = options.frameMode || "wide16x9";
      this.cameraLocked = options.cameraLocked !== undefined ? Boolean(options.cameraLocked) : true;
      this.allowFreeCam = Boolean(options.allowFreeCam);
      this.onTick = options.onTick || null;
      this.onLipSample = options.onLipSample || null;

      // Lazy WebGL context creation: avoid allocating 4 GPU contexts at page boot
      this.gl = null;
      this.renderer = null;
      this._glFailed = false;
      this._resizeObs = null;
      this._cachedClientW = 0;
      this._cachedClientH = 0;
      this._dirtyResize = true;
      this._rafId = 0;
      this._stencilMaskRes = null;
      this._fadeFbo = null;
      this._isChoiceFrame = false;
      this.assetManager = null;
      this.alpha = 1;
      this.fade = null;

      this.skelData = null;
      this.skeleton = null;
      this.animState = null;
      this.manifest = null;
      this.animations = [];
      this.skins = [];
      this.slots = [];
      this.hiddenSlots = new Set();
      this.mouthMap = null;
      this.eyeMap = null;
      this.animsWithEyeKey = new Set();
      this.animsWithMouthKey = new Set();
      this.setupBounds = null;
      this.wideBounds = null;
      this.multiActors = [];
      this.dyingActors = [];
      this._actorCache = new Map();

      this.eyeMode = "auto";
      this._blinkTimer = 2.8;
      this._blinkStage = "idle";
      this._blinkStageTime = 0;
      this._lip = { state: "closed", holdTimer: 0, prevPeak: 0 };

      this.paused = false;
      this.loop = true;
      this.speed = 1.0;
      this.flipX = false;
      this.physicsEnabled = true;
      this.pma = false;
      this.currentAnim = "";
      this.currentAnimSpec = "";
      this._loadToken = 0;
      this._loopRunning = false;

      this.lastTime = performance.now() / 1000;
      if (this.allowFreeCam) this._initPointer();
      this._loopFrame = this._loopFrame.bind(this);
      if (options.autoStart === true) this.startLoop();
    }

    _getTargetDpr() {
      const raw = window.devicePixelRatio || 1;
      return Math.min(window.innerWidth <= 768 ? 1.5 : 2, raw);
    }

    _ensureGL() {
      if (this.gl && this.renderer) return true;
      if (this._glFailed || !this.canvas) return false;
      // preserveDrawingBuffer: false eliminates per-frame full-framebuffer GPU copies;
      // renderNativeCanvas1080() redraws synchronously right before PNG capture.
      this.gl = this.canvas.getContext("webgl", {
        alpha: true,
        premultipliedAlpha: true,
        stencil: true,
        preserveDrawingBuffer: false,
      });
      this.renderer = this.gl ? new spine.SceneRenderer(this.canvas, this.gl, true) : null;
      if (!this.gl || !this.renderer) {
        this._glFailed = true;
        return false;
      }
      if (typeof ResizeObserver === "function" && !this._resizeObs) {
        this._resizeObs = new ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect;
          if (rect) {
            this._cachedClientW = Math.round(rect.width);
            this._cachedClientH = Math.round(rect.height);
          }
          this._dirtyResize = true;
        });
        this._resizeObs.observe(this.canvas);
      }
      this._dirtyResize = true;
      return true;
    }

    hasRenderableContent() {
      return Boolean(
        (this.skeleton && this.animState) ||
        (this.multiActors && this.multiActors.length) ||
        (this.dyingActors && this.dyingActors.length)
      );
    }

    trimCache(maxKeep = 4) {
      if (!this._actorCache || this._actorCache.size <= maxKeep) return;
      for (const [k, entry] of Array.from(this._actorCache.entries())) {
        if (this._actorCache.size <= maxKeep) break;
        const am = entry?.assetManager;
        if (am && this._isAssetManagerInUse(am)) continue;
        this._actorCache.delete(k);
        if (am) {
          try { am.dispose(); } catch (_) {}
        }
      }
    }

    startLoop() {
      if (this._loopRunning || document.hidden || !this.hasRenderableContent()) return;
      if (!this._ensureGL()) return;
      this._loopRunning = true;
      this._dirtyResize = true;
      this.lastTime = performance.now() / 1000;
      this._rafId = requestAnimationFrame(this._loopFrame);
    }

    stopLoop() {
      this._loopRunning = false;
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = 0;
      }
    }

    _initPointer() {
      let dragging = false;
      let lastX = 0;
      let lastY = 0;
      const onMouseMove = (e) => {
        if (this.cameraLocked || !dragging || !this.renderer) {
          onMouseUp();
          return;
        }
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        const cam = this.renderer.camera;
        const dpr = this._getTargetDpr();
        cam.position.x -= dx * cam.zoom * dpr;
        cam.position.y += dy * cam.zoom * dpr;
      };
      const onMouseUp = () => {
        if (!dragging) return;
        dragging = false;
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };
      this.canvas.addEventListener("mousedown", (e) => {
        if (this.cameraLocked || e.button !== 0 || !this.renderer) return;
        dragging = true;
        lastX = e.clientX;
        lastY = e.clientY;
        window.addEventListener("mousemove", onMouseMove);
        window.addEventListener("mouseup", onMouseUp);
      });
      this.canvas.addEventListener(
        "wheel",
        (e) => {
          if (this.cameraLocked || !this.renderer) return;
          e.preventDefault();
          const factor = e.deltaY > 0 ? 1.1 : 0.9;
          const cam = this.renderer.camera;
          cam.zoom = Math.max(0.12, Math.min(8.0, cam.zoom * factor));
        },
        { passive: false }
      );

      // Mobile touch support for Free Cam (1-finger pan + 2-finger pinch-to-zoom & pan)
      let touchMode = "none"; // "none" | "pan" | "pinch"
      let tLastX = 0;
      let tLastY = 0;
      let pinchStartDist = 0;
      let pinchStartZoom = 1;
      let pinchLastMidX = 0;
      let pinchLastMidY = 0;

      const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      const touchMid = (t1, t2) => ({ x: (t1.clientX + t2.clientX) * 0.5, y: (t1.clientY + t2.clientY) * 0.5 });
      const isStudioFrame = this.canvas?.id === "studio-canvas";
      const touchTarget = (isStudioFrame && this.canvas.parentElement) ? this.canvas.parentElement : this.canvas;

      touchTarget.addEventListener(
        "touchstart",
        (e) => {
          if (e.target && e.target.closest && e.target.closest("button, select, input, a")) return;
          if (isStudioFrame) {
            e.preventDefault();
            e.stopPropagation();
          }
          if (this.cameraLocked) return;
          if (e.touches.length === 1) {
            e.preventDefault();
            touchMode = "pan";
            tLastX = e.touches[0].clientX;
            tLastY = e.touches[0].clientY;
          } else if (e.touches.length >= 2) {
            e.preventDefault();
            touchMode = "pinch";
            pinchStartDist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
            pinchStartZoom = this.renderer.camera.zoom;
            const mid = touchMid(e.touches[0], e.touches[1]);
            pinchLastMidX = mid.x;
            pinchLastMidY = mid.y;
          }
        },
        { passive: false }
      );

      touchTarget.addEventListener(
        "touchmove",
        (e) => {
          if (e.target && e.target.closest && e.target.closest("button, select, input, a")) return;
          if (isStudioFrame) {
            e.preventDefault();
            e.stopPropagation();
          }
          if (this.cameraLocked || touchMode === "none" || !this.renderer) return;
          const cam = this.renderer.camera;
          const dpr = this._getTargetDpr();
          if (touchMode === "pan" && e.touches.length === 1) {
            e.preventDefault();
            const dx = e.touches[0].clientX - tLastX;
            const dy = e.touches[0].clientY - tLastY;
            tLastX = e.touches[0].clientX;
            tLastY = e.touches[0].clientY;
            cam.position.x -= dx * cam.zoom * dpr;
            cam.position.y += dy * cam.zoom * dpr;
          } else if (e.touches.length >= 2) {
            e.preventDefault();
            if (touchMode !== "pinch") {
              touchMode = "pinch";
              pinchStartDist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
              pinchStartZoom = cam.zoom;
              const midInit = touchMid(e.touches[0], e.touches[1]);
              pinchLastMidX = midInit.x;
              pinchLastMidY = midInit.y;
              return;
            }
            const dist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
            cam.zoom = Math.max(0.12, Math.min(8.0, pinchStartZoom * (pinchStartDist / dist)));
            const mid = touchMid(e.touches[0], e.touches[1]);
            const mdx = mid.x - pinchLastMidX;
            const mdy = mid.y - pinchLastMidY;
            pinchLastMidX = mid.x;
            pinchLastMidY = mid.y;
            cam.position.x -= mdx * cam.zoom * dpr;
            cam.position.y += mdy * cam.zoom * dpr;
          }
        },
        { passive: false }
      );

      const handleTouchEnd = (e) => {
        if (this.cameraLocked) {
          touchMode = "none";
          return;
        }
        if (e.touches.length === 1) {
          touchMode = "pan";
          tLastX = e.touches[0].clientX;
          tLastY = e.touches[0].clientY;
        } else if (e.touches.length >= 2) {
          touchMode = "pinch";
          pinchStartDist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
          pinchStartZoom = this.renderer.camera.zoom;
          const mid = touchMid(e.touches[0], e.touches[1]);
          pinchLastMidX = mid.x;
          pinchLastMidY = mid.y;
        } else {
          touchMode = "none";
        }
      };
      touchTarget.addEventListener("touchend", handleTouchEnd, { passive: true });
      touchTarget.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    }

    resize(forceMeasure = false) {
      if (!this.gl || !this.renderer) return;
      const w = (forceMeasure || !this._resizeObs || this._cachedClientW <= 0)
        ? this.canvas.clientWidth
        : this._cachedClientW;
      const h = (forceMeasure || !this._resizeObs || this._cachedClientH <= 0)
        ? this.canvas.clientHeight
        : this._cachedClientH;
      this._cachedClientW = w;
      this._cachedClientH = h;
      this._dirtyResize = false;
      if (w <= 0 || h <= 0) return;
      const dpr = this._getTargetDpr();
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (this.canvas.width !== pw || this.canvas.height !== ph) {
        this.canvas.width = pw;
        this.canvas.height = ph;
      }
      this.renderer.camera.setViewport(pw, ph);
      this.gl.viewport(0, 0, pw, ph);
    }

    _cleanupActorDom(list) {
      for (const a of list || []) {
        if (a._bgBoxEl) { a._bgBoxEl.remove(); a._bgBoxEl = null; }
        if (a._fgBoxEl) { a._fgBoxEl.remove(); a._fgBoxEl = null; }
        a._hiEl = null;
      }
    }

    _isAssetManagerInUse(am) {
      if (!am) return false;
      if (this.assetManager === am) return true;
      if ((this.multiActors || []).some((a) => a.assetManager === am)) return true;
      if ((this.dyingActors || []).some((a) => a.assetManager === am)) return true;
      if (this._actorCache && typeof this._actorCache.values === "function") {
        for (const cached of this._actorCache.values()) {
          if (cached && cached.assetManager === am) return true;
        }
      }
      return false;
    }

    _releaseActorAssetManager(actor) {
      const am = actor?.assetManager;
      if (!am || !actor._ownsAssetManager) return;
      if (this.assetManager === am) return;
      if ((this.multiActors || []).some((a) => a !== actor && a.assetManager === am)) return;
      if ((this.dyingActors || []).some((a) => a !== actor && a.assetManager === am)) return;
      if (this._actorCache && typeof this._actorCache.values === "function") {
        for (const cached of this._actorCache.values()) {
          if (cached && cached.assetManager === am) return;
        }
      }
      try { am.dispose(); } catch (_) {}
    }

    _dropActorsImmediate() {
      this._cleanupActorDom(this.multiActors);
      this._cleanupActorDom(this.dyingActors);
      const dying = [...(this.dyingActors || [])];
      this.multiActors = [];
      for (const da of dying) this._releaseActorAssetManager(da);
      this.dyingActors = [];
    }

    clear() {
      this._loadToken++;
      const oldAm = this.assetManager;
      const dying = [...(this.dyingActors || [])];
      this._cleanupActorDom(this.multiActors);
      this._cleanupActorDom(this.dyingActors);
      this.multiActors = [];
      this.dyingActors = [];
      this.assetManager = null;
      if (oldAm) {
        try { oldAm.dispose(); } catch (_) {}
      }
      for (const da of dying) {
        const dam = da.assetManager;
        if (da._ownsAssetManager && dam && dam !== oldAm) {
          try { dam.dispose(); } catch (_) {}
        }
      }
      this.alpha = 1;
      this.fade = null;
      this._isChoiceFrame = false;
      this.manifest = null;
      this.skelData = null;
      this.skeleton = null;
      this.animState = null;
      this.animations = [];
      this.skins = [];
      this.slots = [];
      this.mouthMap = null;
      this.eyeMap = null;
      this.setupBounds = null;
      this.wideBounds = null;
      this.cockpitMonitorRect = null;
      this.alpha = 1;
      this.fade = null;
      this.currentAnim = "";
      this.currentAnimSpec = "";
      this.animsWithEyeKey.clear();
      this.animsWithMouthKey.clear();
      if (this.gl) {
        this.gl.clearColor(0, 0, 0, 0);
        this.gl.clear(this.gl.COLOR_BUFFER_BIT);
      }
      this.stopLoop();
    }

    async load(spineKey, options = {}) {
      if (!this._ensureGL()) return null;
      const loadTok = ++this._loadToken;
      const loaderEl = this.canvas?.parentElement?.querySelector(".zartum-stage-loader");
      loaderEl?.classList.remove("hidden");
      try {
      const instant = Boolean(options.instant);
      const prevHadLive = Boolean(this.skeleton && this.animState) || (this.multiActors && this.multiActors.length > 0);
      const res = await fetch(`/api/spine?key=${encodeURIComponent(spineKey)}`);
      if (!res.ok) {
        throw new Error((await res.text()) || `HTTP ${res.status}`);
      }
      const manifest = await res.json();
      if (loadTok !== this._loadToken) return null;

      const am = new spine.AssetManager(this.renderer.context, "");
      am.loadTextureAtlas(manifest.atlasUrl, undefined, undefined, manifest.textureMap || undefined);
      if (manifest.isBinary) {
        am.loadBinary(manifest.skeletonUrl);
      } else {
        am.loadJson(manifest.skeletonUrl);
      }
      await am.loadAll();
      if (loadTok !== this._loadToken) {
        try {
          am.dispose();
        } catch (_) {}
        return null;
      }

      const atlas = am.require(manifest.atlasUrl);
      const atlasLoader = new spine.AtlasAttachmentLoader(atlas);
      const rawAsset = am.require(manifest.skeletonUrl);
      const skelData = manifest.isBinary
        ? new spine.SkeletonBinary(atlasLoader).readSkeletonData(rawAsset)
        : new spine.SkeletonJson(atlasLoader).readSkeletonData(rawAsset);

      const skeleton = new spine.Skeleton(skelData);
      skeleton.scaleX = this.flipX ? -1 : 1;
      skeleton.scaleY = 1;
      skeleton.setToSetupPose();
      skeleton.updateWorldTransform(spine.Physics.reset);

      const stateData = new spine.AnimationStateData(skelData);
      stateData.defaultMix = 0.18;
      const animState = new spine.AnimationState(stateData);

      // Crossfade from whatever is currently on the stage instead of cutting at the start of the load.
      const prevAm = this.assetManager;
      if (instant) {
        this._dropActorsImmediate();
      } else {
        if (this.multiActors && this.multiActors.length) {
          this.fadeOutAllMultiActors(240, options.cockpitFadeOuts || null);
        }
        if (this.skeleton && this.animState) {
          this.fadeOutSingleToDying(240);
        }
      }

      this.assetManager = am;
      if (prevAm && prevAm !== am && !this._isAssetManagerInUse(prevAm)) {
        try {
          prevAm.dispose();
        } catch (_) {}
      }
      this.manifest = manifest;
      this.skelData = skelData;
      this.skeleton = skeleton;
      this.animState = animState;
      this.pma = Boolean(manifest.premultipliedAlpha);
      this.hiddenSlots.clear();
      this.animations = skelData.animations.map((a) => a.name);
      this.skins = skelData.skins.map((s) => s.name);
      this.slots = skeleton.slots.map((s) => s.data.name);

      this.mouthMap = this._buildSlotMoodMap(skelData, "mouth", "mouth");
      this.eyeMap = this._buildSlotMoodMap(skelData, "eye", "eye");
      this._detectAnimationSlotKeys(manifest.isBinary ? null : rawAsset, skelData);

      const off = new spine.Vector2();
      const sz = new spine.Vector2();
      skeleton.getBounds(off, sz, []);
      this.setupBounds = { x: off.x, y: off.y, w: sz.x, h: sz.y };
      this.wideBounds = this._computeWideAnimatedBounds(skeleton, skelData, animState, this.setupBounds);
      this._isChoiceFrame = false;

      const enteredByFade = !instant && (Number(options.fadeInMs) > 0 || prevHadLive);
      this.alpha = enteredByFade ? 0 : 1;
      this.fade = enteredByFade
        ? { from: 0, to: 1, startMs: performance.now(), durMs: Math.max(60, Number(options.fadeInMs) || 240) }
        : null;

      const optAnim = options.animation && String(options.animation).includes("|")
        ? String(options.animation)
        : this._resolveAnimationName(options.animation);
      const preferred =
        optAnim ||
        (/^SBES\//i.test(spineKey) ? this._resolveAnimationName("SequenceIn") : "") ||
        this.animations.find((n) => /^(Normal|IdlingLoop|Idle|Animation_1_Loop|SequenceIn)$/i.test(n)) ||
        this.animations[0] ||
        "";

      if (preferred) {
        this.setAnimation(preferred, options.loop !== undefined ? options.loop : this.loop);
      } else {
        this._applyFaceState(0);
        this.skeleton.updateWorldTransform(spine.Physics.reset);
      }

      this.resize(true);
      const defaultMode = options.frameMode || (/^SBCV\//i.test(spineKey) && this === studioStage ? "cockpit" : this.frameMode);
      this.fitCamera(defaultMode);
      this.startLoop();
      return manifest;
      } finally {
        if (loadTok === this._loadToken) loaderEl?.classList.add("hidden");
      }
    }

    async _getOrLoadActorAsset(spineKey, loadTok) {
      if (!this._ensureGL()) return null;
      if (this._actorCache.has(spineKey)) {
        const cached = this._actorCache.get(spineKey);
        this._actorCache.delete(spineKey);
        this._actorCache.set(spineKey, cached);
        return cached;
      }
      const res = await fetch(`/api/spine?key=${encodeURIComponent(spineKey)}`);
      if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
      const manifest = await res.json();
      if (loadTok !== this._loadToken) return null;

      const am = new spine.AssetManager(this.renderer.context, "");
      am.loadTextureAtlas(manifest.atlasUrl, undefined, undefined, manifest.textureMap || undefined);
      if (manifest.isBinary) am.loadBinary(manifest.skeletonUrl);
      else am.loadJson(manifest.skeletonUrl);
      await am.loadAll();
      if (loadTok !== this._loadToken) {
        try { am.dispose(); } catch (_) {}
        return null;
      }

      const atlas = am.require(manifest.atlasUrl);
      const atlasLoader = new spine.AtlasAttachmentLoader(atlas);
      const rawAsset = am.require(manifest.skeletonUrl);
      const skelData = manifest.isBinary
        ? new spine.SkeletonBinary(atlasLoader).readSkeletonData(rawAsset)
        : new spine.SkeletonJson(atlasLoader).readSkeletonData(rawAsset);

      const probe = new spine.Skeleton(skelData);
      probe.setToSetupPose();
      probe.updateWorldTransform(spine.Physics.reset);
      const off = new spine.Vector2();
      const sz = new spine.Vector2();
      probe.getBounds(off, sz, []);

      const mouthMap = this._buildSlotMoodMap(skelData, "mouth", "mouth");
      const eyeMap = this._buildSlotMoodMap(skelData, "eye", "eye");
      const animsWithEyeKey = new Set();
      const animsWithMouthKey = new Set();
      this._collectAnimSlotKeys(manifest.isBinary ? null : rawAsset, skelData, eyeMap, mouthMap, animsWithEyeKey, animsWithMouthKey);

      const maxCache = window.innerWidth <= 768 ? 8 : 14;
      if (this._actorCache.size >= maxCache) {
        const oldestKey = this._actorCache.keys().next().value;
        const oldest = this._actorCache.get(oldestKey);
        this._actorCache.delete(oldestKey);
        if (oldest && oldest.assetManager) {
          const inMulti = this.multiActors.some((a) => a.assetManager === oldest.assetManager);
          const inDying = this.dyingActors.some((a) => a.assetManager === oldest.assetManager);
          if (!inMulti && !inDying && this.assetManager !== oldest.assetManager) {
            try { oldest.assetManager.dispose(); } catch (_) {}
          } else {
            for (const a of this.multiActors) {
              if (a.assetManager === oldest.assetManager) a._ownsAssetManager = true;
            }
            for (const a of this.dyingActors) {
              if (a.assetManager === oldest.assetManager) a._ownsAssetManager = true;
            }
          }
        }
      }
      const entry = {
        manifest,
        assetManager: am,
        skelData,
        setupBounds: { x: off.x, y: off.y, w: sz.x, h: sz.y },
        mouthMap,
        eyeMap,
        animsWithEyeKey,
        animsWithMouthKey,
        animations: skelData.animations.map((a) => a.name),
      };
      this._actorCache.set(spineKey, entry);
      return entry;
    }

    _layoutMultiActors() {
      if (!this.multiActors.length) return;
      const vnMode = this.frameMode === "vn";
      const lobbyMode = this.frameMode === "lobby";
      const multiCount = this.multiActors.length;
      for (const act of this.multiActors) {
        const b = act.setupBounds || { x: -200, y: 0, w: 400, h: 1400 };
        const topY = isFinite(b.y + b.h) && b.h >= 10 ? b.y + b.h : 1200;
        const spec = act.spec;
        const toPose = (rawX, rawY, rawScale) => {
          const rs = (rawScale !== undefined && rawScale !== null) ? Number(rawScale) : 1000;
          if (lobbyMode) {
            const sc = (rs / 1000) * 0.94;
            return { x: Number(rawX) || 0, y: 365 - topY * sc, sc };
          }
          if (spec.isCockpit) {
            // Exact Unity Scenario.prefab CockpitView (520x520); decouple monitor coords from Spine skeleton so movement never triggers Spine physics
            const monScale = rs / 1000;
            const cx = (Number(rawX) || 0) / 1000;
            const cy = (rawY !== undefined && rawY !== null ? Number(rawY) : 120000) / 1000;
            const size = 520 * monScale;
            return { x: 0, y: -700, sc: 0.90, cx, cy, monScale, size };
          }
          if (spec.isBack) {
            // Exact Unity StandBack anc=(0.5,0), pos=(-50,0), scl=(92,92)
            const sc = (rs / 1000) * 0.92;
            const x = -50 + ((Number(rawX) || 0) / 1000) * 92;
            const y = -540 + ((rawY !== undefined && rawY !== null ? Number(rawY) : 0) / 1000) * 92;
            return { x, y, sc };
          }
          // Exact Unity Stand anc=(0.5,0.5), scl=(122,122) with exact SceneFrameMaster X/Y/Scale
          const modeMul = vnMode ? 1.22 : 0.68;
          const sc = (rs / 1000) * modeMul;
          const x = ((Number(rawX) || 0) / 1000) * 122;
          const y = vnMode ? (((rawY !== undefined && rawY !== null ? Number(rawY) : -11000) / 1000) * 122) : (440 - topY * sc);
          return { x, y, sc };
        };

        const defRawY = spec.isCockpit ? 120000 : (spec.isBack ? 0 : -11000);
        const startRawY = spec.y !== undefined && spec.y !== null ? spec.y : defRawY;
        const startRawSc = (spec.scale !== undefined && spec.scale !== null) ? Number(spec.scale) : 1000;
        const startPose = toPose(spec.x || 0, startRawY, startRawSc);
        let endPose = startPose;
        act.cockpitRect = null;

        // Character HasMove / position tween (supports Unity 1+ waypoint MovePathXs/Ys & MoveScale, including MoveScale: 0 fade-shrink)
        let tweenPoints = null;
        let tweenDur = 0;
        const mxs = Array.isArray(spec.movePathXs) ? spec.movePathXs : [];
        const mys = Array.isArray(spec.movePathYs) ? spec.movePathYs : [];
        const hasExplicitMoveScale = spec.moveScale !== undefined && spec.moveScale !== null;
        const endRawSc = hasExplicitMoveScale ? Number(spec.moveScale) : startRawSc;
        const hasMoveScale = hasExplicitMoveScale && endRawSc !== startRawSc;
        if (spec.hasMove && (mxs.length >= 1 || mys.length >= 1 || hasMoveScale)) {
          const pts = [startPose];
          const steps = Math.max(mxs.length, mys.length, 1);
          let curRx = Number(spec.x) || 0;
          let curRy = Number(startRawY);
          for (let i = 0; i < steps; i++) {
            if (i < mxs.length) curRx = Number(mxs[i]) || 0;
            if (i < mys.length) curRy = Number(mys[i]) || 0;
            const curRsc = startRawSc + (endRawSc - startRawSc) * ((i + 1) / steps);
            pts.push(toPose(curRx, curRy, curRsc));
          }
          endPose = pts[pts.length - 1];
          const hasDelta = spec.isCockpit
            ? pts.some((p) => Math.abs(p.cx - endPose.cx) > 1 || Math.abs(p.cy - endPose.cy) > 1 || Math.abs(p.monScale - endPose.monScale) > 0.005)
            : pts.some((p) => Math.abs(p.x - endPose.x) > 1 || Math.abs(p.y - endPose.y) > 1 || Math.abs(p.sc - endPose.sc) > 0.005);
          tweenDur = Number(spec.movePathDuration) || Number(spec.moveScaleDuration) || 0;
          if (hasDelta && tweenDur > 0 && !spec.moveImmediately) {
            tweenPoints = pts;
          }
        }

        if (tweenPoints && tweenPoints.length >= 2) {
          const p0 = tweenPoints[0];
          if (spec.isCockpit) {
            act.skeleton.scaleX = (this.flipX ? -1 : 1) * 0.90;
            act.skeleton.scaleY = 0.90;
            act.skeleton.x = 0;
            act.skeleton.y = -700;
            act.cockpitRect = { cx: p0.cx, cy: p0.cy, size: p0.size, monScale: p0.monScale };
          } else {
            act.skeleton.scaleX = (this.flipX ? -1 : 1) * p0.sc;
            act.skeleton.scaleY = p0.sc;
            act.skeleton.x = p0.x;
            act.skeleton.y = p0.y;
          }
          const tweenStart = Math.max(performance.now(), act._showDelayUntilMs || 0);
          act.tween = {
            startMs: tweenStart,
            durationMs: Math.max(150, Math.min(2500, tweenDur || 460)),
            loopCount: Math.max(0, Number(spec.movePathLoopCount || 0)),
            easeType: Number(spec.movePathEase || 0),
            points: tweenPoints,
            target: endPose,
            isCockpit: Boolean(spec.isCockpit),
          };
        } else {
          // Exact Unity Scenario behavior: cockpits & characters without explicit HasMove snap directly
          // to their frame (X, Y, Scale) — never invent auto-slides or arrange delays that scramble multi-cockpit layouts.
          act.tween = null;
          if (spec.isCockpit) {
            act.skeleton.scaleX = (this.flipX ? -1 : 1) * 0.90;
            act.skeleton.scaleY = 0.90;
            act.skeleton.x = 0;
            act.skeleton.y = -700;
            act.cockpitRect = { cx: endPose.cx, cy: endPose.cy, size: endPose.size, monScale: endPose.monScale };
          } else {
            act.skeleton.scaleX = (this.flipX ? -1 : 1) * endPose.sc;
            act.skeleton.scaleY = endPose.sc;
            act.skeleton.x = endPose.x;
            act.skeleton.y = endPose.y;
          }
        }
        const keepFullBright = lobbyMode || this._isChoiceFrame || spec.isCockpit || spec.isSpeaker;
        const targetDim = keepFullBright ? 1.0 : (multiCount >= 2 ? 0.68 : 1.0);
        const targetDimB = keepFullBright ? 1.0 : (multiCount >= 2 ? 0.73 : 1.0);
        act.targetDim = targetDim;
        act.targetDimB = targetDimB;
        if (!act._reused || act.curDim === undefined) {
          act.curDim = targetDim;
          act.curDimB = targetDimB;
        }
        act.skeleton.color.set(act.curDim, act.curDim, act.curDimB, act.alpha ?? 1);
        act.screenXFrac = ((spec.isCockpit ? endPose.cx : endPose.x) + 960) / 1920;
        act.targetPos = { x: endPose.x, y: endPose.y, sc: endPose.sc };
        const shkStr = Number(spec.shakeStrength || 0);
        act.shake =
          shkStr > 0
            ? {
                flags: Number(spec.shakeAxisFlags || 3),
                strength: shkStr,
                once: Number(spec.shakeOnce || 0),
                startMs: performance.now(),
                durMs: Number(spec.shakeOnce || 0) ? 380 : 620,
              }
            : null;
      }
    }

    fadeOutSingleToDying(durMs = 260) {
      if (!this.skeleton || !this.animState) return false;
      const nowMs = performance.now();
      const ownedAm = this.assetManager;
      const actor = {
        spec: { spineKey: this.manifest?.key || "", slot: "Single", isSpeaker: true, isCockpit: this.frameMode === "cockpit" },
        _reused: false,
        dying: true,
        assetManager: ownedAm,
        _ownsAssetManager: Boolean(ownedAm),
        skeleton: this.skeleton,
        animState: this.animState,
        animations: this.animations,
        setupBounds: this.setupBounds,
        mouthMap: this.mouthMap,
        eyeMap: this.eyeMap,
        animsWithEyeKey: this.animsWithEyeKey,
        animsWithMouthKey: this.animsWithMouthKey,
        pma: this.pma,
        currentAnim: this.currentAnim,
        alpha: this.alpha ?? 1,
        fade: { from: this.alpha ?? 1, to: 0, startMs: nowMs, durMs: Math.max(80, durMs) },
        curDim: 1,
        curDimB: 1,
        blink: { timer: 2.0, stage: "idle", stageTime: 0 },
        lip: { state: "closed", holdTimer: 0, prevPeak: 0 },
        cockpitRect: this.cockpitMonitorRect ? { ...this.cockpitMonitorRect } : null,
      };
      this.dyingActors.push(actor);
      this.skeleton = null;
      this.animState = null;
      this.manifest = null;
      this.skelData = null;
      this.assetManager = null;
      this.cockpitMonitorRect = null;
      this.alpha = 1;
      this.fade = null;
      return true;
    }

    hasPendingIntroTrack() {
      if (this.multiActors.length && !this.skeleton) {
        for (const a of this.multiActors) {
          const tr = a.animState?.getCurrent(0);
          if (tr && !tr.loop && tr.next && (tr.animation?.duration || 0) > 0) return true;
        }
        return false;
      }
      const tr = this.animState?.getCurrent(0);
      return Boolean(tr && !tr.loop && tr.next && (tr.animation?.duration || 0) > 0);
    }

    skipIntroToLoop() {
      const snapState = (asObj, skelObj) => {
        const tr = asObj?.getCurrent(0);
        if (!tr || tr.loop || !tr.next || !skelObj) return false;
        const dur = tr.animation?.duration || 0;
        if (dur > 0) tr.trackTime = dur;
        asObj.update(0.02);
        asObj.apply(skelObj);
        skelObj.updateWorldTransform(spine.Physics.reset);
        return true;
      };
      let changed = false;
      if (this.multiActors.length && !this.skeleton) {
        for (const a of this.multiActors) {
          if (snapState(a.animState, a.skeleton)) changed = true;
        }
      } else if (this.animState && this.skeleton) {
        changed = snapState(this.animState, this.skeleton);
      }
      return changed;
    }

    fadeOutAllMultiActors(durMs = 240, cockpitFadeOuts = null) {
      if (!this.multiActors.length) return false;
      const nowMs = performance.now();
      const isCockpitActor = (a) => Boolean(a.spec?.isCockpit || a.cockpitRect);
      let anyFading = false;
      for (const a of this.multiActors) {
        if (isCockpitActor(a)) {
          const inFo = cockpitFadeOuts?.[a.spec?.slot];
          const foType = Number(inFo?.fadeOutType || a.spec?.fadeOutType || 0);
          const foDur = Number(inFo?.fadeOutDuration || a.spec?.fadeOutDuration || 0) || 200;
          if (foType === 1 && foDur > 0) {
            a.dying = true;
            a.tween = null;
            if (a._hiEl) a._hiEl.style.opacity = "0";
            a._hiAlpha = 0;
            a.fade = { from: a.alpha ?? 1, to: 0, startMs: nowMs, durMs: foDur };
            this.dyingActors.push(a);
            anyFading = true;
          } else {
            if (a._bgBoxEl) { a._bgBoxEl.remove(); a._bgBoxEl = null; }
            if (a._fgBoxEl) { a._fgBoxEl.remove(); a._fgBoxEl = null; }
            a._hiEl = null;
          }
          continue;
        }
        a.dying = true;
        a.tween = null;
        if (a._hiEl) a._hiEl.style.opacity = "0";
        a._hiAlpha = 0;
        a.fade = { from: a.alpha ?? 1, to: 0, startMs: nowMs, durMs };
        this.dyingActors.push(a);
        anyFading = true;
      }
      this.multiActors = [];
      return anyFading || this.dyingActors.length > 0;
    }

    fitMultiCamera() {
      if (!this.gl || !this.renderer) return;
      this.resize(true);
      const cam = this.renderer.camera;
      if (!cam.viewportWidth || !cam.viewportHeight) return;
      cam.zoom = 1080 / cam.viewportHeight;
      cam.position.set(0, 0, 0);
    }

    async loadMultiSlots(slotSpecs, options = {}) {
      const specs = (slotSpecs || []).filter((s) => s && s.spineKey);
      if (!specs.length) return false;
      if (!this._ensureGL()) return false;
      const loadTok = ++this._loadToken;
      const uniqueKeys = Array.from(new Set(specs.map((s) => s.spineKey)));
      const needFetch = uniqueKeys.some((k) => !this._actorCache.has(k));
      const loaderEl = needFetch ? this.canvas?.parentElement?.querySelector(".zartum-stage-loader") : null;
      loaderEl?.classList.remove("hidden");
      let loadedList = [];
      try {
        loadedList = await Promise.all(uniqueKeys.map((k) => this._getOrLoadActorAsset(k, loadTok).catch(() => null)));
      } finally {
        if (loadTok === this._loadToken) loaderEl?.classList.add("hidden");
      }
      if (loadTok !== this._loadToken) return false;

      const byKey = new Map();
      uniqueKeys.forEach((k, i) => {
        if (loadedList[i]) byKey.set(k, loadedList[i]);
      });

      const prevSingleLive = Boolean(this.skeleton && this.animState);
      if (prevSingleLive) {
        if (options.instant) {
          const oldSingleAm = this.assetManager;
          this.assetManager = null;
          this.skeleton = null;
          this.animState = null;
          this.manifest = null;
          this.skelData = null;
          this.fade = null;
          this.alpha = 1;
          if (oldSingleAm) {
            try { oldSingleAm.dispose(); } catch (_) {}
          }
        } else {
          this.fadeOutSingleToDying(240);
        }
      }
      if (options.instant && this.assetManager) {
        const staleAm = this.assetManager;
        this.assetManager = null;
        try { staleAm.dispose(); } catch (_) {}
      }
      this.assetManager = null;
      this.skeleton = null;
      this.animState = null;
      this.manifest = null;
      this.skelData = null;

      const prevLive = this.multiActors || [];
      const prevDying = this.dyingActors || [];
      const allCandidates = [...prevLive, ...prevDying].filter((a) => a && !a._ownsAssetManager);
      const hadPrevActors = allCandidates.length > 0 || prevDying.some((a) => a && a._ownsAssetManager);
      const usedSet = new Set();
      const claimReusable = (spec) => {
        const wantExact = `${spec.slot || ""}:${spec.spineKey || ""}`;
        let found = allCandidates.find((a) => !usedSet.has(a) && `${a.spec?.slot || ""}:${a.spec?.spineKey || ""}` === wantExact);
        if (!found) {
          found = allCandidates.find(
            (a) => !usedSet.has(a) && a.spec?.spineKey === spec.spineKey && Boolean(a.spec?.isCockpit) === Boolean(spec.isCockpit)
          );
        }
        if (found) usedSet.add(found);
        return found || null;
      };

      const nowMs = performance.now();
      const _slotOrder = (s) => {
        const m = String(s?.slot || "").match(/(\d+)$/);
        return m ? parseInt(m[1], 10) : 99;
      };
      const sorted = specs.slice().sort((a, b) => {
        const oa = a.orderInLayer != null ? Number(a.orderInLayer) : _slotOrder(a);
        const ob = b.orderInLayer != null ? Number(b.orderInLayer) : _slotOrder(b);
        return oa - ob || _slotOrder(a) - _slotOrder(b);
      });
      const built = [];
      for (const spec of sorted) {
        const asset = byKey.get(spec.spineKey);
        if (!asset) continue;
        const animName =
          this._resolveAnimInList(asset.animations, spec.animation) ||
          asset.animations.find((n) => /^(Normal|IdlingLoop|Idle|Wait_01_Loop)$/i.test(n)) ||
          asset.animations[0] ||
          "";
        const queueAnimWithFollowLoop = (animStateObj, targetAnim) => {
          if (!targetAnim) return;
          let followLoop = null;
          if (/_?In$/i.test(targetAnim)) {
            if (/^SequenceIn$/i.test(targetAnim) && asset.animations.includes("IdlingLoop")) {
              followLoop = "IdlingLoop";
            } else {
              const cand = targetAnim.replace(/_In$/i, "_Loop").replace(/([a-z])In$/i, "$1Loop");
              if (cand !== targetAnim && asset.animations.includes(cand)) followLoop = cand;
            }
          }
          if (followLoop) {
            animStateObj.setAnimation(0, targetAnim, false);
            animStateObj.addAnimation(0, followLoop, true, 0);
          } else {
            animStateObj.setAnimation(0, targetAnim, true);
          }
        };

        const old = claimReusable(spec);
        if (old) {
          old._prevPose = {
            x: old.skeleton?.x ?? 0,
            y: old.skeleton?.y ?? 0,
            sc: old.skeleton?.scaleY ?? 1,
          };
          old._prevCockpitRect = old.cockpitRect ? { ...old.cockpitRect } : null;
          old._reused = true;
          old.dying = false;
          old.spec = spec;
          const curTrackAnim = old.animState.getCurrent(0)?.animation?.name || "";
          if (animName && animName !== old.currentAnim && animName !== curTrackAnim) {
            queueAnimWithFollowLoop(old.animState, animName);
          }
          if (animName) old.currentAnim = animName;
          const curAlpha = old.alpha ?? 1;
          if (curAlpha < 0.99) {
            old.fade = { from: curAlpha, to: 1, startMs: nowMs, durMs: 240 };
          } else {
            old.fade = null;
            old.alpha = 1;
          }
          built.push(old);
          continue;
        }

        const skel = new spine.Skeleton(asset.skelData);
        skel.setToSetupPose();
        const sd = new spine.AnimationStateData(asset.skelData);
        sd.defaultMix = 0.22;
        const as = new spine.AnimationState(sd);
        queueAnimWithFollowLoop(as, animName);
        // Exact Unity PlayCockpitSpineShowAnimation (0x15faed0):
        // Cockpits ONLY fade in when FadeInType == 1 (default 200ms, Ease.OutQuad);
        // FadeInType == 0/None snaps instantly (alpha = 1).
        const isCpSpec = Boolean(spec.isCockpit);
        const wantFadeIn = isCpSpec
          ? (!options.instant && !options.isChoiceFrame && Number(spec.fadeInType) === 1)
          : (!options.instant && !options.isChoiceFrame && (Boolean(spec.fadeInType) || hadPrevActors));
        const fadeInDur = isCpSpec
          ? (Number(spec.fadeInDuration) > 0 ? Number(spec.fadeInDuration) : 200)
          : (spec.fadeInType ? 320 : 240);
        built.push({
          spec,
          _reused: false,
          dying: false,
          _prevPose: null,
          _prevCockpitRect: null,
          _showDelayUntilMs: 0,
          assetManager: asset.assetManager,
          skeleton: skel,
          animState: as,
          animations: asset.animations,
          setupBounds: asset.setupBounds,
          mouthMap: asset.mouthMap,
          eyeMap: asset.eyeMap,
          animsWithEyeKey: asset.animsWithEyeKey,
          animsWithMouthKey: asset.animsWithMouthKey,
          pma: Boolean(asset.manifest.premultipliedAlpha),
          currentAnim: animName,
          alpha: wantFadeIn ? 0 : 1,
          fade: wantFadeIn ? { from: 0, to: 1, startMs: nowMs, durMs: fadeInDur } : null,
          curDim: undefined,
          curDimB: undefined,
          blink: { timer: 1.4 + Math.random() * 2.8, stage: "idle", stageTime: 0 },
          lip: { state: "closed", holdTimer: 0, prevPeak: 0 },
        });
      }

      if (!built.length) return false;
      // Exact Unity ProcessFrame cockpit sequence (Hide -> Show -> Move):
      // Departing cockpits ONLY fade out when FadeOutType == 1 (default 200ms, Ease.OutQuad);
      // otherwise SetActive(false) cuts immediately. When any departing cockpit fades out,
      // newly entering cockpits wait until Hide completes before Show starts.
      const isCockpitActor = (a) => Boolean(a.spec?.isCockpit || a.cockpitRect);
      const cutActor = (a) => {
        if (a._bgBoxEl) { a._bgBoxEl.remove(); a._bgBoxEl = null; }
        if (a._fgBoxEl) { a._fgBoxEl.remove(); a._fgBoxEl = null; }
        a._hiEl = null;
        this._releaseActorAssetManager(a);
      };
      const nextDying = options.instant
        ? []
        : prevDying.filter((a) => {
            if (usedSet.has(a)) return false;
            if (isCockpitActor(a)) { cutActor(a); return false; }
            return true;
          });
      if (options.instant) {
        for (const a of prevDying) {
          if (!usedSet.has(a)) cutActor(a);
        }
      }
      let cockpitHideDelayMs = 0;
      const incomingFoMap = options.cockpitFadeOuts || null;
      for (const old of prevLive) {
        if (usedSet.has(old)) continue;
        if (isCockpitActor(old)) {
          const inFo = incomingFoMap?.[old.spec?.slot];
          const foType = Number(inFo?.fadeOutType || old.spec?.fadeOutType || 0);
          const foDur = Number(inFo?.fadeOutDuration || old.spec?.fadeOutDuration || 0) || 200;
          if (!options.instant && foType === 1 && foDur > 0) {
            old.dying = true;
            old.tween = null;
            if (old._hiEl) old._hiEl.style.opacity = "0";
            old._hiAlpha = 0;
            old.fade = { from: old.alpha ?? 1, to: 0, startMs: nowMs, durMs: foDur };
            nextDying.push(old);
            if (foDur > cockpitHideDelayMs) cockpitHideDelayMs = foDur;
          } else {
            cutActor(old);
          }
          continue;
        }
        if (options.instant) continue;
        old.dying = true;
        old.tween = null;
        if (old._hiEl) old._hiEl.style.opacity = "0";
        old._hiAlpha = 0;
        old.fade = { from: old.alpha ?? 1, to: 0, startMs: nowMs, durMs: old.spec?.fadeOutType ? 300 : 240 };
        nextDying.push(old);
      }
      if (cockpitHideDelayMs > 0) {
        const showAt = nowMs + cockpitHideDelayMs;
        for (const act of built) {
          if (!act._reused && act.spec?.isCockpit) {
            act._showDelayUntilMs = showAt;
            if (act.fade) act.fade.startMs = showAt;
          }
        }
      }
      this.dyingActors = nextDying;
      this.multiActors = built;
      this._isChoiceFrame = Boolean(options.isChoiceFrame);
      const mainActor = built.find((a) => a.spec.isSpeaker) || built[0];
      this.animations = mainActor.animations;
      this.currentAnim = mainActor.currentAnim;
      if (options.frameMode) this.frameMode = options.frameMode;
      this._layoutMultiActors();
      this.fitMultiCamera();

      for (const act of this.multiActors) {
        if (!act._reused) {
          act.animState.apply(act.skeleton);
          this._applyActorFaceState(act.skeleton, act.eyeMap, act.mouthMap, act.animsWithEyeKey, act.animsWithMouthKey, act.currentAnim, act.blink, Boolean(act.spec.isSpeaker), 0, act.lip);
          act.skeleton.updateWorldTransform(spine.Physics.reset);
        }
      }
      this.startLoop();
      return true;
    }

    _computeWideAnimatedBounds(skeleton, skelData, animState, baseBounds) {
      if (!baseBounds || !isFinite(baseBounds.w) || !isFinite(baseBounds.h) || baseBounds.w < 10 || baseBounds.h < 10) {
        return baseBounds;
      }
      let minX = baseBounds.x;
      let minY = baseBounds.y;
      let maxX = baseBounds.x + baseBounds.w;
      let maxY = baseBounds.y + baseBounds.h;

      const off = new spine.Vector2();
      const sz = new spine.Vector2();
      const anims = (skelData.animations || []).slice(0, 8);
      for (const anim of anims) {
        const dur = anim.duration || 0;
        const steps = dur > 0 ? 6 : 1;
        animState.setAnimation(0, anim.name, false);
        for (let i = 0; i < steps; i++) {
          const frac = steps > 1 ? i / (steps - 1) : 0;
          const track = animState.getCurrent(0);
          if (track) track.trackTime = frac * dur;
          skeleton.setToSetupPose();
          animState.apply(skeleton);
          skeleton.updateWorldTransform(spine.Physics.pose);
          skeleton.getBounds(off, sz, []);
          if (isFinite(sz.x) && isFinite(sz.y) && sz.x >= 5 && sz.y >= 5) {
            // Clamp extreme outlier particles to <= 3x base bounds so rogue offscreen anchors don't shrink models
            if (sz.x <= Math.max(baseBounds.w * 2.8, 3000) && sz.y <= Math.max(baseBounds.h * 2.5, 2500)) {
              minX = Math.min(minX, off.x);
              minY = Math.min(minY, off.y);
              maxX = Math.max(maxX, off.x + sz.x);
              maxY = Math.max(maxY, off.y + sz.y);
            }
          }
        }
      }
      animState.clearTracks();
      skeleton.setToSetupPose();
      skeleton.updateWorldTransform(spine.Physics.reset);
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }

    _collectAnimSlotKeys(rawJson, skelData, eyeMap, mouthMap, outEyeSet, outMouthSet) {
      const eyeName = eyeMap ? eyeMap.slotName : null;
      const mouthName = mouthMap ? mouthMap.slotName : null;
      const eyeIdx = eyeMap ? eyeMap.slotIndex : -1;
      const mouthIdx = mouthMap ? mouthMap.slotIndex : -1;

      if (rawJson && rawJson.animations) {
        for (const [aname, adata] of Object.entries(rawJson.animations)) {
          const slots = (adata && adata.slots) || {};
          if (eyeName && slots[eyeName] && (slots[eyeName].attachment || slots[eyeName].rgba)) {
            outEyeSet.add(aname);
          }
          if (mouthName && slots[mouthName] && (slots[mouthName].attachment || slots[mouthName].rgba)) {
            outMouthSet.add(aname);
          }
        }
        return;
      }
      if (skelData && Array.isArray(skelData.animations)) {
        for (const anim of skelData.animations) {
          for (const tl of anim.timelines || []) {
            if (tl && typeof tl.slotIndex === "number") {
              if (tl.slotIndex === eyeIdx) outEyeSet.add(anim.name);
              if (tl.slotIndex === mouthIdx) outMouthSet.add(anim.name);
            }
          }
        }
      }
    }

    _detectAnimationSlotKeys(rawJson, skelData = null) {
      this.animsWithEyeKey = new Set();
      this.animsWithMouthKey = new Set();
      this._collectAnimSlotKeys(rawJson, skelData, this.eyeMap, this.mouthMap, this.animsWithEyeKey, this.animsWithMouthKey);
    }

    _buildSlotMoodMap(skelData, slotTarget, prefix) {
      const slotData = skelData.slots.find((s) => s.name.toLowerCase() === slotTarget);
      if (!slotData) return null;
      const slotIndex = slotData.index;
      const byMood = {};
      const skin = skelData.defaultSkin || (skelData.skins && skelData.skins[0]);
      if (!skin || !skin.attachments) return null;

      const slotAtts = skin.attachments[slotIndex] || {};
      const reA = new RegExp(`^${prefix}_([a-z0-9]+)_(closed|halfed|half|opened|open)$`, "i");
      const reB = new RegExp(`^([a-z0-9]+)_${prefix}_(close|closed|halfopen|halfed|half|open|opened)$`, "i");
      for (const attName of Object.keys(slotAtts)) {
        const m = attName.match(reA) || attName.match(reB);
        if (m) {
          const mood = m[1].toLowerCase();
          let stage = m[2].toLowerCase();
          if (stage === "half" || stage === "halfopen") stage = "halfed";
          if (stage === "open") stage = "opened";
          if (stage === "close") stage = "closed";
          byMood[mood] = byMood[mood] || {};
          byMood[mood][stage] = attName;
        }
      }
      if (Object.keys(byMood).length === 0) return null;
      return { slotIndex, slotName: slotData.name, byMood };
    }

    _resolveMoodKey(byMood, animOverride = null) {
      if (!byMood) return null;
      const animLow = (animOverride !== null ? animOverride : (this.currentAnim || "")).toLowerCase();
      if (byMood[animLow]) return animLow;
      if (animLow === "surprised" && byMood.surprise) return "surprise";
      if (animLow === "idlingloop" && byMood.idle) return "idle";
      const partial = Object.keys(byMood).find((k) => animLow.includes(k));
      if (partial) return partial;
      if (byMood.normal) return "normal";
      if (byMood.idle) return "idle";
      return Object.keys(byMood)[0];
    }

    _resolveAnimInList(animList, name) {
      if (!name || !animList || !animList.length) return "";
      if (String(name).includes("|")) {
        for (const part of String(name).split("|")) {
          const hit = this._resolveAnimInList(animList, part.trim());
          if (hit) return hit;
        }
        return "";
      }
      if (animList.includes(name)) return name;
      if (name === "Normal" && animList.includes("IdlingLoop")) return "IdlingLoop";
      const synMap = {
        Sadness: ["Sad", "Sadness"],
        Sad: ["Sadness", "Sad"],
        Surprise: ["Surprised", "Surprise"],
        Surprised: ["Surprise", "Surprised"],
        Confusion: ["Confused", "Confusion"],
        Confused: ["Confusion", "Confused"],
        Fear: ["Scared", "Fear"],
        Scared: ["Fear", "Scared"],
        Delighted: ["Smile", "Delighted"],
        Special: ["Custom", "Special"],
      };
      for (const alt of synMap[name] || []) {
        const hit = animList.find((a) => a.toLowerCase() === alt.toLowerCase());
        if (hit) return hit;
      }
      const low = name.toLowerCase();
      return animList.find((a) => a.toLowerCase() === low) || "";
    }

    _resolveAnimationName(name) {
      return this._resolveAnimInList(this.animations, name);
    }

    setSkin(skinName) {
      if (!this.skeleton || !skinName) return;
      this.skeleton.setSkinByName(skinName);
      this.skeleton.setSlotsToSetupPose();
      if (this.animState) this.animState.apply(this.skeleton);
      this._applyFaceState(0);
    }

    setAnimation(name, loop = this.loop) {
      const resolveSingleOrPipe = (animList, rawName) => {
        if (!rawName) return { primary: "", follow: "" };
        if (String(rawName).includes("|")) {
          const parts = String(rawName).split("|").map((p) => this._resolveAnimInList(animList, p.trim())).filter(Boolean);
          if (parts.length >= 2) return { primary: parts[0], follow: parts[1] };
          if (parts.length === 1) return { primary: parts[0], follow: "" };
        }
        return { primary: this._resolveAnimInList(animList, rawName), follow: "" };
      };
      if (this.multiActors.length > 0 && !this.skeleton) {
        const spk = this.multiActors.find((a) => a.spec.isSpeaker) || this.multiActors[0];
        const { primary: resA, follow } = resolveSingleOrPipe(spk.animations, name);
        if (resA) {
          spk.currentAnim = resA;
          if (follow) {
            spk.animState.setAnimation(0, resA, false);
            spk.animState.addAnimation(0, follow, true, 0);
          } else {
            const isOnceCam = /CameraIn$/i.test(resA);
            spk.animState.setAnimation(0, resA, isOnceCam ? false : loop);
          }
          spk.animState.apply(spk.skeleton);
        }
        return;
      }
      const { primary: resolved, follow: explicitFollow } = resolveSingleOrPipe(this.animations, name);
      if (!this.animState || !resolved) return;
      this.currentAnim = resolved;
      this.currentAnimSpec = String(name || resolved);
      this.loop = Boolean(loop);
      this.paused = false;

      let followLoop = explicitFollow || null;
      if (this.loop) {
        if (!followLoop && /CameraIn$/i.test(resolved) && this.animations.includes("IdlingLoop")) {
          followLoop = "IdlingLoop";
        }
        if (!followLoop && /_?In$/i.test(resolved) && !/CameraIn$/i.test(resolved)) {
          const candidate = resolved.replace(/_In$/i, "_Loop").replace(/([a-z])In$/i, "$1Loop");
          if (candidate !== resolved && this.animations.includes(candidate)) {
            followLoop = candidate;
          }
        }
      }

      if (followLoop) {
        this.animState.setAnimation(0, resolved, false);
        this.animState.addAnimation(0, followLoop, true, 0);
      } else {
        const isOnceCam = /CameraIn$/i.test(resolved) && this !== studioStage;
        this.animState.setAnimation(0, resolved, isOnceCam ? false : this.loop);
      }

      this.skeleton.setToSetupPose();
      this.animState.apply(this.skeleton);
      this._applyFaceState(0);
      this.skeleton.updateWorldTransform(spine.Physics.reset);
    }

    playOnceThenLoop(onceAnim, loopAnim = "IdlingLoop") {
      if (!this.animState || !this.skeleton) return false;
      const resOnce = this._resolveAnimationName(onceAnim);
      if (!resOnce) return false;
      const resLoop = this._resolveAnimationName(loopAnim) || this.animations[0] || "";
      if (this.animState.data) this.animState.data.defaultMix = 0.25;
      this.currentAnim = resOnce;
      this.loop = false;
      this.paused = false;
      this.animState.setAnimation(0, resOnce, false);
      if (resLoop && resLoop !== resOnce) {
        this.animState.addAnimation(0, resLoop, true, 0);
      }
      this.skeleton.setToSetupPose();
      this.animState.apply(this.skeleton);
      this._applyFaceState(0);
      this.skeleton.updateWorldTransform(spine.Physics.reset);
      return true;
    }

    seekFraction(frac) {
      if (!this.animState || !this.skeleton) return;
      const track = this.animState.getCurrent(0);
      if (!track || !track.animation) return;
      const dur = track.animation.duration || 0;
      if (dur <= 0) return;
      const clampedFrac = Math.max(0, Math.min(1, Number(frac) || 0));
      track.next = null;
      track.trackTime = clampedFrac * dur;
      track.animationLast = -1;
      this.skeleton.setToSetupPose();
      this.animState.apply(this.skeleton);
      this._applyFaceState(0);
      this.skeleton.updateWorldTransform(spine.Physics.pose);
    }

    getTrackInfo() {
      if (!this.animState) return { current: 0, duration: 0, frac: 0, ended: false };
      const track = this.animState.getCurrent(0);
      if (!track || !track.animation) return { current: 0, duration: 0, frac: 0, ended: false };
      const dur = track.animation.duration || 0;
      const isLooping = Boolean(track.loop);
      let cur = 0;
      if (dur > 0) {
        if (!isLooping) {
          cur = Math.min(dur, Math.max(0, track.trackTime));
        } else if (this.paused && track.trackTime >= dur - 0.0005 && Math.abs((track.trackTime % dur)) < 0.0005) {
          cur = dur;
        } else {
          cur = ((track.trackTime % dur) + dur) % dur;
        }
      }
      const ended = !isLooping && dur > 0 && track.trackTime >= dur - 0.0005;
      return { current: cur, duration: dur, frac: dur > 0 ? cur / dur : 0, ended };
    }

    projectActorBoneToStagePct(actor = null, boneNames = ["emotion_top_right", "emotion_top_left", "10_head", "head", "chara_root"]) {
      const skel = actor?.skeleton || this.skeleton;
      const cam = this.renderer?.camera;
      if (!skel || !cam || !cam.viewportWidth || !cam.viewportHeight) return null;
      const viewW = cam.viewportWidth * cam.zoom;
      const viewH = cam.viewportHeight * cam.zoom;
      if (!viewW || !viewH) return null;
      const flipped = (skel.scaleX || 1) < 0;

      if (actor?.cockpitRect) {
        const cr = actor.cockpitRect;
        if (cr.monScale <= 0.015) return null;
        let wx = cr.cx + (flipped ? -1 : 1) * cr.size * 0.28;
        let wy = cr.cy + cr.size * 0.26;
        let boneFlipped = flipped;
        for (const bn of boneNames) {
          const b = skel.findBone(bn);
          if (b && isFinite(b.worldX) && isFinite(b.worldY)) {
            // Cockpit skeleton sits at y = -700 relative to monitor center
            wx = cr.cx + b.worldX * cr.monScale;
            wy = cr.cy + (b.worldY - 700) * cr.monScale;
            boneFlipped = (b.a !== undefined && b.a < 0) || flipped;
            if (bn === "10_head" || bn === "head") {
              if (boneNames[0] === "emotion_lower") {
                wy -= 62 * cr.monScale;
                boneFlipped = !flipped;
              } else {
                wx += (boneNames[0] === "emotion_top_left" ? -105 : 105) * cr.monScale;
                wy += 115 * cr.monScale;
              }
            }
            break;
          }
        }
        // Keep cockpit emotions nicely framed inside/at upper corner of monitor
        wx = Math.max(cr.cx - cr.size * 0.45, Math.min(cr.cx + cr.size * 0.45, wx));
        wy = Math.max(cr.cy - cr.size * 0.40, Math.min(cr.cy + cr.size * 0.45, wy));
        return {
          leftPct: Math.max(5, Math.min(95, 50 + ((wx - cam.position.x) / viewW) * 100)),
          topPct: Math.max(5, Math.min(78, 50 - ((wy - cam.position.y) / viewH) * 100)),
          scaleFactor: Math.max(0.58, Math.min(1.22, cr.monScale)),
          flipped,
          boneFlipped,
        };
      }

      let chosenName = "";
      let bone = null;
      for (const bn of boneNames) {
        const b = skel.findBone(bn);
        if (b && isFinite(b.worldX) && isFinite(b.worldY)) {
          bone = b;
          chosenName = bn;
          break;
        }
      }
      if (!bone) return null;
      let wx = bone.worldX;
      let wy = bone.worldY;
      const sx = Math.abs(skel.scaleX || 1);
      const sy = Math.abs(skel.scaleY || 1);
      let boneFlipped = (bone.a !== undefined && bone.a < 0) || flipped;
      // Offset generic head/root anchors when skeleton lacks dedicated emotion_* bone
      if (chosenName === "10_head" || chosenName === "head" || chosenName === "face_locator" || chosenName === "10_face") {
        if (boneNames[0] === "emotion_lower") {
          if (chosenName === "10_head" || chosenName === "head") wy -= 62 * sy;
          boneFlipped = !flipped;
        } else if (chosenName === "10_head" || chosenName === "head") {
          const preferLeft = boneNames[0] === "emotion_top_left";
          wx += (preferLeft ? -115 : (flipped ? -115 : 115)) * sx;
          wy += 135 * sy;
        }
      } else if (chosenName === "chara_root") {
        const bnd = actor?.setupBounds || this.setupBounds || { y: 0, h: 1200 };
        if (boneNames[0] === "emotion_lower") {
          wy += (bnd.y + bnd.h * 0.68) * sy;
          boneFlipped = !flipped;
        } else {
          wy += (bnd.y + bnd.h * 0.78) * sy;
          wx += 110 * sx;
        }
      }
      const leftPct = 50 + ((wx - cam.position.x) / viewW) * 100;
      const topPct = 50 - ((wy - cam.position.y) / viewH) * 100;
      return {
        leftPct: Math.max(5, Math.min(95, leftPct)),
        topPct: Math.max(5, Math.min(78, topPct)),
        scaleFactor: Math.max(0.68, Math.min(1.42, sx)),
        flipped,
        boneFlipped,
      };
    }

    projectLobbySpeechAnchor(actorSlot = "Character1") {
      const skel = this.skeleton;
      const cam = this.renderer?.camera;
      if (!skel || !cam || !cam.viewportWidth || !cam.viewportHeight) return null;
      const viewW = cam.viewportWidth * cam.zoom;
      const viewH = cam.viewportHeight * cam.zoom;
      if (!viewW || !viewH) return null;
      const useSecond = actorSlot === "Character2";
      const bubbleBone =
        (useSecond && skel.findBone("speech_bubble_point_2")) ||
        skel.findBone("speech_bubble_point");
      const faceBone =
        (useSecond && skel.findBone("face_locator_2")) ||
        skel.findBone("face_locator") ||
        skel.findBone("10_head") ||
        skel.findBone("10_face");
      let wx = 0;
      let wy = 0;
      let tailSide = "right";
      if (bubbleBone && isFinite(bubbleBone.worldX) && isFinite(bubbleBone.worldY)) {
        wx = bubbleBone.worldX;
        wy = bubbleBone.worldY;
        if (faceBone && isFinite(faceBone.worldX)) {
          // If bubble point sits left of face, bubble extends left so tail points RIGHT toward speaker (and vice versa)
          tailSide = wx <= faceBone.worldX ? "right" : "left";
        } else {
          tailSide = wx <= cam.position.x ? "left" : "right";
        }
      } else if (faceBone && isFinite(faceBone.worldX) && isFinite(faceBone.worldY)) {
        wx = faceBone.worldX - 240 * Math.abs(skel.scaleX || 1);
        wy = faceBone.worldY + 40 * Math.abs(skel.scaleY || 1);
        tailSide = "right";
      } else {
        return null;
      }
      const rawLeft = 50 + ((wx - cam.position.x) / viewW) * 100;
      const rawTop = 50 - ((wy - cam.position.y) / viewH) * 100;
      // Match game's 4-way SpeechBubbleDirection (LeftTop, RightTop, LeftBottom, RightBottom):
      // When anchor is in the lower half (>52%), flip tail to bottom so bubble extends upward inside the stage.
      const tailVert = rawTop > 52 ? "bottom" : "top";
      const dir = `${tailSide}-${tailVert}`;
      return {
        leftPct: tailSide === "right" ? Math.max(26, Math.min(86, rawLeft)) : Math.max(10, Math.min(72, rawLeft)),
        topPct: tailVert === "bottom" ? Math.max(24, Math.min(84, rawTop)) : Math.max(12, Math.min(72, rawTop)),
        tailDir: tailSide,
        tailVert,
        dir,
      };
    }

    fitCamera(mode = this.frameMode) {
      this.frameMode = mode;
      if (!this.gl || !this.renderer) return;
      if (this.multiActors.length > 0 && !this.skeleton) {
        this._layoutMultiActors();
        this.fitMultiCamera();
        return;
      }
      if (!this.skeleton) return;
      this.resize(true);
      const cam = this.renderer.camera;
      if (!cam.viewportWidth || !cam.viewportHeight) return;

      const offset = new spine.Vector2();
      const size = new spine.Vector2();
      if (this.setupBounds && this.setupBounds.w >= 10 && this.setupBounds.h >= 10) {
        offset.x = this.setupBounds.x;
        offset.y = this.setupBounds.y;
        size.x = this.setupBounds.w;
        size.y = this.setupBounds.h;
      } else {
        this.skeleton.getBounds(offset, size, []);
        if (!isFinite(size.x) || !isFinite(size.y) || size.x < 10 || size.y < 10) {
          cam.position.set(0, 400, 0);
          cam.zoom = 1.6;
          return;
        }
      }

      let cx = offset.x + size.x / 2;
      const headBone = this.skeleton.findBone("10_head") || this.skeleton.findBone("chara_ctrl");
      if (headBone && isFinite(headBone.worldX) && Math.abs(headBone.worldX - cx) < size.x * 0.4) {
        cx = headBone.worldX;
      }

      const topY = offset.y + size.y;
      const isPortrait = size.y > size.x * 1.15 && size.y >= 900;
      const keyStr = this.manifest?.key || "";
      const isNative16x9Card = /^(SBC|SBSX|SBES)\//i.test(keyStr);
      const isTitleSpine = /^SAS\//i.test(keyStr);
      const isCockpitSpine = /^SBCV\//i.test(keyStr);
      const isFullFrameSpine = isNative16x9Card || isTitleSpine || isCockpitSpine;

      this.cockpitMonitorRect = null;
      if (isCockpitSpine && mode === "cockpit") {
        // Exact Unity Scenario.prefab CockpitView (520x520) — identical to Episode Scenes cockpit logic
        const monScale = 1.32;
        this.cockpitMonitorRect = {
          cx: 0,
          cy: 0,
          size: 520 * monScale,
          monScale,
        };
        cam.zoom = Math.min(1920 / cam.viewportWidth, 1080 / cam.viewportHeight);
        cam.position.set(0, 0, 0);
      } else if (mode === "full") {
        // Full-frame Spines (SBC/SBSX/SBES/SAS) are authored for the native 1920x1080 ADV stage:
        // keep them locked inside the 16:9 viewport instead of overflowing the stage.
        this.skeleton.x = 0;
        this.skeleton.y = 0;
        this.skeleton.scaleX = this.flipX ? -1 : 1;
        this.skeleton.scaleY = 1;
        this.skeleton.updateWorldTransform(spine.Physics.reset);
        cam.zoom = Math.min(1920 / cam.viewportWidth, 1080 / cam.viewportHeight);
        cam.position.set(0, 0, 0);
      } else if (mode === "shot" && !isFullFrameSpine) {
        // Unclipped upper-body framing from full SCS spine anchored flush to bottom-left.
        // Wrapper spans the full ADV width (100% x 68%, z-index 5 under ADV dialogue box) so wide
        // hair/arms/weapons/effects never clip horizontally while keeping the character anchored at
        // the exact same bottom-left visual position (8% from stage left, ~0.81x Shot scale).
        const viewH = 900;
        const visibleBelowTop = 468;
        const rawCamY = topY - visibleBelowTop + viewH * 0.5;
        const minCamY = offset.y + viewH * 0.5;
        const camY = size.y < visibleBelowTop ? minCamY : Math.max(minCamY, rawCamY);
        cam.zoom = viewH / cam.viewportHeight;
        const viewW = cam.viewportWidth * cam.zoom;
        cam.position.set(cx + viewW * 0.42, camY, 0);
      } else if (mode === "face" && isPortrait && !isFullFrameSpine) {
        const viewH = 540;
        const headAnchorY = headBone && headBone.worldY > offset.y + 400 ? headBone.worldY : topY - 210;
        cam.zoom = viewH / cam.viewportHeight;
        cam.position.set(cx, headAnchorY - 25, 0);
      } else if (mode === "lobby" && isPortrait && !isFullFrameSpine) {
        const viewH = 1140;
        cam.zoom = viewH / cam.viewportHeight;
        cam.position.set(cx, topY - viewH * 0.40, 0);
      } else if (mode === "vn" && isPortrait && !isFullFrameSpine) {
        const viewH = 886;
        cam.zoom = viewH / cam.viewportHeight;
        const camY = topY > 1100 ? Math.min(1100, topY - viewH * 0.34) : topY - viewH * 0.38;
        cam.position.set(cx, camY, 0);
      } else if (isNative16x9Card) {
        // Hard-lock SBC / SBSX / SBES Skill & Card Spines to exact native 1920x1080 interactive camera origin
        this.skeleton.x = 0;
        this.skeleton.y = 0;
        this.skeleton.scaleX = this.flipX ? -1 : 1;
        this.skeleton.scaleY = 1;
        this.skeleton.updateWorldTransform(spine.Physics.reset);
        cam.zoom = Math.min(1920 / cam.viewportWidth, 1080 / cam.viewportHeight);
        cam.position.set(0, 0, 0);
      } else if (isTitleSpine) {
        const tw = size.x >= 1600 ? size.x : 1920;
        const th = size.y >= 900 ? size.y : 1080;
        cam.zoom = Math.min(tw / cam.viewportWidth, th / cam.viewportHeight);
        cam.position.set(size.x >= 1600 ? offset.x + size.x / 2 : 0, size.y >= 900 ? offset.y + size.y / 2 : 0, 0);
      } else if (isCockpitSpine && size.y >= 800) {
        cam.zoom = 1080 / cam.viewportHeight;
        cam.position.set(offset.x + size.x / 2, offset.y + size.y / 2, 0);
      } else {
        const wide = (this.wideBounds && this.wideBounds.w >= 10 && this.wideBounds.h >= 10)
          ? this.wideBounds
          : { x: offset.x, y: offset.y, w: size.x, h: size.y };
        const zx = (wide.w * 1.06) / cam.viewportWidth;
        const zy = (wide.h * 1.06) / cam.viewportHeight;
        cam.zoom = Math.max(zx, zy);
        cam.position.set(wide.x + wide.w / 2, wide.y + wide.h / 2, 0);
      }
      if (this === studioStage && typeof renderStudioCockpitOverlay === "function") {
        renderStudioCockpitOverlay();
      }
    }

    _stepBlinkHolder(holder, dt) {
      if (this.eyeMode !== "auto") return this.eyeMode;
      if (holder.stage === "idle") {
        holder.timer -= dt;
        if (holder.timer <= 0) {
          holder.stage = "closing";
          holder.stageTime = 0.045;
          return "halfed";
        }
        return "opened";
      }
      holder.stageTime -= dt;
      if (holder.stage === "closing") {
        if (holder.stageTime <= 0) {
          holder.stage = "closed";
          holder.stageTime = 0.075;
          return "closed";
        }
        return "halfed";
      }
      if (holder.stage === "closed") {
        if (holder.stageTime <= 0) {
          holder.stage = "opening";
          holder.stageTime = 0.045;
          return "halfed";
        }
        return "closed";
      }
      if (holder.stage === "opening") {
        if (holder.stageTime <= 0) {
          holder.stage = "idle";
          holder.timer = Math.random() < 0.18 ? 0.16 : 2.8 + Math.random() * 2.4;
          return "opened";
        }
        return "halfed";
      }
      return "opened";
    }

    _stepBlinkStage(dt) {
      const holder = {
        timer: this._blinkTimer,
        stage: this._blinkStage,
        stageTime: this._blinkStageTime,
      };
      const out = this._stepBlinkHolder(holder, dt);
      this._blinkTimer = holder.timer;
      this._blinkStage = holder.stage;
      this._blinkStageTime = holder.stageTime;
      return out;
    }

    _applyActorFaceState(skeleton, eyeMap, mouthMap, animsWithEyeKey, animsWithMouthKey, currentAnim, blinkHolder, isSpeakerActor, dt, lipHolder = null) {
      if (!skeleton) return;
      const lip = lipHolder || this._lip || (this._lip = { state: "closed", holdTimer: 0, prevPeak: 0 });

      if (eyeMap && !animsWithEyeKey.has(currentAnim)) {
        const slot = skeleton.slots[eyeMap.slotIndex];
        if (slot && (isSpeakerActor || !this.hiddenSlots.has(eyeMap.slotName))) {
          const mood = this._resolveMoodKey(eyeMap.byMood, currentAnim);
          const shapes = eyeMap.byMood[mood];
          if (shapes) {
            const stage = blinkHolder ? this._stepBlinkHolder(blinkHolder, dt) : this._stepBlinkStage(dt);
            const targetEye = shapes[stage] || shapes.opened || shapes.halfed || shapes.closed;
            if (targetEye) {
              const att = skeleton.getAttachment(eyeMap.slotIndex, targetEye);
              if (att) slot.setAttachment(att);
            }
          }
        }
      }

      if (mouthMap && !this.hiddenSlots.has(mouthMap.slotName)) {
        const slot = skeleton.slots[mouthMap.slotIndex];
        if (slot) {
          const isSpeaking = isSpeakerActor && this.lipSyncAllowed && Boolean(this.lipAudio && this.lipAudio.isPlaying);
          if (isSpeaking) {
            const rms = this.lipAudio.sampleRms();
            if (this.onLipSample) this.onLipSample(rms);
            let mood = this._resolveMoodKey(mouthMap.byMood, currentAnim);
            const curAtt = slot.getAttachment();
            const curName = curAtt ? curAtt.name : "";
            const m = curName.match(/^mouth_([a-z0-9]+)_|^([a-z0-9]+)_mouth_/i);
            const matchedMood = m && (m[1] || m[2]).toLowerCase();
            if (matchedMood && mouthMap.byMood[matchedMood]) mood = matchedMood;
            const shapes = mouthMap.byMood[mood];
            if (shapes) {
              lip.holdTimer = Math.max(0, (lip.holdTimer || 0) - Math.max(0, dt || 0));
              const openTh = Math.max(0.11, this.lipThreshold * 1.35);
              const loudTh = Math.max(0.22, openTh * 1.9);
              const closeTh = openTh * 0.62;
              if (lip.holdTimer <= 0) {
                if (rms < closeTh) {
                  lip.state = "closed";
                  lip.holdTimer = 0.075;
                } else {
                  if (lip.state === "closed") {
                    lip.state = (rms >= loudTh && shapes.opened) ? "opened" : (shapes.halfed ? "halfed" : "opened");
                    lip.holdTimer = 0.105 + Math.random() * 0.035;
                  } else if (lip.state === "opened") {
                    if (rms < lip.prevPeak * 0.76 || rms < loudTh) {
                      lip.state = shapes.halfed ? "halfed" : "closed";
                      lip.holdTimer = 0.095 + Math.random() * 0.03;
                    } else {
                      lip.holdTimer = 0.095 + Math.random() * 0.03;
                    }
                  } else {
                    lip.state = (rms >= openTh * 1.25 && shapes.opened) ? "opened" : "closed";
                    lip.holdTimer = 0.095 + Math.random() * 0.03;
                  }
                  lip.prevPeak = Math.max(rms, (lip.prevPeak || 0) * 0.85);
                }
              }
              const targetName = shapes[lip.state] || shapes.closed || shapes.halfed || shapes.opened;
              if (targetName) {
                const att = skeleton.getAttachment(mouthMap.slotIndex, targetName);
                if (att) slot.setAttachment(att);
              }
            }
          } else {
            lip.state = "closed";
            lip.holdTimer = 0;
            lip.prevPeak = 0;
            if (isSpeakerActor && this.onLipSample) this.onLipSample(0);
            if (!animsWithMouthKey.has(currentAnim)) {
              const mood = this._resolveMoodKey(mouthMap.byMood, currentAnim);
              const shapes = mouthMap.byMood[mood];
              const closedName = shapes && (shapes.closed || shapes.halfed || shapes.opened);
              if (closedName) {
                const att = skeleton.getAttachment(mouthMap.slotIndex, closedName);
                if (att) slot.setAttachment(att);
              }
            }
          }
        }
      } else if (isSpeakerActor) {
        lip.state = "closed";
        lip.holdTimer = 0;
        lip.prevPeak = 0;
        if (this.lipAudio && this.lipAudio.isPlaying && this.onLipSample) {
          this.onLipSample(this.lipAudio.sampleRms());
        } else if (this.onLipSample) {
          this.onLipSample(0);
        }
      }
    }

    _applyFaceState(dt) {
      this._applyActorFaceState(
        this.skeleton,
        this.eyeMap,
        this.mouthMap,
        this.animsWithEyeKey,
        this.animsWithMouthKey,
        this.currentAnim,
        null,
        true,
        dt
      );
    }

    _initStencilMaskProgram() {
      if (this._stencilMaskRes !== null) return this._stencilMaskRes;
      const gl = this.gl;
      if (!gl || gl.getParameter(gl.STENCIL_BITS) < 1) {
        this._stencilMaskRes = false;
        return false;
      }
      const vsSrc = "attribute vec2 a_pos; void main(){ gl_Position = vec4(a_pos, 0.0, 1.0); }";
      const fsSrc = "precision mediump float; void main(){ gl_FragColor = vec4(0.0); }";
      const mk = (tp, src) => {
        const sh = gl.createShader(tp);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return sh;
      };
      const vs = mk(gl.VERTEX_SHADER, vsSrc);
      const fs = mk(gl.FRAGMENT_SHADER, fsSrc);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        this._stencilMaskRes = false;
        return false;
      }
      const res = {
        prog,
        posLoc: gl.getAttribLocation(prog, "a_pos"),
        vbo: gl.createBuffer(),
      };
      this._stencilMaskRes = res;
      return res;
    }

    _beginCockpitRoundedStencil(sx, sy, sw, sh, radiusPx) {
      const gl = this.gl;
      const res = this._initStencilMaskProgram();
      if (!res) return false;
      const cw = this.canvas.width || 1;
      const ch = this.canvas.height || 1;
      const r = Math.max(1, Math.min(radiusPx, sw * 0.45, sh * 0.45));
      const x0 = sx;
      const y0 = sy;
      const x1 = sx + sw;
      const y1 = sy + sh;
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      const toNdcX = (px) => (px / cw) * 2 - 1;
      const toNdcY = (py) => (py / ch) * 2 - 1;

      const pts = [toNdcX(cx), toNdcY(cy)];
      const corners = [
        [x1 - r, y1 - r, 0, Math.PI * 0.5],
        [x0 + r, y1 - r, Math.PI * 0.5, Math.PI],
        [x0 + r, y0 + r, Math.PI, Math.PI * 1.5],
        [x1 - r, y0 + r, Math.PI * 1.5, Math.PI * 2],
      ];
      const segs = 7;
      for (const [ox, oy, a0, a1] of corners) {
        for (let i = 0; i <= segs; i++) {
          const ang = a0 + ((a1 - a0) * i) / segs;
          pts.push(toNdcX(ox + Math.cos(ang) * r), toNdcY(oy + Math.sin(ang) * r));
        }
      }
      pts.push(pts[2], pts[3]);
      const verts = new Float32Array(pts);

      gl.disable(gl.SCISSOR_TEST);
      gl.clearStencil(0);
      gl.clear(gl.STENCIL_BUFFER_BIT);
      gl.enable(gl.STENCIL_TEST);
      gl.colorMask(false, false, false, false);
      gl.stencilMask(0xff);
      gl.stencilFunc(gl.ALWAYS, 1, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);

      gl.useProgram(res.prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, res.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(res.posLoc);
      gl.vertexAttribPointer(res.posLoc, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, verts.length / 2);
      gl.disableVertexAttribArray(res.posLoc);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.useProgram(null);

      gl.colorMask(true, true, true, true);
      gl.stencilFunc(gl.EQUAL, 1, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      return true;
    }

    _ensureFadeFbo(w, h) {
      const gl = this.gl;
      if (!gl || w <= 0 || h <= 0) return null;
      if (!this._fadeFbo) {
        const vsSrc = "attribute vec2 a_pos; attribute vec2 a_uv; varying vec2 v_uv; void main(){ v_uv = a_uv; gl_Position = vec4(a_pos, 0.0, 1.0); }";
        const fsSrc = "precision mediump float; uniform sampler2D u_tex; uniform float u_alpha; varying vec2 v_uv; void main(){ gl_FragColor = texture2D(u_tex, v_uv) * u_alpha; }";
        const mk = (tp, src) => {
          const sh = gl.createShader(tp);
          gl.shaderSource(sh, src);
          gl.compileShader(sh);
          return sh;
        };
        const prog = gl.createProgram();
        gl.attachShader(prog, mk(gl.VERTEX_SHADER, vsSrc));
        gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, fsSrc));
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          this._fadeFbo = false;
          return null;
        }
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
          -1, -1, 0, 0,
           1, -1, 1, 0,
          -1,  1, 0, 1,
           1,  1, 1, 1,
        ]), gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        this._fadeFbo = {
          fbo: gl.createFramebuffer(),
          tex: gl.createTexture(),
          w: 0,
          h: 0,
          prog,
          vbo,
          posLoc: gl.getAttribLocation(prog, "a_pos"),
          uvLoc: gl.getAttribLocation(prog, "a_uv"),
          texLoc: gl.getUniformLocation(prog, "u_tex"),
          alphaLoc: gl.getUniformLocation(prog, "u_alpha"),
        };
      }
      if (this._fadeFbo === false) return null;
      const r = this._fadeFbo;
      if (r.w !== w || r.h !== h) {
        r.w = w;
        r.h = h;
        gl.bindTexture(gl.TEXTURE_2D, r.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, r.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, r.tex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      return r;
    }

    _drawFadeFboQuad(fboRes, alpha) {
      const gl = this.gl;
      if (!gl || !fboRes) return;
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(fboRes.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fboRes.tex);
      gl.uniform1i(fboRes.texLoc, 0);
      gl.uniform1f(fboRes.alphaLoc, Math.max(0, Math.min(1, alpha)));
      gl.bindBuffer(gl.ARRAY_BUFFER, fboRes.vbo);
      gl.enableVertexAttribArray(fboRes.posLoc);
      gl.vertexAttribPointer(fboRes.posLoc, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(fboRes.uvLoc);
      gl.vertexAttribPointer(fboRes.uvLoc, 2, gl.FLOAT, false, 16, 8);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disableVertexAttribArray(fboRes.posLoc);
      gl.disableVertexAttribArray(fboRes.uvLoc);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.useProgram(null);
    }

    _drawFrameToGL(dt = 0, advance = true) {
      const gl = this.gl;
      gl.clearColor(0, 0, 0, 0);
      gl.clearStencil(0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

      if (this.multiActors.length > 0 || this.dyingActors.length > 0) {
        // While a single skeleton is crossfading with outgoing dying actors, keep the single
        // camera (shot/vn/full) instead of overwriting it with the multi-slot VN camera.
        if (advance && this.multiActors.length > 0 && !(this.skeleton && this.animState)) this.fitMultiCamera();
        const cam = this.renderer.camera;
        const phys = (!advance || !this.physicsEnabled) ? spine.Physics.pose : spine.Physics.update;
        const nowMs = performance.now();
        const lerpK = advance ? Math.min(1, dt * 11) : 1;
        let batchOpen = true;
        let cockpitMoved = false;
        let hasAnyCockpit = false;
        const renderList = [...this.dyingActors, ...this.multiActors];
        this.renderer.begin();
        for (const act of renderList) {
          if (act.cockpitRect) hasAnyCockpit = true;
          if (act._showDelayUntilMs && nowMs < act._showDelayUntilMs) {
            if (act.cockpitRect) cockpitMoved = true;
            continue;
          }
          if (act._showDelayUntilMs) {
            act._showDelayUntilMs = 0;
            if (act.cockpitRect) cockpitMoved = true;
          }
          if (advance && act.fade) {
            if (nowMs < act.fade.startMs) {
              act.alpha = act.fade.from;
            } else {
              const elapsedF = Math.max(0, nowMs - act.fade.startMs);
              const tF = Math.min(1, elapsedF / Math.max(1, act.fade.durMs));
              const easeF = 1 - Math.pow(1 - tF, 2);
              act.alpha = act.fade.from + (act.fade.to - act.fade.from) * easeF;
              if (act.cockpitRect) cockpitMoved = true;
              if (tF >= 1) {
                act.alpha = act.fade.to;
                act.fade = null;
              }
            }
          }
          if (advance && act.tween && nowMs >= act.tween.startMs) {
            const elapsed = Math.max(0, nowMs - act.tween.startMs);
            const singleDur = Math.max(1, act.tween.durationMs);
            const loops = Math.max(0, Number(act.tween.loopCount || 0));
            const totalDur = singleDur * (loops + 1);
            const doneTween = elapsed >= totalDur;
            const cycleIdx = Math.min(loops, Math.floor(elapsed / singleDur));
            const cycleT = doneTween ? 1 : (elapsed - cycleIdx * singleDur) / singleDur;
            const tRaw = (loops > 0 && (cycleIdx % 2 === 1)) ? (1 - cycleT) : cycleT;
            const eType = Number(act.tween.easeType || 0);
            let ease = 1 - Math.pow(1 - tRaw, 3);
            if (eType === 1) ease = tRaw;
            else if (eType === 3) ease = 1 - Math.pow(1 - tRaw, 2);
            else if (eType === 9) ease = tRaw < 0.5 ? 2 * tRaw * tRaw : 1 - Math.pow(-2 * tRaw + 2, 2) / 2;
            const pts = act.tween.points;
            const segCount = pts.length - 1;
            const fIdx = Math.min(segCount - 1, Math.floor(ease * segCount));
            const localT = ease * segCount - fIdx;
            const a = pts[fIdx];
            const b = pts[fIdx + 1];
            if (act.tween.isCockpit && a.cx !== undefined && b.cx !== undefined) {
              const curCx = a.cx + (b.cx - a.cx) * localT;
              const curCy = a.cy + (b.cy - a.cy) * localT;
              const curMonScale = a.monScale + (b.monScale - a.monScale) * localT;
              act.cockpitRect = { cx: curCx, cy: curCy, size: 520 * curMonScale, monScale: curMonScale };
              cockpitMoved = true;
            } else {
              const curSc = a.sc + (b.sc - a.sc) * localT;
              act.skeleton.x = a.x + (b.x - a.x) * localT;
              act.skeleton.y = a.y + (b.y - a.y) * localT;
              act.skeleton.scaleX = (this.flipX ? -1 : 1) * curSc;
              act.skeleton.scaleY = curSc;
            }
            if (doneTween) {
              const tg = act.tween.target;
              if (act.tween.isCockpit && tg.cx !== undefined) {
                act.cockpitRect = { cx: tg.cx, cy: tg.cy, size: tg.size, monScale: tg.monScale };
                cockpitMoved = true;
              } else {
                act.skeleton.x = tg.x;
                act.skeleton.y = tg.y;
                act.skeleton.scaleX = (this.flipX ? -1 : 1) * tg.sc;
                act.skeleton.scaleY = tg.sc;
              }
              act.tween = null;
            }
          }

          let shkX = 0;
          let shkY = 0;
          if (act.shake) {
            const se = Math.max(0, nowMs - act.shake.startMs);
            if (se >= act.shake.durMs) {
              if (advance) act.shake = null;
            } else {
              const decay = 1 - se / act.shake.durMs;
              const amp = Math.min(34, act.shake.strength * 0.45) * decay;
              const tShk = se * 0.048;
              if (act.shake.flags & 1) shkX = Math.sin(tShk * 1.15) * amp;
              if (act.shake.flags & 2) shkY = Math.cos(tShk * 1.45) * amp * 0.85;
            }
          }

          if (act.cockpitRect) {
            // Box (bezel/bg DOM) shakes together with the icon inside it
            const nsx = shkX * act.cockpitRect.monScale;
            const nsy = shkY * act.cockpitRect.monScale;
            if (nsx !== (act._cockpitShake?.x ?? 0) || nsy !== (act._cockpitShake?.y ?? 0)) {
              act._cockpitShake = { x: nsx, y: nsy };
              cockpitMoved = true;
            }
          }

          if (advance && !this.paused) {
            act.animState.timeScale = this.speed;
            act.skeleton.update(dt * this.speed);
            act.animState.update(dt);
          } else {
            act.animState.update(0);
          }
          act.animState.apply(act.skeleton);
          if (!act.dying) {
            this._applyActorFaceState(
              act.skeleton,
              act.eyeMap,
              act.mouthMap,
              act.animsWithEyeKey,
              act.animsWithMouthKey,
              act.currentAnim,
              act.blink,
              Boolean(act.spec.isSpeaker),
              advance ? dt : 0,
              act.lip
            );
          }
          if (advance && act.targetDim !== undefined) {
            act.curDim = act.curDim === undefined ? act.targetDim : act.curDim + (act.targetDim - act.curDim) * lerpK;
            act.curDimB = act.curDimB === undefined ? act.targetDimB : act.curDimB + (act.targetDimB - act.curDimB) * lerpK;
          }
          const actAlpha = Math.max(0, Math.min(1, act.alpha ?? 1));
          const useUnifiedFade = actAlpha < 0.999 && Boolean(this._ensureFadeFbo(this.canvas.width, this.canvas.height));
          act.skeleton.color.set(act.curDim ?? 1, act.curDim ?? 1, act.curDimB ?? 1, useUnifiedFade ? 1 : actAlpha);
          const baseSkX = act.skeleton.x;
          const baseSkY = act.skeleton.y;
          if ((shkX || shkY) && !act.cockpitRect) {
            act.skeleton.x = baseSkX + shkX;
            act.skeleton.y = baseSkY + shkY;
          }
          act.skeleton.updateWorldTransform(phys);
          if ((shkX || shkY) && !act.cockpitRect) {
            act.skeleton.x = baseSkX;
            act.skeleton.y = baseSkY;
          }

          if (act.cockpitRect && cam && cam.viewportWidth && cam.viewportHeight) {
            if (batchOpen) {
              this.renderer.end();
              batchOpen = false;
            }
            const cr = act.cockpitRect;
            if (cr.monScale > 0.015 && cr.size >= 2) {
              const baseZoom = cam.zoom;
              const baseX = cam.position.x;
              const baseY = cam.position.y;
              const viewW = cam.viewportWidth * baseZoom;
              const viewH = cam.viewportHeight * baseZoom;
              const rCx = cr.cx + shkX * cr.monScale;
              const rCy = cr.cy + shkY * cr.monScale;
              const sxPct = 0.5 + ((rCx - cr.size * 0.5 - baseX) / viewW);
              const syBotPct = 0.5 + ((rCy - cr.size * 0.5 - baseY) / viewH);
              const swPct = cr.size / viewW;
              const shPct = cr.size / viewH;
              // Content is clipped slightly inside the frame so it never pokes past the bezel edge/corners
              const fullW = Math.round(swPct * this.canvas.width);
              const fullH = Math.round(shPct * this.canvas.height);
              const ins = Math.max(2, Math.round(Math.min(fullW, fullH) * 0.012));
              const sx = Math.max(0, Math.round(sxPct * this.canvas.width) + ins);
              const sy = Math.max(0, Math.round(syBotPct * this.canvas.height) + ins);
              const sw = Math.max(1, Math.min(this.canvas.width - sx, fullW - ins * 2));
              const sh = Math.max(1, Math.min(this.canvas.height - sy, fullH - ins * 2));
              const cornerRad = Math.min(sw, sh) * (20 / 520);
              cam.zoom = baseZoom / cr.monScale;
              cam.position.set(-rCx / cr.monScale, -rCy / cr.monScale, 0);
              if (useUnifiedFade) {
                const fboRes = this._ensureFadeFbo(this.canvas.width, this.canvas.height);
                gl.disable(gl.SCISSOR_TEST);
                gl.disable(gl.STENCIL_TEST);
                gl.bindFramebuffer(gl.FRAMEBUFFER, fboRes.fbo);
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
                this.renderer.begin();
                this.renderer.drawSkeleton(act.skeleton, act.pma);
                this.renderer.end();
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                const usedStencil = this._beginCockpitRoundedStencil(sx, sy, sw, sh, cornerRad);
                gl.enable(gl.SCISSOR_TEST);
                gl.scissor(sx, sy, sw, sh);
                this._drawFadeFboQuad(fboRes, actAlpha);
                gl.disable(gl.SCISSOR_TEST);
                if (usedStencil) gl.disable(gl.STENCIL_TEST);
              } else {
                const usedStencil = this._beginCockpitRoundedStencil(sx, sy, sw, sh, cornerRad);
                gl.enable(gl.SCISSOR_TEST);
                gl.scissor(sx, sy, sw, sh);
                this.renderer.begin();
                this.renderer.drawSkeleton(act.skeleton, act.pma);
                this.renderer.end();
                gl.disable(gl.SCISSOR_TEST);
                if (usedStencil) gl.disable(gl.STENCIL_TEST);
              }
              cam.zoom = baseZoom;
              cam.position.set(baseX, baseY, 0);
              if (typeof cam.update === "function") cam.update();
            }
          } else if (useUnifiedFade) {
            if (batchOpen) {
              this.renderer.end();
              batchOpen = false;
            }
            const fboRes = this._ensureFadeFbo(this.canvas.width, this.canvas.height);
            gl.disable(gl.SCISSOR_TEST);
            gl.disable(gl.STENCIL_TEST);
            gl.bindFramebuffer(gl.FRAMEBUFFER, fboRes.fbo);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this.renderer.begin();
            this.renderer.drawSkeleton(act.skeleton, act.pma);
            this.renderer.end();
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            this._drawFadeFboQuad(fboRes, actAlpha);
          } else {
            if (!batchOpen) {
              this.renderer.begin();
              batchOpen = true;
            }
            this.renderer.drawSkeleton(act.skeleton, act.pma);
          }
        }
        if (batchOpen) this.renderer.end();
        if (this.skeleton && this.animState) {
          this._drawSingleSkeletonFrame(dt, advance);
        }
        if (advance && this.dyingActors.length) {
          const stillDying = [];
          for (const da of this.dyingActors) {
            if (!da.fade && (da.alpha ?? 0) <= 0.01) {
              if (da._bgBoxEl) { da._bgBoxEl.remove(); da._bgBoxEl = null; }
              if (da._fgBoxEl) { da._fgBoxEl.remove(); da._fgBoxEl = null; }
              da._hiEl = null;
              this._releaseActorAssetManager(da);
              cockpitMoved = true;
            } else {
              stillDying.push(da);
            }
          }
          this.dyingActors = stillDying;
        }
        if (advance && cockpitMoved && typeof this.onCockpitLayoutUpdate === "function") {
          this.onCockpitLayoutUpdate();
        }
        if (advance && hasAnyCockpit && typeof this.onCockpitHighlightUpdate === "function") {
          this.onCockpitHighlightUpdate();
        }
        if (advance && typeof this.onEmotionLayoutUpdate === "function") {
          this.onEmotionLayoutUpdate();
        }
      } else if (this.skeleton && this.animState) {
        this._drawSingleSkeletonFrame(dt, advance);
      }
    }

    _drawSingleSkeletonFrame(dt = 0, advance = true) {
      const gl = this.gl;
      if (this.skeleton && this.animState) {
        if (this.frameMode === "shot" && this._dirtyResize) {
          const cw = this._cachedClientW || this.canvas.clientWidth;
          const ch = this._cachedClientH || this.canvas.clientHeight;
          const dpr = this._getTargetDpr();
          if (cw > 0 && ch > 0 && (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr))) {
            this.fitCamera("shot");
          }
        }
        if (advance && !this.paused) {
          this.animState.timeScale = this.speed;
          this.skeleton.update(dt * this.speed);
          this.animState.update(dt);
          const trNow = this.animState.getCurrent(0);
          if (trNow && trNow.animation && !trNow.loop && !trNow.next) {
            const trDur = trNow.animation.duration || 0;
            if (trDur > 0 && trNow.trackTime >= trDur) {
              trNow.trackTime = trDur;
              this.paused = true;
            }
          }
        } else {
          this.animState.update(0);
        }
        this.animState.apply(this.skeleton);
        if (!this.cameraLocked && this.skeleton.bones) {
          for (const b of this.skeleton.bones) {
            const bn = b.data?.name || "";
            if (/(?:^|_)(?:camera|cam)(?:$|[0-9_])/i.test(bn) && !/balloon/i.test(bn)) {
              b.x = b.data.x;
              b.y = b.data.y;
              b.scaleX = b.data.scaleX;
              b.scaleY = b.data.scaleY;
              b.rotation = b.data.rotation;
              b.shearX = b.data.shearX;
              b.shearY = b.data.shearY;
            }
          }
        }
        if (this.cockpitMonitorRect && this.frameMode === "cockpit") {
          // Exact Eps Scene CockpitView skeleton pose (decoupled from monScale so Spine physics stay authentic)
          this.skeleton.scaleX = (this.flipX ? -1 : 1) * 0.90;
          this.skeleton.scaleY = 0.90;
          this.skeleton.x = 0;
          this.skeleton.y = -700;
        } else {
          this.skeleton.scaleX = this.flipX ? -1 : 1;
          this.skeleton.scaleY = 1;
          this.skeleton.x = 0;
          this.skeleton.y = 0;
        }

        for (const s of this.skeleton.slots) {
          if (this.hiddenSlots.has(s.data.name)) {
            s.setAttachment(null);
          }
        }
        this._applyFaceState(advance ? dt : 0);

        if (advance && this.fade) {
          const nowF = performance.now();
          const elF = Math.max(0, nowF - this.fade.startMs);
          const tF = Math.min(1, elF / Math.max(1, this.fade.durMs));
          const easeF = 1 - Math.pow(1 - tF, 2);
          this.alpha = this.fade.from + (this.fade.to - this.fade.from) * easeF;
          if (tF >= 1) {
            this.alpha = this.fade.to;
            this.fade = null;
          }
        }
        const singleAlpha = Math.max(0, Math.min(1, this.alpha ?? 1));
        const useSingleFbo = singleAlpha < 0.999 && Boolean(this._ensureFadeFbo(this.canvas.width, this.canvas.height));
        if (this.skeleton.color) this.skeleton.color.a = useSingleFbo ? 1 : singleAlpha;

        const phys = (!advance || !this.physicsEnabled) ? spine.Physics.pose : spine.Physics.update;
        this.skeleton.updateWorldTransform(phys);

        const cam = this.renderer.camera;
        if (this.cockpitMonitorRect && this.frameMode === "cockpit" && cam && cam.viewportWidth && cam.viewportHeight) {
          const cr = this.cockpitMonitorRect;
          const baseZoom = cam.zoom;
          const baseX = cam.position.x;
          const baseY = cam.position.y;
          const viewW = cam.viewportWidth * baseZoom;
          const viewH = cam.viewportHeight * baseZoom;
          const sxPct = 0.5 + ((cr.cx - cr.size * 0.5 - baseX) / viewW);
          const syBotPct = 0.5 + ((cr.cy - cr.size * 0.5 - baseY) / viewH);
          const swPct = cr.size / viewW;
          const shPct = cr.size / viewH;
          const fullW = Math.round(swPct * this.canvas.width);
          const fullH = Math.round(shPct * this.canvas.height);
          const ins = Math.max(2, Math.round(Math.min(fullW, fullH) * 0.012));
          const sx = Math.max(0, Math.round(sxPct * this.canvas.width) + ins);
          const sy = Math.max(0, Math.round(syBotPct * this.canvas.height) + ins);
          const sw = Math.max(1, Math.min(this.canvas.width - sx, fullW - ins * 2));
          const sh = Math.max(1, Math.min(this.canvas.height - sy, fullH - ins * 2));
          const cornerRad = Math.min(sw, sh) * (20 / 520);
          cam.zoom = baseZoom / cr.monScale;
          cam.position.set((baseX - cr.cx) / cr.monScale, (baseY - cr.cy) / cr.monScale, 0);
          if (useSingleFbo) {
            const fboRes = this._ensureFadeFbo(this.canvas.width, this.canvas.height);
            gl.disable(gl.SCISSOR_TEST);
            gl.disable(gl.STENCIL_TEST);
            gl.bindFramebuffer(gl.FRAMEBUFFER, fboRes.fbo);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this.renderer.begin();
            this.renderer.drawSkeleton(this.skeleton, this.pma);
            this.renderer.end();
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            const usedStencil = this._beginCockpitRoundedStencil(sx, sy, sw, sh, cornerRad);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(sx, sy, sw, sh);
            this._drawFadeFboQuad(fboRes, singleAlpha);
            gl.disable(gl.SCISSOR_TEST);
            if (usedStencil) gl.disable(gl.STENCIL_TEST);
          } else {
            const usedStencil = this._beginCockpitRoundedStencil(sx, sy, sw, sh, cornerRad);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(sx, sy, sw, sh);
            this.renderer.begin();
            this.renderer.drawSkeleton(this.skeleton, this.pma);
            this.renderer.end();
            gl.disable(gl.SCISSOR_TEST);
            if (usedStencil) gl.disable(gl.STENCIL_TEST);
          }
          cam.zoom = baseZoom;
          cam.position.set(baseX, baseY, 0);
          if (typeof cam.update === "function") cam.update();
        } else if (useSingleFbo) {
          const fboRes = this._ensureFadeFbo(this.canvas.width, this.canvas.height);
          gl.bindFramebuffer(gl.FRAMEBUFFER, fboRes.fbo);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          this.renderer.begin();
          this.renderer.drawSkeleton(this.skeleton, this.pma);
          this.renderer.end();
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          this._drawFadeFboQuad(fboRes, singleAlpha);
        } else {
          this.renderer.begin();
          this.renderer.drawSkeleton(this.skeleton, this.pma);
          this.renderer.end();
        }

        if (advance && this.onTick) this.onTick(this.getTrackInfo());
      }
    }

    _loopFrame() {
      this._rafId = 0;
      if (!this._loopRunning) return;
      if (!this.gl || !this.renderer || document.hidden || !this.hasRenderableContent()) {
        this._loopRunning = false;
        return;
      }
      const now = performance.now() / 1000;
      const dt = Math.min(0.05, Math.max(0, now - this.lastTime));
      this.lastTime = now;

      if (this._dirtyResize || this.canvas.width === 0 || this.canvas.height === 0) {
        this.resize(this._cachedClientW <= 0 || this._cachedClientH <= 0);
      }
      if (this._cachedClientW <= 0 || this._cachedClientH <= 0) {
        // Off-screen or hidden tab -> stop spinning instead of burning 60fps layout checks
        this._loopRunning = false;
        return;
      }

      try {
        this._drawFrameToGL(dt, true);
      } catch (err) {
        console.warn("[Spine42Stage] render loop error:", err);
      }
      if (this._loopRunning) this._rafId = requestAnimationFrame(this._loopFrame);
    }

    renderNativeCanvas1080(outW = 1920, outH = 1080) {
      if (!this.gl || !this.renderer || (!this.skeleton && !this.multiActors.length && !this.dyingActors.length)) return null;
      const W = Math.max(1, Math.round(outW || 1920));
      const H = Math.max(1, Math.round(outH || 1080));
      const gl = this.gl;
      const cam = this.renderer.camera;
      const origW = this.canvas.width;
      const origH = this.canvas.height;
      const origVpW = cam.viewportWidth;
      const origVpH = cam.viewportHeight;
      const origZoom = cam.zoom;
      const origX = cam.position.x;
      const origY = cam.position.y;

      const targetAspect = W / H;
      const worldAspect = origVpH > 0 ? origVpW / origVpH : targetAspect;
      const targetZoom =
        origVpW > 0 && origVpH > 0 && origZoom > 0
          ? worldAspect < targetAspect - 0.002
            ? (origVpW * origZoom) / W
            : (origVpH * origZoom) / H
          : 1;

      try {
        this.canvas.width = W;
        this.canvas.height = H;
        cam.setViewport(W, H);
        gl.viewport(0, 0, W, H);
        cam.zoom = targetZoom;
        cam.position.set(origX, origY, 0);
        if (typeof cam.update === "function") cam.update();

        this._drawFrameToGL(0, false);

        const copy = document.createElement("canvas");
        copy.width = W;
        copy.height = H;
        const cctx = copy.getContext("2d");
        cctx.drawImage(this.canvas, 0, 0, W, H);
        return copy;
      } finally {
        this.canvas.width = origW;
        this.canvas.height = origH;
        cam.setViewport(origVpW, origVpH);
        gl.viewport(0, 0, origW, origH);
        cam.zoom = origZoom;
        cam.position.set(origX, origY, 0);
        if (typeof cam.update === "function") cam.update();
        this._drawFrameToGL(0, false);
      }
    }

    snapshotPng(filename = "ggx_spine.png") {
      const c = this.renderNativeCanvas1080() || this.canvas;
      const url = c.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
    }
  }

  // ==================== GAME-ENGINE AUDIO ARCHITECTURE ====================
  function _getGameAudioCtx() {
    if (!state._gameAudioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      state._gameAudioCtx = new AC();
    }
    if (state._gameAudioCtx.state === "suspended") {
      state._gameAudioCtx.resume().catch(() => {});
    }
    return state._gameAudioCtx;
  }

  class GameBgmPlayer {
    constructor() {
      this._ctx = null;
      this._masterGain = null;
      this._duckGain = null;
      this._bufCache = new Map();
      this._src = null;
      this._buf = null;
      this._track = null;
      this._volume = 0.8;
      this._muted = false;
      this._gameLoop = false;
      this._ducked = false;
      this._isPlaying = false;
      this._offsetSec = 0;
      this._startCtxTime = 0;
      this._loopStartSec = 0;
      this._loopEndSec = 0;
      this._reqSeq = 0;
      this.queue = [];
      this.queueIdx = -1;
      this.onUpdate = null;
    }
    _ensureNodes() {
      const ctx = _getGameAudioCtx();
      if (!this._ctx) {
        this._ctx = ctx;
        this._masterGain = ctx.createGain();
        this._duckGain = ctx.createGain();
        this._masterGain.gain.value = this._muted ? 0 : this._volume;
        this._duckGain.gain.value = this._ducked ? 0.42 : 1.0;
        this._masterGain.connect(this._duckGain);
        this._duckGain.connect(ctx.destination);
      }
      return this._ctx;
    }
    _stopSource() {
      if (this._src) {
        const old = this._src;
        this._src = null;
        try { old.onended = null; old.stop(); } catch (_) {}
      }
      this._isPlaying = false;
    }
    async _loadBuffer(key) {
      if (this._bufCache.has(key)) return this._bufCache.get(key);
      const audioSrcUrl = window.GGXCloud.audioUrl(key);
      if (!audioSrcUrl) throw new Error(`Audio unavailable: ${key}`);
      const ctx = this._ensureNodes();
      const res = await fetch(audioSrcUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const arr = await res.arrayBuffer();
      const buf = await ctx.decodeAudioData(arr);
      if (this._bufCache.size >= 6) {
        const oldest = this._bufCache.keys().next().value;
        this._bufCache.delete(oldest);
      }
      this._bufCache.set(key, buf);
      return buf;
    }
    _computeLoopBounds(meta, buf) {
      const sr = buf.sampleRate || 44100;
      let ls = meta.loopStartSample > 0 ? meta.loopStartSample / sr : 0;
      let le = meta.loopEndSample > 0 ? meta.loopEndSample / sr : 0;
      ls = Math.max(0, Math.min(Math.max(0, buf.duration - 0.1), ls));
      le = Math.max(0, Math.min(buf.duration, le));
      if (le <= ls + 0.5) {
        ls = 0;
        le = buf.duration;
      }
      return { ls, le, hasSampleLoop: (meta.loopEndSample || 0) > (meta.loopStartSample || 0) && le < buf.duration + 0.01 };
    }
    _startAt(offsetSec) {
      if (!this._buf) return;
      const ctx = this._ensureNodes();
      this._stopSource();
      const src = ctx.createBufferSource();
      src.buffer = this._buf;
      src.loop = this._gameLoop;
      if (this._gameLoop) {
        src.loopStart = this._loopStartSec;
        src.loopEnd = this._loopEndSec;
      }
      src.connect(this._masterGain);
      const clampedOffset = Math.max(0, Math.min(Math.max(0, this._buf.duration - 0.05), offsetSec));
      src.onended = () => {
        if (this._src !== src) return;
        this._src = null;
        this._isPlaying = false;
        this._offsetSec = 0;
        this._notify();
      };
      this._src = src;
      this._offsetSec = clampedOffset;
      this._startCtxTime = ctx.currentTime;
      this._isPlaying = true;
      src.start(0, clampedOffset);
      this._notify();
    }
    async playTrack(meta, queue = null, queueIdx = -1) {
      if (!meta || !meta.key) return;
      const seq = ++this._reqSeq;
      this._ensureNodes();
      this._track = meta;
      if (Array.isArray(queue) && queue.length) {
        this.queue = queue;
        this.queueIdx = queueIdx >= 0 ? queueIdx : queue.findIndex((x) => x.key === meta.key);
      }
      this._notify();
      try {
        const buf = await this._loadBuffer(meta.key);
        if (seq !== this._reqSeq) return;
        this._buf = buf;
        const bounds = this._computeLoopBounds(meta, buf);
        this._loopStartSec = bounds.ls;
        this._loopEndSec = bounds.le;
        this._startAt(0);
      } catch (err) {
        if (seq === this._reqSeq) {
          this._stopSource();
          this._notify();
        }
      }
    }
    togglePlayPause() {
      if (!this._track) return;
      if (this._isPlaying) {
        this._offsetSec = this.getCurrentTime();
        this._stopSource();
        this._notify();
      } else if (this._buf) {
        this._startAt(this._offsetSec || 0);
      } else {
        this.playTrack(this._track, this.queue, this.queueIdx);
      }
    }
    seek(sec) {
      if (!this._buf) return;
      const target = Math.max(0, Math.min(this._buf.duration - 0.05, sec));
      if (this._isPlaying) this._startAt(target);
      else {
        this._offsetSec = target;
        this._notify();
      }
    }
    stop() {
      this._reqSeq++;
      this._stopSource();
      this._offsetSec = 0;
      this._notify();
    }
    setVolume(v) {
      this._volume = Math.max(0, Math.min(1, v));
      if (this._masterGain && this._ctx) {
        this._masterGain.gain.setTargetAtTime(this._muted ? 0 : this._volume, this._ctx.currentTime, 0.02);
      }
    }
    setMuted(m) {
      this._muted = Boolean(m);
      if (this._masterGain && this._ctx) {
        this._masterGain.gain.setTargetAtTime(this._muted ? 0 : this._volume, this._ctx.currentTime, 0.02);
      }
      this._notify();
    }
    setGameLoop(on) {
      this._gameLoop = Boolean(on);
      if (this._src) {
        this._src.loop = this._gameLoop;
        if (this._gameLoop) {
          this._src.loopStart = this._loopStartSec;
          this._src.loopEnd = this._loopEndSec;
        }
      }
      this._notify();
    }
    setDuck(active) {
      const next = Boolean(active);
      if (this._ducked === next) return;
      this._ducked = next;
      if (this._duckGain && this._ctx) {
        this._duckGain.gain.setTargetAtTime(next ? 0.42 : 1.0, this._ctx.currentTime, 0.14);
      }
    }
    getCurrentTime() {
      if (!this._buf) return 0;
      if (!this._isPlaying || !this._ctx) return this._offsetSec || 0;
      const elapsed = Math.max(0, (this._ctx.currentTime - this._startCtxTime) + this._offsetSec);
      if (this._gameLoop && this._loopEndSec > this._loopStartSec + 0.1 && elapsed >= this._loopEndSec) {
        const span = this._loopEndSec - this._loopStartSec;
        return this._loopStartSec + ((elapsed - this._loopStartSec) % span);
      }
      return Math.min(this._buf.duration, elapsed);
    }
    getDuration() {
      return this._buf ? this._buf.duration : (this._track?.durationSec || 0);
    }
    stepQueue(delta) {
      if (!this.queue.length) return;
      const n = this.queue.length;
      const nextIdx = (this.queueIdx + delta + n) % n;
      const item = this.queue[nextIdx];
      if (item) this.playTrack(item, this.queue, nextIdx);
    }
    _notify() {
      if (typeof this.onUpdate === "function") this.onUpdate();
    }
  }

  class GameSePlayer {
    constructor() {
      this._ctx = null;
      this._gain = null;
      this._bufCache = new Map();
      this._active = new Set();
      this._volume = 0.85;
      this._muted = false;
      this.lastTitle = "";
      this.onChange = null;
    }
    _ensureNodes() {
      const ctx = _getGameAudioCtx();
      if (!this._ctx) {
        this._ctx = ctx;
        this._gain = ctx.createGain();
        this._gain.gain.value = this._muted ? 0 : this._volume;
        this._gain.connect(ctx.destination);
      }
      return this._ctx;
    }
    async playOneShot(key, title = "") {
      const ctx = this._ensureNodes();
      this.lastTitle = title || key;
      this._notify();
      try {
        let buf = this._bufCache.get(key);
        if (!buf) {
          const seSrcUrl = window.GGXCloud.audioUrl(key);
          if (!seSrcUrl) return;
          const res = await fetch(seSrcUrl);
          if (!res.ok) return;
          buf = await ctx.decodeAudioData(await res.arrayBuffer());
          if (this._bufCache.size >= 48) {
            const oldest = this._bufCache.keys().next().value;
            this._bufCache.delete(oldest);
          }
          this._bufCache.set(key, buf);
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this._gain);
        this._active.add(src);
        src.onended = () => {
          this._active.delete(src);
          this._notify();
        };
        src.start(0);
        this._notify();
      } catch (_) {}
    }
    stopAll() {
      for (const src of this._active) {
        try { src.onended = null; src.stop(); } catch (_) {}
      }
      this._active.clear();
      this._notify();
    }
    setVolume(v) {
      this._volume = Math.max(0, Math.min(1, v));
      if (this._gain && this._ctx) this._gain.gain.setTargetAtTime(this._muted ? 0 : this._volume, this._ctx.currentTime, 0.02);
    }
    setMuted(m) {
      this._muted = Boolean(m);
      if (this._gain && this._ctx) this._gain.gain.setTargetAtTime(this._muted ? 0 : this._volume, this._ctx.currentTime, 0.02);
      this._notify();
    }
    _notify() {
      if (typeof this.onChange === "function") this.onChange();
    }
  }

  class GameVoicePlayer {
    constructor() {
      this.audio = new Audio();
      this.isPlaying = false;
      this.title = "";
      this.sub = "";
      this.onChange = null;
      this.audio.volume = 0.95;
      ["play", "pause", "ended"].forEach((ev) => {
        this.audio.addEventListener(ev, () => {
          this.isPlaying = !this.audio.paused && !this.audio.ended;
          if (ev === "ended") this.isPlaying = false;
          if (typeof this.onChange === "function") this.onChange();
        });
      });
    }
    play(key, title = "", sub = "") {
      this.title = title || key;
      this.sub = sub || "";
      this.audio.src = `${window.GGXCloud.audioUrl(key)}`;
      this.audio.play().catch(() => {});
      if (typeof this.onChange === "function") this.onChange();
    }
    stop() {
      this.audio.pause();
      try { this.audio.currentTime = 0; } catch (_) {}
      this.isPlaying = false;
      if (typeof this.onChange === "function") this.onChange();
    }
    setVolume(v) {
      this.audio.volume = Math.max(0, Math.min(1, v));
    }
  }

  // ==================== SHARED STAGE & AUDIO ENGINE INSTANCES ====================
  const studioAudio = new LipSyncAudio({ volume: 0.95 });
  const vnAudio = new LipSyncAudio({ volume: 0.95 });
  const lobbyAudio = new LipSyncAudio({ volume: 0.95 });
  state.seAudio.volume = 0.85;
  const gameBgmPlayer = new GameBgmPlayer();
  const gameSePlayer = new GameSePlayer();
  const gameVoicePlayer = new GameVoicePlayer();

  function syncBgmDucking() {
    const speaking = Boolean(gameVoicePlayer.isPlaying || lobbyAudio.isPlaying);
    gameBgmPlayer.setDuck(state.voiceDuckEnabled && speaking);
  }
  gameVoicePlayer.onChange = () => {
    syncBgmDucking();
    if (typeof _updateVoiceChannelUi === "function") _updateVoiceChannelUi();
  };
  ["play", "pause", "ended"].forEach((ev) => {
    lobbyAudio.audio.addEventListener(ev, syncBgmDucking);
  });

  let scrubbingAnim = false;
  let _studioLipFillEl = null;
  let _studioSeekEl = null;
  let _studioTimeEl = null;
  let _studioToggleBtn = null;
  let _studioLastTimeStr = "";
  let _studioLastLipPct = -1;
  let _studioLastPaused = null;
  const studioStage = new Spine42Stage($("#studio-canvas"), studioAudio, {
    frameMode: "wide16x9",
    cameraLocked: true,
    allowFreeCam: true,
    autoStart: false,
    onLipSample: (rms) => {
      const pct = Math.min(100, Math.round(rms * 180));
      if (pct === _studioLastLipPct) return;
      _studioLastLipPct = pct;
      if (!_studioLipFillEl) _studioLipFillEl = $("#studio-lip-fill");
      if (_studioLipFillEl) _studioLipFillEl.style.width = `${pct}%`;
    },
    onTick: (info) => {
      if (!scrubbingAnim) {
        if (!_studioSeekEl) _studioSeekEl = $("#rng-anim-seek");
        if (_studioSeekEl) {
          const nextVal = info.frac.toFixed(3);
          if (_studioSeekEl.value !== nextVal) {
            _studioSeekEl.value = nextVal;
            if (typeof _syncRangeFill === "function") _syncRangeFill(_studioSeekEl);
          }
        }
      }
      const timeStr = `${info.current.toFixed(2)}s / ${info.duration.toFixed(2)}s`;
      if (timeStr !== _studioLastTimeStr) {
        _studioLastTimeStr = timeStr;
        if (!_studioTimeEl) _studioTimeEl = $("#val-anim-time");
        if (_studioTimeEl) _studioTimeEl.textContent = timeStr;
      }
      if (studioStage.paused !== _studioLastPaused) {
        _studioLastPaused = studioStage.paused;
        if (!_studioToggleBtn) _studioToggleBtn = $("#btn-anim-toggle");
        if (_studioToggleBtn) _studioToggleBtn.textContent = studioStage.paused ? _uiText("spine.play", "Play") : _uiText("spine.pause", "Pause");
      }
    },
  });
  const vnStage = new Spine42Stage($("#vn-canvas"), vnAudio, { frameMode: "vn", cameraLocked: true, autoStart: false });
  const hiddenCharStage = new Spine42Stage($("#vn-hidden-char-canvas"), vnAudio, { frameMode: "shot", cameraLocked: true, autoStart: false });
  const lobbyStage = new Spine42Stage($("#lobby-canvas"), lobbyAudio, { frameMode: "lobby", cameraLocked: true, autoStart: false });

  function _syncActiveStageLoops(activeTab) {
    const tab = activeTab || $(".tab-pane.active")?.id?.replace(/^pane-/, "") || "home";
    if (document.hidden) {
      studioStage.stopLoop();
      vnStage.stopLoop();
      hiddenCharStage.stopLoop();
      lobbyStage.stopLoop();
      return;
    }
    if (tab === "spine") {
      if (studioStage.hasRenderableContent()) studioStage.startLoop();
    } else {
      studioStage.stopLoop();
    }
    if (tab === "scene") {
      if (vnStage.hasRenderableContent()) vnStage.startLoop();
      if (hiddenCharStage.hasRenderableContent() && !$("#vn-hidden-char-wrap")?.classList.contains("is-off")) {
        hiddenCharStage.startLoop();
      }
    } else {
      vnStage.stopLoop();
      hiddenCharStage.stopLoop();
    }
    if (tab === "lobby") {
      if (lobbyStage.hasRenderableContent()) lobbyStage.startLoop();
    } else {
      lobbyStage.stopLoop();
    }
  }
  document.addEventListener("visibilitychange", () => {
    _syncActiveStageLoops();
    if (typeof _syncBgmMeterLoop === "function") _syncBgmMeterLoop();
  });

  const _capImgCache = new Map();
  function _loadCaptureImage(url) {
    if (!url) return Promise.resolve(null);
    if (_capImgCache.has(url)) return _capImgCache.get(url);
    const p = new Promise((resolve) => {
      const tryLoad = (src, retried) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = () => {
          if (!retried && /^https?:\/\//i.test(src)) {
            const sep = src.includes("?") ? "&" : "?";
            tryLoad(`${src}${sep}_cors=1`, true);
          } else {
            resolve(null);
          }
        };
        img.src = src;
      };
      tryLoad(url, false);
    });
    _capImgCache.set(url, p);
    return p;
  }

  function _roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function _drawCoverImage(ctx, img, dx, dy, dw, dh) {
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const scale = Math.max(dw / iw, dh / ih);
    const rw = iw * scale;
    const rh = ih * scale;
    const ox = dx + (dw - rw) * 0.5;
    const oy = dy + (dh - rh) * 0.5;
    ctx.drawImage(img, ox, oy, rw, rh);
  }

  function _drawNinePatchFrame(ctx, img, x, y, w, h, slice = 44, border = 26) {
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const sw = img.naturalWidth;
    const sh = img.naturalHeight;
    const s = Math.min(slice, Math.floor(sw / 3), Math.floor(sh / 3));
    const b = Math.min(border, w * 0.25, h * 0.25);
    const iw = sw - 2 * s;
    const ih = sh - 2 * s;
    const cw = Math.max(0, w - 2 * b);
    const ch = Math.max(0, h - 2 * b);
    ctx.drawImage(img, 0, 0, s, s, x, y, b, b);
    ctx.drawImage(img, s, 0, iw, s, x + b, y, cw, b);
    ctx.drawImage(img, sw - s, 0, s, s, x + w - b, y, b, b);
    ctx.drawImage(img, 0, s, s, ih, x, y + b, b, ch);
    ctx.drawImage(img, sw - s, s, s, ih, x + w - b, y + b, b, ch);
    ctx.drawImage(img, 0, sh - s, s, s, x, y + h - b, b, b);
    ctx.drawImage(img, s, sh - s, iw, s, x + b, y + h - b, cw, b);
    ctx.drawImage(img, sw - s, sh - s, s, s, x + w - b, y + h - b, b, b);
  }

  // Exact 1:1 CSS text-shadow stacks copied from .vn-speaker/.vn-team-tag and .vn-text in web/styles.css
  // so Save PNG captures produce the exact same shadow weight, halo thickness, and depth as the live browser window.
  const ADV_SPEAKER_SHADOW_LAYERS = [
    [0, 0.026, 0.011, "rgba(0, 0, 0, 0.98)"],
    [0, -0.022, 0.011, "rgba(0, 0, 0, 0.90)"],
    [0.025, 0, 0.011, "rgba(0, 0, 0, 0.94)"],
    [-0.025, 0, 0.011, "rgba(0, 0, 0, 0.94)"],
    [0.021, 0.021, 0.012, "rgba(0, 0, 0, 0.94)"],
    [-0.021, 0.021, 0.012, "rgba(0, 0, 0, 0.94)"],
    [0.02, -0.018, 0.011, "rgba(0, 0, 0, 0.88)"],
    [-0.02, -0.018, 0.011, "rgba(0, 0, 0, 0.88)"],
    [0, 0.044, 0.0275, "rgba(0, 0, 0, 0.86)"],
    [0.041, 0, 0.0275, "rgba(0, 0, 0, 0.80)"],
    [-0.041, 0, 0.0275, "rgba(0, 0, 0, 0.80)"],
    [0, 0.0575, 0.0725, "rgba(0, 0, 0, 0.92)"],
    [0, 0.0275, 0.12, "rgba(0, 0, 0, 0.74)"],
  ];
  const ADV_BODY_SHADOW_LAYERS = [
    [0, 0.034, 0.014, "rgba(0, 0, 0, 1.0)"],
    [0, -0.030, 0.014, "rgba(0, 0, 0, 0.96)"],
    [0.034, 0, 0.014, "rgba(0, 0, 0, 0.98)"],
    [-0.034, 0, 0.014, "rgba(0, 0, 0, 0.98)"],
    [0.028, 0.028, 0.016, "rgba(0, 0, 0, 0.98)"],
    [-0.028, 0.028, 0.016, "rgba(0, 0, 0, 0.98)"],
    [0.026, -0.024, 0.014, "rgba(0, 0, 0, 0.94)"],
    [-0.026, -0.024, 0.014, "rgba(0, 0, 0, 0.94)"],
    [0, 0.056, 0.038, "rgba(0, 0, 0, 0.94)"],
    [0.052, 0, 0.038, "rgba(0, 0, 0, 0.90)"],
    [-0.052, 0, 0.038, "rgba(0, 0, 0, 0.90)"],
    [0, 0.078, 0.11, "rgba(0, 0, 0, 0.96)"],
    [0, 0.042, 0.18, "rgba(0, 0, 0, 0.86)"],
  ];

  function _drawWrappedOutlineText(ctx, text, x, y, maxW, lineH, font, color, align = "left", styleOpts = null) {
    if (!text) return y;
    const opts = typeof styleOpts === "string"
      ? { strokeColor: styleOpts }
      : (styleOpts || {});
    const shadowLayers = Array.isArray(opts.shadowLayers) && opts.shadowLayers.length ? opts.shadowLayers : null;
    const strokeColor = opts.strokeColor !== undefined ? opts.strokeColor : "rgba(0, 0, 0, 0.85)";
    const strokeRatio = opts.strokeRatio !== undefined ? opts.strokeRatio : 0.055;
    const shadowColor = opts.shadowColor !== undefined ? opts.shadowColor : "rgba(0, 0, 0, 0.50)";
    const shadowBlurRatio = opts.shadowBlurRatio !== undefined ? opts.shadowBlurRatio : 0.085;
    const shadowOffsetYRatio = opts.shadowOffsetYRatio !== undefined ? opts.shadowOffsetYRatio : 0.04;

    ctx.save();
    ctx.font = font;
    ctx.textAlign = align;
    ctx.textBaseline = "top";
    const fontSizePx = parseFloat(font.match(/(\d+(?:\.\d+)?)px/)?.[1] || "24");
    if (opts.letterSpacingEm && "letterSpacing" in ctx) {
      ctx.letterSpacing = `${(opts.letterSpacingEm * fontSizePx).toFixed(2)}px`;
    }
    const paras = String(text).split(/\r?\n/);
    const lines = [];
    for (const para of paras) {
      if (!para) { lines.push(""); continue; }
      const words = para.split(/(?<= )/);
      let cur = "";
      for (const w of words) {
        const test = cur + w;
        if (cur && ctx.measureText(test.trimEnd()).width > maxW) {
          lines.push(cur.trimEnd());
          cur = w.trimStart();
        } else {
          cur = test;
        }
      }
      if (cur) lines.push(cur.trimEnd());
    }
    if (shadowLayers) {
      // Pass 1: replicate exact CSS multi-layer text-shadow stack back-to-front across all lines
      ctx.fillStyle = "#000000";
      for (let s = shadowLayers.length - 1; s >= 0; s--) {
        const [dxEm, dyEm, blurEm, shCol] = shadowLayers[s];
        ctx.shadowColor = shCol;
        ctx.shadowOffsetX = dxEm * fontSizePx;
        ctx.shadowOffsetY = dyEm * fontSizePx;
        ctx.shadowBlur = blurEm * fontSizePx;
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i]) continue;
          ctx.fillText(lines[i], x, y + i * lineH);
        }
      }
      // Pass 2: crisp text fill on top so neighboring line shadows never darken glyph strokes
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = color;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]) continue;
        ctx.fillText(lines[i], x, y + i * lineH);
      }
      ctx.restore();
      return y + lines.length * lineH;
    }

    const hasStroke = strokeRatio > 0 && Boolean(strokeColor);
    const hasShadow = Boolean(shadowColor) && shadowBlurRatio > 0;
    const sw = hasStroke ? Math.max(1.4, fontSizePx * strokeRatio) : 0;
    const shBlur = hasShadow ? Math.max(2, fontSizePx * shadowBlurRatio) : 0;
    const shOffY = hasShadow ? Math.max(1, fontSizePx * shadowOffsetYRatio) : 0;

    for (let i = 0; i < lines.length; i++) {
      const ly = y + i * lineH;
      if (!lines[i]) continue;
      if (hasStroke) {
        // Cast a single clean soft shadow from the glyph body BEFORE drawing the crisp outline (never shadow the stroke)
        if (hasShadow) {
          ctx.shadowColor = shadowColor;
          ctx.shadowBlur = shBlur;
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = shOffY;
          ctx.fillStyle = strokeColor;
          ctx.fillText(lines[i], x, ly);
        }
        ctx.shadowColor = "transparent";
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        ctx.lineJoin = "round";
        ctx.miterLimit = 2;
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = sw;
        ctx.strokeText(lines[i], x, ly);
        ctx.fillStyle = color;
        ctx.fillText(lines[i], x, ly);
      } else {
        ctx.shadowColor = hasShadow ? shadowColor : "transparent";
        ctx.shadowBlur = hasShadow ? shBlur : 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = hasShadow ? shOffY : 0;
        ctx.fillStyle = color;
        ctx.fillText(lines[i], x, ly);
      }
    }
    ctx.restore();
    return y + lines.length * lineH;
  }

  async function captureStageNative1080({ stage, stageEl, bgImgEl, bgMode = "zartum", filename = "ggx_capture.png", includeCockpits = false, includeAdv = false }) {
    const W = 1920;
    const H = 1080;
    const out = document.createElement("canvas");
    out.width = W;
    out.height = H;
    const ctx = out.getContext("2d");

    const isBlackout = Boolean(stageEl?.classList.contains("is-blackout"));
    const boEl = stageEl ? stageEl.querySelector("#vn-bg-blackout") : null;
    const blackoutOpacity = boEl ? Math.max(0, Math.min(1, parseFloat(getComputedStyle(boEl).opacity || "0"))) : (isBlackout ? 1 : 0);
    const imgVisible =
      bgImgEl &&
      bgImgEl.naturalWidth > 0 &&
      bgImgEl.complete &&
      (bgImgEl.classList.contains("visible") || parseFloat(getComputedStyle(bgImgEl).opacity || "0") > 0.02);

    if (imgVisible) {
      let sx = 1, sy = 1, tx = 0, ty = 0;
      const tf = getComputedStyle(bgImgEl).transform;
      if (tf && tf !== "none" && typeof DOMMatrix !== "undefined" && stageEl) {
        try {
          const m = new DOMMatrix(tf);
          const rect = stageEl.getBoundingClientRect();
          sx = m.a || 1;
          sy = m.d || 1;
          if (rect.width > 0 && rect.height > 0) {
            tx = (m.e / rect.width) * W;
            ty = (m.f / rect.height) * H;
          }
        } catch (_) {}
      }
      ctx.save();
      ctx.translate(W * 0.5 + tx, H * 0.5 + ty);
      ctx.scale(sx, sy);
      ctx.translate(-W * 0.5, -H * 0.5);
      const safeBgImg = bgImgEl.crossOrigin === "anonymous" ? bgImgEl : (await _loadCaptureImage(bgImgEl.currentSrc || bgImgEl.src)) || bgImgEl;
      _drawCoverImage(ctx, safeBgImg, 0, 0, W, H);
      ctx.restore();
      if (blackoutOpacity > 0.004) {
        ctx.save();
        ctx.globalAlpha = blackoutOpacity;
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
      }
    } else if (isBlackout || blackoutOpacity > 0.5) {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, W, H);
    } else if (bgMode === "zartum" || bgMode === "zartum-card") {
      const isDark = document.documentElement.dataset.theme === "dark";
      ctx.fillStyle = isDark ? "#0e192c" : "#ecf8ff";
      ctx.fillRect(0, 0, W, H);
      const pat = await _loadCaptureImage(window.GGXCloud.engineUrl("/engine/UI/pattern.png"));
      if (pat) {
        const pCvs = document.createElement("canvas");
        pCvs.width = 260;
        pCvs.height = 260;
        pCvs.getContext("2d").drawImage(pat, 0, 0, 260, 260);
        const p = ctx.createPattern(pCvs, "repeat");
        if (p) {
          ctx.fillStyle = p;
          ctx.fillRect(0, 0, W, H);
        }
      }
      const rg = ctx.createRadialGradient(W * 0.5, H * 0.44, 0, W * 0.5, H * 0.44, W * 0.65);
      if (isDark) {
        rg.addColorStop(0, "rgba(16, 31, 58, 0.66)");
        rg.addColorStop(0.58, "rgba(11, 22, 42, 0.76)");
        rg.addColorStop(1, "rgba(8, 16, 30, 0.84)");
        ctx.fillStyle = rg;
        ctx.fillRect(0, 0, W, H);
      } else {
        rg.addColorStop(0, "rgba(255, 255, 255, 0.86)");
        rg.addColorStop(0.52, "rgba(214, 240, 255, 0.72)");
        rg.addColorStop(1, "rgba(190, 228, 252, 0.88)");
        ctx.fillStyle = rg;
        ctx.fillRect(0, 0, W, H);
      }
    } else if (bgMode === "grid") {
      const isDark = document.documentElement.dataset.theme === "dark";
      const tile = 28;
      const gCvs = document.createElement("canvas");
      gCvs.width = tile;
      gCvs.height = tile;
      const gCtx = gCvs.getContext("2d");
      gCtx.fillStyle = isDark ? "#101a2c" : "#dce4ef";
      gCtx.fillRect(0, 0, tile, tile);
      gCtx.fillStyle = isDark ? "#1b2c48" : "#c7d2e2";
      gCtx.fillRect(0, 0, tile / 2, tile / 2);
      gCtx.fillRect(tile / 2, tile / 2, tile / 2, tile / 2);
      const pat = ctx.createPattern(gCvs, "repeat");
      if (pat) {
        ctx.fillStyle = pat;
        ctx.fillRect(0, 0, W, H);
      }
    } else if (bgMode === "light") {
      ctx.fillStyle = "#f5f7fb";
      ctx.fillRect(0, 0, W, H);
    } else if (bgMode === "green") {
      ctx.fillStyle = "#00b140";
      ctx.fillRect(0, 0, W, H);
    } else if (bgMode === "navy") {
      const rg = ctx.createRadialGradient(W * 0.5, H * 0.5, 0, W * 0.5, H * 0.5, W * 0.65);
      rg.addColorStop(0, "#182b4c");
      rg.addColorStop(1, "#0b1424");
      ctx.fillStyle = rg;
      ctx.fillRect(0, 0, W, H);
    } else if (bgMode === "dark") {
      ctx.fillStyle = "#0b0f17";
      ctx.fillRect(0, 0, W, H);
    }

    const collectCockpitRects = () => {
      if (!includeCockpits || !stageEl) return [];
      const fgBoxes = Array.from(stageEl.querySelectorAll(".vn-cockpit-fg-layer .vn-cockpit-box"));
      return fgBoxes
        .map((box) => {
          if (box.style.visibility === "hidden" || parseFloat(box.style.opacity || "1") <= 0.01) return null;
          const lp = parseFloat(box.style.left);
          const tp = parseFloat(box.style.top);
          const wp = parseFloat(box.style.width);
          const hp = parseFloat(box.style.height);
          if (!isFinite(lp) || !isFinite(tp) || !isFinite(wp) || !isFinite(hp) || wp <= 0.1 || hp <= 0.1) return null;
          const bw = (wp / 100) * W;
          const bh = (hp / 100) * H;
          const bx = (lp / 100) * W - bw * 0.5;
          const by = (tp / 100) * H - bh * 0.5;
          const alpha = Math.max(0, Math.min(1, parseFloat(box.style.opacity || "1")));
          const hiEl = box.querySelector(".vn-cockpit-highlight");
          const hiAlpha = hiEl ? Math.max(0, Math.min(1, parseFloat(hiEl.style.opacity || "0") || 0)) : 0;
          return { x: bx, y: by, w: bw, h: bh, alpha, hiAlpha };
        })
        .filter(Boolean);
    };

    const cockpitRects = collectCockpitRects();
    let wipeBgImg = null;
    let wipeTopImg = null;
    let wipeHiImg = null;
    if (cockpitRects.length) {
      [wipeBgImg, wipeTopImg, wipeHiImg] = await Promise.all([
        _loadCaptureImage(window.GGXCloud.engineUrl("/engine/UI/frm_adv_wipe_bg.png")),
        _loadCaptureImage(window.GGXCloud.engineUrl("/engine/UI/frm_adv_wipe_top.png")),
        _loadCaptureImage(window.GGXCloud.engineUrl("/engine/UI/frm_adv_r6_0.png")),
      ]);
      if (wipeBgImg) {
        for (const r of cockpitRects) {
          const ins = Math.max(2, Math.min(r.w, r.h) * 0.010);
          const bx = r.x + ins;
          const by = r.y + ins;
          const bw = Math.max(4, r.w - ins * 2);
          const bh = Math.max(4, r.h - ins * 2);
          ctx.save();
          ctx.globalAlpha = r.alpha;
          // Match live .vn-cockpit-box drop shadow before clipping the monitor backdrop
          ctx.shadowColor = "rgba(6, 16, 36, 0.45)";
          ctx.shadowBlur = 16;
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = 4;
          _roundRectPath(ctx, bx, by, bw, bh, Math.min(bw, bh) * 0.052);
          ctx.fillStyle = "#081224";
          ctx.fill();
          ctx.shadowColor = "transparent";
          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;
          ctx.clip();
          _drawCoverImage(ctx, wipeBgImg, bx, by, bw, bh);
          ctx.restore();
        }
      }
    }

    if (stage) {
      const glCvs = stage.renderNativeCanvas1080();
      if (glCvs) ctx.drawImage(glCvs, 0, 0, W, H);
    }

    if (cockpitRects.length) {
      for (const r of cockpitRects) {
        ctx.save();
        ctx.globalAlpha = r.alpha;
        if (wipeTopImg) {
          _drawNinePatchFrame(ctx, wipeTopImg, r.x, r.y, r.w, r.h, 46, Math.round(Math.min(r.w, r.h) * (46 / 520)));
        }
        if (r.hiAlpha > 0.01) {
          if (wipeHiImg) {
            ctx.globalAlpha = r.alpha * r.hiAlpha;
            _drawNinePatchFrame(ctx, wipeHiImg, r.x, r.y, r.w, r.h, 18, Math.round(Math.min(r.w, r.h) * (18 / 520)));
          } else {
            ctx.globalAlpha = r.alpha * r.hiAlpha;
            ctx.strokeStyle = "#f7367d";
            ctx.lineWidth = 6;
            _roundRectPath(ctx, r.x - 1, r.y - 1, r.w + 2, r.h + 2, Math.min(r.w, r.h) * 0.0386);
            ctx.stroke();
          }
        }
        ctx.restore();
      }
    }

    if (includeAdv && stageEl) {
      const sRect = stageEl.getBoundingClientRect();
      const mapScale = sRect.width > 0 ? W / sRect.width : 1;
      const toX = (px) => (px - sRect.left) * mapScale;
      const toY = (px) => (px - sRect.top) * mapScale;

      const fxEl = stageEl.querySelector("#vn-fx-layer");
      if (fxEl && (fxEl.classList.contains("veil-black") || fxEl.classList.contains("veil-white"))) {
        const bfStyle = getComputedStyle(fxEl, "::before");
        const vOp = parseFloat(bfStyle?.opacity || "0");
        if (vOp > 0.01) {
          ctx.save();
          ctx.fillStyle = fxEl.classList.contains("veil-white") ? `rgba(255,255,255,${vOp})` : `rgba(0,0,0,${vOp})`;
          ctx.fillRect(0, 0, W, H);
          ctx.restore();
        }
      }

      const uiVisible = !stageEl.classList.contains("adv-ui-hidden");
      if (uiVisible) {
        const itemLayer = stageEl.querySelector("#vn-item-layer");
        const itemImg = stageEl.querySelector("#vn-item-img");
        if (itemLayer && !itemLayer.classList.contains("hidden") && itemImg && itemImg.complete && itemImg.naturalWidth > 0) {
          const ir = itemImg.getBoundingClientRect();
          if (ir.width > 0 && ir.height > 0) {
            const safeItemImg = itemImg.crossOrigin === "anonymous" ? itemImg : (await _loadCaptureImage(itemImg.currentSrc || itemImg.src)) || itemImg;
            ctx.save();
            ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
            ctx.shadowBlur = 22;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 8;
            ctx.drawImage(safeItemImg, toX(ir.left), toY(ir.top), ir.width * mapScale, ir.height * mapScale);
            ctx.restore();
          }
        }

        if (window.GGXVfxEngine) {
          window.GGXVfxEngine.compositeOntoCapture(ctx, W, H);
        }

        const hcWrap = stageEl.querySelector("#vn-hidden-char-wrap");
        const hcBoxEl = stageEl.querySelector("#vn-adv-box");
        const hcVisible = hcWrap && !hcWrap.classList.contains("is-off") && !(hcBoxEl && hcBoxEl.classList.contains("adv-box-off"));
        if (hcVisible && sRect.width > 0) {
          const hcOpacity = Math.max(0, Math.min(1, parseFloat(getComputedStyle(hcWrap).opacity || "1")));
          const hr = hcWrap.getBoundingClientRect();
          const hcCvs = hcWrap.querySelector("#vn-hidden-char-canvas");
          const hcImg = hcWrap.querySelector("#vn-hidden-char-img");
          ctx.save();
          ctx.globalAlpha = hcOpacity;
          if (hcCvs && !hcCvs.classList.contains("hidden") && typeof hiddenCharStage !== "undefined" && hiddenCharStage.skeleton) {
            const shotW = Math.max(1, Math.round(hr.width * mapScale));
            const shotH = Math.max(1, Math.round(hr.height * mapScale));
            const shotCvs = hiddenCharStage.renderNativeCanvas1080(shotW, shotH);
            if (shotCvs) {
              ctx.drawImage(shotCvs, toX(hr.left), toY(hr.top), hr.width * mapScale, hr.height * mapScale);
            }
          } else if (hcImg && !hcImg.classList.contains("hidden") && hcImg.complete && hcImg.naturalWidth > 0) {
            const safeHcImg = hcImg.crossOrigin === "anonymous" ? hcImg : (await _loadCaptureImage(hcImg.currentSrc || hcImg.src)) || hcImg;
            const boxW = hr.width * mapScale;
            const boxH = hr.height * mapScale;
            const imgRatio = safeHcImg.naturalWidth / Math.max(1, safeHcImg.naturalHeight);
            let drawW = boxH * imgRatio;
            let drawH = boxH;
            if (drawW > boxW) {
              drawW = boxW;
              drawH = boxW / Math.max(0.01, imgRatio);
            }
            ctx.drawImage(safeHcImg, toX(hr.left), toY(hr.top) + (boxH - drawH), drawW, drawH);
          }
          ctx.restore();
          if (hcOpacity > 0.5 && window.GGXVfxEngine) {
            window.GGXVfxEngine.compositeShotEmotionOntoCapture(ctx, toX(hr.left), toY(hr.top), hr.width * mapScale, hr.height * mapScale);
          }
        }

        const dlgBox = stageEl.querySelector("#vn-dialogue-box");
        const dlgVisible = dlgBox && !dlgBox.classList.contains("hidden") && !(hcBoxEl && hcBoxEl.classList.contains("adv-box-off"));
        if (dlgVisible) {
          // Always render ADV dialogue at exact native 1920x1080 proportions (never multiply small-viewport CSS clamp() floors)
          const spkEl = dlgBox.querySelector("#vn-speaker");
          const teamEl = dlgBox.querySelector("#vn-team-tag");
          const txtEl = dlgBox.querySelector("#vn-text");
          const nameRow = dlgBox.querySelector("#adv-name-row");
          const fam = "GGXDisplay, GGXBody, sans-serif";
          const padX = W * 0.1646;
          const boxW = W - padX * 2;
          const padBot = H * 0.03 + W * 0.013;
          const innerGap = W * 0.01425;
          const isMed = Boolean(txtEl?.classList.contains("adv-text-size-medium"));
          const isLrg = Boolean(txtEl?.classList.contains("adv-text-size-large"));
          const baseBodyFontPx = isLrg ? W * 0.0285 : (isMed ? W * 0.0235 : W * 0.0186);
          const bodyLhRatio = isLrg ? 1.18 : (isMed ? 1.28 : 1.38);
          const bodyBoxH = 3 * (W * 0.0186 * 1.38);
          const fitScale = Math.max(0.5, Math.min(1, Number(txtEl?.dataset?.fitScale || 1) || 1));
          const bodyFontPx = baseBodyFontPx * fitScale;
          const bodyLh = bodyFontPx * bodyLhRatio;
          const textTopY = H - padBot - bodyBoxH;
          const spkFontPx = Math.min(52, W * 0.0265);
          const spkLh = spkFontPx * 1.15;
          const spkTopY = textTopY - innerGap - spkLh;

          const spkText = spkEl ? spkEl.textContent.trim() : "";
          const nameVisible = Boolean(nameRow && !nameRow.classList.contains("nameless"));
          if (spkText && nameVisible) {
            const spkFontStr = `400 ${spkFontPx.toFixed(1)}px ${fam}`;
            _drawWrappedOutlineText(ctx, spkText, padX, spkTopY, boxW, spkLh, spkFontStr, "#ffffff", "left", {
              shadowLayers: ADV_SPEAKER_SHADOW_LAYERS,
              letterSpacingEm: 0.01,
            });
            if (teamEl && !teamEl.classList.contains("hidden") && teamEl.textContent.trim()) {
              ctx.save();
              ctx.font = spkFontStr;
              if ("letterSpacing" in ctx) ctx.letterSpacing = `${(0.01 * spkFontPx).toFixed(2)}px`;
              const spkW = ctx.measureText(spkText).width;
              ctx.restore();
              const teamFontPx = Math.min(36, W * 0.0182);
              const teamGap = W * 0.01;
              const teamX = padX + spkW + teamGap;
              const teamTopY = spkTopY + (spkFontPx - teamFontPx) * 0.90;
              const teamCol = teamEl.style.color || "#ffffff";
              _drawWrappedOutlineText(ctx, teamEl.textContent.trim(), teamX, teamTopY, Math.max(120, boxW - spkW - teamGap), teamFontPx * 1.15, `400 ${teamFontPx.toFixed(1)}px ${fam}`, teamCol, "left", {
                shadowLayers: ADV_SPEAKER_SHADOW_LAYERS,
              });
            }
          }
          if (txtEl && txtEl.textContent) {
            _drawWrappedOutlineText(ctx, txtEl.textContent, padX, textTopY, boxW, bodyLh, `400 ${bodyFontPx.toFixed(1)}px ${fam}`, "#ffffff", "left", {
              shadowLayers: ADV_BODY_SHADOW_LAYERS,
              letterSpacingEm: isLrg ? 0.015 : 0.005,
            });
          }
        }

        const choiceOv = stageEl.querySelector("#vn-choice-overlay");
        if (choiceOv && !choiceOv.classList.contains("hidden")) {
          // Exact native 1920x1080 choice overlay proportions
          const btns = Array.from(choiceOv.querySelectorAll(".vn-choice-btn"));
          const bw = W * 0.49;
          const bx = W - W * 0.014 - bw;
          const gap = W * 0.0105;
          const btnH = 74;
          const fPx = 28;
          const padL = 42;
          const fam = "GGXDisplay, GGXBody, sans-serif";
          const totalH = btns.length * btnH + Math.max(0, btns.length - 1) * gap;
          let curY = H * 0.48 - totalH * 0.5;
          for (const b of btns) {
            ctx.save();
            ctx.shadowColor = "rgba(180, 22, 82, 0.28)";
            ctx.shadowBlur = 14;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 3;
            _roundRectPath(ctx, bx, curY, bw, btnH, btnH * 0.5);
            const grad = ctx.createLinearGradient(0, curY, 0, curY + btnH);
            grad.addColorStop(0, "rgba(255, 114, 162, 0.95)");
            grad.addColorStop(1, "rgba(252, 82, 143, 0.95)");
            ctx.fillStyle = grad;
            ctx.fill();
            ctx.shadowColor = "transparent";
            ctx.shadowBlur = 0;
            ctx.shadowOffsetY = 0;
            ctx.lineWidth = 3;
            ctx.strokeStyle = "#ffffff";
            ctx.stroke();
            ctx.restore();
            _drawWrappedOutlineText(ctx, b.textContent.trim(), bx + padL, curY + (btnH - fPx * 1.15) * 0.5, bw - padL * 2, fPx * 1.25, `400 ${fPx.toFixed(1)}px ${fam}`, "#ffffff", "left", { strokeRatio: 0, shadowColor: "rgba(120, 10, 52, 0.45)", shadowBlurRatio: 0.10, shadowOffsetYRatio: 0.05 });
            curY += btnH + gap;
          }
        }

        const titleBan = stageEl.querySelector("#vn-title-banner");
        if (titleBan && !titleBan.classList.contains("hidden")) {
          // Two-stage flex ribbon (36%..76% width) with tightened wing clearance + flex text only on overflow
          const ribImg = await _loadCaptureImage(window.GGXCloud.engineUrl("/engine/UI/adv_title.png"));
          const fam = "GGXDisplay, GGXBody, sans-serif";
          const subE = titleBan.querySelector("#vn-title-sub");
          const mainE = titleBan.querySelector("#vn-title-main");
          const hasSub = Boolean(subE && !subE.classList.contains("hidden") && subE.textContent.trim());
          const subTxt = hasSub ? subE.textContent.trim() : "";
          const mainTxt = mainE ? mainE.textContent.trim() : "";
          const rh = 172;
          const wingW = 172;
          const padX = Math.round(W * 0.118);
          const safeGap = Math.round(W * 0.012);
          ctx.font = `400 35px ${fam}`;
          const subNatW = hasSub ? ctx.measureText(subTxt).width : 0;
          ctx.font = `400 53px ${fam}`;
          const mainNatW = mainTxt ? ctx.measureText(mainTxt).width : 0;
          const minRw = Math.round(W * 0.36);
          const maxRw = Math.round(W * 0.76);
          const rw = Math.max(minRw, Math.min(maxRw, Math.ceil(Math.max(subNatW, mainNatW) + padX * 2 + safeGap)));
          const maxTxtW = Math.max(160, rw - padX * 2 - safeGap);
          const rx = (W - rw) * 0.5;
          const ry = (H - rh) * 0.5;
          if (ribImg && ribImg.naturalWidth > 0) {
            ctx.save();
            ctx.shadowColor = "rgba(235, 34, 108, 0.24)";
            ctx.shadowBlur = 18;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 5;
            _drawNinePatchFrame(ctx, ribImg, rx, ry, rw, rh, 189, wingW);
            ctx.restore();
          }
          const _fitCaptureSingle = (text, startPx, minPx) => {
            ctx.font = `400 ${startPx}px ${fam}`;
            const w0 = ctx.measureText(String(text || "")).width;
            if (w0 <= maxTxtW || w0 <= 0) return { px: startPx, lines: 1 };
            let px = Math.max(minPx, Math.floor(startPx * (maxTxtW / w0) * 0.99));
            while (px > minPx) {
              ctx.font = `400 ${px}px ${fam}`;
              if (ctx.measureText(String(text || "")).width <= maxTxtW) break;
              px = Math.max(minPx, px - 1);
            }
            return { px, lines: 1 };
          };
          const _fitCaptureMulti = (text, startPx, minPx, maxLines) => {
            const single = _fitCaptureSingle(text, startPx, minPx);
            if (single.px >= startPx * 0.72 || maxLines <= 1) return single;
            let px = startPx;
            while (px > minPx) {
              ctx.font = `400 ${px}px ${fam}`;
              const words = String(text || "").split(/\s+/).filter(Boolean);
              let lines = 1;
              let cur = "";
              for (const w of words) {
                const cand = cur ? `${cur} ${w}` : w;
                if (ctx.measureText(cand).width <= maxTxtW || !cur) {
                  cur = cand;
                } else {
                  lines++;
                  cur = w;
                }
              }
              if (lines <= maxLines) return { px, lines };
              px = Math.max(minPx, Math.floor(px * 0.94));
            }
            return { px: minPx, lines: maxLines };
          };
          const subFit = hasSub ? _fitCaptureSingle(subTxt, 35, 14) : { px: 35, lines: 0 };
          const mainFit = hasSub ? _fitCaptureSingle(mainTxt, 53, 18) : _fitCaptureMulti(mainTxt, 53, 18, 2);
          const subPx = subFit.px;
          const mainPx = mainFit.px;
          if (hasSub && mainTxt) {
            const subLh = subPx * 1.22;
            const mainLh = mainPx * 1.15;
            const gapH = 5;
            const totalH = subLh + gapH + mainLh;
            const topY = ry + Math.max(10, (rh - totalH) * 0.5 - 3);
            _drawWrappedOutlineText(ctx, subTxt, rx + rw * 0.5, topY, maxTxtW, subLh, `400 ${subPx}px ${fam}`, "#ffffff", "center", { strokeRatio: 0, shadowColor: "rgba(155, 14, 72, 0.30)", shadowBlurRatio: 0.10, shadowOffsetYRatio: 0.04 });
            _drawWrappedOutlineText(ctx, mainTxt, rx + rw * 0.5, topY + subLh + gapH, maxTxtW, mainLh, `400 ${mainPx}px ${fam}`, "#ffffff", "center", { strokeRatio: 0, shadowColor: "rgba(155, 14, 72, 0.34)", shadowBlurRatio: 0.10, shadowOffsetYRatio: 0.05 });
          } else if (mainTxt) {
            const mainLh = mainPx * 1.15;
            const totalH = mainLh * mainFit.lines;
            _drawWrappedOutlineText(ctx, mainTxt, rx + rw * 0.5, ry + Math.max(10, (rh - totalH) * 0.5 - 3), maxTxtW, mainLh, `400 ${mainPx}px ${fam}`, "#ffffff", "center", { strokeRatio: 0, shadowColor: "rgba(155, 14, 72, 0.34)", shadowBlurRatio: 0.10, shadowOffsetYRatio: 0.05 });
          }
        }
      }
    }

    if (window.GGXCloud && typeof window.GGXCloud.requestProtectedDownload === "function") {
      const gate = await window.GGXCloud.requestProtectedDownload({
        key: `capture/${filename}`,
        kind: "capture",
        filename,
      });
      if (!gate || !gate.allowed) return;
    }

    const triggerDownload = (href, revokeAfter = false) => {
      const a = document.createElement("a");
      a.href = href;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        a.remove();
        if (revokeAfter) URL.revokeObjectURL(href);
      }, 1500);
    };
    try {
      if (typeof out.toBlob === "function") {
        out.toBlob((blob) => {
          try {
            if (blob) {
              triggerDownload(URL.createObjectURL(blob), true);
            } else {
              triggerDownload(out.toDataURL("image/png"), false);
            }
          } catch (err) {
            console.warn("[Capture] PNG export failed:", err);
          }
        }, "image/png");
      } else {
        triggerDownload(out.toDataURL("image/png"), false);
      }
    } catch (err) {
      console.warn("[Capture] Canvas export blocked:", err);
    }
  }

  // ==================== BROWSER HISTORY STATE (URL-PRESERVING) ====================
  let _historyReady = false;
  let _isRestoringHistory = false;
  let _historyPushQueued = false;
  let _lastHistoryKey = "";
  let _activeCharView = { kind: "hub", baseId: null, teamName: "" };

  function _captureHistorySnapshot() {
    const activeTab = $(".tab-pane.active")?.id?.replace(/^pane-/, "") || "home";
    return {
      __ggx: 1,
      tab: activeTab,
      charView: {
        kind: _activeCharView.kind || "hub",
        baseId: _activeCharView.baseId || state.activeHubBaseId || null,
        teamName: _activeCharView.teamName || "",
        hubMode: state.hubMode || "chars",
        hubTeam: state.hubTeam || "ALL",
      },
      ep: typeof epPageState !== "undefined"
        ? {
            mode: epPageState.mode || "main",
            mainArc: epPageState.mainArc || "1",
            chapterId: epPageState.chapterId ?? null,
            partId: epPageState.partId ?? null,
          }
        : null,
      gallery: {
        group: state.galleryGroup || "ALL",
        subGroup: state.gallerySubGroup || "ALL",
      },
      smartDevice: typeof smartDevice !== "undefined"
        ? {
            app: smartDevice.app || "talk",
            talkView: smartDevice.talkView || "directory",
            tweetyView: smartDevice.tweetyView || "feed",
          }
        : null,
    };
  }

  function _historyKeyFor(snap) {
    if (!snap) return "";
    const parts = [snap.tab || "home"];
    if (snap.tab === "characters" && snap.charView) {
      parts.push(
        snap.charView.kind || "",
        snap.charView.baseId || "",
        snap.charView.teamName || "",
        snap.charView.hubMode || "",
        snap.charView.hubTeam || ""
      );
    } else if (snap.tab === "episodes" && snap.ep) {
      parts.push(
        snap.ep.mode || "",
        snap.ep.mainArc || "",
        String(snap.ep.chapterId ?? ""),
        String(snap.ep.partId ?? "")
      );
    } else if (snap.tab === "gallery" && snap.gallery) {
      parts.push(snap.gallery.group || "", snap.gallery.subGroup || "");
    } else if (snap.tab === "smart-device" && snap.smartDevice) {
      parts.push(snap.smartDevice.app || "", snap.smartDevice.talkView || "", snap.smartDevice.tweetyView || "");
    }
    return parts.join("|");
  }

  function _scheduleHistoryPush() {
    if (!_historyReady || _isRestoringHistory || _historyPushQueued) return;
    _historyPushQueued = true;
    queueMicrotask(() => {
      _historyPushQueued = false;
      if (!_historyReady || _isRestoringHistory) return;
      const snap = _captureHistorySnapshot();
      const key = _historyKeyFor(snap);
      if (key === _lastHistoryKey) return;
      _lastHistoryKey = key;
      try {
        history.pushState(snap, "", window.location.href);
      } catch (_) {}
    });
  }

  function _restoreHistorySnapshot(snap) {
    if (!snap || !state.index) return;
    _isRestoringHistory = true;
    try {
      const lbEl = $("#lightbox-modal");
      if (lbEl && !lbEl.classList.contains("hidden")) {
        _closeLightbox();
      }
      if (snap.ep && typeof epPageState !== "undefined") {
        epPageState.mode = snap.ep.mode || "main";
        epPageState.mainArc = snap.ep.mainArc || "1";
        epPageState.chapterId = snap.ep.chapterId ?? null;
        epPageState.partId = snap.ep.partId ?? null;
        $$("#ep-page-mode-chips .chip").forEach((c) =>
          c.classList.toggle("active", (c.dataset.epmode || "main") === epPageState.mode)
        );
      }
      if (snap.gallery && snap.tab === "gallery") {
        state.galleryGroup = snap.gallery.group || "all1080";
        state.gallerySubGroup = snap.gallery.subGroup || "ALL";
        $$("#gallery-filters .chip").forEach((c) =>
          c.classList.toggle("active", (c.dataset.group || "all1080") === state.galleryGroup)
        );
      }
      switchTab(snap.tab || "home");
      if (snap.tab === "characters" && snap.charView) {
        const cv = snap.charView;
        state.hubMode = cv.hubMode || "chars";
        state.hubTeam = cv.hubTeam || "ALL";
        const hfSel = $("#hub-filters");
        if (hfSel) hfSel.value = state.hubMode;
        const htSel = $("#hub-team-select");
        if (htSel) htSel.value = state.hubTeam;
        if (cv.kind === "squad" && cv.teamName) {
          const members = (state.index.characterHubs || []).filter((h) => h.teamName === cv.teamName);
          if (members.length) renderSquadDetailView(cv.teamName, members);
          else renderHubSidebar();
        } else if (cv.kind === "hub" && cv.baseId) {
          openCharacterHub(cv.baseId, false);
        } else {
          renderHubSidebar();
        }
      } else if (snap.tab === "smart-device" && snap.smartDevice && typeof smartDevice !== "undefined") {
        smartDevice.app = snap.smartDevice.app === "tweety" ? "tweety" : "talk";
        smartDevice.talkView = snap.smartDevice.talkView || "directory";
        smartDevice.tweetyView = snap.smartDevice.tweetyView || "feed";
        if (typeof _syncSmartDevicePanels === "function") _syncSmartDevicePanels();
        if (typeof renderSmartDeviceList === "function") renderSmartDeviceList();
      }
      _lastHistoryKey = _historyKeyFor(_captureHistorySnapshot());
    } finally {
      _isRestoringHistory = false;
    }
  }

  function _initHistoryState() {
    if (_historyReady) return;
    const existing = history.state;
    if (existing && existing.__ggx === 1 && existing.tab) {
      _restoreHistorySnapshot(existing);
    } else {
      const snap = _captureHistorySnapshot();
      _lastHistoryKey = _historyKeyFor(snap);
      try {
        history.replaceState(snap, "", window.location.href);
      } catch (_) {}
    }
    _historyReady = true;
  }

  window.addEventListener("popstate", (ev) => {
    if (!state.index) return;
    const snap = ev.state && ev.state.__ggx === 1 ? ev.state : { __ggx: 1, tab: "home", lightbox: false };
    _restoreHistorySnapshot(snap);
  });

  const _lazyTabsReady = {
    characters: false,
    episodes: false,
    gallery: false,
    audio: false,
    spine: false,
    scene: false,
    lobby: false,
    smartDevice: false,
  };
  const _selectorsReady = {
    characters: false,
    spine: false,
    scene: false,
    lobby: false,
  };

  function _collectEpisodeImageKeys(mode) {
    const cat = state.index?.episodeCatalog;
    if (!cat) return [];
    const keys = [];
    const push = (k) => { if (k) keys.push(k); };
    if (mode === "main" || !mode) {
      for (const ch of cat.chapters || []) {
        push(ch?.thumbKey);
        for (const pt of ch?.parts || []) push(pt?.coverKey);
      }
    } else if (mode === "events") {
      for (const ev of cat.events || []) {
        push(ev?.thumbKey);
        push(ev?.bannerKey);
        push(ev?.coverKey);
      }
    } else {
      const src =
        mode === "char"
          ? cat.characterEpisodes || []
          : mode === "date"
            ? cat.dateEpisodes || (cat.memoryEpisodes || []).filter((e) => e.category === "date" || e.category === "memory")
            : mode === "memory"
              ? cat.memoryCardEpisodes || (cat.memoryEpisodes || []).filter((e) => e.category === "memory_card" || e.category === "special_memory")
              : cat.otherEpisodes || [];
      push(cat.chapters?.[0]?.thumbKey);
      for (const ep of src.slice(0, 120)) {
        push(ep?.emblemKey);
        push(ep?.portraitKey);
        push(ep?.thumbKey);
      }
    }
    return keys;
  }

  let _paneLeaveTimer = null;
  let _paneLeaveToken = 0;

  function switchTab(tab) {
    const prevTab = $(".tab-pane.active")?.id?.replace(/^pane-/, "") || "";
    const prevPaneEl = prevTab ? $(`#pane-${prevTab}`) : null;
    if (tab === "collectibles") {
      tab = "gallery";
      state.galleryGroup = "collectibles";
      state.gallerySubGroup = "ALL";
      state.galleryLimit = 120;
      $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.group === "collectibles"));
    }
    if (_paneLeaveTimer) {
      clearTimeout(_paneLeaveTimer);
      _paneLeaveTimer = null;
    }
    _paneLeaveToken += 1;
    $$(".tab-pane.is-leaving").forEach((el) => el.classList.remove("is-leaving"));

    $("#btn-scroll-top")?.classList.add("hidden");
    $$("#main-tabs .nav-pill").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $$("#mobile-nav-list .mobile-nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $$(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${tab}`));

    if (prevPaneEl && prevTab && prevTab !== tab && (tab === "scene" || prevTab === "scene")) {
      const leaveTok = _paneLeaveToken;
      prevPaneEl.classList.add("is-leaving");
      const clearLeave = () => {
        if (leaveTok !== _paneLeaveToken) return;
        prevPaneEl.classList.remove("is-leaving");
        if (_paneLeaveTimer) {
          clearTimeout(_paneLeaveTimer);
          _paneLeaveTimer = null;
        }
      };
      prevPaneEl.addEventListener("animationend", clearLeave, { once: true });
      _paneLeaveTimer = setTimeout(clearLeave, 240);
    }
    if (typeof _closeMobileOverlays === "function") _closeMobileOverlays();
    if (tab === "about" && typeof renderAboutPage === "function") renderAboutPage();
    if (tab === "characters" && !_lazyTabsReady.characters && state.index) {
      _lazyTabsReady.characters = true;
      _ensureCharactersSelectors();
      renderHubSidebar();
      if (!state.activeHubBaseId && state.index.characterHubs?.[0]) {
        openCharacterHub(state.index.characterHubs[0].baseId, false);
      }
    }
    if (tab === "spine" && !_lazyTabsReady.spine && state.index) {
      _lazyTabsReady.spine = true;
      _ensureSpineSelectors();
      renderSpineList();
      if (!state.activeSpineKey) {
        const defSpine =
          state.index.spines?.find((s) => s.key === "SCS/100201") ||
          state.index.spines?.find((s) => s.prefix === "SCS") ||
          state.index.spines?.find((s) => s.prefix !== "SBSX") ||
          state.index.spines?.[0];
        if (defSpine) selectSpine(defSpine.key);
      }
    }
    if (tab === "scene" && !_lazyTabsReady.scene && state.index) {
      _lazyTabsReady.scene = true;
      _ensureSceneSelectors();
      renderSceneList();
    }
    if (tab === "audio" && state.index) {
      const bgmKeys = (state.index.bgm || []).map((b) => b.key).filter(Boolean);
      const coverKeys = (state.index.bgm || []).map((b) => b.coverKey).filter(Boolean);
      if (window.GGXCloud) {
        window.GGXCloud.preloadAudio(bgmKeys);
        window.GGXCloud.preloadImages(coverKeys).finally(() => {
          _lazyTabsReady.audio = true;
          renderAudioArchive();
        });
      } else if (!_lazyTabsReady.audio) {
        _lazyTabsReady.audio = true;
        renderAudioArchive();
      }
    }
    if (tab !== "scene") {
      if (typeof _fsCursorCtrl !== "undefined") _fsCursorCtrl.sync();
      stopScenePlayback(true);
      vnStage.stopLoop();
      hiddenCharStage.stopLoop();
      vnStage.trimCache(window.innerWidth <= 768 ? 4 : 8);
    } else {
      // Force synchronous layout on .theater-outer and #vn-stage before first paint so cqw units resolve cleanly with zero text zoom/shrink flash
      void $("#pane-scene .theater-outer")?.offsetHeight;
      void $("#vn-stage")?.offsetWidth;
      vnStage.resize(true);
      vnStage.fitCamera();
      if (typeof _fitTitleBannerText === "function" && !$("#vn-title-banner")?.classList.contains("hidden")) {
        _fitTitleBannerText();
      }
      if (typeof _fitAdvDialogueText === "function" && state.typewriterFullText) {
        _fitAdvDialogueText(state.typewriterFullText);
      }
      // If returning to Scenes tab with Auto-Play already enabled, resume sequence automatically unless a new scene is immediately opened
      if (prevTab && prevTab !== "scene" && state.autoPlayEnabled && state.composerCues.length) {
        const resumeToken = state.scenePlayToken;
        queueMicrotask(() => {
          if (resumeToken !== state.scenePlayToken) return;
          if (!$("#pane-scene")?.classList.contains("active")) return;
          if (!state.autoPlayEnabled || state.sceneSequenceRunning || !state.composerCues.length) return;
          const idx = Math.max(0, Math.min(state.composerCues.length - 1, state.scenePlayIndex || 0));
          const cue = state.composerCues[idx];
          if (cue?.choices?.length) return;
          if (_findNextPlayableCueIndex(idx) >= 0 || idx === 0) {
            playCueAt(idx, true);
          }
        });
      }
    }
    if (tab !== "smart-device") {
      if (typeof suspendPhoneCallOnLeave === "function") suspendPhoneCallOnLeave();
    } else if (typeof _ensureSmartDeviceReady === "function") {
      _ensureSmartDeviceReady();
    } else if (typeof initSmartDeviceIfNeeded === "function") {
      initSmartDeviceIfNeeded();
    }
    if (tab === "episodes" && typeof renderEpisodesPage === "function") {
      if (window.GGXCloud && state.index) {
        window.GGXCloud.preloadImages(_collectEpisodeImageKeys(epPageState.mode)).finally(() => {
          _lazyTabsReady.episodes = true;
          if ($("#pane-episodes")?.classList.contains("active")) renderEpisodesPage();
        });
      } else {
        renderEpisodesPage();
      }
    }
    if (tab === "gallery" && typeof renderGallery === "function") {
      if (window.GGXCloud && state.index) {
        const tasks = [];
        if (state.galleryGroup === "collectibles") {
          const colKeys = (state.index.collectibles || []).slice(0, state.galleryLimit).map((c) => c.key).filter(Boolean);
          tasks.push(window.GGXCloud.preloadImages(colKeys));
        } else if (state.galleryGroup === "direct") {
          const dirKeys = (state.index.directCache || []).map((d) => d.rel).filter(Boolean);
          tasks.push(window.GGXCloud.preloadDirect(dirKeys));
        } else {
          const pool = typeof _galleryBasePool === "function"
            ? _galleryBasePool(state.galleryGroup, state.galleryShowAdult)
            : (state.index.illustrations || []);
          const galKeys = pool.slice(0, state.galleryLimit).map((i) => i.key).filter(Boolean);
          tasks.push(window.GGXCloud.preloadImages(galKeys));
        }
        Promise.all(tasks).finally(() => {
          _lazyTabsReady.gallery = true;
          if ($("#pane-gallery")?.classList.contains("active")) renderGallery();
        });
      } else {
        renderGallery();
      }
    }
    if (tab !== "lobby") {
      lobbyAudio.stop();
      _clearLobbyTimers();
      if (typeof _hideLobbySpeechBox === "function") _hideLobbySpeechBox(true);
    } else {
      gameVoicePlayer.stop();
      _ensureLobbySelectors();
      if (window.GGXCloud && state.index && !_lazyTabsReady.lobby) {
        const lKeys = (state.index.lobbyUnits || []).slice(0, 120).map((u) => u.thumbKey).filter(Boolean);
        for (const bg of (state.index.homeBackgrounds || []).slice(0, 24)) {
          if (bg?.key) lKeys.push(bg.key);
        }
        window.GGXCloud.preloadImages(lKeys).finally(() => {
          _lazyTabsReady.lobby = true;
          if (typeof renderLobbyList === "function") renderLobbyList();
          if (typeof initLobbyStageIfNeeded === "function") initLobbyStageIfNeeded();
        });
      } else {
        if (!_lazyTabsReady.lobby && typeof renderLobbyList === "function") {
          _lazyTabsReady.lobby = true;
          renderLobbyList();
        }
        if (typeof initLobbyStageIfNeeded === "function") initLobbyStageIfNeeded();
      }
    }
    if (tab !== "spine") {
      studioAudio.stop();
      if (typeof stopStudioMatchedSfx === "function") stopStudioMatchedSfx();
    }
    _syncActiveStageLoops(tab);
    requestAnimationFrame(() => {
      if (tab === "spine") {
        studioStage.resize(true);
        if (studioStage.cameraLocked) studioStage.fitCamera();
        if (studioStage.hasRenderableContent()) studioStage.startLoop();
      } else if (tab === "scene") {
        vnStage.resize(true);
        vnStage.fitCamera();
        if (vnStage.hasRenderableContent()) vnStage.startLoop();
        if (hiddenCharStage.skeleton) {
          hiddenCharStage.resize(true);
          hiddenCharStage.fitCamera("shot");
          if (!$("#vn-hidden-char-wrap")?.classList.contains("is-off")) hiddenCharStage.startLoop();
        }
      } else if (tab === "lobby") {
        lobbyStage.resize(true);
        lobbyStage.fitCamera();
        if (lobbyStage.hasRenderableContent()) lobbyStage.startLoop();
      }
    });
    if (typeof _homeSliderSyncPause === "function") _homeSliderSyncPause();
    _scheduleHistoryPush();
  }

  // ==================== BOOTSTRAP ====================
  let _rawIndex = null;
  let _rawActiveSceneDetail = null;
  const _rawTalkCache = new Map();

  async function fetchIndex() {
    const appLoader = $("#app-zartum-loader");
    appLoader?.classList.remove("hidden");
    try {
      const res = await fetch("/api/index");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      _rawIndex = await res.json();
      if (window.GGXLocale) {
        await window.GGXLocale.ensureLocalePack(window.GGXLocale.getLang());
        window.GGXLocale.applyUiTranslations(document);
        state.index = window.GGXLocale.localizeIndex(_rawIndex);
      } else {
        state.index = _rawIndex;
      }

      // Boot lightweight: only render the active Home tab immediately; defer heavy hidden-tab
      // selectors (~2k <option> nodes), Spine/Scene lists, Lobby selectors, and About page until visited.
      renderWikiHome();
      document.querySelectorAll(".mobile-has-dropdown").forEach((s) => s.__ggxSyncMobileChips?.());
      _syncAllThemedSelects();

      if (typeof _checkImportStartupState === "function") {
        _checkImportStartupState(Boolean(state.index?.needsImport));
      }
      _initHistoryState();
    } catch (err) {
      const kpi = $("#home-kpi-strip");
      const hero = $("#pane-home .wiki-portal-hero-main") || $("#home-squad-slider") || $("#pane-home .wiki-portal-hero");
      if (hero && !$("#boot-error-banner")) {
        const msg = document.createElement("div");
        msg.id = "boot-error-banner";
        msg.style.cssText = "margin-top:12px;padding:10px 14px;border-radius:10px;background:var(--pink-wash);border:1.5px solid var(--pink);color:var(--ink);font-size:13px;font-weight:600;";
        msg.textContent = `Failed to load archive index (/api/index): ${err?.message || err}`;
        hero.appendChild(msg);
      } else if (kpi) {
        kpi.textContent = `Load error: ${err?.message || err}`;
      }
      throw err;
    } finally {
      appLoader?.classList.add("hidden");
    }
  }

  function _ensureCharactersSelectors(force = false) {
    if (!state.index || (_selectorsReady.characters && !force)) return;
    _selectorsReady.characters = true;
    const teamMetaMap = new Map((state.index.namedCategories?.teams || []).map((t) => [t.name, t]));
    const teamFallbackIcon = new Map();
    state.index.characterHubs.forEach((h) => {
      if (!h.teamName || teamFallbackIcon.has(h.teamName)) return;
      const k = h.emblemKey || h.logoKey || "";
      if (k) teamFallbackIcon.set(h.teamName, k);
    });
    const teams = new Set(state.index.characterHubs.map((h) => h.teamName).filter(Boolean));
    const hubTeamSel = $("#hub-team-select");
    if (!hubTeamSel) return;
    const prevVal = hubTeamSel.value || state.hubTeam || "ALL";
    hubTeamSel.innerHTML = `<option value="ALL" data-i18n="chars.allSquads">${escapeHtml(_uiText("chars.allSquads", "All Squads"))}</option>`;
    const frag = document.createDocumentFragment();
    Array.from(teams).forEach((t) => {
      const o1 = document.createElement("option");
      o1.value = t;
      o1.textContent = t;
      const tm = teamMetaMap.get(t);
      const iconKey = tm?.emblemKey || tm?.logoKey || teamFallbackIcon.get(t) || "";
      if (iconKey) o1.dataset.icon = `${window.GGXCloud.imgUrl(iconKey)}`;
      frag.appendChild(o1);
    });
    hubTeamSel.appendChild(frag);
    if (prevVal) hubTeamSel.value = prevVal;
    if (hubTeamSel.__ggxEntry) _syncThemedSelectEntry(hubTeamSel.__ggxEntry);
  }

  function _ensureSpineSelectors(force = false) {
    if (!state.index || (_selectorsReady.spine && !force)) return;
    _selectorsReady.spine = true;
    const spTeamSel = $("#spine-team-select");
    if (spTeamSel) {
      const prevTeam = spTeamSel.value || state.spineTeam || "ALL";
      spTeamSel.innerHTML = `<option value="ALL" data-i18n="spine.allCategories">${escapeHtml(_uiText("spine.allCategories", "All Categories"))}</option>`;
      const frag = document.createDocumentFragment();
      const spTeams = Array.from(new Set(state.index.spines.map((s) => s.teamName).filter(Boolean)));
      spTeams.forEach((t) => {
        const o = document.createElement("option");
        o.value = t;
        o.textContent = t;
        frag.appendChild(o);
      });
      spTeamSel.appendChild(frag);
      if (prevTeam) spTeamSel.value = prevTeam;
    }

    const bgs = state.index.illustrations.filter((i) => i.prefix === "TAB");
    const studioSel = $("#studio-bg-select");
    if (!studioSel) return;
    const curatedLabelMap = new Map([
      ["TAB/30012", "Hiiragi Classroom"],
      ["TAB/30022", "Hiiragi Hallway"],
      ["TAB/30032", "Hiiragi Cafeteria"],
      ["TAB/30042", "Hiiragi Courtyard"],
      ["TAB/30052", "Hiiragi Rooftop"],
    ]);

    // Build canonical school order matching team/squad order (then districts order)
    const schoolOrder = [];
    const seenSchools = new Set();
    const pushSchool = (rawName) => {
      const clean = String(rawName || "").trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seenSchools.has(key)) return;
      seenSchools.add(key);
      schoolOrder.push(clean);
    };
    const hubsByTeam = new Map();
    (state.index.characterHubs || []).forEach((h) => {
      if (!h?.teamName) return;
      if (!hubsByTeam.has(h.teamName)) hubsByTeam.set(h.teamName, []);
      hubsByTeam.get(h.teamName).push(h);
    });
    (state.index.namedCategories?.teams || []).forEach((tm) => {
      const mems = hubsByTeam.get(tm.name) || [];
      const sch = mems.find((m) => m.schoolName)?.schoolName || "";
      if (sch) pushSchool(sch);
    });
    (state.index.characterHubs || []).forEach((h) => {
      if (h?.schoolName) pushSchool(h.schoolName);
    });
    (state.index.namedCategories?.districts || []).forEach((d) => {
      if (d?.name) pushSchool(d.name);
    });

    // Helper: extract primary searchable token for each school/district (e.g. "Zorya School District" -> "zorya")
    const schoolMatchers = schoolOrder.map((schName) => {
      const baseTok = schName
        .replace(/\b(school|district|academy|campus|branch|division)\b/gi, "")
        .trim();
      return {
        label: schName,
        tokens: Array.from(new Set([schName.toLowerCase(), baseTok.toLowerCase()].filter((t) => t.length >= 3))),
      };
    });

    const groupedSchoolBgs = new Map();
    schoolOrder.forEach((s) => groupedSchoolBgs.set(s, []));
    const otherBgs = [];
    const seenBgKeys = new Set();

    bgs.forEach((bg) => {
      if (!bg?.key || seenBgKeys.has(bg.key)) return;
      seenBgKeys.add(bg.key);
      const rawLabel = String(curatedLabelMap.get(bg.key) || bg.title || "").trim();
      // Skip numeric-only / unnamed art backgrounds (keep only named locations)
      if (!rawLabel || /^(?:TAB\/)?[\d_\-\s]+$/i.test(rawLabel)) return;
      const label = rawLabel;
      const hay = `${label} ${bg.title || ""}`.toLowerCase();
      let matchedSchool = null;
      for (const sm of schoolMatchers) {
        if (sm.tokens.some((tok) => hay.includes(tok))) {
          matchedSchool = sm.label;
          break;
        }
      }
      if (matchedSchool) {
        groupedSchoolBgs.get(matchedSchool).push({ key: bg.key, label, stem: bg.stem || "" });
      } else {
        otherBgs.push({ key: bg.key, label, stem: bg.stem || "" });
      }
    });

    const sortBgItems = (arr) =>
      arr.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }));

    const schoolGroupsHtml = schoolOrder
      .map((sch) => {
        const list = sortBgItems(groupedSchoolBgs.get(sch) || []);
        if (!list.length) return "";
        const opts = list
          .map((it) => `<option value="${escapeHtml(it.key)}">${escapeHtml(it.label)}</option>`)
          .join("");
        return `<optgroup label="${escapeHtml(sch)}">${opts}</optgroup>`;
      })
      .filter(Boolean)
      .join("");

    const otherGroupHtml = otherBgs.length
      ? `<optgroup label="${escapeHtml(_uiText("spine.bg.otherLocations", "Other Locations"))}" data-i18n-label="spine.bg.otherLocations">${sortBgItems(otherBgs)
          .map((it) => `<option value="${escapeHtml(it.key)}">${escapeHtml(it.label)}</option>`)
          .join("")}</optgroup>`
      : "";

    studioSel.innerHTML = `
      <optgroup label="${escapeHtml(_uiText("spine.bg.studio", "Studio"))}" data-i18n-label="spine.bg.studio">
        <option value="zartum-card" selected data-i18n="spine.bg.default">${escapeHtml(_uiText("spine.bg.default", "Default"))}</option>
        <option value="navy" data-i18n="spine.bg.stage">${escapeHtml(_uiText("spine.bg.stage", "Stage"))}</option>
        <option value="grid" data-i18n="spine.bg.checkered">${escapeHtml(_uiText("spine.bg.checkered", "Checkered"))}</option>
        <option value="green" data-i18n="spine.bg.greenScreen">${escapeHtml(_uiText("spine.bg.greenScreen", "Green Screen"))}</option>
      </optgroup>
      ${schoolGroupsHtml}
      ${otherGroupHtml}
    `;
    if (studioSel.__ggxEntry) _syncThemedSelectEntry(studioSel.__ggxEntry);
    applyStudioBackground(studioSel.value || "zartum-card");
  }

  function _ensureSceneSelectors(force = false) {
    if (!state.index || (_selectorsReady.scene && !force)) return;
    _selectorsReady.scene = true;
    const bgs = state.index.illustrations.filter((i) => i.prefix === "TAB");
    const compBgSel = $("#comp-bg-select");
    if (compBgSel) {
      const prevBg = compBgSel.value || "";
      compBgSel.innerHTML = `<option value="" data-i18n="scene.noneOpt">${escapeHtml(_uiText("scene.noneOpt", "-- None --"))}</option>${bgs
        .map((bg) => `<option value="${escapeHtml(bg.key)}">${escapeHtml(`${bg.title} (${bg.stem})`)}</option>`)
        .join("")}`;
      if (prevBg) compBgSel.value = prevBg;
    }

    const compSpineSel = $("#comp-spine-select");
    if (compSpineSel) {
      const prevSp = compSpineSel.value || "";
      compSpineSel.innerHTML = `<option value="" data-i18n="scene.chooseSpineOpt">${escapeHtml(_uiText("scene.chooseSpineOpt", "-- Choose Spine --"))}</option>${state.index.spines
        .map((sp) => `<option value="${escapeHtml(sp.key)}">${escapeHtml(`[${sp.prefix}] ${sp.label} (${sp.stem})`)}</option>`)
        .join("")}`;
      if (prevSp) compSpineSel.value = prevSp;
    }

    const compBgmSel = $("#comp-bgm-select");
    if (compBgmSel) {
      const prevBgm = compBgmSel.value || "";
      compBgmSel.innerHTML = `<option value="" data-i18n="scene.noneOpt">${escapeHtml(_uiText("scene.noneOpt", "-- None --"))}</option>${state.index.bgm
        .map((b) => `<option value="${escapeHtml(b.key)}">${escapeHtml(`${b.title} (${b.assetId})`)}</option>`)
        .join("")}`;
      if (prevBgm) compBgmSel.value = prevBgm;
    }
  }

  function _ensureLobbySelectors(force = false) {
    if (!state.index || (_selectorsReady.lobby && !force)) return;
    _selectorsReady.lobby = true;
    if (typeof populateLobbySelectors === "function") populateLobbySelectors();
  }

  function populateSelectors() {
    _selectorsReady.characters = false;
    _selectorsReady.spine = false;
    _selectorsReady.scene = false;
    _selectorsReady.lobby = false;
    if (_lazyTabsReady.characters) _ensureCharactersSelectors(true);
    if (_lazyTabsReady.spine) _ensureSpineSelectors(true);
    if (_lazyTabsReady.scene) _ensureSceneSelectors(true);
    if (_lazyTabsReady.lobby) _ensureLobbySelectors(true);
  }

  // ==================== 0A. WIKI HOME PORTAL & GLOBAL SEARCH ====================
  function _applyHubTheme(color = "#0092f8", soft = "#eef6ff") {
    const pane = $("#pane-characters");
    if (!pane) return;
    pane.style.setProperty("--char-color", color || "#0092f8");
    pane.style.setProperty("--char-color-soft", soft || "#eef6ff");
  }

  function _scrollHubTop() {
    _applyHubTheme("#0092f8", "#eef6ff");
    const el = $("#hub-detail-content");
    if (el) el.scrollTop = 0;
  }

  function setBreadcrumbs(items) {
    const bar = $("#wiki-breadcrumbs");
    if (!bar) return;
    bar.innerHTML = "";
    items.forEach((it, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "crumb-sep";
        sep.textContent = "›";
        bar.appendChild(sep);
      }
      if (it.onClick && idx < items.length - 1) {
        const a = document.createElement("span");
        a.className = "crumb-link";
        a.textContent = it.label;
        a.addEventListener("click", it.onClick);
        bar.appendChild(a);
      } else {
        const span = document.createElement("span");
        span.className = "crumb-cur";
        span.textContent = it.label;
        bar.appendChild(span);
      }
    });
  }

  function openWikiDirectoryMode(mode, teamFilter = "ALL") {
    _ensureCharactersSelectors();
    state.hubMode = mode;
    if (teamFilter !== undefined) state.hubTeam = teamFilter;
    const hfSel = $("#hub-filters");
    if (hfSel) hfSel.value = mode;
    $("#hub-team-select").value = state.hubTeam;
    _activeCharView = { kind: "directory", baseId: state.activeHubBaseId || null, teamName: "" };
    switchTab("characters");
    renderHubSidebar();
    _scheduleHistoryPush();
  }

  let _homeSquadSliderCleanup = null;
  let _homeSliderSyncPause = null;
  function _renderHomeSquadSlider(byTeam, teamMetaMap) {
    const slider = $("#home-squad-slider");
    const track = $("#home-squad-slider-track");
    const dotsWrap = $("#home-squad-slider-dots");
    const counterEl = $("#squad-slider-counter");
    const prevBtn = $("#btn-squad-slide-prev");
    const nextBtn = $("#btn-squad-slide-next");
    if (!slider || !track || !dotsWrap) return;

    if (typeof _homeSquadSliderCleanup === "function") {
      _homeSquadSliderCleanup();
      _homeSquadSliderCleanup = null;
    }

    const EXCLUDE_RE = /^(strangers?|general|unknown|none|other)$/i;
    const FALLBACK_COLORS = ["#0092f8", "#fa3c8c", "#00aab9", "#5b6cf9", "#e67e22", "#9b59b6"];
    const slidesData = [];
    let colorIdx = 0;

    const _isSafeHeroKey = (k) => Boolean(k && !/^(TCBX|TSTX)\//i.test(String(k)));
    const pickAvatarKey = (m) => {
      if (!m) return "";
      const variants = m.variants || [];
      // Prefer the primary SSR variant's ICS icon so every character across & within squads
      // uses a consistent SSR avatar matching their spotlight Key Art (never mixing R/SR & SSR icons).
      const heroVar =
        variants.find((v) => v && v.iconKey && v.keyArtKey && _isSafeHeroKey(v.keyArtKey)) ||
        variants.find((v) => v && v.iconKey);
      if (heroVar && heroVar.iconKey) return heroVar.iconKey;
      if (m.avatarKey) return m.avatarKey;
      const ics = (m.illustrations || []).find((i) => i && i.prefix === "ICS");
      return (ics && ics.key) || m.coverImage || "";
    };
    const pickHeroVisual = (m) => {
      if (!m) return { key: "", mode: "framed" };
      const variants = m.variants || [];
      // 1. Prefer safe full-bleed landscape SSR Key Art (TMB / variant keyArtKey) -> never adult TCBX/TSTX on Home Banner
      for (const v of variants) {
        if (v && v.keyArtKey && /^(TMB|TMCB)\//i.test(v.keyArtKey)) {
          return { key: v.keyArtKey, mode: "keyart" };
        }
      }
      const safeCharTmbs = (m.illustrations || []).filter(
        (i) => i && i.prefix === "TMB" && i.group === "char" && !i.isAdult && _isSafeHeroKey(i.key)
      );
      const exactBaseTmb = m.baseId
        ? safeCharTmbs.find((i) => i.key === `TMB/${m.baseId}301`) || safeCharTmbs[0]
        : safeCharTmbs[0];
      if (exactBaseTmb && exactBaseTmb.key) {
        return { key: exactBaseTmb.key, mode: "keyart" };
      }
      for (const v of variants) {
        if (v && v.keyArtKey && _isSafeHeroKey(v.keyArtKey)) return { key: v.keyArtKey, mode: "keyart" };
      }
      // 2. Fallback: safe non-adult ICV/portrait inside an intentional framed Dossier Portrait Card
      const safeCover = _isSafeHeroKey(m.coverImage) ? m.coverImage : "";
      const safeIcv = (m.illustrations || []).find((i) => i && i.prefix === "ICV" && !i.isAdult)?.key || "";
      const safeAny = (m.illustrations || []).find((i) => i && !i.isAdult && _isSafeHeroKey(i.key))?.key || "";
      const fallbackKey = safeCover || safeIcv || safeAny;
      return { key: fallbackKey, mode: "framed" };
    };

    for (const [teamName, members] of byTeam.entries()) {
      if (!teamName || EXCLUDE_RE.test(teamName.trim()) || !members.length) continue;
      const tm = teamMetaMap.get(teamName) || {};
      const emblemKey = tm.emblemKey || members[0]?.emblemKey || "";
      const logoKey = tm.logoKey || members[0]?.logoKey || "";
      const rawColor = tm.themeColor || members[0]?.charColor || members[0]?.themeColor || "";
      const squadColor = (rawColor && /^#[0-9a-f]{6}$/i.test(rawColor)) ? rawColor : FALLBACK_COLORS[colorIdx % FALLBACK_COLORS.length];
      colorIdx += 1;
      const schoolName = members.find((m) => m.schoolName)?.schoolName || "";
      const desc = (tm.description || "").trim();
      slidesData.push({ teamName, members, emblemKey, logoKey, squadColor, schoolName, desc });
    }

    track.innerHTML = "";
    dotsWrap.innerHTML = "";
    if (!slidesData.length) {
      slider.classList.add("hidden");
      return;
    }
    slider.classList.remove("hidden");

    const SLIDE_MS = 6800;
    slider.style.setProperty("--slide-dur", `${SLIDE_MS}ms`);
    slider.style.setProperty("--slide-dir", "1");

    const preloadSlideMedia = (idx) => {
      const sd = slidesData[idx];
      if (!sd || !window.GGXCloud) return;
      const keys = [];
      if (sd.emblemKey) keys.push(sd.emblemKey);
      if (sd.logoKey) keys.push(sd.logoKey);
      for (const m of sd.members) {
        const av = pickAvatarKey(m);
        if (av) keys.push(av);
        const hv = pickHeroVisual(m);
        if (hv.key) keys.push(hv.key);
        if (m?.nameplateKey) keys.push(m.nameplateKey);
      }
      if (keys.length) window.GGXCloud.preloadImages(keys);
    };

    const slideEls = [];
    const dotEls = [];
    const totalPad = String(slidesData.length).padStart(2, "0");

    slidesData.forEach((sd, sIdx) => {
      const slide = document.createElement("div");
      slide.className = `squad-slide${sIdx === 0 ? " is-active" : ""}`;
      slide.setAttribute("aria-hidden", sIdx === 0 ? "false" : "true");
      slide.inert = sIdx !== 0;

      const firstMember = sd.members[0];
      const initColor = firstMember?.charColor || sd.squadColor;
      const initSoft = firstMember?.charColorSoft || "#eef6ff";
      slide.style.setProperty("--squad-color", sd.squadColor);
      slide.style.setProperty("--char-color", initColor);
      slide.style.setProperty("--char-soft", initSoft);

      const iconKey = sd.emblemKey || sd.logoKey;
      const slideNum = String(sIdx + 1).padStart(2, "0");
      const metaParts = [_uiText("home.squadLabel", "SQUAD {num}", { num: slideNum })];
      if (sd.schoolName) metaParts.push(sd.schoolName.toUpperCase());
      metaParts.push(_uiText("home.unitsCount", "{count} UNITS", { count: String(sd.members.length).padStart(2, "0") }));

      const initHero = pickHeroVisual(firstMember);
      const initNpKey = firstMember?.nameplateKey || "";

      const avatarStripHtml = sd.members
        .map((m, mIdx) => {
          const avKey = pickAvatarKey(m);
          const mCol = m.charColor || sd.squadColor;
          return `
            <button type="button" class="squad-avatar-btn${mIdx === 0 ? " is-active" : ""}" data-member-idx="${mIdx}" title="${escapeHtml(m.name)}" style="--member-color:${escapeHtml(mCol)}">
              ${avKey ? `<img crossorigin="anonymous" src="${window.GGXCloud.imgUrl(avKey)}" alt="${escapeHtml(m.name)}" />` : `<span>${escapeHtml((m.name || "?").slice(0, 2))}</span>`}
            </button>
          `;
        })
        .join("");

      slide.innerHTML = `
        <div class="squad-slide-info">
          <div class="squad-slide-meta">
            <span class="squad-meta-diamond" aria-hidden="true"></span>
            <span class="squad-meta-text">${escapeHtml(metaParts.join(" // "))}</span>
          </div>
          <div class="squad-slide-title-row">
            ${iconKey ? `<img class="squad-slide-emblem" crossorigin="anonymous" src="${window.GGXCloud.imgUrl(iconKey)}" alt="" />` : ""}
            <h1 class="squad-slide-title">${escapeHtml(sd.teamName)}</h1>
          </div>
          ${sd.desc ? `<p class="squad-slide-desc">${escapeHtml(sd.desc)}</p>` : ""}

          <div class="squad-roster-block">
            <div class="squad-roster-head">
              <span class="squad-roster-lbl">${escapeHtml(_uiText("home.featuredUnit", "FEATURED UNIT"))}</span>
              <button type="button" class="squad-featured-link" data-action="open-featured">
                <span class="squad-featured-name">${escapeHtml(firstMember?.name || "")}</span>
                <span class="squad-featured-arrow" aria-hidden="true">&rsaquo;</span>
              </button>
            </div>
            <div class="squad-avatar-strip">${avatarStripHtml}</div>
          </div>

          <div class="squad-slide-actions">
            <button type="button" class="btn squad-slide-cta"><span>${escapeHtml(_uiText("home.exploreSquad", "Explore Squad"))}</span><span class="cta-arrow" aria-hidden="true">&rarr;</span></button>
          </div>
        </div>

        <div class="squad-spotlight-stage is-mode-${initHero.mode}" role="button" tabindex="0" title="${escapeHtml(_uiText("home.openProfile", "Open {name} profile", { name: firstMember?.name || sd.teamName }))}">
          <div class="squad-stage-bg" aria-hidden="true">
            <div class="squad-stage-np"${initNpKey ? ` style="background-image:url('${window.GGXCloud.imgUrl(initNpKey)}')"` : ""}></div>
            ${iconKey ? `<img class="squad-stage-watermark" crossorigin="anonymous" src="${window.GGXCloud.imgUrl(iconKey)}" alt="" />` : ""}
            <span class="squad-stage-index">${slideNum}</span>
          </div>
          <div class="squad-hero-figure">
            <div class="squad-hero-frame">
              <img class="squad-hero-sprite${initHero.key ? "" : " hidden"}" crossorigin="anonymous"${initHero.key ? ` src="${window.GGXCloud.imgUrl(initHero.key)}"` : ""} alt="${escapeHtml(firstMember?.name || "")}" />
            </div>
          </div>
          <div class="squad-stage-caption">
            <span class="squad-cap-bar" aria-hidden="true"></span>
            <div class="squad-cap-text">
              <span class="squad-cap-name">${escapeHtml(firstMember?.name || "")}</span>
              <span class="squad-cap-sub">${escapeHtml(sd.teamName)}</span>
            </div>
          </div>
        </div>
      `;

      let activeMemberIdx = 0;
      const avBtns = Array.from(slide.querySelectorAll(".squad-avatar-btn"));
      const spriteEl = slide.querySelector(".squad-hero-sprite");
      const figWrap = slide.querySelector(".squad-hero-figure");
      const npEl = slide.querySelector(".squad-stage-np");
      const featNameEl = slide.querySelector(".squad-featured-name");
      const capNameEl = slide.querySelector(".squad-cap-name");
      const stageEl = slide.querySelector(".squad-spotlight-stage");

      const selectMember = (mIdx) => {
        const m = sd.members[mIdx];
        if (!m || mIdx === activeMemberIdx) return;
        activeMemberIdx = mIdx;
        avBtns.forEach((b, i) => b.classList.toggle("is-active", i === mIdx));

        const mCol = m.charColor || sd.squadColor;
        const mSoft = m.charColorSoft || "#eef6ff";
        slide.style.setProperty("--char-color", mCol);
        slide.style.setProperty("--char-soft", mSoft);

        if (featNameEl) featNameEl.textContent = m.name || "";
        if (capNameEl) capNameEl.textContent = m.name || "";
        if (stageEl) stageEl.title = _uiText("home.openProfile", "Open {name} profile", { name: m.name || sd.teamName });

        if (npEl) {
          npEl.style.backgroundImage = m.nameplateKey ? `url('${window.GGXCloud.imgUrl(m.nameplateKey)}')` : "";
        }

        const nextHero = pickHeroVisual(m);
        if (stageEl) {
          stageEl.classList.toggle("is-mode-keyart", nextHero.mode === "keyart");
          stageEl.classList.toggle("is-mode-framed", nextHero.mode !== "keyart");
        }
        if (spriteEl) {
          if (nextHero.key) {
            const nextSrc = window.GGXCloud.imgUrl(nextHero.key);
            if (figWrap) {
              figWrap.classList.remove("is-swapping");
              requestAnimationFrame(() => figWrap.classList.add("is-swapping"));
            }
            spriteEl.classList.remove("hidden");
            spriteEl.src = nextSrc;
            spriteEl.alt = m.name || "";
          } else {
            spriteEl.classList.add("hidden");
            spriteEl.removeAttribute("src");
            spriteEl.alt = "";
          }
        }
      };

      avBtns.forEach((b, i) => {
        b.addEventListener("pointerenter", (ev) => {
          if (ev.pointerType === "mouse") selectMember(i);
        });
        b.addEventListener("focus", () => selectMember(i));
        b.addEventListener("click", () => {
          if (activeMemberIdx === i) {
            const m = sd.members[i];
            if (m) {
              switchTab("characters");
              openCharacterHub(m.baseId);
            }
          } else {
            selectMember(i);
          }
        });
      });

      const openActiveMember = () => {
        const m = sd.members[activeMemberIdx] || sd.members[0];
        if (m) {
          switchTab("characters");
          openCharacterHub(m.baseId);
        }
      };
      slide.querySelector(".squad-featured-link")?.addEventListener("click", openActiveMember);
      stageEl?.addEventListener("click", openActiveMember);
      stageEl?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          openActiveMember();
        }
      });

      slide.querySelector(".squad-slide-cta")?.addEventListener("click", () => {
        switchTab("characters");
        renderSquadDetailView(sd.teamName, sd.members);
      });

      track.appendChild(slide);
      slideEls.push(slide);

      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = `squad-slider-dot${sIdx === 0 ? " is-active" : ""}`;
      dot.setAttribute("role", "tab");
      dot.setAttribute("aria-selected", sIdx === 0 ? "true" : "false");
      dot.setAttribute("aria-label", sd.teamName);
      dot.title = sd.teamName;
      dot.innerHTML = `<span class="squad-dot-fill"></span>`;
      dot.addEventListener("click", () => goTo(sIdx, sIdx >= cur ? 1 : -1));
      dotsWrap.appendChild(dot);
      dotEls.push(dot);
    });

    let cur = 0;
    let timer = null;
    let progressAnim = null;
    let glideCleanupTimer = null;
    let glideRaf1 = 0;
    let glideRaf2 = 0;
    let remainingMs = SLIDE_MS;
    let timerStartedAt = 0;
    let hoverPaused = false;
    let touchPaused = false;
    let effectivePaused = false;
    const supportsWaapi = typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
    slider.classList.toggle("is-css-fallback", !supportsWaapi);

    const isHomeActive = () => {
      const homePane = $("#pane-home");
      return !document.hidden && Boolean(homePane && homePane.classList.contains("active"));
    };

    const updateCounter = () => {
      if (counterEl) {
        counterEl.textContent = `${String(cur + 1).padStart(2, "0")} / ${totalPad}`;
      }
    };

    const cancelProgressAnim = () => {
      if (progressAnim) {
        progressAnim.onfinish = null;
        try { progressAnim.cancel(); } catch (_) {}
        progressAnim = null;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const startProgressTrack = () => {
      cancelProgressAnim();
      if (slidesData.length <= 1) return;
      if (supportsWaapi) {
        const fillEl = dotEls[cur]?.querySelector(".squad-dot-fill");
        if (fillEl) {
          const anim = fillEl.animate(
            [
              { transform: "translate3d(-100%, 0, 0)" },
              { transform: "translate3d(0%, 0, 0)" },
            ],
            { duration: SLIDE_MS, easing: "linear", fill: "forwards" }
          );
          progressAnim = anim;
          anim.onfinish = () => {
            if (progressAnim !== anim) return;
            progressAnim = null;
            if (!effectivePaused) goTo(cur + 1, 1);
          };
          if (effectivePaused) {
            try { anim.pause(); } catch (_) {}
          }
          return;
        }
      }
      if (effectivePaused) return;
      timerStartedAt = performance.now();
      timer = setTimeout(() => goTo(cur + 1, 1), Math.max(120, remainingMs));
    };

    const syncPauseState = () => {
      const nextPaused = hoverPaused || touchPaused || !isHomeActive();
      if (nextPaused === effectivePaused) return;
      effectivePaused = nextPaused;
      slider.classList.toggle("is-paused", effectivePaused);
      if (supportsWaapi && progressAnim) {
        try {
          if (effectivePaused) progressAnim.pause();
          else progressAnim.play();
        } catch (_) {}
        return;
      }
      if (effectivePaused) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
          if (timerStartedAt > 0) {
            remainingMs = Math.max(200, remainingMs - (performance.now() - timerStartedAt));
          }
        }
      } else {
        startProgressTrack();
      }
    };
    _homeSliderSyncPause = syncPauseState;

    const clearGlideStates = () => {
      if (glideCleanupTimer) {
        clearTimeout(glideCleanupTimer);
        glideCleanupTimer = null;
      }
      if (glideRaf1) {
        cancelAnimationFrame(glideRaf1);
        glideRaf1 = 0;
      }
      if (glideRaf2) {
        cancelAnimationFrame(glideRaf2);
        glideRaf2 = 0;
      }
      slideEls.forEach((el) => {
        el.classList.remove("is-entering", "is-gliding", "is-leaving", "is-dragging");
        el.style.transform = "";
      });
    };

    const goTo = (nextIdx, dir = 1) => {
      const target = ((nextIdx % slidesData.length) + slidesData.length) % slidesData.length;
      if (target === cur && (timer !== null || progressAnim !== null)) return;
      const prevIdx = cur;
      const dirVal = dir < 0 ? "-1" : "1";
      slider.style.setProperty("--slide-dir", dirVal);

      cancelProgressAnim();
      clearGlideStates();
      cur = target;
      remainingMs = SLIDE_MS;

      const prevEl = prevIdx !== cur ? slideEls[prevIdx] : null;
      const nextEl = slideEls[cur];

      slideEls.forEach((el, i) => {
        if (i !== cur && i !== prevIdx) {
          el.classList.remove("is-active");
          el.setAttribute("aria-hidden", "true");
          el.inert = true;
        }
      });

      if (prevEl && nextEl) {
        prevEl.style.setProperty("--leave-dir", dirVal);
        nextEl.style.setProperty("--enter-dir", dirVal);
        nextEl.classList.add("is-entering");
        nextEl.setAttribute("aria-hidden", "false");
        nextEl.inert = false;
        prevEl.setAttribute("aria-hidden", "true");
        prevEl.inert = true;

        glideRaf1 = requestAnimationFrame(() => {
          glideRaf1 = 0;
          glideRaf2 = requestAnimationFrame(() => {
            glideRaf2 = 0;
            prevEl.classList.remove("is-active");
            prevEl.classList.add("is-leaving");
            nextEl.classList.remove("is-entering");
            nextEl.classList.add("is-active", "is-gliding");
            glideCleanupTimer = setTimeout(() => {
              glideCleanupTimer = null;
              prevEl.classList.remove("is-leaving");
              nextEl.classList.remove("is-gliding");
            }, 600);
          });
        });
      } else if (nextEl) {
        nextEl.classList.add("is-active");
        nextEl.setAttribute("aria-hidden", "false");
        nextEl.inert = false;
      }

      dotEls.forEach((d, i) => {
        const active = i === cur;
        if (supportsWaapi) {
          d.classList.toggle("is-active", active);
        } else {
          d.classList.remove("is-active");
        }
        d.setAttribute("aria-selected", active ? "true" : "false");
      });
      if (!supportsWaapi) {
        requestAnimationFrame(() => {
          if (dotEls[cur]) dotEls[cur].classList.add("is-active");
        });
      }

      slider.style.setProperty("--squad-color", slidesData[cur].squadColor);
      updateCounter();
      preloadSlideMedia(cur);
      if (slidesData.length > 1) preloadSlideMedia((cur + 1) % slidesData.length);
      startProgressTrack();
    };

    slider.style.setProperty("--squad-color", slidesData[0].squadColor);
    updateCounter();
    preloadSlideMedia(0);
    if (slidesData.length > 1) preloadSlideMedia(1);

    const onPrev = () => goTo(cur - 1, -1);
    const onNext = () => goTo(cur + 1, 1);
    prevBtn?.addEventListener("click", onPrev);
    nextBtn?.addEventListener("click", onNext);

    const onEnter = () => {
      hoverPaused = true;
      syncPauseState();
    };
    const onLeave = () => {
      hoverPaused = false;
      syncPauseState();
    };
    const onVis = () => syncPauseState();
    slider.addEventListener("mouseenter", onEnter);
    slider.addEventListener("mouseleave", onLeave);
    document.addEventListener("visibilitychange", onVis);

    let touchStartX = 0;
    let touchStartY = 0;
    let touchDragging = false;
    const onTouchStart = (e) => {
      if (!e.touches || !e.touches.length) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchDragging = false;
      touchPaused = true;
      syncPauseState();
    };
    const onTouchMove = (e) => {
      if (!e.touches || !e.touches.length || slidesData.length <= 1) return;
      const dx = e.touches[0].clientX - touchStartX;
      const dy = e.touches[0].clientY - touchStartY;
      if (!touchDragging && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.15) {
        touchDragging = true;
      }
      if (touchDragging) {
        const activeEl = slideEls[cur];
        if (activeEl) {
          activeEl.classList.add("is-dragging");
          activeEl.style.transform = `translate3d(${(dx * 0.42).toFixed(1)}px, 0, 0)`;
        }
      }
    };
    const onTouchEnd = (e) => {
      const activeEl = slideEls[cur];
      if (activeEl && touchDragging) {
        activeEl.classList.remove("is-dragging");
        activeEl.style.transform = "";
      }
      const wasDragging = touchDragging;
      touchDragging = false;
      touchPaused = false;
      syncPauseState();
      if (!e.changedTouches || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) >= 42 && (wasDragging || Math.abs(dx) > Math.abs(dy) * 1.2)) {
        goTo(dx < 0 ? cur + 1 : cur - 1, dx < 0 ? 1 : -1);
      }
    };
    const onTouchCancel = () => {
      const activeEl = slideEls[cur];
      if (activeEl) {
        activeEl.classList.remove("is-dragging");
        activeEl.style.transform = "";
      }
      touchDragging = false;
      touchPaused = false;
      syncPauseState();
    };
    slider.addEventListener("touchstart", onTouchStart, { passive: true });
    slider.addEventListener("touchmove", onTouchMove, { passive: true });
    slider.addEventListener("touchend", onTouchEnd, { passive: true });
    slider.addEventListener("touchcancel", onTouchCancel, { passive: true });

    effectivePaused = !isHomeActive();
    slider.classList.toggle("is-paused", effectivePaused);
    startProgressTrack();

    _homeSquadSliderCleanup = () => {
      cancelProgressAnim();
      clearGlideStates();
      if (_homeSliderSyncPause === syncPauseState) _homeSliderSyncPause = null;
      prevBtn?.removeEventListener("click", onPrev);
      nextBtn?.removeEventListener("click", onNext);
      slider.removeEventListener("touchmove", onTouchMove);
      slider.removeEventListener("mouseenter", onEnter);
      slider.removeEventListener("mouseleave", onLeave);
      document.removeEventListener("visibilitychange", onVis);
      slider.removeEventListener("touchstart", onTouchStart);
      slider.removeEventListener("touchend", onTouchEnd);
      slider.removeEventListener("touchcancel", onTouchCancel);
    };
  }

  function renderWikiHome() {
    if (!state.index) return;
    const st = state.index.stats || {};
    const totalVoiceClips = (state.index.voiceGroups || []).reduce((acc, g) => acc + (g.count || 0), 0);

    const kpis = [
      { val: st.characterHubCount || 0, lbl: _uiText("home.kpi.chars", "Characters"), action: () => openWikiDirectoryMode("chars", "ALL") },
      { val: st.spineCount || 0, lbl: _uiText("home.kpi.spines", "Spine Models"), action: () => switchTab("spine") },
      { val: st.lobbyUnitCount || 0, lbl: _uiText("home.kpi.lobby", "Home Lobby"), action: () => switchTab("lobby") },
      { val: st.sceneCount || 0, lbl: _uiText("home.kpi.scenes", "Scenes & Stories"), action: () => switchTab("scene") },
      { val: st.illustrationCount || 0, lbl: _uiText("home.kpi.art", "Art & CGs"), action: () => switchTab("gallery") },
      {
        val: st.collectiblesCount || 0,
        lbl: _uiText("home.kpi.collectibles", "Collectibles"),
        action: () => {
          state.galleryGroup = "collectibles";
          state.gallerySubGroup = "ALL";
          state.gallerySearch = "";
          const gSearch = $("#gallery-search");
          if (gSearch) gSearch.value = "";
          state.galleryLimit = 120;
          $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.group === "collectibles"));
          switchTab("gallery");
        },
      },
      { val: st.bgmCount || 0, lbl: _uiText("home.kpi.ost", "OST Tracks"), action: () => switchTab("audio") },
      { val: totalVoiceClips, lbl: _uiText("home.kpi.voices", "Voice & SFX Clips"), action: () => switchTab("audio") },
    ];
    const kpiWrap = $("#home-kpi-strip");
    if (kpiWrap) {
      kpiWrap.innerHTML = "";
      kpis.forEach((k) => {
        const card = document.createElement("div");
        card.className = "kpi-card";
        card.innerHTML = `<div class="kpi-val">${Number(k.val).toLocaleString()}</div><div class="kpi-lbl">${escapeHtml(k.lbl)}</div>`;
        card.addEventListener("click", k.action);
        kpiWrap.appendChild(card);
      });
    }

    const portalDefs = [
      {
        title: _uiText("home.qb.charsSquads", "Characters & Squads"),
        accent: "#0b84f3",
        onHead: () => openWikiDirectoryMode("chars", "ALL"),
        links: [
          { label: _uiText("home.qb.allChars", "All Characters"), fn: () => openWikiDirectoryMode("chars", "ALL") },
          { label: _uiText("home.qb.squads", "Squads"), fn: () => openWikiDirectoryMode("squads") },
          { label: _uiText("home.qb.npcs", "NPCs"), fn: () => openWikiDirectoryMode("npcs") },
        ],
      },
      {
        title: _uiText("home.qb.storiesEps", "Stories & Episodes"),
        accent: "#f13083",
        onHead: () => switchTab("episodes"),
        links: [
          {
            label: _uiText("home.qb.mainStory", "Main Story"),
            fn: () => {
              epPageState.mode = "main";
              switchTab("episodes");
            },
          },
          {
            label: _uiText("home.qb.eventStories", "Event Stories"),
            fn: () => {
              epPageState.mode = "events";
              switchTab("episodes");
            },
          },
          {
            label: _uiText("home.qb.charStories", "Character Stories"),
            fn: () => {
              epPageState.mode = "char";
              switchTab("episodes");
            },
          },
          {
            label: _uiText("home.qb.scenePlayer", "Scene Player"),
            fn: () => {
              state.sceneMode = "full";
              $$("#scene-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.mode === "full"));
              switchTab("scene");
              renderSceneList();
            },
          },
        ],
      },
      {
        title: _uiText("home.qb.sdLobby", "Smart Device & Lobby"),
        accent: "#0ea5c6",
        onHead: () => openSmartDevice({ app: "talk" }),
        links: [
          { label: _uiText("home.qb.talkCalls", "Talk Calls"), fn: () => openSmartDevice({ app: "talk" }) },
          { label: _uiText("home.qb.tweetyChat", "Tweety Chat"), fn: () => openSmartDevice({ app: "tweety" }) },
          { label: _uiText("home.qb.interactiveLobby", "Interactive Lobby"), fn: () => switchTab("lobby") },
        ],
      },
      {
        title: _uiText("home.qb.spineModels", "Spine Models"),
        accent: "#4263eb",
        onHead: () => switchTab("spine"),
        links: [
          ["SCS", _uiText("spine.opt.standing", "Standing")],
          ["SBC", _uiText("spine.opt.battle", "Battle")],
          ["SBCV", _uiText("spine.opt.cockpit", "Cockpit")],
          ["SBES", _uiText("spine.opt.skillCutin", "Skill Cut-In")],
        ].map(([pref, lbl]) => ({
          label: lbl,
          fn: () => {
            state.spineFilter = pref;
            const sfSel = $("#spine-filters");
            if (sfSel) sfSel.value = pref;
            switchTab("spine");
            renderSpineList();
          },
        })),
      },
      {
        title: _uiText("home.qb.galleryCol", "Gallery & Collectibles"),
        accent: "#14a37f",
        onHead: () => switchTab("gallery"),
        links: [
          ["story", _uiText("home.qb.storyEvent", "Story & Event")],
          ["cg", _uiText("gal.hcg", "H-CG")],
          ["memory", _uiText("home.qb.memories", "Memories")],
          ["collectibles", _uiText("home.qb.collectibles", "Collectibles")],
        ].map(([grp, lbl]) => ({
          label: lbl,
          fn: () => {
            state.galleryGroup = grp;
            state.gallerySubGroup = "ALL";
            state.galleryPrefix = "ALL";
            state.gallerySearch = "";
            const gSearch = $("#gallery-search");
            if (gSearch) gSearch.value = "";
            state.galleryLimit = grp === "collectibles" ? 120 : 80;
            $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.group === grp));
            switchTab("gallery");
          },
        })),
      },
      {
        title: _uiText("home.qb.audioOst", "Audio & OST"),
        accent: "#e68a15",
        onHead: () => switchTab("audio"),
        links: [
          ["ALL", _uiText("home.qb.soundtrack", "Soundtrack")],
          ["ASCS", _uiText("home.qb.homeVoices", "Home Voices")],
          ["ASCB", _uiText("home.qb.battleVoices", "Battle Voices")],
          ["ASASE", _uiText("audio.sfx", "SFX")],
        ].map(([bk, lbl]) => ({
          label: lbl,
          fn: () => {
            state.audioBank = bk;
            $$("#audio-bank-chips .chip").forEach((c) => c.classList.toggle("active", c.dataset.bank === bk));
            switchTab("audio");
            renderVoiceGroupList();
          },
        })),
      },
    ];

    const portalSvgs = [
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 11a4 4 0 10-8 0 4 4 0 008 0zM4 20a6 6 0 0112 0M17.5 13a3 3 0 110-6M20 20a4.5 4.5 0 00-2.5-4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`,
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 016.5 3H19v16H6.5A2.5 2.5 0 004 21.5V5.5zM8 7h7M8 11h7" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`,
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.6 5.3 5.9.8-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.8L12 3z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/></svg>`,
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zm0 9l8-4.5M12 12v9M12 12L4 7.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
      `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="8.5" cy="9.5" r="1.5" fill="currentColor"/><path d="M4 17l5-5 3.5 3.5 2.5-2.5L20 17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 17V6l10-2v11" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><circle cx="7" cy="17" r="2.5" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="17" cy="15" r="2.5" fill="none" stroke="currentColor" stroke-width="1.9"/></svg>`,
    ];
    const catWrap = $("#home-portal-categories");
    catWrap.innerHTML = "";
    portalDefs.forEach((pd, pdIdx) => {
      const card = document.createElement("div");
      card.className = "portal-card";
      if (pd.accent) card.style.setProperty("--qb-accent", pd.accent);
      const svgHtml = portalSvgs[pdIdx % portalSvgs.length];
      card.innerHTML = `
        <div class="portal-card-head">
          <span class="portal-card-title-wrap">
            <span class="portal-card-ico" aria-hidden="true">${svgHtml}</span>
            <span>${escapeHtml(pd.title)}</span>
          </span>
          <span class="portal-card-arrow" aria-hidden="true">›</span>
        </div>
        <div class="portal-sublinks"></div>
      `;
      card.querySelector(".portal-card-head").addEventListener("click", pd.onHead);
      const linksWrap = card.querySelector(".portal-sublinks");
      pd.links.forEach((lk) => {
        const b = document.createElement("button");
        b.className = "portal-pill";
        b.textContent = lk.label;
        b.addEventListener("click", lk.fn);
        linksWrap.appendChild(b);
      });
      catWrap.appendChild(card);
    });

    // Squads & Character List grouped by Team with Nameplate BGs & Squad Jump Rail
    const rosterWrap = $("#home-squad-roster");
    const squadJumpWrap = $("#home-squad-jump");
    rosterWrap.innerHTML = "";
    if (squadJumpWrap) squadJumpWrap.innerHTML = "";
    const teamMetaMap = new Map((state.index.namedCategories?.teams || []).map((t) => [t.name, t]));
    const byTeam = new Map();
    state.index.characterHubs.forEach((h) => {
      const t = h.teamName || "General";
      if (!byTeam.has(t)) byTeam.set(t, []);
      byTeam.get(t).push(h);
    });
    _renderHomeSquadSlider(byTeam, teamMetaMap);
    for (const [teamName, members] of byTeam.entries()) {
      const tm = teamMetaMap.get(teamName) || {};
      const emblemKey = tm.emblemKey || members[0]?.emblemKey || "";
      const logoKey = tm.logoKey || members[0]?.logoKey || "";
      const teamIconKey = emblemKey || logoKey;
      const squadColor = tm.themeColor || members[0]?.themeColor || "#0092f8";
      const slug = teamName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "general";
      const secId = `home-squad-${slug}`;
      if (squadJumpWrap) {
        const jChip = document.createElement("button");
        jChip.className = "rail-squad-chip";
        jChip.style.setProperty("--sq-col", squadColor);
        jChip.innerHTML = `<span class="rail-squad-dot"></span><span>${escapeHtml(teamName)}</span>`;
        jChip.addEventListener("click", () => {
          document.getElementById(secId)?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
        squadJumpWrap.appendChild(jChip);
      }
      const block = document.createElement("div");
      block.className = "squad-block";
      block.id = secId;
      block.style.setProperty("--squad-color", squadColor);
      block.innerHTML = `
        <div class="squad-block-head">
          <div class="squad-brand-left">
            ${teamIconKey ? `<img crossorigin="anonymous" class="squad-emblem-ico" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(teamIconKey)}" alt="" />` : ""}
            <span class="squad-block-title">${escapeHtml(teamName)}</span>
          </div>
          <span class="badge squad-count-badge">${escapeHtml(_uiText("home.membersCount", "{count} Members", { count: members.length }))}</span>
        </div>
        <div class="roster-grid"></div>
      `;
      block.querySelector(".squad-block-title").addEventListener("click", () => {
        switchTab("characters");
        renderSquadDetailView(teamName, members);
      });
      const rGrid = block.querySelector(".roster-grid");
      members.forEach((m) => {
        const tile = document.createElement("div");
        tile.className = "roster-tile";
        const isPort = m.coverImage && m.coverImage.startsWith("ICV/");
        const npStyle = m.nameplateKey ? ` style="background-image: url('${window.GGXCloud.imgUrl(m.nameplateKey)}')"` : "";
        tile.innerHTML = `
          <div class="roster-thumb${isPort ? " portrait" : ""}${m.nameplateKey ? " has-nameplate" : ""}"${npStyle}>
            ${m.coverImage ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(m.coverImage)}" alt="${escapeHtml(m.name)}" />` : ""}
          </div>
          <div class="roster-meta">
            <div class="roster-name">${escapeHtml(m.name)}</div>
          </div>
        `;
        tile.addEventListener("click", () => {
          switchTab("characters");
          openCharacterHub(m.baseId);
        });
        rGrid.appendChild(tile);
      });
      rosterWrap.appendChild(block);
    }

    // Overview Table in Rail (clean category names without internal bank codes)
    const tbody = $("#home-coverage-table tbody");
    tbody.innerHTML = "";
    const countMap = {};
    state.index.spines.forEach((s) => (countMap[s.prefix] = (countMap[s.prefix] || 0) + 1));
    state.index.illustrations.forEach((i) => (countMap[i.prefix] = (countMap[i.prefix] || 0) + 1));
    state.index.voiceGroups.forEach((g) => (countMap[g.bucket] = (countMap[g.bucket] || 0) + g.count));
    const rows = [
      [_uiText("home.ov.standing", "Standing Models"), countMap.SCS || 0],
      [_uiText("home.ov.hcgAnim", "H-CG Animations"), countMap.SBSX || 0],
      [_uiText("home.ov.cockpit", "Cockpit Models"), countMap.SBCV || 0],
      [_uiText("home.ov.backView", "Back View Models"), countMap.SCBS || 0],
      [_uiText("home.ov.battleUnit", "Battle Unit Models"), countMap.SBC || 0],
      [_uiText("home.ov.mecha", "MG / Mecha Models"), countMap.SBM || 0],
      [_uiText("home.ov.skillCutin", "Skill Cut-In Animations"), countMap.SBES || 0],
      [_uiText("home.ov.chibi", "Minigame Chibi Models"), countMap.SSD || 0],
      [_uiText("home.ov.titleAnim", "Title Animations"), countMap.SAS || 0],
      [_uiText("home.ov.hcgIll", "H-CG Illustrations"), countMap.TCBX || 0],
      [_uiText("home.ov.keyArt", "Key Art & Cards"), countMap.TMB || 0],
      [_uiText("home.ov.memScenes", "Memory Scenes"), countMap.TMCB || 0],
      [_uiText("home.ov.backgrounds", "Backgrounds"), countMap.TAB || 0],
      [_uiText("home.ov.battlefields", "Battlefields"), countMap.BFA || 0],
      [_uiText("home.ov.portraits", "Character Portraits"), countMap.ICV || 0],
      [_uiText("home.ov.lobbyUnits", "Lobby Interactive Units"), st.lobbyUnitCount || 0],
      [_uiText("home.ov.collectiblesIcons", "Collectibles & Icons"), st.collectiblesCount || 0],
      [_uiText("home.ov.bgm", "Soundtrack BGM"), st.bgmCount || 0],
      [_uiText("home.ov.homeVoices", "Home & Lounge Voices"), countMap.ASCS || 0],
      [_uiText("home.ov.specialVoices", "Special Voices"), countMap.ASS || 0],
      [_uiText("home.ov.battleVoices", "Battle Voices"), countMap.ASCB || 0],
      [_uiText("home.ov.exprVoices", "Expression Voices"), countMap.ASCM || 0],
      [_uiText("home.ov.talkVoices", "Talk Voices"), countMap.ASTM || 0],
      [_uiText("home.ov.storySfx", "Story SFX"), countMap.ASASE || 0],
      [_uiText("home.ov.battleSfx", "Battle SFX"), countMap.SE || 0],
      [_uiText("home.ov.systemSfx", "System SFX"), countMap.LocalSFX || 0],
    ];
    rows.forEach(([cat, cnt]) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${escapeHtml(cat)}</td><td class="num">${Number(cnt || 0).toLocaleString()}</td>`;
      tbody.appendChild(tr);
    });
  }

  function renderGlobalSearchResults(query) {
    const pop = $("#global-search-results");
    const q = (query || "").trim().toLowerCase();
    if (!q || !state.index) {
      pop.classList.add("hidden");
      pop.innerHTML = "";
      return;
    }

    const hits = [];
    state.index.characterHubs.forEach((h) => {
      if (h.name.toLowerCase().includes(q) || h.teamName.toLowerCase().includes(q) || h.baseId.includes(q)) {
        hits.push({
          tag: _uiText("home.search.char", "Character"),
          title: h.name,
          sub: h.teamName || _uiText("home.search.char", "Character"),
          fn: () => {
            switchTab("characters");
            openCharacterHub(h.baseId);
          },
        });
      }
    });
    (state.index.namedCategories?.chapters || []).forEach((c) => {
      if (c.title.toLowerCase().includes(q) || c.subtitle.toLowerCase().includes(q)) {
        hits.push({
          tag: _uiText("home.search.chapter", "Chapter"),
          title: c.title,
          sub: c.subtitle,
          fn: () => {
            switchTab("characters");
            renderChapterView(c);
          },
        });
      }
    });
    (state.index.namedCategories?.npcs || []).forEach((n) => {
      if (n.name.toLowerCase().includes(q) || n.assetId.toLowerCase().includes(q)) {
        hits.push({
          tag: _uiText("home.search.npc", "NPC"),
          title: n.name || n.assetId,
          sub: n.handle || `${n.portraits.length} Portraits`,
          fn: () => {
            switchTab("characters");
            renderNpcDetailView(n);
          },
        });
      }
    });
    state.index.scenes.forEach((s) => {
      if (hits.length < 36 && (s.title.toLowerCase().includes(q) || s.id.toLowerCase().includes(q))) {
        hits.push({
          tag: s.hasFullScript ? _uiText("scene.story", "Story") : _uiText("home.search.scene", "Scene"),
          title: s.title,
          sub: s.episodeTitle || s.chapterTitle || s.id,
          fn: () => {
            switchTab("scene");
            openMasterScene(s);
          },
        });
      }
    });
    state.index.bgm.forEach((b) => {
      if (hits.length < 44 && (b.title.toLowerCase().includes(q) || b.key.toLowerCase().includes(q))) {
        hits.push({
          tag: _uiText("home.search.bgm", "BGM"),
          title: b.title,
          sub: _uiText("home.qb.soundtrack", "Soundtrack"),
          fn: () => {
            switchTab("audio");
            gameBgmPlayer.playTrack(b, state.index.bgm);
          },
        });
      }
    });
    state.index.voiceGroups.forEach((vg) => {
      if (hits.length < 52 && (vg.label.toLowerCase().includes(q) || vg.bucket.toLowerCase().includes(q))) {
        hits.push({
          tag: _voiceBucketLabel(vg.bucket) || _uiText("home.search.voice", "Voice"),
          title: vg.label,
          sub: `${vg.count} tracks`,
          fn: () => {
            switchTab("audio");
            selectVoiceGroup(vg);
          },
        });
      }
    });
    (state.index.talks || []).forEach((tk) => {
      if (hits.length < 58 && (tk.title.toLowerCase().includes(q) || tk.preview.toLowerCase().includes(q))) {
        hits.push({
          tag: _uiText("home.search.talk", "Tweety"),
          title: tk.title,
          sub: `${tk.messageCount} msgs · ${tk.preview}`,
          fn: () => {
            openSmartDevice({ app: "tweety", talkId: tk.id });
          },
        });
      }
    });
    (state.index.namedCategories?.guides || []).forEach((gd) => {
      if (hits.length < 64 && (gd.title.toLowerCase().includes(q) || gd.description.toLowerCase().includes(q))) {
        hits.push({
          tag: _uiText("home.search.guide", "Guide"),
          title: gd.title,
          sub: gd.description,
          fn: () => {
            switchTab("characters");
            renderGuidesLoreView();
          },
        });
      }
    });
    (state.index.lobbyUnits || []).forEach((lu) => {
      if (hits.length < 70 && (lu.title.toLowerCase().includes(q) || lu.spineKey.toLowerCase().includes(q))) {
        hits.push({
          tag: _uiText("nav.lobby", "Lobby"),
          title: lu.title,
          sub: `${lu.kind.toUpperCase()} · ${lu.speeches.length} home speeches`,
          fn: () => {
            switchTab("lobby");
            selectLobbyUnit(lu);
          },
        });
      }
    });
    (state.index.illustrations || []).forEach((it) => {
      if (hits.length >= 84) return;
      if (!state.galleryShowAdult && it.isAdult) return;
      if (it.group === "portrait" || it.group === "enemy") return;
      const charsTxt = Array.isArray(it.charNames) ? it.charNames.join(" ").toLowerCase() : "";
      if (
        (it.title || "").toLowerCase().includes(q) ||
        (it.subtitle || "").toLowerCase().includes(q) ||
        (it.subLabel || "").toLowerCase().includes(q) ||
        charsTxt.includes(q)
      ) {
        hits.push({
          tag: it.subLabel || _uiText("home.search.art", "Art"),
          title: it.title || it.stem,
          sub: it.subtitle || it.key,
          fn: () =>
            openLightbox({
              kind: "image",
              title: it.title || it.stem,
              subtitle: it.subtitle || it.key,
              nativeName: it.nativeName || nativeNameFromKey(it.key, ".png"),
              url: `${window.GGXCloud.imgUrl(it.key)}`,
              key: it.key,
              baseId: it.baseId || "",
            }),
        });
      }
    });
    (state.index.collectibles || []).forEach((col) => {
      if (hits.length < 92 && (col.title.toLowerCase().includes(q) || col.subLabel.toLowerCase().includes(q) || (col.description || "").toLowerCase().includes(q))) {
        hits.push({
          tag: col.subLabel,
          title: col.title,
          sub: col.description || col.key,
          fn: () => openCollectibleLightbox(col),
        });
      }
    });

    pop.innerHTML = "";
    _gsActiveIdx = -1;
    _gsRenderedHits = hits.slice(0, 20);
    if (!hits.length) {
      pop.innerHTML = `<div class="hint-text" style="padding:10px">${escapeHtml(_uiText("home.search.noResultsFor", 'No matching archive entries for "{query}".', { query }))}</div>`;
      pop.classList.remove("hidden");
      return;
    }

    _gsRenderedHits.forEach((h, idx) => {
      const item = document.createElement("div");
      item.className = "gs-item";
      item.dataset.gsIdx = String(idx);
      item.innerHTML = `
        <div class="gs-item-main">
          <div class="gs-title">${escapeHtml(h.title)}</div>
          <div class="gs-sub">${escapeHtml(h.sub)}</div>
        </div>
        <span class="badge">${escapeHtml(h.tag)}</span>
      `;
      item.addEventListener("mouseenter", () => _setGsActive(idx));
      item.addEventListener("click", () => {
        pop.classList.add("hidden");
        h.fn();
      });
      pop.appendChild(item);
    });
    pop.classList.remove("hidden");
  }

  let _gsActiveIdx = -1;
  let _gsRenderedHits = [];
  function _setGsActive(idx) {
    const items = $$("#global-search-results .gs-item");
    if (!items.length) { _gsActiveIdx = -1; return; }
    _gsActiveIdx = ((idx % items.length) + items.length) % items.length;
    items.forEach((el, i) => el.classList.toggle("active", i === _gsActiveIdx));
    items[_gsActiveIdx]?.scrollIntoView({ block: "nearest" });
  }
  function _syncGlobalSearchClear() {
    const inp = $("#global-wiki-search");
    $("#btn-global-search-clear")?.classList.toggle("hidden", !(inp && inp.value.length > 0));
  }

  $("#brand-home-trigger").addEventListener("click", () => switchTab("home"));
  const _debouncedGlobalSearch = _debounce((val) => renderGlobalSearchResults(val), 140);
  $("#global-wiki-search").addEventListener("input", (e) => {
    _syncGlobalSearchClear();
    _debouncedGlobalSearch(e.target.value);
  });
  $("#global-wiki-search").addEventListener("keydown", (e) => {
    const pop = $("#global-search-results");
    if (e.key === "Escape") {
      pop.classList.add("hidden");
      document.body.classList.remove("mobile-search-open");
      e.target.blur();
      return;
    }
    if (pop.classList.contains("hidden") || !_gsRenderedHits.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      _setGsActive(_gsActiveIdx < 0 ? 0 : _gsActiveIdx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      _setGsActive(_gsActiveIdx <= 0 ? _gsRenderedHits.length - 1 : _gsActiveIdx - 1);
    } else if (e.key === "Enter") {
      const targetIdx = _gsActiveIdx >= 0 ? _gsActiveIdx : 0;
      const hit = _gsRenderedHits[targetIdx];
      if (hit) {
        e.preventDefault();
        pop.classList.add("hidden");
        document.body.classList.remove("mobile-search-open");
        e.target.blur();
        hit.fn();
      }
    }
  });
  $("#btn-global-search-clear")?.addEventListener("click", () => {
    const inp = $("#global-wiki-search");
    if (!inp) return;
    inp.value = "";
    _syncGlobalSearchClear();
    renderGlobalSearchResults("");
    inp.focus();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".global-search-wrap")) {
      $("#global-search-results").classList.add("hidden");
      if (
        document.body.classList.contains("mobile-search-open") &&
        !e.target.closest("#btn-mobile-search-toggle")
      ) {
        document.body.classList.remove("mobile-search-open");
      }
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("mobile-search-open")) {
      $("#global-search-results")?.classList.add("hidden");
      document.body.classList.remove("mobile-search-open");
      if (document.activeElement === $("#global-wiki-search")) {
        document.activeElement.blur();
      }
    }
  });
  $("#btn-hero-scenes")?.addEventListener("click", () => switchTab("episodes"));
  $("#btn-hero-lobby")?.addEventListener("click", () => switchTab("lobby"));
  $("#btn-hero-audio")?.addEventListener("click", () => switchTab("audio"));
  $("#btn-rail-studio")?.addEventListener("click", () => switchTab("spine"));
  $("#btn-rail-composer")?.addEventListener("click", () => switchTab("scene"));
  $("#btn-rail-lobby")?.addEventListener("click", () => switchTab("lobby"));
  $("#btn-rail-gallery")?.addEventListener("click", () => switchTab("gallery"));
  $("#btn-rail-collectibles")?.addEventListener("click", () => switchTab("collectibles"));
  $("#btn-rail-audio")?.addEventListener("click", () => switchTab("audio"));

  // ==================== 0B. WIKI ENCYCLOPEDIA & ARTICLE VIEW ====================
  function renderHubSidebar() {
    if (!state.index) return;
    const q = state.hubSearch.trim().toLowerCase();
    const teamFilter = state.hubTeam;
    const wrap = $("#hub-list");
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    $("#hub-team-select").classList.toggle("hidden", state.hubMode !== "chars");

    if (state.hubMode === "chars") {
      const list = state.index.characterHubs.filter((h) => {
        if (teamFilter !== "ALL" && h.teamName !== teamFilter) return false;
        if (!q) return true;
        return (
          h.name.toLowerCase().includes(q) ||
          h.teamName.toLowerCase().includes(q) ||
          h.baseId.includes(q) ||
          h.variants.some((v) => v.title.toLowerCase().includes(q))
        );
      });

      let lastTeam = "";
      list.forEach((h) => {
        if (h.teamName !== lastTeam) {
          lastTeam = h.teamName;
          const hdr = document.createElement("div");
          hdr.className = "group-hdr";
          hdr.textContent = lastTeam;
          frag.appendChild(hdr);
        }
        const div = document.createElement("div");
        div.className = `list-row${state.activeHubBaseId === h.baseId ? " active" : ""}`;
        div.style.setProperty("--row-color", h.charColor || h.themeColor || "#0092f8");
        div.innerHTML = `
          <div class="lr-top">
            <span class="lr-title">${escapeHtml(h.name)}</span>
          </div>
          <div class="lr-sub">${escapeHtml(h.teamName || "")}</div>
        `;
        div.addEventListener("click", () => openCharacterHub(h.baseId));
        frag.appendChild(div);
      });
    } else if (state.hubMode === "squads") {
      const byTeam = new Map();
      state.index.characterHubs.forEach((h) => {
        const t = h.teamName || "General";
        if (!byTeam.has(t)) byTeam.set(t, []);
        byTeam.get(t).push(h);
      });
      const rows = Array.from(byTeam.entries()).filter(([t]) => !q || t.toLowerCase().includes(q));
      rows.forEach(([t, mems]) => {
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(t)}</span></div><div class="lr-sub">${mems.map((m) => escapeHtml(m.name)).slice(0, 3).join(", ")}</div>`;
        div.addEventListener("click", () => renderSquadDetailView(t, mems));
        frag.appendChild(div);
      });
    } else if (state.hubMode === "chapters") {
      const chs = state.index.namedCategories.chapters || [];
      const evs = state.index.namedCategories.events || [];

      const cHdr = document.createElement("div");
      cHdr.className = "group-hdr";
      cHdr.textContent = _uiText("chars.storyChapters", "Story Chapters");
      frag.appendChild(cHdr);
      chs.forEach((ch) => {
        if (q && !ch.title.toLowerCase().includes(q) && !ch.subtitle.toLowerCase().includes(q)) return;
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(ch.title)}</span>${ch.code ? `<span class="badge">${escapeHtml(ch.code)}</span>` : ""}</div><div class="lr-sub">${escapeHtml(ch.subtitle)}</div>`;
        div.addEventListener("click", () => renderChapterView(ch));
        frag.appendChild(div);
      });

      const eHdr = document.createElement("div");
      eHdr.className = "group-hdr";
      eHdr.textContent = _uiText("chars.eventsCampaigns", "Events & Campaigns");
      frag.appendChild(eHdr);
      evs.forEach((ev) => {
        if (q && !ev.title.toLowerCase().includes(q)) return;
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(ev.title)}</span><span class="badge">Event</span></div>`;
        div.addEventListener("click", () => renderEventListView(ev));
        frag.appendChild(div);
      });
    } else if (state.hubMode === "talks") {
      const talks = (state.index.talks || []).filter(
        (t) =>
          !q ||
          t.title.toLowerCase().includes(q) ||
          t.preview.toLowerCase().includes(q) ||
          t.id.includes(q)
      );
      talks.slice(0, 260).forEach((t) => {
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(t.title)}</span></div><div class="lr-sub">${escapeHtml(t.preview)}</div>`;
        div.addEventListener("click", () => openSmartDevice({ app: "tweety", talkId: t.id }));
        frag.appendChild(div);
      });
    } else if (state.hubMode === "guides") {
      const dists = state.index.namedCategories.districts || [];
      const guides = (state.index.namedCategories.guides || [])
        .filter((g) => !q || g.title.toLowerCase().includes(q) || g.description.toLowerCase().includes(q))
        .slice()
        .sort((a, b) => (Number(a.rank || 0) - Number(b.rank || 0)) || (a.id - b.id));
      const dHdr = document.createElement("div");
      dHdr.className = "group-hdr";
      dHdr.textContent = "Academy Districts";
      frag.appendChild(dHdr);
      dists.forEach((d) => {
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(d.name)}</span><span class="badge">District ${d.order}</span></div>`;
        div.addEventListener("click", () => renderGuidesLoreView());
        frag.appendChild(div);
      });
      const gHdr = document.createElement("div");
      gHdr.className = "group-hdr";
      gHdr.textContent = "Game Guides & Unlocks";
      frag.appendChild(gHdr);
      guides.forEach((g) => {
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(g.title)}</span><span class="badge">Lv.${g.rank}</span></div><div class="lr-sub">${escapeHtml(g.description)}</div>`;
        div.addEventListener("click", () => renderGuidesLoreView(g));
        frag.appendChild(div);
      });
    } else if (state.hubMode === "npcs") {
      const npcs = state.index.namedCategories.npcs || [];
      const filteredNpcs = npcs.filter(
        (n) => !q || n.name.toLowerCase().includes(q) || n.assetId.toLowerCase().includes(q)
      );
      filteredNpcs.forEach((n) => {
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(n.name || n.assetId)}</span></div><div class="lr-sub">${escapeHtml(n.handle || `${n.spines.length} Spines`)}</div>`;
        div.addEventListener("click", () => renderNpcDetailView(n));
        frag.appendChild(div);
      });
    } else if (state.hubMode === "mecha") {
      const mList = state.index.namedCategories.mecha || [];
      const enemyCount = state.index.namedCategories.enemyCount || 0;
      if (enemyCount > 0) {
        const eRow = document.createElement("div");
        eRow.className = "list-row";
        eRow.innerHTML = `<div class="lr-top"><span class="lr-title">Enemy &amp; Shadow Units</span></div><div class="lr-sub">Enemy portraits &amp; battle models</div>`;
        eRow.addEventListener("click", () => renderEnemiesOverview());
        frag.appendChild(eRow);
      }
      const mHdr = document.createElement("div");
      mHdr.className = "group-hdr";
      mHdr.textContent = "Maze Guarder & Faction Units";
      frag.appendChild(mHdr);
      mList.forEach((m) => {
        if (q && !m.name.toLowerCase().includes(q) && !m.faction.toLowerCase().includes(q)) return;
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(m.name)}</span><span class="badge">${escapeHtml(m.faction)}</span></div><div class="lr-sub">${escapeHtml(m.category)}</div>`;
        div.addEventListener("click", () => renderMechaView());
        frag.appendChild(div);
      });
    } else if (state.hubMode === "ambient") {
      const amb = state.index.namedCategories.ambientSpines || [];
      amb.forEach((sp) => {
        if (q && !sp.key.toLowerCase().includes(q) && !sp.label.toLowerCase().includes(q)) return;
        const div = document.createElement("div");
        div.className = "list-row";
        div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(sp.label)}</span><span class="badge">${escapeHtml(SPINE_ROLE_LABELS[sp.prefix] || sp.category || sp.prefix)}</span></div><div class="lr-sub">${escapeHtml(sp.roleLabel)}</div>`;
        div.addEventListener("click", () => {
          switchTab("spine");
          selectSpine(sp.key);
        });
        frag.appendChild(div);
      });
    }
    wrap.appendChild(frag);
  }

  const VALID_CARD_ATTRS = new Set(["aggressive", "smart", "shy", "cute", "comical", "clever"]);
    // ==================== CARD & MEMORY DETAIL OVERLAYS ====================
    function closeCardDetailModal() {
      $("#card-detail-modal")?.classList.add("hidden");
    }

    function _setupCardDetailMedia({ hub, mediaItems, rar, isMemory }) {
      const sheet = $("#card-detail-modal .card-detail-sheet");
      if (sheet) {
        sheet.style.setProperty("--char-color", hub.charColor || hub.themeColor || "#0092f8");
        sheet.style.setProperty("--char-color-soft", hub.charColorSoft || "#eef6ff");
      }
      const rarEl = $("#cd-modal-rarity");
      const rarImg = $("#cd-modal-rarity-img");
      const validRarImgs = new Set(["r", "sr", "ssr", "ur", "lr"]);
      const rLow = (rar || "SR").toLowerCase();
      if (rarImg && validRarImgs.has(rLow)) {
        rarImg.src = window.GGXCloud.engineUrl(`/engine/UI/rarity_${rLow}_horizontal.png`);
        rarImg.classList.remove("hidden");
        rarEl?.classList.add("hidden");
      } else if (rarEl) {
        rarImg?.classList.add("hidden");
        rarEl.textContent = rar || "CARD";
        rarEl.className = `char-card-rarity ${rLow}`;
        rarEl.classList.remove("hidden");
      }

      const items = (mediaItems || []).filter((x) => x && x.key);
      let activeIdx = 0;
      const applyMediaIdx = (idx) => {
        activeIdx = Math.max(0, Math.min(items.length - 1, idx));
        const cur = items[activeIdx];
        const img = $("#cd-modal-img");
        const trig = $("#cd-art-trigger");
        if (trig) trig.classList.toggle("memory-mode", Boolean(isMemory || cur?.checker));
        if (img) {
          if (cur?.key) img.src = `${window.GGXCloud.imgUrl(cur.key)}`;
          else img.removeAttribute("src");
        }
        const dl = $("#cd-btn-download");
        if (dl) {
          if (cur?.key) {
            const rawUrl = `${window.GGXCloud.imgUrl(cur.key)}`;
            const dlFile = nativeNameFromKey(cur.key, ".png");
            dl.href = rawUrl;
            dl.download = dlFile;
            dl.onclick = (ev) => {
              ev.preventDefault();
              downloadCachedAsset(rawUrl, dlFile, { key: cur.key, kind: "image" });
            };
            dl.classList.remove("hidden");
          } else {
            dl.onclick = null;
            dl.classList.add("hidden");
          }
        }
        $$("#cd-media-tabs .cd-media-tab").forEach((b) =>
          b.classList.toggle("active", Number(b.dataset.idx) === activeIdx)
        );
      };

      const tabsWrap = $("#cd-media-tabs");
      if (tabsWrap) {
        tabsWrap.innerHTML = "";
        tabsWrap.classList.toggle("hidden", items.length <= 1);
        if (items.length > 1) {
          items.forEach((it, idx) => {
            const btn = document.createElement("button");
            btn.className = `cd-media-tab${idx === 0 ? " active" : ""}`;
            btn.dataset.idx = String(idx);
            btn.textContent = it.label;
            btn.addEventListener("click", () => applyMediaIdx(idx));
            tabsWrap.appendChild(btn);
          });
        }
      }

      const openActiveFull = () => {
        const cur = items[activeIdx];
        if (!cur?.key) return;
        openLightbox({
          kind: "image",
          title: cur.lightboxTitle || cur.label,
          subtitle: cur.lightboxSub || "",
          nativeName: nativeNameFromKey(cur.key, ".png"),
          key: cur.key,
          baseId: hub.baseId,
          url: `${window.GGXCloud.imgUrl(cur.key)}`,
        });
      };
      $("#cd-art-trigger").onclick = openActiveFull;
      $("#cd-btn-full-art").onclick = openActiveFull;
      applyMediaIdx(0);
    }

    function findLobbyUnitForCard(dataObj, hubObj) {
      const units = state.index?.lobbyUnits || [];
      if (!units.length) return null;
      const isMemoryCard = Boolean(
        dataObj &&
          (dataObj.isGroupCard ||
            dataObj.artKey ||
            Array.isArray(dataObj.skills) ||
            dataObj.isCharBondMemory !== undefined)
      );
      if (isMemoryCard) {
        if (!dataObj.isGroupCard && dataObj.hcgSpineKey) {
          const hcgHit = units.find((u) => u.spineKey === dataObj.hcgSpineKey);
          if (hcgHit) return hcgHit;
        }
        const artKeys = [dataObj.artKey, dataObj.adultCgKey].filter(Boolean);
        for (const ak of artKeys) {
          const hit = units.find((u) => u.imageKey === ak || u.spineKey === ak);
          if (hit) return hit;
        }
        return null;
      }
      const candKeys = [
        dataObj?.spineCardKey,
        dataObj?.spineStandKey,
        dataObj?.hcgSpineKey,
      ].filter(Boolean);
      for (const ck of candKeys) {
        const hit = units.find((u) => u.spineKey === ck);
        if (hit) return hit;
      }
      const aid = String(dataObj?.assetId || "");
      if (aid) {
        const hit =
          units.find((u) => String(u.charAssetId || "") === aid && u.kind === "sbc") ||
          units.find((u) => String(u.charAssetId || "") === aid);
        if (hit) return hit;
      }
      const staticKeys = [dataObj?.cardArtKey, dataObj?.keyArtKey, dataObj?.adultCgKey].filter(Boolean);
      for (const sk of staticKeys) {
        const hit = units.find((u) => u.imageKey === sk || u.spineKey === sk);
        if (hit) return hit;
      }
      const bid = String(hubObj?.baseId || "");
      if (bid) {
        return (
          units.find((u) => String(u.baseId || "") === bid && u.kind === "sbc") ||
          units.find((u) => String(u.baseId || "") === bid && u.kind === "character") ||
          units.find((u) => String(u.baseId || "") === bid && !u.isStaticArt) ||
          null
        );
      }
      return null;
    }

    function openLobbyForCard(dataObj, hubObj) {
      const unit = findLobbyUnitForCard(dataObj, hubObj);
      if (!unit) {
        switchTab("lobby");
        return;
      }
      state.lobbyInitialized = true;
      state.lobbyKind = unit.kind || "all";
      state.lobbySearch = "";
      const lSearch = $("#lobby-search");
      if (lSearch) lSearch.value = "";
      const lfSel = $("#lobby-filters");
      if (lfSel) lfSel.value = state.lobbyKind;
      if (typeof renderLobbyList === "function") renderLobbyList();
      switchTab("lobby");
      if (typeof selectLobbyUnit === "function") selectLobbyUnit(unit);
    }

    function _renderCardDetailLinks(hub, dataObj, displayTitle) {
      const root = $("#cd-links-groups");
      if (!root) return;
      root.innerHTML = "";

      const makeGroup = (title) => {
        const g = document.createElement("div");
        g.className = "cd-link-group";
        g.innerHTML = `<div class="cd-link-group-title">${escapeHtml(title)}</div>`;
        return g;
      };

      // 1. Linked Stories (Character Story, CG Story, & Card Date Memories)
      const storyId = dataObj.storySceneId || dataObj.episodeSceneId || "";
      const cgStoryId = dataObj.cgStorySceneId || "";
      const storySc = storyId ? state.index?.scenes?.find((s) => s.id === storyId) : null;
      const cgStorySc = cgStoryId ? state.index?.scenes?.find((s) => s.id === cgStoryId) : null;
      const dateEps = Array.isArray(dataObj.dateEpisodes) ? dataObj.dateEpisodes : [];
      if (storySc || cgStorySc || dateEps.length) {
        const grp = makeGroup("Stories & Date Memories");
        const list = document.createElement("div");
        list.className = "cd-story-list";
        const addStoryRow = (tagLabel, isCg, sc, customTitle = "") => {
          if (!sc) return;
          const row = document.createElement("div");
          row.className = "cd-story-row";
          const stTitle = customTitle || dataObj.storyTitle || sc.episodeSubtitle || sc.title || displayTitle;
          const tagCls = isCg ? "cd-badge-cg" : "cd-badge-story";
          const btnCls = isCg ? "cg-btn" : "accent";
          row.innerHTML = `
            <div class="cd-story-meta">
              <span class="${tagCls}">${escapeHtml(tagLabel)}</span>
              <span class="cd-story-title">${escapeHtml(stTitle)}</span>
            </div>
            <button class="btn tiny cd-story-play-btn ${btnCls}">▶ Play</button>
          `;
          row.addEventListener("click", () => {
            closeCardDetailModal();
            state.sceneMode = sc.hasFullScript ? "full" : "all";
            $$("#scene-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.mode === state.sceneMode));
            switchTab("scene");
            renderSceneList();
            openMasterScene(sc);
          });
          list.appendChild(row);
        };
        addStoryRow("Story", false, storySc);
        addStoryRow("CG Story", true, cgStorySc);
        dateEps.forEach((dep, idx) => {
          const dSc = state.index?.scenes?.find((s) => s.id === dep.sceneId);
          if (dSc) addStoryRow(`Date ${dep.dateOrder || idx + 1}`, false, dSc, dep.title);
        });
        grp.appendChild(list);
        root.appendChild(grp);
      }

      // 2. Artwork & H-CG
      const artPills = [];
      if (dataObj.keyArtKey) {
        artPills.push({
          label: "Key Art",
          cls: "",
          fn: () =>
            openLightbox({
              kind: "image",
              title: `${hub.name} — ${displayTitle} (Key Art)`,
              subtitle: hub.teamName || "",
              nativeName: nativeNameFromKey(dataObj.keyArtKey, ".png"),
              key: dataObj.keyArtKey,
              baseId: hub.baseId,
              url: `${window.GGXCloud.imgUrl(dataObj.keyArtKey)}`,
            }),
        });
      }
      if (dataObj.adultCgKey) {
        artPills.push({
          label: "H-CG Still",
          cls: "pink",
          fn: () =>
            openLightbox({
              kind: "image",
              title: `${hub.name} — ${displayTitle} (H-CG)`,
              subtitle: dataObj.storyTitle || hub.teamName || "",
              nativeName: nativeNameFromKey(dataObj.adultCgKey, ".png"),
              key: dataObj.adultCgKey,
              baseId: hub.baseId,
              url: `${window.GGXCloud.imgUrl(dataObj.adultCgKey)}`,
            }),
        });
      }
      const galKey = dataObj.artKey || dataObj.cardArtKey || dataObj.keyArtKey || dataObj.adultCgKey || "";
      const galItem = galKey ? state.index?.illustrations?.find((it) => it.key === galKey) : null;
      if (galItem) {
        artPills.push({
          label: "View in Gallery",
          cls: "accent",
          fn: () => {
            closeCardDetailModal();
            const qVal = displayTitle || galKey;
            state.galleryGroup = "all1080";
            state.gallerySubGroup = "ALL";
            state.galleryLimit = 80;
            state.gallerySearch = qVal;
            if (galItem.isAdult && !state.galleryShowAdult) {
              state.galleryShowAdult = true;
              const chk = $("#chk-gallery-adult");
              if (chk) chk.checked = true;
            }
            const gSearch = $("#gallery-search");
            if (gSearch) gSearch.value = qVal;
            $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.group === "all1080"));
            switchTab("gallery");
            const gGrid = $("#gallery-grid");
            if (gGrid) gGrid.scrollTop = 0;
          },
        });
      }
      if (artPills.length) {
        const grp = makeGroup("Artwork & H-CG");
        const pillsRow = document.createElement("div");
        pillsRow.className = "cd-link-pills";
        artPills.forEach((p) => {
          const b = document.createElement("button");
          b.className = `btn small ${p.cls}`;
          b.textContent = p.label;
          b.addEventListener("click", p.fn);
          pillsRow.appendChild(b);
        });
        grp.appendChild(pillsRow);
        root.appendChild(grp);
      }

      // 3. Spine Models & Lobby Shortcut
      const lobbyUnit = findLobbyUnitForCard(dataObj, hub);
      const hcgKeys = Array.from(
        new Set(
          (Array.isArray(dataObj.hcgSpineKeys) && dataObj.hcgSpineKeys.length
            ? dataObj.hcgSpineKeys
            : dataObj.hcgSpineKey
              ? [dataObj.hcgSpineKey]
              : []
          ).filter(Boolean)
        )
      );
      const spineDefs = [
        ["Card Spine", dataObj.spineCardKey, "accent"],
        ["Standing Spine", dataObj.spineStandKey, "primary"],
        ["Skill Cut-In", dataObj.spineSkillKey, "pink"],
        ["Cockpit Spine", dataObj.spineCockpitKey, ""],
        ["MG Spine", dataObj.spineSdKey, ""],
        ...hcgKeys.map((hk, idx) => [hcgKeys.length > 1 ? `H-CG Spine ${idx + 1}` : "H-CG Spine", hk, "pink"]),
      ].filter(([, key]) => Boolean(key));
      if (spineDefs.length || lobbyUnit) {
        const grp = makeGroup("Spine Models & Lobby");
        const pillsRow = document.createElement("div");
        pillsRow.className = "cd-link-pills";
        if (lobbyUnit) {
          const lbBtn = document.createElement("button");
          lbBtn.className = "btn small hero-lobby";
          lbBtn.textContent = _uiText("spine.openInLobby", "Open in Lobby");
          lbBtn.addEventListener("click", () => {
            closeCardDetailModal();
            openLobbyForCard(dataObj, hub);
          });
          pillsRow.appendChild(lbBtn);
        }
        spineDefs.forEach(([lbl, spKey, cls]) => {
          const b = document.createElement("button");
          b.className = `btn small ${cls}`;
          b.textContent = lbl;
          b.addEventListener("click", () => {
            closeCardDetailModal();
            switchTab("spine");
            selectSpine(spKey);
          });
          pillsRow.appendChild(b);
        });
        grp.appendChild(pillsRow);
        root.appendChild(grp);
      }
    }

    function openCharacterCardDetail(hub, v) {
      const modal = $("#card-detail-modal");
      if (!modal) return;
      const artKey = v.cardArtKey || v.portraitKey || hub.coverImage || "";
      const rar = (v.rarity || "SR").toUpperCase();
      $("#cd-modal-title").textContent = `${hub.name} — ${v.title}`;
      $("#cd-modal-sub").textContent = `${hub.teamName || hub.name} · ${rar}`;

      const mediaItems = [];
      if (artKey) mediaItems.push({ label: "Card Art", key: artKey, checker: false, lightboxTitle: `${hub.name} — ${v.title} [${rar}]`, lightboxSub: hub.teamName || "" });
      if (v.keyArtKey && v.keyArtKey !== artKey) mediaItems.push({ label: "Key Art", key: v.keyArtKey, checker: true, lightboxTitle: `${hub.name} — ${v.title} (Key Art)`, lightboxSub: hub.teamName || "" });
      if (v.adultCgKey) mediaItems.push({ label: "H-CG", key: v.adultCgKey, checker: true, lightboxTitle: `${hub.name} — ${v.title} (H-CG)`, lightboxSub: v.storyTitle || hub.teamName || "" });
      _setupCardDetailMedia({ hub, mediaItems, rar, isMemory: false });

      const attrLow = (v.attribute || "").toLowerCase();
      const attrIco = VALID_CARD_ATTRS.has(attrLow)
        ? `<img crossorigin="anonymous" class="attr-icon" src="${window.GGXCloud.imgUrl(`Local/Ui Textures/attribute_${attrLow}.png`)}" alt="" />`
        : "";
      const rarLow = rar.toLowerCase();
      const rarBadge = ["r", "sr", "ssr", "ur", "lr"].includes(rarLow)
        ? `<img class="cd-rarity-inline-img" src="${window.GGXCloud.engineUrl(`/engine/UI/rarity_${escapeHtml(rarLow)}_horizontal.png`)}" alt="${escapeHtml(rar)}" />`
        : `<span class="cd-badge-rar rar-${escapeHtml(rarLow)}">${escapeHtml(rar)}</span>`;
      $("#cd-heroine-head").innerHTML = `
        ${rarBadge}
        <strong style="font-size:17px;color:var(--navy);">${escapeHtml(v.title)}</strong>
      `;
      $("#cd-tags-row").innerHTML = [
        v.attribute ? `<span class="cd-tag">${attrIco}${escapeHtml(v.attribute)}</span>` : "",
        v.combatType ? `<span class="cd-tag">${escapeHtml(v.combatType)}</span>` : "",
        v.role ? `<span class="cd-tag">${escapeHtml(v.role)}</span>` : "",
        v.position ? `<span class="cd-tag">${escapeHtml(v.position)}</span>` : "",
      ].filter(Boolean).join("");

      const stSec = $("#cd-stats-section");
      if (v.stats) {
        stSec.classList.remove("hidden");
        stSec.innerHTML = `
          <div class="cd-section-label">Stats</div>
          <div class="cd-stats-grid">
            <div class="cd-stat-box"><span class="cd-stat-k">POWER</span><span class="cd-stat-v">${v.stats.powerBase.toLocaleString()} → ${v.stats.powerMax.toLocaleString()}</span></div>
            <div class="cd-stat-box"><span class="cd-stat-k">HP</span><span class="cd-stat-v">${v.stats.hpBase.toLocaleString()} → ${v.stats.hpMax.toLocaleString()}</span></div>
            <div class="cd-stat-box"><span class="cd-stat-k">ATK</span><span class="cd-stat-v">${v.stats.atkBase.toLocaleString()} → ${v.stats.atkMax.toLocaleString()}</span></div>
            <div class="cd-stat-box"><span class="cd-stat-k">DEF</span><span class="cd-stat-v">${v.stats.defBase.toLocaleString()} → ${v.stats.defMax.toLocaleString()}</span></div>
            <div class="cd-stat-box"><span class="cd-stat-k">SPD</span><span class="cd-stat-v">${v.stats.spdBase.toLocaleString()} → ${v.stats.spdMax.toLocaleString()}</span></div>
          </div>
        `;
      } else {
        stSec.classList.add("hidden");
      }

      $("#cd-quote-section")?.classList.add("hidden");
      _renderCardDetailLinks(hub, v, v.title);
      modal.classList.remove("hidden");
    }

    function openMemoryCardDetail(hub, mc) {
      const modal = $("#card-detail-modal");
      if (!modal || !mc) return;
      const isGroup = Boolean(mc.isGroupCard && mc.groupTeamName);
      const safeHub = isGroup
        ? {
            baseId: "",
            name: mc.groupTeamName,
            teamName: mc.groupTeamName,
            charColor: hub?.charColor || "#0086ee",
            charColorSoft: hub?.charColorSoft || "#eef6ff",
          }
        : (hub || {
            baseId: (Array.isArray(mc.baseIds) && mc.baseIds[0]) || "",
            name: "Memory Archive",
            teamName: mc.storyTitle || "—",
            charColor: "#0086ee",
            charColorSoft: "#eef6ff",
          });
      const hubsList = state.index?.characterHubs || [];
      const ownerBids = Array.isArray(mc.baseIds) ? mc.baseIds.map(String) : [];
      const ownerHubs = ownerBids
        .map((bid) => hubsList.find((h) => String(h.baseId) === bid))
        .filter(Boolean);
      const isMultiOwner = !isGroup && (Boolean(mc.duoLabel) || ownerHubs.length > 1);
      const ownerDisplayName = isGroup
        ? mc.groupTeamName
        : (mc.duoLabel
            || (ownerHubs.length > 1
              ? ownerHubs.map((h) => h.name).join(" & ")
              : (ownerHubs[0]?.name || hub?.name || "")));
      const rar = (mc.rarityLabel || ({ 1: "SR", 2: "SSR", 3: "SSR" }[Number(mc.rarity)] || "SR")).toUpperCase();
      const squadMemLbl = _uiText("card.squadMemory", "Squad Memory");
      const memCardLbl = _uiText("card.memoryCard", "Memory Card");
      $("#cd-modal-title").textContent = isGroup ? `${mc.title} — ${squadMemLbl}` : `${mc.title} — ${memCardLbl}`;
      $("#cd-modal-sub").textContent = ownerDisplayName
        ? `${ownerDisplayName} · ${rar}`
        : `${memCardLbl} · ${rar}`;

      const mediaItems = [];
      const ownerPrefix = ownerDisplayName;
      if (mc.artKey) mediaItems.push({ label: _uiText("card.memoryArt", "Memory Art"), key: mc.artKey, checker: true, lightboxTitle: ownerPrefix ? `${ownerPrefix} — ${mc.title}` : mc.title, lightboxSub: safeHub.teamName || "" });
      if (mc.adultCgKey) mediaItems.push({ label: "H-CG", key: mc.adultCgKey, checker: true, lightboxTitle: ownerPrefix ? `${ownerPrefix} — ${mc.title} (H-CG)` : `${mc.title} (H-CG)`, lightboxSub: mc.storyTitle || safeHub.teamName || "" });
      _setupCardDetailMedia({ hub: safeHub, mediaItems, rar, isMemory: true });

      const mcRarLow = rar.toLowerCase();
      const mcRarBadge = ["r", "sr", "ssr", "ur", "lr"].includes(mcRarLow)
        ? `<img class="cd-rarity-inline-img" src="${window.GGXCloud.engineUrl(`/engine/UI/rarity_${escapeHtml(mcRarLow)}_horizontal.png`)}" alt="${escapeHtml(rar)}" />`
        : `<span class="cd-badge-rar rar-${escapeHtml(mcRarLow)}">${escapeHtml(rar)}</span>`;
      $("#cd-heroine-head").innerHTML = `
        <span class="cd-badge-story">${escapeHtml(isGroup ? squadMemLbl : memCardLbl)}</span>
        ${mcRarBadge}
        <strong style="font-size:17px;color:var(--navy);">${escapeHtml(mc.title)}</strong>
      `;
      const tags = [];
      if (isGroup) {
        tags.push(`<span class="cd-tag">${escapeHtml(mc.groupTeamName)}</span>`);
        tags.push(`<span class="cd-tag">${escapeHtml(squadMemLbl)}</span>`);
      } else if (isMultiOwner) {
        if (ownerHubs.length) {
          ownerHubs.forEach((oh) => tags.push(`<span class="cd-tag">${escapeHtml(oh.name)}</span>`));
        } else if (mc.duoLabel) {
          tags.push(`<span class="cd-tag">${escapeHtml(mc.duoLabel)}</span>`);
        }
        tags.push(`<span class="cd-tag">${escapeHtml(_uiText("card.duoMemory", "Duo Memory"))}</span>`);
      } else if (ownerHubs[0] || hub) {
        tags.push(`<span class="cd-tag">${escapeHtml((ownerHubs[0] || hub).name)}</span>`);
      } else {
        tags.push(`<span class="cd-tag">${escapeHtml(_uiText("card.charNone", "Character: —"))}</span>`);
      }
      if (mc.id) tags.push(`<span class="cd-tag">ID ${escapeHtml(String(mc.id))}</span>`);
      if (mc.isCharBondMemory) tags.push(`<span class="cd-tag">${escapeHtml(_uiText("card.charBond", "Character Bond"))}</span>`);
      $("#cd-tags-row").innerHTML = tags.join("");

      const stSec = $("#cd-stats-section");
      const skills = Array.isArray(mc.skills) ? mc.skills : [];
      const traits = Array.isArray(mc.traits) ? mc.traits : [];
      if (stSec && (skills.length || traits.length)) {
        stSec.classList.remove("hidden");
        const parts = [`<div class="cd-section-label">${escapeHtml(_uiText("card.memorySkills", "Memory Skills & Effects"))}</div><div class="cd-mc-skills-list">`];
        skills.forEach((sk, i) => {
          parts.push(`
            <div class="cd-mc-skill-card">
              <div class="cd-mc-skill-head">
                <span class="cd-mc-skill-slot">${escapeHtml(_uiText("card.skillSlot", "Skill {num}", { num: String(sk.slot || i + 1) }))}</span>
                <span class="cd-mc-skill-name">${escapeHtml(sk.name || _uiText("card.memorySkill", "Memory Skill"))}</span>
              </div>
              <p class="cd-mc-skill-desc">${escapeHtml(sk.description || "")}</p>
            </div>
          `);
        });
        traits.forEach((tr) => {
          const desc = tr.descriptionMax
            ? `${tr.description}\n${_uiText("card.maxPrefix", "Max")}: ${tr.descriptionMax}`
            : (tr.description || "");
          parts.push(`
            <div class="cd-mc-skill-card trait">
              <div class="cd-mc-skill-head">
                <span class="cd-mc-skill-slot">${escapeHtml(_uiText("card.fieldEffect", "Field Effect"))}</span>
                <span class="cd-mc-skill-name">${escapeHtml(tr.name || _uiText("card.effect", "Effect"))}</span>
              </div>
              <p class="cd-mc-skill-desc">${escapeHtml(desc)}</p>
            </div>
          `);
        });
        parts.push(`</div>`);
        stSec.innerHTML = parts.join("");
      } else {
        stSec?.classList.add("hidden");
      }

      const qSec = $("#cd-quote-section");
      if (mc.quote) {
        qSec.classList.remove("hidden");
        qSec.innerHTML = `<div class="cd-section-label">${escapeHtml(_uiText("card.memoryQuote", "Memory Quote"))}</div><p class="cd-quote-text">${escapeHtml(mc.quote)}</p>`;
      } else {
        qSec.classList.add("hidden");
      }

      _renderCardDetailLinks(safeHub, mc, mc.title);
      modal.classList.remove("hidden");
    }

    $("#cd-btn-close")?.addEventListener("click", closeCardDetailModal);
    $("#cd-close-bg")?.addEventListener("click", closeCardDetailModal);


  function openCharacterHub(baseId, scrollTop = true) {
    _ensureCharactersSelectors();
    _lazyTabsReady.characters = true;
    state.activeHubBaseId = baseId;
    _activeCharView = { kind: "hub", baseId, teamName: "" };
    _scheduleHistoryPush();
    renderHubSidebar();
    const hub = state.index.characterHubs.find((h) => h.baseId === baseId);
    if (!hub) return;
    if (window.GGXCloud && typeof window.GGXCloud.preloadImages === "function") {
      const hubKeys = [];
      for (const i of hub.illustrations || []) if (i?.key) hubKeys.push(i.key);
      for (const v of hub.variants || []) {
        if (v?.iconKey) hubKeys.push(v.iconKey);
        if (v?.cardArtKey) hubKeys.push(v.cardArtKey);
        if (v?.portraitKey) hubKeys.push(v.portraitKey);
        if (v?.keyArtKey) hubKeys.push(v.keyArtKey);
        if (v?.adultCgKey) hubKeys.push(v.adultCgKey);
      }
      for (const m of hub.memoryCards || []) {
        if (m?.artKey) hubKeys.push(m.artKey);
        if (m?.adultCgKey) hubKeys.push(m.adultCgKey);
      }
      window.GGXCloud.preloadImages(hubKeys);
    }

    const squadMembers = state.index.characterHubs.filter((h) => h.teamName === hub.teamName);
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("nav.characters", "Characters"), onClick: () => openWikiDirectoryMode("chars", "ALL") },
      { label: hub.teamName || _uiText("chars.bio.team", "Squad"), onClick: () => renderSquadDetailView(hub.teamName, squadMembers) },
      { label: hub.name },
    ]);

    const pickRandomFromPool = (pool, excludeKey = null) => {
      if (!pool.length) return null;
      if (pool.length === 1) return pool[0];
      const candidates = excludeKey ? pool.filter((i) => i.key !== excludeKey) : pool;
      const src = candidates.length ? candidates : pool;
      return src[Math.floor(Math.random() * src.length)];
    };
    const keyArtPool = hub.illustrations.filter((i) => i.prefix === "TMB" && i.group === "char");
    const pickRandomKeyArt = (excludeKey = null) => pickRandomFromPool(keyArtPool, excludeKey);
    const keyArt = pickRandomKeyArt();
    const portraitArt =
      (hub.coverImage && hub.illustrations.find((i) => i.key === hub.coverImage && i.prefix === "ICV")) ||
      hub.illustrations.find((i) => i.prefix === "ICV");
    const tcbxPool = hub.illustrations.filter((i) => i.prefix === "TCBX");
    const tmcbPool = hub.illustrations.filter((i) => i.prefix === "TMCB");
    const cgPool = tcbxPool.length ? tcbxPool : tmcbPool;
    const pickRandomCg = (excludeKey = null) => pickRandomFromPool(cgPool, excludeKey);
    const cgArt = pickRandomCg();
    const mediaTabs = [
      portraitArt && { label: _uiText("chars.media.portrait", "Portrait"), key: portraitArt.key, isPort: true },
      keyArt && { label: "Key Art", key: keyArt.key, isPort: false, isRandomKeyArt: true },
      cgArt && { label: tcbxPool.length ? "CG" : _uiText("chars.media.memory", "Memory"), key: cgArt.key, isPort: false, isRandomCg: true },
    ].filter(Boolean);
    if (!mediaTabs.length && hub.coverImage) {
      mediaTabs.push({ label: _uiText("chars.media.portrait", "Portrait"), key: hub.coverImage, isPort: hub.coverImage.startsWith("ICV/") });
    }

    const totalVoices = hub.voiceBanks.reduce((a, b) => a + (b.count || 0), 0) + hub.sfxKeys.length;
    const totalScenes = hub.homeScenarios.length + hub.scenes.length;

    const root = $("#hub-detail-content");
    if (scrollTop) _scrollHubTop();
    const charAccent = hub.charColor || hub.themeColor || "#0092f8";
    const charSoft = hub.charColorSoft || "#eef6ff";
    _applyHubTheme(charAccent, charSoft);

    const profileFacts = [
      { label: _uiText("chars.bio.team", "Team"), val: hub.teamName || "—" },
      hub.schoolName ? { label: _uiText("chars.bio.school", "School"), val: hub.schoolName } : null,
      hub.birthday ? { label: _uiText("chars.bio.birthday", "Birthday"), val: hub.birthday } : null,
      hub.height ? { label: _uiText("chars.bio.height", "Height"), val: `${hub.height} cm` } : null,
      hub.birthPlace ? { label: _uiText("chars.bio.origin", "Origin"), val: hub.birthPlace } : null,
      hub.hobby ? { label: _uiText("chars.bio.hobbies", "Hobbies"), val: hub.hobby } : null,
      hub.favorite ? { label: _uiText("chars.bio.likes", "Likes"), val: hub.favorite } : null,
    ].filter(Boolean);
    const factsHtml = profileFacts
      .map((f, idx) => {
        const isLastOdd = profileFacts.length % 2 === 1 && idx === profileFacts.length - 1;
        return `<div class="portal-fact-cell${isLastOdd ? " wide" : ""}"><span class="portal-spec-pill">${escapeHtml(f.label)}</span><span class="portal-fact-val">${escapeHtml(f.val)}</span></div>`;
      })
      .join("");

    root.innerHTML = `
      <div class="wiki-main-col" style="--squad-color: ${escapeHtml(hub.themeColor || "#0092f8")}; --char-color: ${escapeHtml(charAccent)}; --char-color-soft: ${escapeHtml(charSoft)}">
        <section class="portal-hero">
          <div class="portal-stage-col">
            <div class="portal-art-stage${mediaTabs[0]?.isPort ? "" : " cg-mode"}" id="infobox-media-box" title="${escapeHtml(_uiText("chars.viewFullArt", "View Full Artwork"))}">
              ${mediaTabs[0] ? `<img crossorigin="anonymous" id="infobox-img" src="${window.GGXCloud.imgUrl(mediaTabs[0].key)}" alt="${escapeHtml(hub.name)}" />` : ""}
            </div>
            ${mediaTabs.length > 1 ? `<div class="portal-art-tabs" id="infobox-media-tabs">${mediaTabs.map((mt, idx) => `<button class="portal-art-tab${idx === 0 ? " active" : ""}" data-idx="${idx}">${escapeHtml(mt.label)}</button>`).join("")}</div>` : ""}
          </div>
          <div class="portal-profile-card">
            <div class="portal-card-head">
              ${hub.emblemKey ? `<img crossorigin="anonymous" class="squad-emblem-ico portal-group-ico-hero" src="${window.GGXCloud.imgUrl(hub.emblemKey)}" alt="" />` : ""}
              <div class="portal-card-head-main">
                <div class="portal-card-title">${escapeHtml(hub.name)}</div>
                <div class="portal-card-sub">
                  <span>${hub.nameRuby && hub.nameRuby !== hub.name ? `${escapeHtml(hub.nameRuby)} · ` : ""}${escapeHtml(hub.teamName)}${hub.schoolName ? ` · ${escapeHtml(hub.schoolName)} Academy` : ""}</span>
                </div>
              </div>
            </div>
            <div class="portal-facts-grid">${factsHtml}</div>
            <div class="portal-bio-box">
              <div class="portal-bio-scroll">${escapeHtml(hub.bio || _uiText("chars.noBio", "No profile biography available."))}</div>
            </div>
          </div>
        </section>

        <nav class="profile-jump-bar" id="profile-jump-bar">
          <button class="jump-pill" data-target="sec-variants">${escapeHtml(_uiText("chars.tab.cards", "Cards"))}</button>
          <button class="jump-pill" data-target="sec-models">${escapeHtml(_uiText("chars.tab.spines", "Spine Models"))}</button>
          <button class="jump-pill" data-target="sec-artwork">${escapeHtml(_uiText("chars.tab.gallery", "Gallery"))}</button>
          <button class="jump-pill" data-target="sec-scenes">${escapeHtml(_uiText("chars.tab.scenes", "Scenes"))}</button>
          <button class="jump-pill" data-target="sec-talks">${escapeHtml(_uiText("chars.tab.talks", "Tweety Talks"))}</button>
          <button class="jump-pill" data-target="sec-voices">${escapeHtml(_uiText("chars.tab.voices", "Voices & SFX"))}</button>
        </nav>

        <section id="sec-variants">
          <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.sec.cards", "Character Cards"))}</span></h3>
          <div class="char-cards-grid" id="hub-cards-grid"></div>
          <div id="hub-memory-cards-wrap"></div>
        </section>

        <section id="sec-models">
          <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.sec.spines", "Spine Models"))}</span></h3>
          <div class="hub-cards" id="hub-spines-grid"></div>
        </section>

        <section id="sec-artwork">
          <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.sec.gallery", "Gallery"))}</span></h3>
          <div id="hub-art-sections"></div>
        </section>

        <section id="sec-scenes">
          <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.sec.scenes", "Scenes & Talk"))}</span></h3>
          <div class="wiki-table-wrap">
            <table class="wiki-table hub-equal-table" id="hub-scenes-table">
              <colgroup>
                <col style="width:112px" />
                <col />
                <col style="width:144px" />
                <col style="width:92px" />
              </colgroup>
              <thead><tr><th>${escapeHtml(_uiText("chars.tbl.category", "Category"))}</th><th>${escapeHtml(_uiText("chars.tbl.title", "Title"))}</th><th class="num">${escapeHtml(_uiText("chars.tbl.content", "Content"))}</th><th class="act">${escapeHtml(_uiText("chars.tbl.action", "Action"))}</th></tr></thead>
              <tbody></tbody>
            </table>
          </div>
        </section>

        <section id="sec-talks">
          <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.tab.talks", "Tweety Talks"))}</span></h3>
          <div class="hub-cards" id="hub-talks-grid"></div>
        </section>

        <section id="sec-voices">
          <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.tab.voices", "Voices & SFX"))}</span></h3>
          <div class="chips" id="hub-voice-bucket-tabs" style="margin-bottom:8px"></div>
          <div class="hub-voice-banks" id="hub-voices-wrap"></div>
        </section>
      </div>
    `;

    // Wire Profile Section Jump Bar (stateless jump buttons)
    $$("#profile-jump-bar .jump-pill").forEach((el) => {
      el.addEventListener("click", () => {
        const sec = document.getElementById(el.dataset.target);
        if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });

    // Wire Infobox Media Switcher
    if (mediaTabs.length) {
      let activeMt = mediaTabs[0];
      $$("#infobox-media-tabs .portal-art-tab").forEach((tabBtn) => {
        tabBtn.addEventListener("click", () => {
          const mt = mediaTabs[Number(tabBtn.dataset.idx)];
          if (!mt) return;
          if (mt.isRandomKeyArt && keyArtPool.length) {
            const picked = pickRandomKeyArt(mt.key);
            if (picked) mt.key = picked.key;
          }
          if (mt.isRandomCg && cgPool.length) {
            const picked = pickRandomCg(mt.key);
            if (picked) mt.key = picked.key;
          }
          activeMt = mt;
          $$("#infobox-media-tabs .portal-art-tab").forEach((b) => b.classList.toggle("active", b === tabBtn));
          const box = $("#infobox-media-box");
          box.classList.toggle("cg-mode", !mt.isPort);
          $("#infobox-img").src = `${window.GGXCloud.imgUrl(mt.key)}`;
        });
      });
      $("#infobox-media-box").addEventListener("click", () => {
        if (!activeMt) return;
        openLightbox({
          kind: "image",
          title: `${hub.name} (${activeMt.label})`,
          subtitle: activeMt.key,
          nativeName: nativeNameFromKey(activeMt.key, ".png"),
          key: activeMt.key,
          baseId: hub.baseId,
          url: `${window.GGXCloud.imgUrl(activeMt.key)}`,
        });
      });
    }

    // §1 Visual Character Cards Showcase & Memory Cards
    const cardsGrid = $("#hub-cards-grid");
    const validAttrs = new Set(["aggressive", "smart", "shy", "cute", "comical", "clever"]);
    const validRarBadges = new Set(["r", "sr", "ssr", "ur", "lr"]);
    hub.variants.forEach((v) => {
      const card = document.createElement("div");
      const rLow = (v.rarity || "sr").toLowerCase();
      card.className = `char-card rarity-${rLow}`;
      const artKey = v.cardArtKey || v.portraitKey || hub.coverImage || "";
      const attrLow = (v.attribute || "").toLowerCase();
      const attrClass = validAttrs.has(attrLow) ? ` attr-${attrLow}` : " attr-cute";
      const attrBadge = validAttrs.has(attrLow)
        ? `<span class="attr-badge"><img crossorigin="anonymous" class="attr-icon" src="${window.GGXCloud.imgUrl(`Local/Ui Textures/attribute_${attrLow}.png`)}" alt="${escapeHtml(v.attribute)}" />${escapeHtml(v.attribute)}</span>`
        : escapeHtml(v.attribute || "—");
      const rarityBadgeHtml = validRarBadges.has(rLow)
        ? `<img class="char-card-rarity-img" src="${window.GGXCloud.engineUrl(`/engine/UI/rarity_${escapeHtml(rLow)}_horizontal.png`)}" alt="${escapeHtml(v.rarity || "")}" />`
        : `<span class="char-card-rarity ${escapeHtml(rLow)}">${escapeHtml(v.rarity || "CARD")}</span>`;
      const st = v.stats;
      const statsHtml = st
        ? `<div class="char-card-stats">
            <div class="cc-stat"><span class="cc-stat-k">Power</span><span class="cc-stat-v">${st.powerMax.toLocaleString()}</span></div>
            <div class="cc-stat"><span class="cc-stat-k">HP</span><span class="cc-stat-v">${st.hpMax.toLocaleString()}</span></div>
            <div class="cc-stat"><span class="cc-stat-k">ATK</span><span class="cc-stat-v">${st.atkMax.toLocaleString()}</span></div>
            <div class="cc-stat"><span class="cc-stat-k">DEF</span><span class="cc-stat-v">${st.defMax.toLocaleString()}</span></div>
          </div>`
        : "";

      const actionButtons = [];
      if (artKey) actionButtons.push(`<button class="btn tiny" data-act="detail">Details</button>`);
      if (findLobbyUnitForCard(v, hub)) actionButtons.push(`<button class="btn tiny lobby-btn" data-act="lobby">Lobby</button>`);
      if (v.spineCardKey) actionButtons.push(`<button class="btn tiny accent" data-act="spine" data-key="${escapeHtml(v.spineCardKey)}">Card</button>`);
      if (v.spineStandKey) actionButtons.push(`<button class="btn tiny" data-act="spine" data-key="${escapeHtml(v.spineStandKey)}">Stand</button>`);
      if (v.spineSkillKey) actionButtons.push(`<button class="btn tiny pink" data-act="spine" data-key="${escapeHtml(v.spineSkillKey)}">Skill</button>`);
      if (v.spineCockpitKey) actionButtons.push(`<button class="btn tiny" data-act="spine" data-key="${escapeHtml(v.spineCockpitKey)}">Cockpit</button>`);
      if (v.spineSdKey) actionButtons.push(`<button class="btn tiny" data-act="spine" data-key="${escapeHtml(v.spineSdKey)}">MG</button>`);

      card.innerHTML = `
        <div class="char-card-media${attrClass}">
          ${artKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(artKey)}" alt="${escapeHtml(v.title)}" />` : ""}
          ${rarityBadgeHtml}
          ${v.duoLabel ? `<span class="char-card-duo-badge">${escapeHtml(v.duoLabel)}</span>` : ""}
        </div>
        <div class="char-card-body">
          <div class="char-card-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</div>
          <div class="char-card-meta">
            ${attrBadge}
            <span>${escapeHtml(v.combatType || "—")}</span>
            <span>· ${escapeHtml(v.role || "—")}</span>
            <span>· ${escapeHtml(v.position || "—")}</span>
          </div>
          ${statsHtml}
          <div class="char-card-actions">${actionButtons.join("")}</div>
        </div>
      `;
      card.addEventListener("click", () => openCharacterCardDetail(hub, v));
      card.querySelectorAll("button[data-act]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const actType = btn.dataset.act;
          const k = btn.dataset.key;
          if (actType === "detail") {
            openCharacterCardDetail(hub, v);
          } else if (actType === "lobby") {
            openLobbyForCard(v, hub);
          } else if (actType === "spine") {
            switchTab("spine");
            selectSpine(k);
          }
        });
      });
      cardsGrid.appendChild(card);
    });

    const mcWrap = $("#hub-memory-cards-wrap");
    const memCards = hub.memoryCards || [];
    if (mcWrap && memCards.length) {
      const sh = document.createElement("div");
      sh.className = "wiki-subhead";
      sh.textContent = _uiText("ep.memoryCards", "Memory Cards");
      mcWrap.appendChild(sh);
      const mcGrid = document.createElement("div");
      mcGrid.className = "hub-art-grid";
      memCards.forEach((mc) => {
        const card = document.createElement("div");
        const rarLbl = (mc.rarityLabel || ({ 1: "SR", 2: "SSR", 3: "SSR" }[Number(mc.rarity)] || "SR")).toUpperCase();
        const rar = rarLbl.toLowerCase();
        card.className = "hub-art-card";
        const mcRarBadgeHtml = validRarBadges.has(rar)
          ? `<img class="char-card-rarity-img" src="${window.GGXCloud.engineUrl(`/engine/UI/rarity_${escapeHtml(rar)}_horizontal.png`)}" alt="${escapeHtml(rarLbl)}" />`
          : `<span class="char-card-rarity ${escapeHtml(rar)}">${escapeHtml(rarLbl)}</span>`;
        card.innerHTML = `
          <div class="hub-art-thumb">
            <img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(mc.artKey)}" alt="${escapeHtml(mc.title)}" />
            ${mcRarBadgeHtml}
            ${mc.duoLabel ? `<span class="char-card-duo-badge">${escapeHtml(mc.duoLabel)}</span>` : ""}
          </div>
          <div class="gal-info">
            <div class="gal-title">${escapeHtml(mc.title)}</div>
            ${mc.quote ? `<div class="mem-card-quote">${escapeHtml(mc.quote)}</div>` : ""}
            <div class="mem-card-foot">
              <span class="tile-meta">${escapeHtml(_uiText("card.clickDetails", "Click for details"))}</span>
              <span class="row" style="gap:4px">
                ${mc.hcgSpineKey || mc.adultCgKey ? `<span class="badge r18">H-CG</span>` : ""}
                ${mc.spineCardKey || mc.hcgSpineKey ? `<span class="badge accent">Spine</span>` : ""}
                ${mc.isGroupCard ? `<span class="badge accent">${escapeHtml(mc.groupTeamName || _uiText("chars.bio.team", "Squad"))}</span><span class="badge pink">${escapeHtml(_uiText("card.squadMemory", "Squad Memory"))}</span>` : `<span class="badge pink">${escapeHtml(_uiText("chars.media.memory", "Memory"))}</span>`}
              </span>
            </div>
          </div>
        `;
        card.addEventListener("click", () => openMemoryCardDetail(hub, mc));
        mcGrid.appendChild(card);
      });
      mcWrap.appendChild(mcGrid);
    }

    // §2 Spine cards (no static preview thumbnails — Spine renders differ from static card images)
    const spGrid = $("#hub-spines-grid");
    hub.spines.forEach((sp) => {
      const card = document.createElement("div");
      card.className = "hub-card";
      const roleTxt = SPINE_ROLE_LABELS[sp.prefix] || sp.category;
      const cleanSub = (sp.subtitle || "").replace(/^([A-Z]+)\s*·\s*/i, "");
      card.innerHTML = `
        <div class="lr-top">
          <span class="hub-card-title">${escapeHtml(sp.category)}</span>
          <span class="badge ${sp.isAdult ? "r18" : ""}">${escapeHtml(roleTxt)}</span>
        </div>
        <div class="hub-card-sub">${escapeHtml(cleanSub || sp.label)}${sp.duoLabel ? ` · ${escapeHtml(sp.duoLabel)}` : ""}</div>
        <div class="hub-card-actions">
          <button class="btn tiny accent">${escapeHtml(_uiText("chars.openSpineStudio", "Open in Spine Studio"))}</button>
        </div>
      `;
      card.addEventListener("click", () => {
        switchTab("spine");
        selectSpine(sp.key);
      });
      spGrid.appendChild(card);
    });

    // §3 Grouped Artwork sub-sections
    const artWrap = $("#hub-art-sections");
    const artGroups = [
      ["Key Art & Event Visuals", (i) => i.prefix === "TMB" && i.group === "char"],
      ["Memories & Scenes", (i) => i.group === "memory"],
      ["H-CG & Event Stills", (i) => i.prefix === "TCBX" || i.prefix === "TSTX"],
      ["Standing Portraits", (i) => i.prefix === "ICV"],
      ["Other Artwork", (i) => !["TMB", "TMCB", "TCBX", "TSTX", "ICV"].includes(i.prefix)],
    ];
    artGroups.forEach(([gLabel, pred]) => {
      const subItems = hub.illustrations.filter(pred);
      if (!subItems.length) return;
      const sh = document.createElement("div");
      sh.className = "wiki-subhead";
      sh.textContent = gLabel;
      artWrap.appendChild(sh);
      const grid = document.createElement("div");
      grid.className = "hub-art-grid";
      subItems.forEach((it) => {
        const card = document.createElement("div");
        card.className = "hub-art-card";
        const isP = it.group === "portrait";
        card.innerHTML = `
          <div class="hub-art-thumb${isP ? " portrait" : ""}">
            <img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(it.key)}" alt="${escapeHtml(it.title)}" />
          </div>
          <div class="gal-info">
            <div class="gal-title">${escapeHtml(it.title || it.nativeName || it.stem)}</div>
            <div class="gal-sub">${escapeHtml(ILLUST_PREFIX_LABELS[it.prefix] || "Illustration")}</div>
          </div>
        `;
        card.addEventListener("click", () =>
          openLightbox({
            kind: "image",
            title: `${hub.name} — ${it.title}`,
            subtitle: it.key,
            nativeName: it.nativeName || nativeNameFromKey(it.key, ".png"),
            key: it.key,
            url: `${window.GGXCloud.imgUrl(it.key)}`,
          })
        );
        grid.appendChild(card);
      });
      artWrap.appendChild(grid);
    });

    // §4 Scenes & Talk Scenarios Wiki Table
    const scTbody = $("#hub-scenes-table tbody");
    hub.homeScenarios.forEach((hs) => {
      const fullHs = state.index.homeScenarios.find((x) => x.id === hs.id);
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td data-label="Category"><span class="badge ok">Talk</span></td>
        <td data-label="Title"><strong>${escapeHtml(hs.title || hs.id)}</strong></td>
        <td data-label="Content" class="num">${hs.lineCount} lines</td>
        <td data-label="Action" class="act"><button class="btn tiny primary">Play</button></td>
      `;
      tr.querySelector("button").addEventListener("click", () => {
        openSmartDevice({ app: "talk", homeScenario: fullHs || hs });
      });
      scTbody.appendChild(tr);
    });
    hub.scenes.forEach((sc) => {
      const fullSc = state.index.scenes.find((x) => x.id === sc.id);
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td data-label="Category"><span class="badge ${sc.isAdult ? "r18" : ""}">${sc.isAdult ? "CG Story" : "Story"}</span></td>
        <td data-label="Title"><strong>${escapeHtml(sc.title || sc.id)}</strong></td>
        <td data-label="Content" class="num">${sc.audioCount} audio</td>
        <td data-label="Action" class="act"><button class="btn tiny accent">Play</button></td>
      `;
      tr.querySelector("button").addEventListener("click", () => {
        switchTab("scene");
        if (fullSc) openMasterScene(fullSc);
      });
      scTbody.appendChild(tr);
    });
    if (!hub.homeScenarios.length && !hub.scenes.length) {
      scTbody.innerHTML = `<tr><td colspan="4" class="hint-text">No scenes indexed for this character.</td></tr>`;
    }

    // §4.5 Tweety Talks (shortcut directly to Smart Device — no message counter badge)
    const talksGrid = $("#hub-talks-grid");
    if (talksGrid) {
      const charTalks = hub.talks || [];
      if (!charTalks.length) {
        talksGrid.innerHTML = `<div class="hint-text">No Tweety conversations indexed for this character.</div>`;
      } else {
        charTalks.forEach((tk) => {
          const card = document.createElement("div");
          card.className = "hub-card";
          card.innerHTML = `
            <div class="lr-top">
              <span class="hub-card-title">${escapeHtml(tk.title)}</span>
            </div>
            <div class="hub-card-sub">${escapeHtml(tk.preview)}</div>
            <div class="hub-card-actions"><button class="btn tiny accent">${escapeHtml(_uiText("chars.openTweety", "Open in Tweety"))}</button></div>
          `;
          card.querySelector("button").addEventListener("click", () =>
            openSmartDevice({ app: "tweety", talkId: tk.id })
          );
          talksGrid.appendChild(card);
        });
      }
    }

    // §5 Voice Banks with HomeSpeech subtitles & bucket filter tabs inside article
    const bucketsPresent = ["ALL"];
    if (hub.sfxKeys.length) bucketsPresent.push("SE");
    hub.voiceBanks.forEach((vb) => {
      if (!bucketsPresent.includes(vb.bucket)) bucketsPresent.push(vb.bucket);
    });
    let curVoiceBucket = "ALL";
    const tabWrap = $("#hub-voice-bucket-tabs");
    const vWrap = $("#hub-voices-wrap");

    function drawHubVoices() {
      vWrap.innerHTML = "";
      if (hub.sfxKeys.length && (curVoiceBucket === "ALL" || curVoiceBucket === "SE")) {
        const sfxBox = document.createElement("div");
        sfxBox.className = "voice-bank-box";
        sfxBox.innerHTML = `<div class="lr-top"><strong>Unit Sound Effects (SE)</strong><span class="badge">${hub.sfxKeys.length}</span></div><div class="voice-bank-clips"></div>`;
        const clipWrap = sfxBox.querySelector(".voice-bank-clips");
        hub.sfxKeys.forEach((sk) => {
          const btn = document.createElement("button");
          btn.className = "btn tiny";
          btn.textContent = `▶ ${sk.split("/").pop()}`;
          btn.addEventListener("click", () => playHubInlineAudio(sk));
          clipWrap.appendChild(btn);
        });
        vWrap.appendChild(sfxBox);
      }
      hub.voiceBanks
        .filter((vb) => curVoiceBucket === "ALL" || vb.bucket === curVoiceBucket)
        .forEach((vb) => {
          const box = document.createElement("div");
          box.className = "voice-bank-box";
          const bankTitle = vb.label || _voiceBucketLabel(vb.bucket) || vb.bucket;
          box.innerHTML = `<div class="lr-top"><strong>${escapeHtml(bankTitle)}</strong><span class="badge">${vb.count}</span></div><div class="voice-bank-clips"></div>`;
          const clipWrap = box.querySelector(".voice-bank-clips");
          const subs = state.index.voiceSubtitles || {};
          const subtitledTracks = vb.tracks.filter((tk) => subs[tk]?.text);
          if (subtitledTracks.length) {
            clipWrap.classList.add("voice-sub-list");
            vb.tracks.slice(0, 80).forEach((tk) => {
              const sub = subs[tk];
              const cleanClip = tk.split("/").pop().replace(/\.ogg$/i, "");
              const row = document.createElement("div");
              row.className = "voice-sub-item";
              const title = sub?.title || cleanClip;
              row.innerHTML = `
                <button class="btn tiny">▶ ${escapeHtml(title)}</button>
                ${sub?.text ? `<span class="voice-sub-text">${escapeHtml(sub.text)}</span>` : `<span class="voice-sub-key">${escapeHtml(cleanClip)}</span>`}
              `;
              row.querySelector("button").addEventListener("click", () => playHubInlineAudio(tk));
              clipWrap.appendChild(row);
            });
          } else {
            vb.tracks.slice(0, 80).forEach((tk) => {
              const sub = subs[tk];
              const cleanClip = tk.split("/").pop().replace(/\.ogg$/i, "");
              const btn = document.createElement("button");
              btn.className = "btn tiny";
              btn.textContent = `▶ ${sub?.title || cleanClip}`;
              btn.addEventListener("click", () => playHubInlineAudio(tk));
              clipWrap.appendChild(btn);
            });
          }
          vWrap.appendChild(box);
        });
    }

    bucketsPresent.forEach((bk) => {
      const chip = document.createElement("button");
      chip.className = `chip${bk === "ALL" ? " active" : ""}`;
      chip.textContent = bk === "ALL" ? _uiText("chars.allAudio", "All Audio") : (_voiceBucketLabel(bk) || bk);
      chip.addEventListener("click", () => {
        curVoiceBucket = bk;
        $$("#hub-voice-bucket-tabs .chip").forEach((c) => c.classList.toggle("active", c === chip));
        drawHubVoices();
      });
      tabWrap.appendChild(chip);
    });
    drawHubVoices();
  }

  function renderSquadDetailView(teamName, members) {
    _activeCharView = { kind: "squad", baseId: null, teamName };
    _scheduleHistoryPush();
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("nav.characters", "Characters"), onClick: () => openWikiDirectoryMode("chars", "ALL") },
      { label: teamName },
    ]);
    const teamMeta = (state.index.namedCategories?.teams || []).find((t) => t.name === teamName);
    const squadColor = teamMeta?.themeColor || members[0]?.themeColor || "#0092f8";
    _applyHubTheme(squadColor, "#eef6ff");
    const emblemKey = teamMeta?.emblemKey || members[0]?.emblemKey || "";
    const logoKey = teamMeta?.logoKey || members[0]?.logoKey || "";
    const root = $("#hub-detail-content");
    const squadBrandHtml = emblemKey
      ? `<img crossorigin="anonymous" class="squad-emblem-ico xl" src="${window.GGXCloud.imgUrl(emblemKey)}" alt="" />`
      : (logoKey ? `<img crossorigin="anonymous" class="squad-logo-img lg" src="${window.GGXCloud.imgUrl(logoKey)}" alt="" />` : "");
    root.innerHTML = `
      <div class="wiki-article-header squad-header" style="--squad-color: ${escapeHtml(squadColor)}">
        <div class="squad-header-brand">
          ${squadBrandHtml}
          <div>
            <h1 class="wiki-h1">${escapeHtml(teamName)}</h1>
            <div class="wiki-ruby">${escapeHtml(_uiText("chars.tacticalSquad", "Tactical Squad"))}</div>
          </div>
        </div>
      </div>
      ${teamMeta?.description ? `<p class="hub-bio">${escapeHtml(teamMeta.description)}</p>` : ""}
      <div>
        <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.squadMembers", "Squad Members"))}</span></h3>
        <div class="roster-grid" id="squad-members-cards"></div>
      </div>
      <div>
        <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.memberCompare", "Member Comparison Table"))}</span></h3>
        <div class="wiki-table-wrap">
          <table class="wiki-table hub-equal-table" id="squad-comp-table">
            <colgroup>
              <col style="width:20%" />
              <col style="width:16%" />
              <col style="width:11%" />
              <col style="width:9%" />
              <col />
              <col style="width:74px" />
              <col style="width:78px" />
              <col style="width:74px" />
            </colgroup>
            <thead><tr><th>${escapeHtml(_uiText("chars.col.char", "Character"))}</th><th>${escapeHtml(_uiText("chars.col.academy", "Academy"))}</th><th>${escapeHtml(_uiText("chars.bio.birthday", "Birthday"))}</th><th class="num">${escapeHtml(_uiText("chars.bio.height", "Height"))}</th><th>${escapeHtml(_uiText("chars.bio.hobbies", "Hobbies"))}</th><th class="num">Spine</th><th class="num">${escapeHtml(_uiText("chars.col.artwork", "Artwork"))}</th><th class="num">${escapeHtml(_uiText("nav.audio", "Audio"))}</th></tr></thead>
            <tbody id="squad-comp-tbody"></tbody>
          </table>
        </div>
      </div>
    `;
    const cards = $("#squad-members-cards");
    const tbody = $("#squad-comp-tbody");
    members.forEach((m) => {
      const isPort = m.coverImage && m.coverImage.startsWith("ICV/");
      const c = document.createElement("div");
      c.className = "roster-tile";
      c.innerHTML = `
        <div class="roster-thumb${isPort ? " portrait" : ""}">
          ${m.coverImage ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(m.coverImage)}" alt="${escapeHtml(m.name)}" />` : ""}
        </div>
        <div class="roster-meta">
          <div class="roster-name">${escapeHtml(m.name)}</div>
        </div>
      `;
      c.addEventListener("click", () => openCharacterHub(m.baseId));
      cards.appendChild(c);

      const audioCnt = m.voiceBanks.reduce((a, b) => a + (b.count || 0), 0) + m.sfxKeys.length;
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><strong class="crumb-link">${escapeHtml(m.name)}</strong></td>
        <td>${escapeHtml(m.schoolName || "—")}</td>
        <td>${escapeHtml(m.birthday || "—")}</td>
        <td class="num">${m.height ? `${escapeHtml(m.height)} cm` : "—"}</td>
        <td>${escapeHtml(m.hobby || "—")}</td>
        <td class="num">${m.spines.length}</td>
        <td class="num">${m.illustrations.length}</td>
        <td class="num">${audioCnt}</td>
      `;
      tr.querySelector("strong").addEventListener("click", () => openCharacterHub(m.baseId));
      tbody.appendChild(tr);
    });
  }

  function playHubInlineAudio(keyOrKeys) {
    const keys = (Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]).filter(Boolean);
    state.hubPlayerAudio.pause();
    if (Array.isArray(state._hubExtraAudios)) {
      state._hubExtraAudios.forEach((a) => {
        try {
          a.pause();
          a.currentTime = 0;
        } catch (_) {}
      });
    }
    state._hubExtraAudios = [];
    if (!keys.length) return;
    state.hubPlayerAudio.src = `${window.GGXCloud.audioUrl(keys[0])}`;
    state.hubPlayerAudio.play().catch(() => {});
    for (let i = 1; i < keys.length; i++) {
      const ex = new Audio(`${window.GGXCloud.audioUrl(keys[i])}`);
      state._hubExtraAudios.push(ex);
      ex.play().catch(() => {});
    }
  }

  function _renderTalkThreadDom(data) {
    const wrap = document.createElement("div");
    wrap.className = "talk-thread";
    (data.messages || []).forEach((m) => {
      const row = document.createElement("div");
      row.className = `talk-msg${m.isCommander ? " commander" : ""}`;
      if (!m.text && (!m.choices || !m.choices.length)) return;
      row.innerHTML = `
        ${!m.isCommander ? `<div class="talk-avatar">${m.senderAvatar ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(m.senderAvatar)}" alt="${escapeHtml(m.senderName)}" />` : escapeHtml((m.senderName || "?")[0])}</div>` : ""}
        <div class="talk-msg-body">
          <div class="talk-sender">${escapeHtml(m.senderName)}</div>
          ${m.text ? `<div class="talk-bubble">${escapeHtml(m.text)}</div>` : ""}
          ${(m.choices && m.choices.length) ? `<div class="talk-choices">${m.choices.map((ch) => `<span class="talk-choice-pill">▸ ${escapeHtml(ch.text)}</span>`).join("")}</div>` : ""}
        </div>
      `;
      wrap.appendChild(row);
    });
    return wrap;
  }

  async function loadInlineTalkInto(talkId, container) {
    if (!container) return;
    container.classList.remove("hidden");
    container.innerHTML = `<div class="hint-text" style="padding:10px">Loading Tweety conversation...</div>`;
    try {
      const [res] = await Promise.all([
        fetch(`/api/talk/${encodeURIComponent(talkId)}`),
        window.GGXLocale?.ensureLocaleTalk ? window.GGXLocale.ensureLocaleTalk(window.GGXLocale.getLang(), talkId) : null,
      ]);
      const rawData = await res.json();
      _rawTalkCache.set(String(talkId), rawData);
      const data = window.GGXLocale ? window.GGXLocale.localizeTalk(talkId, rawData) : rawData;
      container.innerHTML = `<div class="talk-inline-head"><strong>${escapeHtml(data.title)}</strong><button class="btn tiny">Close</button></div>`;
      container.querySelector("button").addEventListener("click", () => container.classList.add("hidden"));
      container.appendChild(_renderTalkThreadDom(data));
      container.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (err) {
      container.innerHTML = `<div class="hint-text">Error loading talk: ${escapeHtml(err.message)}</div>`;
    }
  }

  async function openTalkDetailView(tkSummary) {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.opt.talks", "Talks"), onClick: () => openWikiDirectoryMode("talks") },
      { label: tkSummary.title },
    ]);
    const root = $("#hub-detail-content");
    root.innerHTML = `<div class="wiki-article-header"><h1 class="wiki-h1">${escapeHtml(tkSummary.title)}</h1><div class="wiki-ruby">Tweety · ${tkSummary.messageCount} messages</div></div><div id="talk-thread-mount"><div class="hint-text">Loading conversation...</div></div>`;
    try {
      const [res] = await Promise.all([
        fetch(`/api/talk/${encodeURIComponent(tkSummary.id)}`),
        window.GGXLocale?.ensureLocaleTalk ? window.GGXLocale.ensureLocaleTalk(window.GGXLocale.getLang(), tkSummary.id) : null,
      ]);
      const rawData = await res.json();
      _rawTalkCache.set(String(tkSummary.id), rawData);
      const data = window.GGXLocale ? window.GGXLocale.localizeTalk(tkSummary.id, rawData) : rawData;
      const mount = $("#talk-thread-mount");
      if (mount) {
        mount.innerHTML = "";
        mount.appendChild(_renderTalkThreadDom(data));
      }
    } catch (err) {
      $("#talk-thread-mount").textContent = `Error: ${err.message}`;
    }
  }

  function renderGuidesLoreView(highlightGuide = null) {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.opt.guides", "Guides & Lore") },
    ]);
    const dists = state.index.namedCategories.districts || [];
    const guides = (state.index.namedCategories.guides || [])
      .slice()
      .sort((a, b) => (Number(a.rank || 0) - Number(b.rank || 0)) || (a.id - b.id));
    const root = $("#hub-detail-content");
    root.innerHTML = `
      <div class="wiki-article-header"><h1 class="wiki-h1">Academy Districts &amp; Game Guides</h1><div class="wiki-ruby">Zartum Academy Lore &amp; Commander Ranks</div></div>
      <div>
        <h3 class="hub-section-title"><span>Academy Districts</span></h3>
        <div class="hub-cards">
          ${dists.map((d) => `<div class="hub-card"><div class="lr-top"><span class="hub-card-title">${escapeHtml(d.name)}</span><span class="badge">District ${d.order}</span></div><div class="hint-text">${escapeHtml(d.description)}</div></div>`).join("")}
        </div>
      </div>
      <div>
        <h3 class="hub-section-title"><span>Commander Unlock Guides</span></h3>
        <div class="wiki-table-wrap">
          <table class="wiki-table">
            <colgroup>
              <col style="width:82px" />
              <col style="width:28%" />
              <col />
            </colgroup>
            <thead><tr><th class="act">Rank</th><th>Unlock / Guide</th><th>Details</th></tr></thead>
            <tbody>
              ${guides.map((g) => `<tr class="${highlightGuide && highlightGuide.id === g.id ? "active-cue" : ""}"><td class="act"><span class="badge accent">Lv.${g.rank}</span></td><td><strong>${escapeHtml(g.title)}</strong></td><td>${escapeHtml(g.description)}</td></tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderChapterView(ch) {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.storyChapters", "Story Chapters"), onClick: () => openWikiDirectoryMode("chapters") },
      { label: ch.title },
    ]);
    const chScenes = state.index.scenes.filter((s) => s.chapterTitle === ch.title);
    const subChaps = (state.index.namedCategories.subChapters || []).filter((sc) => String(sc.assetId) === String(ch.id) || (ch.code && sc.code === ch.code));
    const root = $("#hub-detail-content");
    root.innerHTML = `
      <div class="wiki-article-header">
        <h1 class="wiki-h1">${escapeHtml(ch.title)}</h1>
        <div class="wiki-ruby">${escapeHtml(ch.subtitle)}</div>
      </div>
      <p class="hub-bio">${escapeHtml(ch.description || "")}</p>
      ${subChaps.length ? `
        <div>
          <h3 class="hub-section-title"><span>Story Parts &amp; Synopses (${subChaps.length})</span></h3>
          <div class="hub-cards">
            ${subChaps.map((sc) => `<div class="hub-card"><div class="lr-top"><span class="hub-card-title">${escapeHtml(sc.code)} · ${escapeHtml(sc.title)}</span><span class="badge">${sc.sceneCount || 0} Scenes</span></div><div class="hint-text">${escapeHtml(sc.description || "")}</div></div>`).join("")}
          </div>
        </div>` : ""}
      <div>
        <h3 class="hub-section-title"><span>Chapter Episodes &amp; Scenes (${chScenes.length})</span></h3>
        <div class="wiki-table-wrap">
          <table class="wiki-table" id="hub-ch-scenes-table">
            <colgroup>
              <col style="width:22%" />
              <col />
              <col style="width:110px" />
              <col style="width:92px" />
            </colgroup>
            <thead><tr><th>Episode</th><th>Scene Title</th><th class="act">Audio</th><th class="act">Action</th></tr></thead>
            <tbody></tbody>
          </table>
        </div>
      </div>
    `;
    const tbody = $("#hub-ch-scenes-table tbody");
    chScenes.forEach((sc) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${escapeHtml(sc.episodeTitle || "—")}</td>
        <td><strong>${escapeHtml(sc.title || sc.id)}</strong></td>
        <td class="act">${sc.audioCount > 0 ? `<span class="badge ok">${sc.audioCount} Clips</span>` : `<span class="badge">Story</span>`}</td>
        <td class="act"><button class="btn tiny accent">Open</button></td>
      `;
      tr.querySelector("button").addEventListener("click", () => {
        switchTab("scene");
        openMasterScene(sc);
      });
      tbody.appendChild(tr);
    });
    if (!chScenes.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="hint-text">No scenes linked to this chapter.</td></tr>`;
    }
  }

  function renderEventListView(selectedEv = null) {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.eventsCampaigns", "Events & Campaigns") },
    ]);
    const evs = state.index.namedCategories.events || [];
    $("#hub-detail-content").innerHTML = `
      <div class="wiki-article-header"><h1 class="wiki-h1">${selectedEv ? escapeHtml(selectedEv.title) : "Events & Campaigns"}</h1><div class="wiki-ruby">${evs.length} archived entries</div></div>
      ${selectedEv?.bannerKey ? `<div style="margin-bottom:12px"><img crossorigin="anonymous" style="max-width:460px; border-radius:8px; border:1px solid var(--border)" src="${window.GGXCloud.imgUrl(selectedEv.bannerKey)}" alt="${escapeHtml(selectedEv.title)}" /></div>` : ""}
      ${selectedEv?.linkedScenes?.length ? `<div style="margin-bottom:14px"><h3 class="hub-section-title"><span>Event Scenes (${selectedEv.linkedScenes.length})</span></h3><div id="ev-linked-scenes" class="hub-cards"></div></div>` : ""}
      <div class="wiki-table-wrap">
        <table class="wiki-table">
          <colgroup>
            <col />
            <col style="width:140px" />
          </colgroup>
          <thead><tr><th>Title</th><th class="num">Linked Scenes</th></tr></thead>
          <tbody>${evs.map((e) => `<tr><td><strong>${escapeHtml(e.title || String(e.id))}</strong></td><td class="num">${(e.linkedScenes || []).length ? `<span class="badge ok">${e.linkedScenes.length} Scenes</span>` : "—"}</td></tr>`).join("")}</tbody>
        </table>
      </div>
    `;
    const evWrap = $("#ev-linked-scenes");
    if (evWrap && selectedEv?.linkedScenes) {
      selectedEv.linkedScenes.forEach((ls) => {
        const fullSc = state.index.scenes.find((s) => s.id === ls.id);
        const card = document.createElement("div");
        card.className = "hub-card";
        card.innerHTML = `<div class="lr-top"><span class="hub-card-title">${escapeHtml(ls.title || ls.id)}</span><span class="badge ok">Event</span></div><div class="hub-card-actions"><button class="btn tiny accent">Play</button></div>`;
        card.querySelector("button").addEventListener("click", () => {
          switchTab("scene");
          if (fullSc) openMasterScene(fullSc);
        });
        evWrap.appendChild(card);
      });
    }
  }

  function renderMechaView() {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.opt.mecha", "Enemies & Mecha") },
    ]);
    const mList = state.index.namedCategories.mecha || [];
    $("#hub-detail-content").innerHTML = `
      <div class="wiki-article-header"><h1 class="wiki-h1">Maze Guarder &amp; Faction Units</h1><div class="wiki-ruby">${mList.length} encyclopedia records</div></div>
      <div class="hub-cards">${mList.map((m) => `<div class="hub-card"><div class="lr-top"><span class="hub-card-title">${escapeHtml(m.name)}</span><span class="badge">${escapeHtml(m.faction)}</span></div><div class="hub-card-sub">${escapeHtml(m.category)}</div><div class="hint-text">${escapeHtml(m.description)}</div></div>`).join("")}</div>
    `;
  }

  function renderNpcDetailView(npc) {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.opt.npcs", "NPCs"), onClick: () => openWikiDirectoryMode("npcs") },
      { label: npc.name },
    ]);
    const root = $("#hub-detail-content");
    const firstPort = npc.portraits[0];
    root.innerHTML = `
      <div class="wiki-article-grid">
        <div class="wiki-main-col">
          <div class="wiki-article-header">
            <h1 class="wiki-h1">${escapeHtml(npc.name || npc.assetId)}</h1>
            <div class="wiki-ruby">Character Profile${npc.handle ? ` · ${escapeHtml(npc.handle)}` : ""}</div>
          </div>
          <div>
            <h3 class="hub-section-title"><span>Spine Models (${npc.spines.length})</span></h3>
            <div class="hub-cards" id="npc-spines-grid"></div>
          </div>
          <div>
            <h3 class="hub-section-title"><span>Portraits (${npc.portraits.length})</span></h3>
            <div class="hub-art-grid" id="npc-art-grid"></div>
          </div>
        </div>
        <aside class="wiki-infobox">
          <div class="infobox-banner"><div class="infobox-title">${escapeHtml(npc.name || npc.assetId)}</div><div class="infobox-sub">Character</div></div>
          <div class="infobox-media portrait">
            ${firstPort ? `<img crossorigin="anonymous" src="${window.GGXCloud.imgUrl(firstPort)}" alt="${escapeHtml(npc.name)}" />` : ""}
          </div>
          <table class="infobox-specs"><tbody>
            ${npc.handle ? `<tr><th>Handle</th><td>${escapeHtml(npc.handle)}</td></tr>` : ""}
            <tr><th>Collection</th><td>${npc.spines.length} Spines · ${npc.portraits.length} Portraits</td></tr>
          </tbody></table>
        </aside>
      </div>
    `;
    const spGrid = $("#npc-spines-grid");
    npc.spines.forEach((sk) => {
      const card = document.createElement("div");
      card.className = "hub-card";
      card.innerHTML = `<div class="hub-card-title">${escapeHtml(sk)}</div><div class="hub-card-actions"><button class="btn tiny accent">${escapeHtml(_uiText("chars.openSpineStudio", "Open in Spine Studio"))}</button></div>`;
      card.querySelector("button").addEventListener("click", () => {
        switchTab("spine");
        selectSpine(sk);
      });
      spGrid.appendChild(card);
    });
    const artGrid = $("#npc-art-grid");
    npc.portraits.forEach((pk) => {
      const card = document.createElement("div");
      card.className = "hub-art-card";
      card.innerHTML = `<div class="hub-art-thumb portrait"><img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(pk)}" alt="${escapeHtml(npc.name)}" /></div><div class="gal-info"><div class="gal-title">${escapeHtml(npc.name || npc.assetId)}</div><div class="gal-sub">Portrait</div></div>`;
      card.addEventListener("click", () =>
        openLightbox({
          kind: "image",
          title: npc.name,
          subtitle: pk,
          nativeName: nativeNameFromKey(pk, ".png"),
          key: pk,
          url: `${window.GGXCloud.imgUrl(pk)}`,
        })
      );
      artGrid.appendChild(card);
    });
  }

  function renderEnemiesOverview() {
    _scrollHubTop();
    setBreadcrumbs([
      { label: _uiText("nav.home", "Home"), onClick: () => switchTab("home") },
      { label: _uiText("chars.opt.mecha", "Enemies & Mecha") },
    ]);
    const eSpines = state.index.spines.filter((s) => s.isEnemy).slice(0, 60);
    const eImgs = state.index.illustrations.filter((i) => i.group === "enemy").slice(0, 60);
    const root = $("#hub-detail-content");
    root.innerHTML = `
      <div class="wiki-article-header"><h1 class="wiki-h1">Enemy &amp; Shadow Units</h1><div class="wiki-ruby">Enemy portraits &amp; battle models</div></div>
      <div>
        <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.enemySpines", "Enemy Spine Models (Showing {count})", { count: eSpines.length }))}</span><button class="btn tiny accent" id="btn-jump-enemy-studio">${escapeHtml(_uiText("chars.browseSpineStudio", "Browse All in Spine Studio"))}</button></h3>
        <div class="hub-cards" id="enemy-spines-grid"></div>
      </div>
      <div>
        <h3 class="hub-section-title"><span>${escapeHtml(_uiText("chars.enemyPortraits", "Enemy Portraits (Showing {count})", { count: eImgs.length }))}</span><button class="btn tiny accent" id="btn-jump-enemy-gallery">${escapeHtml(_uiText("chars.browseGallery", "Browse All in Gallery"))}</button></h3>
        <div class="hub-art-grid" id="enemy-art-grid"></div>
      </div>
    `;
    $("#btn-jump-enemy-studio").addEventListener("click", () => {
      switchTab("spine");
      state.spineFilter = "ENEMY_NPC";
      const sfSel = $("#spine-filters");
      if (sfSel) sfSel.value = "ENEMY_NPC";
      renderSpineList();
    });
    $("#btn-jump-enemy-gallery").addEventListener("click", () => {
      state.galleryGroup = "enemy";
      state.gallerySubGroup = "ALL";
      state.gallerySearch = "";
      const gSearch = $("#gallery-search");
      if (gSearch) gSearch.value = "";
      $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.group === "enemy"));
      switchTab("gallery");
    });
    const sg = $("#enemy-spines-grid");
    eSpines.forEach((sp) => {
      const c = document.createElement("div");
      c.className = "hub-card";
      c.innerHTML = `<div class="lr-top"><span class="hub-card-title">${escapeHtml(sp.label)}</span><span class="badge">${escapeHtml(sp.prefix)}</span></div><div class="hub-card-actions"><button class="btn tiny accent">Inspect</button></div>`;
      c.querySelector("button").addEventListener("click", () => {
        switchTab("spine");
        selectSpine(sp.key);
      });
      sg.appendChild(c);
    });
    const ag = $("#enemy-art-grid");
    eImgs.forEach((it) => {
      const c = document.createElement("div");
      c.className = "hub-art-card";
      c.innerHTML = `<div class="hub-art-thumb portrait"><img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(it.key)}" alt="${escapeHtml(it.title)}" /></div><div class="gal-info"><div class="gal-title">${escapeHtml(it.title)}</div><div class="gal-sub">Enemy Portrait</div></div>`;
      c.addEventListener("click", () =>
        openLightbox({
          kind: "image",
          title: it.title,
          subtitle: it.key,
          nativeName: it.nativeName || nativeNameFromKey(it.key, ".png"),
          key: it.key,
          url: `${window.GGXCloud.imgUrl(it.key)}`,
        })
      );
      ag.appendChild(c);
    });
  }

  $("#hub-search").addEventListener("input", _debounce((e) => {
    state.hubSearch = e.target.value;
    renderHubSidebar();
  }, 140));
  $("#hub-team-select").addEventListener("change", (e) => {
    state.hubTeam = e.target.value;
    renderHubSidebar();
  });
  $("#hub-filters")?.addEventListener("change", (e) => {
    state.hubMode = e.target.value || "chars";
    renderHubSidebar();
  });

  // ==================== DEVICE DETECTION, MOBILE DRAWER & ABOUT ====================
  const MOBILE_SIDEBAR_TABS = new Set(["characters", "spine", "scene", "smart-device", "lobby"]);
  let _isMobileDevice = false;
  let _importUiRunning = false;

  function _detectMobileDevice() {
    const narrow = window.matchMedia && window.matchMedia("(max-width: 900px)").matches;
    const coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches && window.innerWidth <= 1024;
    const uaMobile = /Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i.test(navigator.userAgent || "");
    return Boolean(narrow || coarse || uaMobile);
  }

  function _closeMobileOverlays() {
    document.body.classList.remove("mobile-nav-open", "mobile-list-open", "mobile-search-open");
    $("#mobile-nav-backdrop")?.classList.add("hidden");
    $("#mobile-list-backdrop")?.classList.add("hidden");
    $("#mobile-nav-drawer")?.setAttribute("aria-hidden", "true");
    $("#btn-mobile-nav")?.setAttribute("aria-expanded", "false");
  }

  function _syncDeviceMode() {
    _isMobileDevice = _detectMobileDevice();
    document.documentElement.dataset.device = _isMobileDevice ? "mobile" : "desktop";
    document.body.classList.toggle("is-mobile", _isMobileDevice);
    if (!_isMobileDevice) _closeMobileOverlays();
    const impBtn = $("#btn-import-data");
    const mobNote = $("#about-mobile-import-note");
    if (impBtn) {
      impBtn.disabled = _isMobileDevice || _importUiRunning;
      impBtn.title = _isMobileDevice
        ? "Asset Importer is only available on PC / Desktop"
        : "Import Unity Data & Local Data (PC Only)";
    }
    mobNote?.classList.toggle("hidden", !_isMobileDevice);
    if (typeof _fitTitleBannerText === "function" && !$("#vn-title-banner")?.classList.contains("hidden")) {
      _fitTitleBannerText();
    }
    if (typeof _fitAdvDialogueText === "function" && state.typewriterFullText) {
      _fitAdvDialogueText(state.typewriterFullText);
    }
  }

  async function renderAboutPage() {
    const metaEl = $("#about-import-meta");
    if (!metaEl) return;
    try {
      const res = await fetch("/api/import/status");
      if (res.ok) {
        const st = await res.json();
        const lastAt = st.lastImportAt || st.config?.lastImportAt;
        if (lastAt) {
          const dt = new Date(lastAt);
          const dtStr = isNaN(dt.getTime()) ? String(lastAt) : dt.toLocaleString();
          metaEl.textContent = _uiText("about.importer.lastImport", "Last import: {date}", { date: dtStr });
          metaEl.classList.remove("hidden");
        } else {
          metaEl.classList.add("hidden");
        }
      }
    } catch (_) {
      metaEl.classList.add("hidden");
    }
  }

  // ==================== NAVIGATION & RE-INDEX ====================
  $("#main-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-pill");
    if (btn) switchTab(btn.dataset.tab);
  });

  $("#btn-mobile-nav")?.addEventListener("click", () => {
    const willOpen = !document.body.classList.contains("mobile-nav-open");
    _closeMobileOverlays();
    if (willOpen) {
      document.body.classList.add("mobile-nav-open");
      $("#mobile-nav-backdrop")?.classList.remove("hidden");
      $("#mobile-nav-drawer")?.setAttribute("aria-hidden", "false");
      $("#btn-mobile-nav")?.setAttribute("aria-expanded", "true");
    }
  });
  $("#btn-mobile-nav-close")?.addEventListener("click", _closeMobileOverlays);
  $("#mobile-nav-backdrop")?.addEventListener("click", _closeMobileOverlays);
  $("#mobile-list-backdrop")?.addEventListener("click", _closeMobileOverlays);
  $("#mobile-nav-list")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".mobile-nav-item");
    if (btn) switchTab(btn.dataset.tab);
  });
  document.addEventListener("click", (e) => {
    const openBtn = e.target.closest("[data-open-sidebar]");
    if (!openBtn) return;
    const willOpen = !document.body.classList.contains("mobile-list-open");
    _closeMobileOverlays();
    if (willOpen) {
      document.body.classList.add("mobile-list-open");
      $("#mobile-list-backdrop")?.classList.remove("hidden");
    }
  });
  $("#btn-mobile-search-toggle")?.addEventListener("click", () => {
    const willOpen = !document.body.classList.contains("mobile-search-open");
    _closeMobileOverlays();
    if (willOpen) {
      document.body.classList.add("mobile-search-open");
      setTimeout(() => $("#global-wiki-search")?.focus(), 40);
    }
  });
  // Auto-close slide-over sidebar sheet on mobile after tapping any list item (capture phase before innerHTML detach)
  document.addEventListener("click", (e) => {
    if (!document.body.classList.contains("mobile-list-open")) return;
    const item = e.target.closest?.("aside.panel.sidebar .item-list > *");
    if (item && !item.classList.contains("group-hdr")) _closeMobileOverlays();
  }, true);

  // Inject crisp close buttons into every slide-over sidebar sheet header for mobile
  $$("aside.panel.sidebar > .panel-head").forEach((head) => {
    if (head.querySelector(".mobile-sheet-close")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mobile-sheet-close";
    btn.title = "Close List";
    btn.setAttribute("data-i18n-title", "chars.closeList");
    btn.setAttribute("aria-label", "Close List");
    btn.setAttribute("data-i18n-aria-label", "chars.closeList");
    btn.textContent = "×";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      _closeMobileOverlays();
    });
    head.appendChild(btn);
  });

  // Mobile Timeline Composer collapse/expand toggle
  $("#btn-mobile-composer-toggle")?.addEventListener("click", () => {
    const panel = $("#composer-panel");
    const btn = $("#btn-mobile-composer-toggle");
    if (!panel || !btn) return;
    const collapsed = panel.classList.toggle("mobile-collapsed");
    btn.textContent = collapsed ? _uiText("scene.showTimeline", "Show Timeline") : _uiText("scene.hideTimeline", "Hide Timeline");
    btn.setAttribute("aria-expanded", String(!collapsed));
  });

  // ==================== RANGE SLIDER FILL SYNC (--slider-pct) ====================
  function _syncRangeFill(el) {
    if (!el || el.type !== "range") return;
    const min = parseFloat(el.min);
    const max = parseFloat(el.max);
    const val = parseFloat(el.value);
    const lo = Number.isFinite(min) ? min : 0;
    const hi = Number.isFinite(max) ? max : 100;
    const cur = Number.isFinite(val) ? val : lo;
    const pct = hi > lo ? Math.min(100, Math.max(0, ((cur - lo) / (hi - lo)) * 100)) : 0;
    el.style.setProperty("--slider-pct", `${pct.toFixed(2)}%`);
  }

  function _initRangeFills() {
    const ids = [
      "#rng-anim-seek",
      "#rng-anim-speed",
      "#rng-lip-sens",
      "#rng-comp-bgm-vol",
      "#rng-voice-vol",
      "#rng-sfx-vol",
      "#rng-deck-vol",
      "#rng-bgm-fs-vol",
    ];
    ids.forEach((id) => {
      const el = $(id);
      if (!el) return;
      _syncRangeFill(el);
      el.addEventListener("input", () => _syncRangeFill(el));
      el.addEventListener("change", () => _syncRangeFill(el));
    });
  }

  // ==================== MOBILE CHIP BAR -> .ggx-select DROPDOWNS ====================
  function _initMobileChipDropdowns() {
    const configs = [
      { id: "ep-page-mode-chips", label: "Episode Category" },
      { id: "gallery-filters", label: "Gallery Category" },
      { id: "gallery-subfilters", label: "Sub-Category", subRowId: "gallery-sub-row", hideUnderTwo: true },
      { id: "audio-bank-chips", label: "Audio Bank" },
      { id: "lobby-tap-mode", label: "Motion Mode" },
      { id: "scene-filters", label: "Scene Filter" },
    ];
    configs.forEach(({ id, label, subRowId, hideUnderTwo }) => {
      const strip = document.getElementById(id);
      if (!strip || !strip.parentNode || strip.dataset.mobileDropdown === "1") return;
      strip.dataset.mobileDropdown = "1";
      strip.classList.add("mobile-has-dropdown");

      const sel = document.createElement("select");
      sel.className = "field mobile-chip-select mobile-only";
      sel.setAttribute("aria-label", label);
      strip.parentNode.insertBefore(sel, strip);

      let syncing = false;
      const getChipLabel = (chip) => {
        const cntEl = chip.querySelector(".sub-chip-cnt");
        if (cntEl) {
          const clone = chip.cloneNode(true);
          clone.querySelector(".sub-chip-cnt")?.remove();
          const base = (clone.textContent || "").trim();
          const cnt = (cntEl.textContent || "").trim();
          return cnt ? `${base} (${cnt})` : base;
        }
        return (chip.textContent || "").trim();
      };
      const syncFromChips = () => {
        if (syncing) return;
        syncing = true;
        try {
          const chips = Array.from(strip.querySelectorAll(".chip"));
          const subRow = subRowId ? document.getElementById(subRowId) : null;
          const shouldHide = Boolean((subRow && subRow.classList.contains("hidden")) || (hideUnderTwo && chips.length < 2));
          sel.classList.toggle("hidden", shouldHide);
          if (sel.__ggxEntry?.wrap) sel.__ggxEntry.wrap.classList.toggle("hidden", shouldHide);

          const sig = chips.map((c, i) => `${i}:${getChipLabel(c)}`).join("\n");
          if (sel.dataset.optSig !== sig) {
            sel.innerHTML = "";
            chips.forEach((chip, idx) => {
              const opt = document.createElement("option");
              opt.value = String(idx);
              opt.textContent = getChipLabel(chip);
              sel.appendChild(opt);
            });
            sel.dataset.optSig = sig;
          }
          const activeIdx = chips.findIndex((c) => c.classList.contains("active"));
          sel.value = String(activeIdx >= 0 ? activeIdx : 0);
          if (sel.__ggxEntry) _syncThemedSelectEntry(sel.__ggxEntry);
        } finally {
          syncing = false;
        }
      };

      sel.addEventListener("change", () => {
        if (syncing) return;
        const idx = parseInt(sel.value, 10);
        const chips = Array.from(strip.querySelectorAll(".chip"));
        const target = Number.isInteger(idx) ? chips[idx] : null;
        if (target && !target.classList.contains("active")) target.click();
      });

      strip.__ggxSyncMobileChips = syncFromChips;
      syncFromChips();
      if (typeof MutationObserver !== "undefined") {
        const mo = new MutationObserver(syncFromChips);
        mo.observe(strip, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class"] });
        if (subRowId) {
          const subRow = document.getElementById(subRowId);
          if (subRow) mo.observe(subRow, { attributes: true, attributeFilter: ["class"] });
        }
      }
    });
  }

  // ==================== CUSTOM THEMATIC DROPDOWN ENHANCER (.ggx-select) ====================
  const _themedSelectEntries = [];
  let _openThemedMenu = null;

  function _closeThemedSelectMenu(immediate = false) {
    if (!_openThemedMenu) return;
    const { menu, trigger, backdrop } = _openThemedMenu;
    trigger.setAttribute("aria-expanded", "false");
    _openThemedMenu = null;
    if (immediate) {
      menu.remove();
      if (backdrop) backdrop.remove();
      return;
    }
    menu.classList.add("is-closing");
    if (backdrop) backdrop.classList.add("is-closing");
    setTimeout(() => {
      menu.remove();
      if (backdrop) backdrop.remove();
    }, 165);
  }

  function _syncThemedSelectEntry(entry) {
    const { sel, wrap, lbl, ico, trigger } = entry;
    const opt = sel.options?.[sel.selectedIndex] || Array.from(sel.options || []).find((o) => o.value === sel.value) || sel.options?.[0];
    lbl.textContent = opt ? opt.textContent : "";
    const iconUrl = opt?.dataset?.icon || "";
    if (ico) {
      if (iconUrl) {
        if (ico.getAttribute("src") !== iconUrl) ico.src = iconUrl;
        ico.classList.remove("hidden");
        trigger.classList.add("has-ico");
      } else {
        ico.removeAttribute("src");
        ico.classList.add("hidden");
        trigger.classList.remove("has-ico");
      }
    }
    trigger.disabled = Boolean(sel.disabled);
    trigger.title = opt ? opt.textContent : "";
    wrap.classList.toggle("hidden", sel.classList.contains("hidden"));
  }

  function _syncAllThemedSelects() {
    for (const entry of _themedSelectEntries) _syncThemedSelectEntry(entry);
  }

  function _openThemedSelectFor(entry) {
    const { sel, trigger } = entry;
    if (sel.disabled) return;
    if (_openThemedMenu && _openThemedMenu.sel === sel) {
      _closeThemedSelectMenu();
      return;
    }
    _closeThemedSelectMenu();

    const isSheet = Boolean(window.matchMedia && window.matchMedia("(max-width: 900px)").matches);
    const menu = document.createElement("div");
    menu.className = `ggx-select-menu${isSheet ? " is-sheet" : ""}`;
    menu.setAttribute("role", "listbox");

    let backdrop = null;
    if (isSheet) {
      backdrop = document.createElement("div");
      backdrop.className = "ggx-select-backdrop";
      backdrop.setAttribute("aria-hidden", "true");
      backdrop.addEventListener("click", (e) => {
        e.stopPropagation();
        _closeThemedSelectMenu();
      });
      const handle = document.createElement("div");
      handle.className = "ggx-select-handle";
      handle.setAttribute("aria-hidden", "true");
      menu.appendChild(handle);
    }

    const opts = Array.from(sel.options || []);
    opts.forEach((opt) => {
      const item = document.createElement("button");
      item.type = "button";
      const isSel = opt.value === sel.value;
      item.className = `ggx-select-opt${isSel ? " is-selected" : ""}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(isSel));
      item.disabled = Boolean(opt.disabled);
      const iconUrl = opt.dataset?.icon || "";
      item.innerHTML = `${
        iconUrl ? `<img class="ggx-select-ico" src="${escapeHtml(iconUrl)}" alt="" />` : ""
      }<span class="ggx-select-opt-txt">${escapeHtml(opt.textContent || "")}</span>${
        isSel
          ? `<svg class="ggx-select-opt-chk" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4l3 3 6.6-6.8" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`
          : ""
      }`;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        const changed = sel.value !== opt.value;
        sel.value = opt.value;
        _syncThemedSelectEntry(entry);
        _closeThemedSelectMenu();
        if (changed) sel.dispatchEvent(new Event("change", { bubbles: true }));
      });
      menu.appendChild(item);
    });

    if (backdrop) document.body.appendChild(backdrop);
    document.body.appendChild(menu);
    if (!isSheet) {
      const r = trigger.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const menuW = Math.min(vw - 16, Math.max(r.width, 168));
      menu.style.width = `${Math.round(menuW)}px`;
      const menuH = Math.min(menu.scrollHeight || 220, Math.round(vh * 0.52), 320);
      const left = Math.max(8, Math.min(r.left, vw - menuW - 8));
      const spaceBelow = vh - r.bottom - 10;
      const top = spaceBelow >= Math.min(menuH, 160) || spaceBelow >= r.top
        ? r.bottom + 4
        : Math.max(8, r.top - menuH - 4);
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
    }

    trigger.setAttribute("aria-expanded", "true");
    _openThemedMenu = { sel, menu, trigger, backdrop };
    const selEl = menu.querySelector(".ggx-select-opt.is-selected");
    if (selEl && selEl.scrollIntoView) selEl.scrollIntoView({ block: "nearest" });
  }

  function _initThemedSelects() {
    if (typeof HTMLSelectElement !== "undefined") {
      const valDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
      if (valDesc && valDesc.set && !HTMLSelectElement.prototype.__ggxPatched) {
        Object.defineProperty(HTMLSelectElement.prototype, "__ggxPatched", { value: true });
        Object.defineProperty(HTMLSelectElement.prototype, "value", {
          configurable: true,
          get() { return valDesc.get.call(this); },
          set(v) {
            valDesc.set.call(this, v);
            if (this.__ggxEntry) _syncThemedSelectEntry(this.__ggxEntry);
          },
        });
      }
    }

    $$("select.field").forEach((sel) => {
      if (sel.__ggxEntry || !sel.parentNode) return;
      const wrap = document.createElement("div");
      wrap.className = "ggx-select-wrap";
      if (sel.classList.contains("compact")) wrap.classList.add("is-compact");
      if (sel.classList.contains("ep-arc-select")) wrap.classList.add("is-arc");
      if (sel.classList.contains("mobile-only")) wrap.classList.add("mobile-only");
      if (sel.classList.contains("mobile-chip-select")) wrap.classList.add("mobile-chip-select");

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "ggx-select-trigger";
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");
      if (sel.getAttribute("aria-label")) trigger.setAttribute("aria-label", sel.getAttribute("aria-label"));

      const ico = document.createElement("img");
      ico.className = "ggx-select-ico hidden";
      ico.alt = "";
      trigger.appendChild(ico);

      const lbl = document.createElement("span");
      lbl.className = "ggx-select-label";
      trigger.appendChild(lbl);
      trigger.insertAdjacentHTML(
        "beforeend",
        `<svg class="ggx-select-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
      );

      sel.parentNode.insertBefore(wrap, sel);
      wrap.appendChild(sel);
      wrap.appendChild(trigger);
      sel.classList.add("ggx-select-native");
      sel.tabIndex = -1;

      const entry = { sel, wrap, trigger, lbl, ico };
      sel.__ggxEntry = entry;
      _themedSelectEntries.push(entry);
      _syncThemedSelectEntry(entry);

      trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        _openThemedSelectFor(entry);
      });
      sel.addEventListener("change", () => _syncThemedSelectEntry(entry));
      if (typeof MutationObserver !== "undefined") {
        const mo = new MutationObserver(() => _syncThemedSelectEntry(entry));
        mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "class"] });
      }
    });

    document.addEventListener("click", (e) => {
      if (!_openThemedMenu) return;
      if (_openThemedMenu.menu.contains(e.target) || _openThemedMenu.trigger.contains(e.target)) return;
      _closeThemedSelectMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && _openThemedMenu) _closeThemedSelectMenu();
    });
    window.addEventListener("resize", _closeThemedSelectMenu);
    window.addEventListener("scroll", (e) => {
      if (_openThemedMenu && !_openThemedMenu.backdrop && !_openThemedMenu.menu.contains(e.target)) _closeThemedSelectMenu();
    }, true);
  }

  window.addEventListener("resize", () => {
    _syncDeviceMode();
    _scheduleRefitAllStages();
  });
  window.addEventListener("orientationchange", () => {
    _syncDeviceMode();
    _scheduleRefitAllStages();
  });

  function _isStageFullscreenTarget(el) {
    return Boolean(el && (el.id === "vn-stage" || el.id === "lobby-stage" || el.id === "studio-stage"));
  }

  function _lockLandscapeForStage() {
    if (!_isMobileDevice) return;
    try {
      if (screen.orientation && typeof screen.orientation.lock === "function") {
        screen.orientation.lock("landscape").catch(() => {});
      }
    } catch (_) {}
  }

  function _unlockOrientation() {
    try {
      if (screen.orientation && typeof screen.orientation.unlock === "function") {
        screen.orientation.unlock();
      }
    } catch (_) {}
  }

  function toggleFullscreen(el) {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
      if (typeof exitFn === "function") {
        Promise.resolve(exitFn.call(document)).catch(() => {});
      }
      _unlockOrientation();
    } else if (el) {
      const reqFn = el.requestFullscreen || el.webkitRequestFullscreen;
      if (typeof reqFn === "function") {
        const res = reqFn.call(el);
        if (res && typeof res.then === "function") {
          res.then(() => {
            if (_isStageFullscreenTarget(el)) _lockLandscapeForStage();
          }).catch(() => {});
        } else if (_isStageFullscreenTarget(el)) {
          _lockLandscapeForStage();
        }
      }
    }
  }

  // Layered JS Selection & Drag Guard (complements CSS Layer 1-3 across Firefox/Safari/Chromium)
  document.addEventListener("dragstart", (e) => {
    const el = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
    if (el && (el.tagName === "IMG" || el.closest?.("img, picture, svg, canvas, video, button, [role='button'], .btn, .nav-pill, .chip"))) {
      e.preventDefault();
    }
  }, true);
  document.addEventListener("selectstart", (e) => {
    const el = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
    if (!el) return;
    if (el.closest?.("img, picture, svg, canvas, video, button, [role='button'], [role='tab'], .btn, .nav-pill, .chip, .seg, .anim-btn, .portal-pill, .jump-pill, .ggx-select-trigger, .ggx-select-opt, .theme-slider-switch, .sd-holo-tab, .adv-icon-btn, .vn-choice-btn")) {
      e.preventDefault();
    }
  }, true);

  // Global Fullscreen & Scene Stage Auto-Hide Cursor Controller
  // Hides cursor after IDLE_MS without pointer movement AND keeps cursor hidden (and lets countdown finish)
  // while clicking in place to advance dialogue — only genuine pointer movement restores the cursor.
  const _fsCursorCtrl = (() => {
    const IDLE_MS = 2500;
    const WAKE_MOVE_PX = 5;
    const ACTIVE_MOVE_PX = 3;
    const STAGE_INTERACTIVE_SEL = ".vn-overlay-top, .adv-log-overlay, .vn-choice-overlay";
    let timer = null;
    let taggedEl = null;
    let isHidden = false;
    let overVnStage = false;
    let overStageInteractive = false;
    let anchorX = null;
    let anchorY = null;

    const fsMedia = window.matchMedia ? window.matchMedia("(display-mode: fullscreen)") : null;

    const getFsTarget = () => {
      const el =
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.querySelector(".stage-fs");
      if (el) return el;
      if (fsMedia && fsMedia.matches) return document.documentElement;
      return null;
    };

    const getActiveTarget = () => {
      const fsEl = getFsTarget();
      if (fsEl) return { el: fsEl, isFs: true };
      const vnStageEl = $("#vn-stage");
      if (
        overVnStage &&
        !overStageInteractive &&
        vnStageEl &&
        $("#pane-scene")?.classList.contains("active") &&
        $("#adv-log-overlay")?.classList.contains("hidden") &&
        $("#vn-choice-overlay")?.classList.contains("hidden")
      ) {
        return { el: vnStageEl, isFs: false };
      }
      return null;
    };

    const showCursor = () => {
      isHidden = false;
      document.documentElement.classList.remove("fs-cursor-hidden");
      $("#vn-stage")?.classList.remove("stage-cursor-hidden");
      if (taggedEl) {
        taggedEl.classList.remove("fs-cursor-hidden");
        taggedEl.classList.remove("stage-cursor-hidden");
        taggedEl = null;
      }
    };

    const stop = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      anchorX = null;
      anchorY = null;
      showCursor();
    };

    const scheduleHide = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const tgt = getActiveTarget();
      if (!tgt) {
        showCursor();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        const cur = getActiveTarget();
        if (!cur) return;
        if (cur.el === document.documentElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName || "")) {
          return;
        }
        isHidden = true;
        if (cur.isFs) {
          document.documentElement.classList.add("fs-cursor-hidden");
          cur.el.classList.add("fs-cursor-hidden");
        } else {
          cur.el.classList.add("stage-cursor-hidden");
        }
        taggedEl = cur.el;
      }, IDLE_MS);
    };

    const updateStageHover = (target) => {
      const el = target?.nodeType === 1 ? target : target?.parentElement;
      const vnEl = $("#vn-stage");
      overVnStage = Boolean(el && vnEl && vnEl.contains(el));
      overStageInteractive = Boolean(overVnStage && el?.closest?.(STAGE_INTERACTIVE_SEL));
    };

    const onPointerMove = (e) => {
      if (e.pointerType === "touch") return;
      updateStageHover(e.target);
      const tgt = getActiveTarget();
      if (!tgt) {
        if (isHidden || timer) stop();
        return;
      }
      const cx = e.clientX;
      const cy = e.clientY;
      if (anchorX === null || anchorY === null) {
        anchorX = cx;
        anchorY = cy;
        if (!isHidden && !timer) scheduleHide();
        return;
      }
      const dist = Math.hypot(cx - anchorX, cy - anchorY);
      const threshold = isHidden ? WAKE_MOVE_PX : ACTIVE_MOVE_PX;
      if (dist < threshold) return;
      anchorX = cx;
      anchorY = cy;
      showCursor();
      scheduleHide();
    };

    const onPointerDown = (e) => {
      if (e.pointerType === "touch") return;
      updateStageHover(e.target);
      if (overStageInteractive) {
        // Clicking HUD controls/choices/backlog explicitly keeps cursor visible
        showCursor();
        if (getActiveTarget()) scheduleHide();
        return;
      }
      const tgt = getActiveTarget();
      if (!tgt) return;
      if (anchorX === null || anchorY === null) {
        anchorX = e.clientX;
        anchorY = e.clientY;
      }
      // Stationary click: keep cursor hidden if already hidden, and never cancel/reset an active hide countdown
      if (!isHidden && !timer) {
        scheduleHide();
      }
    };

    const onWheel = (e) => {
      updateStageHover(e.target);
      const tgt = getActiveTarget();
      if (!tgt) return;
      showCursor();
      scheduleHide();
    };

    document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    document.addEventListener("mousemove", onPointerMove, { capture: true, passive: true });
    document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    $("#vn-stage")?.addEventListener("pointerleave", () => {
      overVnStage = false;
      overStageInteractive = false;
      if (!getFsTarget()) stop();
    });
    window.addEventListener("blur", () => {
      overVnStage = false;
      overStageInteractive = false;
      stop();
    });

    const sync = () => {
      const tgt = getActiveTarget();
      if (tgt) {
        showCursor();
        anchorX = null;
        anchorY = null;
        scheduleHide();
      } else {
        stop();
      }
    };

    if (fsMedia && fsMedia.addEventListener) {
      fsMedia.addEventListener("change", sync);
    }

    return { sync };
  })();

  let _refitTimers = [];
  function refitAllStages() {
    const activeTab = $(".tab-pane.active")?.id?.replace(/^pane-/, "") || "home";
    if (activeTab === "spine" || $("#studio-stage")?.classList.contains("stage-fs")) {
      studioStage.resize(true);
      if (studioStage.cameraLocked) studioStage.fitCamera();
    }
    if (activeTab === "scene" || $("#vn-stage")?.classList.contains("stage-fs")) {
      vnStage.resize(true);
      vnStage.fitCamera();
      if (typeof _fitTitleBannerText === "function" && !$("#vn-title-banner")?.classList.contains("hidden")) {
        _fitTitleBannerText();
      }
      if (typeof _fitAdvDialogueText === "function" && state.typewriterFullText) {
        _fitAdvDialogueText(state.typewriterFullText);
      }
      if (hiddenCharStage.skeleton) {
        hiddenCharStage.resize(true);
        hiddenCharStage.fitCamera("shot");
      }
    }
    if (activeTab === "lobby" || $("#lobby-stage")?.classList.contains("stage-fs")) {
      lobbyStage.resize(true);
      lobbyStage.fitCamera();
      const lbyBox = $("#lobby-speech-box");
      if (lbyBox?.classList.contains("is-visible")) {
        const curUnit = typeof _findLobbyUnit === "function" ? _findLobbyUnit(state.lobbyActiveId) : null;
        if (curUnit && typeof _positionLobbySpeechBox === "function") {
          _positionLobbySpeechBox(curUnit, state.lobbyLastActorSlot || "Character1");
        }
      }
    }
  }

  function _scheduleRefitAllStages() {
    _refitTimers.forEach((id) => clearTimeout(id));
    _refitTimers = [];
    refitAllStages();
    _refitTimers.push(setTimeout(refitAllStages, 120));
    _refitTimers.push(setTimeout(refitAllStages, 320));
  }

  function handleFullscreenChange() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    const vnEl = $("#vn-stage");
    const stEl = $("#studio-stage");
    const lbEl = $("#lb-body");
    const lbyEl = $("#lobby-stage");
    if (vnEl) vnEl.classList.toggle("stage-fs", fsEl === vnEl);
    if (stEl) stEl.classList.toggle("stage-fs", fsEl === stEl);
    if (lbEl) lbEl.classList.toggle("stage-fs", fsEl === lbEl);
    if (lbyEl) lbyEl.classList.toggle("stage-fs", fsEl === lbyEl);
    if (!fsEl) {
      _unlockOrientation();
      if (typeof _resetLbZoom === "function") _resetLbZoom();
    } else if (_isStageFullscreenTarget(fsEl)) {
      _lockLandscapeForStage();
    }
    _fsCursorCtrl.sync();
    _scheduleRefitAllStages();
  }
  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange);

  // ==================== PERSISTENT DATA IMPORTER OVERLAY ====================
  const IMPORT_JOB_KEY = "ggx_initiator_import_job_id";
  const importUi = {
    pollTimer: null,
    valTimer: null,
    running: false,
    ready: false,
    startupChecked: false,
    myJobId: "",
  };

  function _getInitiatorJobId() {
    if (importUi.myJobId) return importUi.myJobId;
    try {
      return sessionStorage.getItem(IMPORT_JOB_KEY) || "";
    } catch (_) {
      return "";
    }
  }

  function _setInitiatorJobId(jobId) {
    importUi.myJobId = jobId || "";
    try {
      if (jobId) sessionStorage.setItem(IMPORT_JOB_KEY, jobId);
      else sessionStorage.removeItem(IMPORT_JOB_KEY);
    } catch (_) {}
  }

  function _clearInitiatorJobId() {
    _setInitiatorJobId("");
  }

  function _fmtDurationSec(sec) {
    if (sec === null || sec === undefined || !isFinite(sec)) return "";
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m >= 60) {
      const h = Math.floor(m / 60);
      return `${h}h ${m % 60}m`;
    }
    return m > 0 ? `${m}m ${String(rem).padStart(2, "0")}s` : `${rem}s`;
  }

  function _applyImportValidation(val) {
    const uPill = $("#val-unity-status");
    const lPill = $("#val-local-status");
    const startBtn = $("#btn-import-start");
    if (uPill && val?.unity) {
      uPill.textContent = val.unity.message || "";
      uPill.classList.toggle("ok", Boolean(val.unity.valid));
      uPill.classList.toggle("err", !val.unity.valid && Boolean(val.unity.path));
    }
    if (lPill && val?.local) {
      lPill.textContent = val.local.message || "";
      lPill.classList.toggle("ok", Boolean(val.local.valid));
      lPill.classList.toggle("err", !val.local.valid && Boolean(val.local.path));
    }
    importUi.ready = Boolean(val?.ready);
    if (startBtn) startBtn.disabled = !importUi.ready || importUi.running;
  }

  async function _validateImportPaths() {
    const unityDataDir = ($("#inp-unity-dir")?.value || "").trim();
    const localDataDir = ($("#inp-local-dir")?.value || "").trim();
    try {
      const r = await fetch("/api/import/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unityDataDir, localDataDir }),
      });
      if (r.ok) {
        _applyImportValidation(await r.json());
      }
    } catch (_) {}
  }

  function _setImportControlsLocked(locked) {
    importUi.running = locked;
    _importUiRunning = locked;
    ["#inp-unity-dir", "#inp-local-dir", "#btn-browse-unity", "#btn-browse-local"].forEach((sel) => {
      const el = $(sel);
      if (el) el.disabled = locked;
    });
    const startBtn = $("#btn-import-start");
    if (startBtn) {
      startBtn.disabled = locked || !importUi.ready;
      startBtn.textContent = locked ? "Importing..." : "Import";
    }
    $("#btn-import-cancel")?.classList.toggle("hidden", !locked);
    const hdrBtn = $("#btn-import-data");
    if (hdrBtn) {
      hdrBtn.textContent = locked ? "Importing..." : "Open Asset Importer";
      hdrBtn.disabled = locked || _isMobileDevice;
    }
  }

  function _renderImportStatus(st) {
    if (!st) return;
    const progBox = $("#import-progress-box");
    const showBox = Boolean(st.running || st.finished || st.cancelled || st.error);
    progBox?.classList.toggle("hidden", !showBox);
    if (!showBox) return;

    const pct = Math.max(0, Math.min(100, Number(st.percent || 0)));
    $("#import-phase-lbl").textContent = st.phase || "Working...";
    $("#import-pct-lbl").textContent = `${pct.toFixed(1)}%`;
    const fill = $("#import-bar-fill");
    if (fill) fill.style.width = `${pct}%`;
    $("#import-cur-item").textContent = st.currentItem || "";

    const timeParts = [];
    if (st.elapsedSec > 0) timeParts.push(`Elapsed ${_fmtDurationSec(st.elapsedSec)}`);
    if (st.running && st.etaSec !== null && st.etaSec !== undefined && st.etaSec > 0) {
      timeParts.push(`ETA ~${_fmtDurationSec(st.etaSec)}`);
    }
    $("#import-time-meta").textContent = timeParts.join(" · ");

    const stats = st.stats || {};
    $("#imp-st-created").textContent = Number(stats.created || 0).toLocaleString();
    $("#imp-st-updated").textContent = Number(stats.updated || 0).toLocaleString();
    $("#imp-st-skipped").textContent = Number(stats.skipped || 0).toLocaleString();
    $("#imp-st-errors").textContent = Number(stats.errors || 0).toLocaleString();

    const errEl = $("#import-error-msg");
    if (errEl) {
      errEl.textContent = st.error || "";
      errEl.classList.toggle("hidden", !st.error);
    }
  }

  function _stopImportPoll() {
    if (importUi.pollTimer) {
      clearInterval(importUi.pollTimer);
      importUi.pollTimer = null;
    }
  }

  function _startImportPoll() {
    _stopImportPoll();
    const tick = async () => {
      try {
        const r = await fetch("/api/import/status");
        if (!r.ok) return;
        const st = await r.json();
        _renderImportStatus(st);
        if (!st.running) {
          _stopImportPoll();
          _setImportControlsLocked(false);
          if (st.finished || st.cancelled) {
            const cfgR = await fetch("/api/import/config");
            if (cfgR.ok) {
              const cfg = await cfgR.json();
              _updateImportHeaderMeta(cfg);
            }
            const myJobId = _getInitiatorJobId();
            const isInitiator = Boolean(st.jobId && myJobId && myJobId === st.jobId);
            if (isInitiator) {
              _clearInitiatorJobId();
              if (st.hasImportedData && st.finished) {
                // Hard refresh ONLY the client tab that initiated this import job;
                // all other connected clients remain untouched until they manually refresh.
                window.location.reload();
                return;
              }
              if (st.hasImportedData) {
                await fetchIndex();
              }
            }
          }
        }
      } catch (_) {}
    };
    tick();
    importUi.pollTimer = setInterval(tick, 400);
  }

  function _updateImportHeaderMeta(cfg) {
    const lastEl = $("#import-last-meta");
    if (lastEl) {
      if (cfg.lastImportAt) {
        try {
          const dt = new Date(cfg.lastImportAt);
          lastEl.textContent = _uiText("about.importer.lastImport", "Last import: {date}", { date: dt.toLocaleString() });
        } catch (_) {
          lastEl.textContent = _uiText("about.importer.lastImport", "Last import: {date}", { date: cfg.lastImportAt });
        }
      } else {
        lastEl.textContent = "";
      }
    }
  }

  async function openImportModal() {
    const modal = $("#import-modal");
    if (!modal) return;
    modal.classList.remove("hidden");
    try {
      const r = await fetch("/api/import/config");
      if (!r.ok) return;
      const cfg = await r.json();
      if (cfg.cloudMode) {
        if (window.GGXCloud && typeof window.GGXCloud.syncImportButton === "function") {
          window.GGXCloud.syncImportButton();
        }
        return;
      }
      const uInp = $("#inp-unity-dir");
      const lInp = $("#inp-local-dir");
      if (uInp && !uInp.value && cfg.unityDataDir) uInp.value = cfg.unityDataDir;
      if (lInp && !lInp.value && cfg.localDataDir) lInp.value = cfg.localDataDir;
      _updateImportHeaderMeta(cfg);
      _applyImportValidation(cfg.validation);
      if (cfg.status) {
        _renderImportStatus(cfg.status);
        if (cfg.status.running) {
          _setImportControlsLocked(true);
          _startImportPoll();
        } else {
          _setImportControlsLocked(false);
        }
      }
    } catch (_) {}
  }

  function closeImportModal() {
    $("#import-modal")?.classList.add("hidden");
  }

  async function _checkImportStartupState() {
    if (importUi.startupChecked) return;
    importUi.startupChecked = true;
    try {
      const r = await fetch("/api/import/status");
      if (r.ok) {
        const st = await r.json();
        const myJobId = _getInitiatorJobId();
        if (st.running) {
          _setImportControlsLocked(true);
          _startImportPoll();
        } else if (myJobId && st.jobId && myJobId === st.jobId && (st.finished || st.cancelled)) {
          _clearInitiatorJobId();
        }
      }
    } catch (_) {}
  }

  async function _browseFolderFor(inputSel, title) {
    const inp = $(inputSel);
    if (!inp) return;
    const btn = inputSel === "#inp-unity-dir" ? $("#btn-browse-unity") : $("#btn-browse-local");
    const prevTxt = btn?.textContent || "Browse...";
    if (btn) {
      btn.disabled = true;
      btn.textContent = _uiText("modal.opening", "Opening...");
    }
    try {
      const r = await fetch("/api/import/browse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, initialDir: inp.value.trim() }),
      });
      if (r.ok) {
        const res = await r.json();
        if (res.path) {
          inp.value = res.path;
          await _validateImportPaths();
        }
      }
    } catch (err) {
      alert("Could not open folder picker: " + err.message);
    } finally {
      if (btn) {
        btn.disabled = importUi.running;
        btn.textContent = prevTxt;
      }
    }
  }

  $("#btn-import-data")?.addEventListener("click", () => {
    if (_isMobileDevice) return;
    openImportModal();
  });
  $("#btn-import-close")?.addEventListener("click", () => closeImportModal());
  $("#import-close-bg")?.addEventListener("click", () => closeImportModal());

  $("#btn-browse-unity")?.addEventListener("click", () =>
    _browseFolderFor("#inp-unity-dir", "Select Unity Data Folder")
  );
  $("#btn-browse-local")?.addEventListener("click", () =>
    _browseFolderFor("#inp-local-dir", "Select Local Data Folder")
  );

  ["#inp-unity-dir", "#inp-local-dir"].forEach((sel) => {
    $(sel)?.addEventListener("input", () => {
      if (importUi.valTimer) clearTimeout(importUi.valTimer);
      importUi.valTimer = setTimeout(_validateImportPaths, 350);
    });
  });

  $("#btn-import-start")?.addEventListener("click", async () => {
    const unityDataDir = ($("#inp-unity-dir")?.value || "").trim();
    const localDataDir = ($("#inp-local-dir")?.value || "").trim();
    _setImportControlsLocked(true);
    try {
      const r = await fetch("/api/import/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unityDataDir, localDataDir }),
      });
      if (!r.ok) {
        const errTxt = await r.text();
        _setImportControlsLocked(false);
        const errEl = $("#import-error-msg");
        if (errEl) {
          errEl.textContent = errTxt;
          errEl.classList.remove("hidden");
        }
        $("#import-progress-box")?.classList.remove("hidden");
        return;
      }
      const res = await r.json();
      if (res.status?.jobId) _setInitiatorJobId(res.status.jobId);
      _renderImportStatus(res.status);
      _startImportPoll();
    } catch (err) {
      _setImportControlsLocked(false);
      alert("Import failed to start: " + err.message);
    }
  });

  $("#btn-import-cancel")?.addEventListener("click", async () => {
    const btn = $("#btn-import-cancel");
    if (btn) btn.disabled = true;
    try {
      await fetch("/api/import/cancel", { method: "POST" });
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // ==================== 1. SPINE STUDIO & MODEL-AWARE INSPECTOR ====================
  function renderSpineList() {
    if (!state.index) return;
    const q = state.spineSearch.trim().toLowerCase();
    const list = state.index.spines.filter((sp) => {
      if (state.spineFilter === "ENEMY_NPC") {
        if (!sp.isEnemy && !sp.isNpc) return false;
      } else if (state.spineFilter !== "ALL" && sp.prefix !== state.spineFilter) {
        return false;
      }
      if (state.spineTeam !== "ALL" && sp.teamName !== state.spineTeam) return false;
      if (!q) return true;
      return (
        sp.key.toLowerCase().includes(q) ||
        sp.label.toLowerCase().includes(q) ||
        sp.subtitle.toLowerCase().includes(q) ||
        (sp.teamName || "").toLowerCase().includes(q) ||
        (sp.category || "").toLowerCase().includes(q)
      );
    });
    const spineCountEl = $("#spine-count");
    if (spineCountEl) spineCountEl.textContent = list.length;

    const wrap = $("#spine-list");
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const sp of list.slice(0, 300)) {
      const div = document.createElement("div");
      div.className = `list-row${state.activeSpineKey === sp.key ? " active" : ""}`;
      div.innerHTML = `
        <div class="lr-top">
          <span class="lr-title">${escapeHtml(sp.label)}</span>
          <span class="badge ${sp.isAdult ? "r18" : ""}">${escapeHtml(SPINE_ROLE_LABELS[sp.prefix] || sp.category)}</span>
        </div>
        <div class="lr-sub">${escapeHtml((sp.subtitle || "").replace(/^([A-Z]+)\s*·\s*/i, "") || sp.key)}</div>
      `;
      div.addEventListener("click", () => selectSpine(sp.key));
      frag.appendChild(div);
    }
    wrap.appendChild(frag);
  }

  function renderStudioAnimGrid() {
    const grid = $("#studio-anim-grid");
    grid.innerHTML = "";
    const frag = document.createDocumentFragment();
    studioStage.animations.forEach((a) => {
      const btn = document.createElement("button");
      btn.className = `anim-btn${a === studioStage.currentAnim ? " active" : ""}`;
      btn.title = a;
      btn.textContent = a;
      btn.addEventListener("click", () => {
        studioStage.setAnimation(a, $("#chk-anim-loop").checked);
        $("#btn-anim-toggle").textContent = _uiText("spine.pause", "Pause");
        renderStudioAnimGrid();
      });
      frag.appendChild(btn);
    });
    grid.appendChild(frag);
  }

  let studioSfxAudios = [];
  let studioMatchToken = 0;

  function stopStudioMatchedSfx() {
    studioMatchToken++;
    for (const a of studioSfxAudios) {
      try {
        a.onended = null;
        a.onerror = null;
        a.pause();
        a.removeAttribute("src");
      } catch (_) {}
    }
    studioSfxAudios = [];
  }

  async function playStudioMatchedAudio({ restartAnim = true, animOverride = "" } = {}) {
    const spMeta = state.activeSpineMeta;
    const ma = spMeta?.matchedAudio;
    if (!ma) return;
    stopStudioMatchedSfx();
    studioAudio.stop();
    const tok = ++studioMatchToken;

    if (restartAnim) {
      let targetAnim =
        animOverride ||
        (ma.defaultAnim && studioStage._resolveAnimationName(ma.defaultAnim)) ||
        "";
      if (!targetAnim) {
        const cur = studioStage.currentAnim || "";
        const inCand = cur ? cur.replace(/_Loop$/i, "_In").replace(/([a-z])Loop$/i, "$1In") : "";
        targetAnim =
          (inCand && inCand !== cur && studioStage._resolveAnimationName(inCand)) ||
          cur ||
          studioStage.animations[0] ||
          "";
      }
      if (targetAnim) {
        studioStage.setAnimation(targetAnim, $("#chk-anim-loop").checked);
        $("#btn-anim-toggle").textContent = _uiText("spine.pause", "Pause");
        renderStudioAnimGrid();
      }
    }

    const isCutin = spMeta?.prefix === "SBES" || spMeta?.audioMode === "cutin";
    const sfxList = (!isCutin && Array.isArray(ma.sfxKeys)) ? ma.sfxKeys.slice() : [];
    const parts = [];
    if (ma.voiceKey) parts.push(_uiText("audio.voice", "Voice"));
    if (sfxList.length) parts.push(_uiText("audio.sfx", "SFX"));
    const playingLabel = parts.length ? `▶ ${parts.join(" + ")}` : `▶ ${_uiText("spine.audio", "Audio")}`;
    $("#studio-voice-status").textContent = playingLabel;
    $("#studio-audio-status-line").textContent = playingLabel;

    if (ma.voiceKey) {
      studioAudio
        .playUrl(`${window.GGXCloud.audioUrl(ma.voiceKey)}`, () => {
          if (tok === studioMatchToken) {
            $("#studio-voice-status").textContent = _uiText("spine.ready", "Ready");
            $("#studio-audio-status-line").textContent = _uiText("spine.ready", "Ready");
          }
        })
        .catch(() => {});
    }

    const playSfxAt = (idx) => {
      if (tok !== studioMatchToken || idx >= sfxList.length) return;
      const au = new Audio(`${window.GGXCloud.audioUrl(sfxList[idx])}`);
      au.volume = 0.85;
      studioSfxAudios.push(au);
      au.onended = () => {
        if (tok === studioMatchToken) playSfxAt(idx + 1);
      };
      au.onerror = () => {
        if (tok === studioMatchToken) playSfxAt(idx + 1);
      };
      au.play().catch(() => {});
    };
    if (sfxList.length) playSfxAt(0);
  }

  function resolveBuiltInClipsForSpine(spMeta) {
    const clips = [];
    if (!spMeta || !state.index) return clips;
    const mode = spMeta.audioMode;

    if (mode === "minigame") return clips;
    if (mode === "ambient") {
      state.index.bgm.forEach((b) => clips.push({ key: b.key, name: `♪ ${b.title}`, tag: "BGM" }));
      return clips;
    }

    // 1. Unit SFX (e.g. SBC/100301 -> SE/100301A, SE/100301B)
    (spMeta.sfxKeys || []).forEach((sk) => {
      clips.push({ key: sk, name: sk.split("/").pop(), tag: "SFX" });
    });

    // 2. Episode scene voice tracks for H-CG Spine (e.g. SBSX/c100201 -> 40000102/1.ogg..)
    (spMeta.linkedSceneIds || []).forEach((sid) => {
      const sc = state.index.scenes.find((s) => s.id === sid);
      if (sc && sc.audioTracks) {
        sc.audioTracks.forEach((ak) => {
          clips.push({ key: ak, name: `${sc.title} · ${ak.split("/").pop()}`, tag: "SCENE" });
        });
      }
    });

    // 3. Matching Voice Banks restricted strictly to this character & role nativeBanks
    const aid = spMeta.charAssetId;
    const bid = spMeta.baseId;
    const allowedBanks = spMeta.nativeBanks || [];
    const exactMatches = [];
    const sisterMatches = [];

    state.index.voiceGroups.forEach((vg) => {
      if (!allowedBanks.includes(vg.bucket)) return;
      const isExactAid = aid && vg.groupId === aid;
      const isHomeScenario =
        vg.bucket === "ASTM" && bid && state.index.homeScenarios.some((h) => h.id === vg.groupId && h.baseId === bid);
      const isSameBase = bid && vg.baseId === bid;
      if (isExactAid || isHomeScenario) {
        vg.tracks.forEach((t) => exactMatches.push({ key: t, name: `${_voiceBucketLabel(vg.bucket)} · ${t.split("/").pop().replace(/\.ogg$/i, "")}`, tag: vg.bucket }));
      } else if (isSameBase) {
        vg.tracks.slice(0, 40).forEach((t) => sisterMatches.push({ key: t, name: `${_voiceBucketLabel(vg.bucket)} · ${t.split("/").pop().replace(/\.ogg$/i, "")}`, tag: vg.bucket }));
      }
    });

    clips.push(...exactMatches);
    if (exactMatches.length === 0) clips.push(...sisterMatches);

    // 4. Add Battle/Scene BGMs if gacha/cutin/cg
    if (["gacha_card", "cutin", "cg_scene"].includes(mode)) {
      state.index.bgm.slice(0, 25).forEach((b) => {
        clips.push({ key: b.key, name: `♪ ${b.title}`, tag: "BGM" });
      });
    }
    return clips;
  }

  function updateInspectorCapabilities(spMeta) {
    const mode = spMeta ? spMeta.audioMode : "lipsync";
    $("#studio-role-badge").textContent = spMeta ? spMeta.category : _uiText("spine.model", "Model");

    // Eyes visibility: only when model has runtime eyeMap and animation doesn't overwrite eye
    const canEyes = Boolean(
      spMeta && spMeta.allowEyes && studioStage.eyeMap && !studioStage.animsWithEyeKey.has(studioStage.currentAnim)
    );
    $("#studio-eye-row").classList.toggle("hidden", !canEyes);

    // Lip-sync capability: true for Standing SCS or SBCV/SBSX with unkeyed mouthMap
    const hasRuntimeMouth = Boolean(
      studioStage.mouthMap && !studioStage.animsWithMouthKey.has(studioStage.currentAnim)
    );
    const canLipSync = Boolean(
      spMeta && (spMeta.allowLipSync === "yes" || (spMeta.allowLipSync === "auto" && hasRuntimeMouth))
    );
    studioStage.lipSyncAllowed = canLipSync;

    const tileAudio = $("#tile-audio");
    const tileNoAudio = $("#tile-no-audio");
    const lipSection = $("#studio-lip-section");
    const statusLine = $("#studio-audio-status-line");

    const ma = spMeta?.matchedAudio;
    const matchBar = $("#studio-match-audio-bar");
    const hasMatched = Boolean(
      spMeta?.prefix !== "SBSX" &&
      ma &&
      (spMeta?.prefix === "SBES" ? ma.voiceKey : (ma.voiceKey || (ma.sfxKeys && ma.sfxKeys.length)))
    );
    if (matchBar) matchBar.classList.toggle("hidden", !hasMatched);

    if (mode === "minigame") {
      tileAudio.classList.add("hidden");
      tileNoAudio.classList.remove("hidden");
      studioAudio.stop();
      return;
    }

    tileAudio.classList.remove("hidden");
    tileNoAudio.classList.add("hidden");

    if (canLipSync) {
      $("#studio-audio-title").textContent = _uiText("spine.dialogueVoiceLipSync", "Dialogue Voice (Lip-Sync)");
      lipSection.classList.remove("hidden");
      statusLine.classList.add("hidden");
    } else if (mode === "ambient") {
      $("#studio-audio-title").textContent = _uiText("spine.bgMusic", "Background Music");
      lipSection.classList.add("hidden");
      statusLine.classList.remove("hidden");
      statusLine.textContent = _uiText("spine.selectBgmTrack", "Select BGM track");
    } else if (mode === "cutin") {
      $("#studio-audio-title").textContent = _uiText("spine.skillVoice", "Skill Voice");
      lipSection.classList.add("hidden");
      statusLine.classList.remove("hidden");
      statusLine.textContent = _uiText("spine.builtinSkillVoice", "Built-in skill voice");
    } else {
      $("#studio-audio-title").textContent =
        mode === "cg_scene"
          ? _uiText("spine.sceneAudioBgm", "Scene Audio & BGM")
          : _uiText("spine.unitVoiceSfx", "Unit Voice & SFX");
      lipSection.classList.add("hidden");
      statusLine.classList.remove("hidden");
      statusLine.textContent = _uiText("spine.builtinModelAudio", "Built-in model audio");
    }
  }

  async function selectSpine(key) {
    _ensureSpineSelectors();
    _lazyTabsReady.spine = true;
    studioAudio.stop();
    if (typeof stopStudioMatchedSfx === "function") stopStudioMatchedSfx();
    state.activeSpineKey = key;
    const spMeta = state.index.spines.find((s) => s.key === key) || {
      key,
      label: key,
      category: "Spine",
      audioMode: "lipsync",
      allowEyes: true,
      allowLipSync: "auto",
      nativeBanks: ["ASCS", "ASCB", "ASCM"],
      sfxKeys: [],
      linkedSceneIds: [],
    };
    state.activeSpineMeta = spMeta;
    renderSpineList();

    $("#active-spine-title").textContent = spMeta.label;
    $("#studio-error").classList.add("hidden");

    try {
      studioStage.cameraLocked = true;
      syncSpineCamButtons();
      const wantLoop = Boolean($("#chk-anim-loop")?.checked);
      await studioStage.load(key, { loop: wantLoop });
      $("#chk-pma").checked = studioStage.pma;
      $("#btn-anim-toggle").textContent = studioStage.paused ? _uiText("spine.play", "Play") : _uiText("spine.pause", "Pause");
      renderStudioAnimGrid();
      updateInspectorCapabilities(spMeta);

      const skinGrp = $("#studio-skin-group");
      const skinSel = $("#studio-skin-select");
      if (studioStage.skins.length > 1) {
        skinGrp.classList.remove("hidden");
        skinSel.innerHTML = "";
        studioStage.skins.forEach((sk) => {
          const opt = document.createElement("option");
          opt.value = sk;
          opt.textContent = sk;
          skinSel.appendChild(opt);
        });
      } else {
        skinGrp.classList.add("hidden");
      }

      renderStudioSlots();
      renderStudioVoices();
    } catch (err) {
      $("#studio-error").textContent = `Could not load ${key}: ${err.message}`;
      $("#studio-error").classList.remove("hidden");
      console.error("Spine load error:", err);
    }
  }

  function renderStudioSlots() {
    const q = $("#slot-search").value.trim().toLowerCase();
    const slots = studioStage.slots.filter((s) => !q || s.toLowerCase().includes(q));
    $("#slot-count").textContent = studioStage.slots.length;
    const wrap = $("#studio-slot-list");
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    slots.slice(0, 200).forEach((name) => {
      const row = document.createElement("label");
      row.className = "slot-item";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = !studioStage.hiddenSlots.has(name);
      chk.addEventListener("change", () => {
        if (chk.checked) studioStage.hiddenSlots.delete(name);
        else studioStage.hiddenSlots.add(name);
      });
      const span = document.createElement("span");
      span.textContent = name;
      row.appendChild(span);
      row.appendChild(chk);
      frag.appendChild(row);
    });
    wrap.appendChild(frag);
  }

  function renderStudioVoices() {
    const wrap = $("#studio-voice-list");
    wrap.innerHTML = "";
    if (!state.index || !state.activeSpineMeta) return;

    const q = $("#studio-voice-search").value.trim().toLowerCase();
    const allClips = resolveBuiltInClipsForSpine(state.activeSpineMeta);
    const filtered = allClips.filter(
      (c) => !q || c.name.toLowerCase().includes(q) || c.key.toLowerCase().includes(q) || c.tag.toLowerCase().includes(q)
    );

    if (filtered.length === 0) {
      wrap.innerHTML = `<div class="hint-text" style="padding:6px">${escapeHtml(_uiText("spine.noBuiltInClips", "No built-in voice or SFX matched for this model."))}</div>`;
      return;
    }

    const subs = state.index.voiceSubtitles || {};
    const frag = document.createDocumentFragment();
    for (const t of filtered.slice(0, 120)) {
      const sub = subs[t.key];
      const div = document.createElement("div");
      div.className = "voice-row";
      const lbl = sub?.title ? `${sub.title} · ${t.name}` : t.name;
      div.innerHTML = `
        <div style="min-width:0; flex:1">
          <div title="${escapeHtml(lbl)}">▶ ${escapeHtml(lbl)}</div>
          ${sub?.text ? `<div class="voice-row-sub">${escapeHtml(sub.text)}</div>` : ""}
        </div>
        <span class="badge">${escapeHtml(t.tag)}</span>`;
      div.addEventListener("click", async () => {
        $$(".voice-row").forEach((el) => el.classList.remove("playing"));
        div.classList.add("playing");
        const isLoopBgm = t.tag === "BGM";
        $("#studio-voice-status").textContent = sub?.text ? `${sub.title}: ${sub.text.slice(0, 42)}` : t.name;
        $("#studio-audio-status-line").textContent = sub?.text || `Playing: ${t.name}`;
        try {
          await studioAudio.playUrl(`${window.GGXCloud.audioUrl(t.key)}`, () => {
            div.classList.remove("playing");
            $("#studio-voice-status").textContent = _uiText("spine.ready", "Ready");
            $("#studio-audio-status-line").textContent = _uiText("spine.ready", "Ready");
          }, isLoopBgm);
        } catch (err) {
          $("#studio-voice-status").textContent = `Error: ${err.message}`;
        }
      });
      frag.appendChild(div);
    }
    wrap.appendChild(frag);
  }

  $("#spine-search").addEventListener("input", _debounce((e) => {
    state.spineSearch = e.target.value;
    renderSpineList();
  }, 140));
  $("#spine-team-select").addEventListener("change", (e) => {
    state.spineTeam = e.target.value;
    renderSpineList();
  });
  $("#spine-filters")?.addEventListener("change", (e) => {
    state.spineFilter = e.target.value || "ALL";
    renderSpineList();
  });
  $("#studio-skin-select").addEventListener("change", (e) => {
    studioStage.setSkin(e.target.value);
  });
  $("#btn-anim-toggle").addEventListener("click", () => {
    const nextPaused = !studioStage.paused;
    if (!nextPaused && studioStage.animState) {
      const tr = studioStage.animState.getCurrent(0);
      const dur = tr?.animation?.duration || 0;
      if (tr && !tr.loop && dur > 0 && tr.trackTime >= dur - 0.002) {
        tr.trackTime = 0;
        tr.animationLast = -1;
      }
    }
    studioStage.paused = nextPaused;
    $("#btn-anim-toggle").textContent = studioStage.paused ? _uiText("spine.play", "Play") : _uiText("spine.pause", "Pause");
  });
  $("#btn-anim-restart").addEventListener("click", () => {
    studioStage.setAnimation(studioStage.currentAnim, $("#chk-anim-loop").checked);
    $("#btn-anim-toggle").textContent = _uiText("spine.pause", "Pause");
  });
  $("#btn-studio-play-matched")?.addEventListener("click", () => {
    playStudioMatchedAudio({ restartAnim: true });
  });
  $("#chk-anim-loop").addEventListener("change", (e) => {
    const wantLoop = Boolean(e.target.checked);
    studioStage.loop = wantLoop;
    const tr = studioStage.animState?.getCurrent(0);
    if (tr) {
      tr.loop = wantLoop;
      if (!wantLoop) {
        tr.next = null;
        const dur = tr.animation?.duration || 0;
        if (dur > 0 && tr.trackTime > dur) {
          tr.trackTime = tr.trackTime % dur;
          tr.animationLast = -1;
        }
      } else {
        const dur = tr.animation?.duration || 0;
        if (studioStage.paused && dur > 0 && tr.trackTime >= dur - 0.002) {
          tr.trackTime = 0;
          tr.animationLast = -1;
          studioStage.paused = false;
          $("#btn-anim-toggle").textContent = _uiText("spine.pause", "Pause");
        }
      }
    } else if (studioStage.currentAnim) {
      studioStage.setAnimation(studioStage.currentAnim, wantLoop);
    }
  });
  ["mousedown", "pointerdown", "touchstart"].forEach((ev) => {
    $("#rng-anim-seek").addEventListener(ev, () => {
      scrubbingAnim = true;
    });
  });
  ["mouseup", "pointerup", "touchend", "pointercancel"].forEach((ev) => {
    window.addEventListener(ev, () => {
      scrubbingAnim = false;
    });
  });
  $("#rng-anim-seek").addEventListener("input", (e) => {
    studioStage.paused = true;
    $("#btn-anim-toggle").textContent = "Play";
    const frac = parseFloat(e.target.value) || 0;
    studioStage.seekFraction(frac);
    const info = studioStage.getTrackInfo();
    $("#val-anim-time").textContent = `${info.current.toFixed(2)}s / ${info.duration.toFixed(2)}s`;
  });

  function setStudioSpeed(sp) {
    studioStage.speed = sp;
    const spEl = $("#rng-anim-speed");
    spEl.value = sp;
    _syncRangeFill(spEl);
    $("#val-anim-speed").textContent = `${sp.toFixed(2)}x`;
    $$("#studio-speed-chips .seg").forEach((b) =>
      b.classList.toggle("active", Math.abs(parseFloat(b.dataset.speed) - sp) < 0.01)
    );
  }
  $("#studio-speed-chips").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg");
    if (btn) setStudioSpeed(parseFloat(btn.dataset.speed));
  });
  $("#rng-anim-speed").addEventListener("input", (e) => {
    setStudioSpeed(parseFloat(e.target.value));
  });
  $("#studio-eye-seg").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg");
    if (!btn) return;
    studioStage.eyeMode = btn.dataset.eye;
    $$("#studio-eye-seg .seg").forEach((b) => b.classList.toggle("active", b === btn));
    studioStage._applyFaceState(0);
  });
  $("#chk-physics").addEventListener("change", (e) => {
    studioStage.physicsEnabled = e.target.checked;
  });
  $("#chk-pma").addEventListener("change", (e) => {
    studioStage.pma = e.target.checked;
  });
  $("#rng-lip-sens").addEventListener("input", (e) => {
    studioStage.lipThreshold = parseFloat(e.target.value);
    $("#val-lip-sens").textContent = studioStage.lipThreshold.toFixed(2);
  });
  $("#btn-slots-show-all").addEventListener("click", () => {
    studioStage.hiddenSlots.clear();
    renderStudioSlots();
  });
  $("#btn-slots-hide-fx").addEventListener("click", () => {
    studioStage.slots.forEach((s) => {
      if (/(effect|sweat|pale|mosaic|shadow|seieki|blur)/i.test(s)) {
        studioStage.hiddenSlots.add(s);
      }
    });
    renderStudioSlots();
  });
  $("#slot-search").addEventListener("input", _debounce(renderStudioSlots, 120));
  $("#studio-voice-search").addEventListener("input", _debounce(renderStudioVoices, 140));
  $("#btn-studio-stop-voice").addEventListener("click", () => {
    studioAudio.stop();
    if (typeof stopStudioMatchedSfx === "function") stopStudioMatchedSfx();
    $("#studio-voice-status").textContent = "Ready";
    $("#studio-audio-status-line").textContent = "Ready";
  });
  function renderStudioCockpitOverlay() {
    const bgLayer = $("#studio-cockpit-bg-layer");
    const fgLayer = $("#studio-cockpit-fg-layer");
    if (!bgLayer || !fgLayer) return;
    bgLayer.innerHTML = "";
    fgLayer.innerHTML = "";
    const cr = studioStage.cockpitMonitorRect;
    const cam = studioStage.renderer?.camera;
    if (!cr || studioStage.frameMode !== "cockpit" || !cam || !cam.viewportWidth || !cam.viewportHeight) return;
    const viewW = cam.viewportWidth * cam.zoom;
    const viewH = cam.viewportHeight * cam.zoom;
    const leftPct = 50 + ((cr.cx - cam.position.x) / viewW) * 100;
    const topPct = 50 - ((cr.cy - cam.position.y) / viewH) * 100;
    const wPct = (cr.size / viewW) * 100;
    const hPct = (cr.size / viewH) * 100;
    const bgWPct = ((cr.size * 0.980) / viewW) * 100;
    const bgHPct = ((cr.size * 0.980) / viewH) * 100;
    const cpScale = Number(((cr.monScale || 1) * (1920 / viewW)).toFixed(4));

    const bgBox = document.createElement("div");
    bgBox.className = "vn-cockpit-box";
    bgBox.style.left = `${leftPct.toFixed(3)}%`;
    bgBox.style.top = `${topPct.toFixed(3)}%`;
    bgBox.style.width = `${bgWPct.toFixed(3)}%`;
    bgBox.style.height = `${bgHPct.toFixed(3)}%`;
    bgBox.style.setProperty("--cp-scale", String(cpScale));
    bgLayer.appendChild(bgBox);

    const fgBox = document.createElement("div");
    fgBox.className = "vn-cockpit-box";
    fgBox.style.left = `${leftPct.toFixed(3)}%`;
    fgBox.style.top = `${topPct.toFixed(3)}%`;
    fgBox.style.width = `${wPct.toFixed(3)}%`;
    fgBox.style.height = `${hPct.toFixed(3)}%`;
    fgBox.style.setProperty("--cp-scale", String(cpScale));
    const bezel = document.createElement("div");
    bezel.className = "vn-cockpit-bezel";
    fgBox.appendChild(bezel);
    fgLayer.appendChild(fgBox);
  }

  function syncSpineCamButtons() {
    const fitBtn = $("#btn-spine-fit");
    const freeBtn = $("#btn-spine-free");
    const canvasEl = $("#studio-canvas");
    if (fitBtn) fitBtn.classList.toggle("accent", studioStage.cameraLocked);
    if (freeBtn) freeBtn.classList.toggle("accent", !studioStage.cameraLocked);
    if (canvasEl) canvasEl.classList.toggle("free-cam", !studioStage.cameraLocked);
  }
  $("#btn-spine-fit").addEventListener("click", () => {
    studioStage.cameraLocked = true;
    const isCockpit = /^SBCV\//i.test(studioStage.manifest?.key || "");
    studioStage.fitCamera(isCockpit ? "cockpit" : "wide16x9");
    syncSpineCamButtons();
  });
  $("#btn-spine-free").addEventListener("click", () => {
    studioStage.cameraLocked = false;
    if (studioStage.frameMode === "cockpit") {
      studioStage.fitCamera("wide16x9");
    }
    syncSpineCamButtons();
  });
  function applyStudioBackground(val) {
    const stageEl = $("#studio-stage");
    const imgEl = $("#studio-bg-img");
    if (!stageEl || !imgEl) return;
    stageEl.classList.remove("bg-zartum-card", "bg-grid", "bg-light", "bg-green");
    if (val === "zartum-card" || val === "navy" || val === "grid" || val === "light" || val === "green") {
      imgEl.classList.remove("visible");
      imgEl.removeAttribute("src");
      if (val !== "navy") stageEl.classList.add(`bg-${val}`);
    } else {
      imgEl.src = `${window.GGXCloud.imgUrl(val)}`;
      imgEl.classList.add("visible");
    }
  }
  $("#btn-spine-set-lobby")?.addEventListener("click", () => {
    if (!state.activeSpineKey) return;
    switchTab("lobby");
    openSpineInLobby(state.activeSpineKey);
  });
  $("#btn-spine-full")?.addEventListener("click", () => toggleFullscreen($("#studio-stage")));
  $("#btn-spine-shot")?.addEventListener("click", () => {
    const clean = (state.activeSpineKey || "spine").replace(/[^A-Za-z0-9_-]+/g, "_");
    captureStageNative1080({
      stage: studioStage,
      stageEl: $("#studio-stage"),
      bgImgEl: $("#studio-bg-img"),
      bgMode: $("#studio-bg-select")?.value || "zartum-card",
      filename: `${clean}.png`,
      includeCockpits: true,
    });
  });
  $("#studio-bg-select")?.addEventListener("change", (e) => {
    applyStudioBackground(e.target.value);
  });

  // ==================== 2. SCENES, SMART DEVICE (TALK + TWEETY) & EPISODES ====================
  const smartDevice = {
    app: "talk", // "talk" | "tweety"
    talkView: "directory", // "directory" | "call"
    tweetyCat: "main", // "main" | "solo"
    tweetyView: "feed", // "feed" | "thread"
    search: "",
    activeTalkId: null,
    tweetyReqToken: 0,
  };

  function _resolveHomeTalkPortrait(hs) {
    if (!hs) return "";
    if (hs.portraitKey) return hs.portraitKey;
    const hub = state.index?.characterHubs?.find((h) => h.baseId === hs.baseId);
    return hub?.avatarKey || hub?.coverImage || "";
  }

  function _resolveTweetyThumb(tk) {
    if (!tk) return "";
    for (const bid of tk.baseIds || []) {
      const hub = state.index?.characterHubs?.find((h) => h.baseId === String(bid));
      if (hub?.avatarKey || hub?.coverImage) return hub.avatarKey || hub.coverImage;
    }
    return "";
  }

  function _getFilteredTweetyTalks() {
    const q = (smartDevice.search || "").trim().toLowerCase();
    return (state.index?.talks || []).filter((t) => {
      const cat = t.category || (String(t.id).startsWith("100") ? "main" : "solo");
      if (!q && cat !== smartDevice.tweetyCat) return false;
      if (!q) return true;
      return (
        (t.id || "").toLowerCase().includes(q) ||
        (t.title || "").toLowerCase().includes(q) ||
        (t.preview || "").toLowerCase().includes(q) ||
        (t.participants || []).some((p) => p.toLowerCase().includes(q))
      );
    });
  }

  function _renderTweetyThreadDom(data) {
    const wrap = document.createElement("div");
    wrap.className = "tw-feed-thread";
    const msgs = (data.messages || []).filter((m) => m.text || (m.choices && m.choices.length));
    const totalReplies = Math.max(0, msgs.length - 1);

    msgs.forEach((m, idx) => {
      const post = document.createElement("div");
      post.className = `tw-post${m.isCommander ? " is-commander" : ""}${idx === msgs.length - 1 ? " is-last" : ""}`;
      const avatarSrc = m.senderAvatar
        ? `${window.GGXCloud.imgUrl(m.senderAvatar)}`
        : (m.isCommander ? window.GGXCloud.engineUrl("/engine/UI/log_icon_player.png") : "");
      const avatarHtml = avatarSrc
        ? `<img loading="lazy" decoding="async" src="${avatarSrc}" alt="${escapeHtml(m.senderName)}" />`
        : `<span>${escapeHtml((m.senderName || "?")[0])}</span>`;

      const lines = String(m.text || "").split("\n");
      let mentionLine = "";
      let bodyText = String(m.text || "");
      if (lines.length >= 2 && /^@[A-Za-z0-9_]+/.test(lines[0].trim())) {
        mentionLine = lines[0].trim();
        bodyText = lines.slice(1).join("\n").trim();
      }
      const statsHtml =
        idx === 0
          ? `<div class="tw-post-stats">
               <span class="tw-stat-reply" title="Replies">💬 ${totalReplies}</span>
               <span class="tw-stat-like" title="Likes">♥ ${Math.max(1, Math.min(9, (totalReplies % 5) + 1))}</span>
             </div>`
          : "";
      const choicesHtml =
        m.choices && m.choices.length
          ? `<div class="tw-choices">${m.choices
              .map((ch) => `<span class="tw-choice-pill">▸ ${escapeHtml(ch.text)}</span>`)
              .join("")}</div>`
          : "";

      post.innerHTML = `
        <div class="tw-rail-col">
          <div class="tw-avatar">${avatarHtml}</div>
        </div>
        <div class="tw-post-main">
          <div class="tw-post-head">
            <div class="tw-author-wrap">
              <span class="tw-author-name">${escapeHtml(m.senderName || "User")}</span>
              ${m.senderHandle ? `<span class="tw-author-handle">${escapeHtml(m.senderHandle)}</span>` : ""}
            </div>
            ${statsHtml}
          </div>
          ${mentionLine ? `<div class="tw-reply-to">${escapeHtml(mentionLine)}</div>` : ""}
          ${bodyText ? `<div class="tw-post-text">${escapeHtml(bodyText)}</div>` : ""}
          ${choicesHtml}
        </div>
      `;
      wrap.appendChild(post);
    });
    return wrap;
  }

  function renderSmartDeviceTalkDirectory() {
    const dirList = $("#sd-talk-dir-list");
    if (!dirList || !state.index) return;
    const q = (smartDevice.search || "").trim().toLowerCase();
    const hubsById = new Map((state.index.characterHubs || []).map((h) => [String(h.baseId), h]));
    const items = (state.index.homeScenarios || []).filter(
      (h) =>
        !q ||
        (h.id || "").toLowerCase().includes(q) ||
        (h.title || "").toLowerCase().includes(q) ||
        (h.charName || "").toLowerCase().includes(q)
    );
    dirList.innerHTML = "";
    const frag = document.createDocumentFragment();
    items.slice(0, 250).forEach((hs) => {
      const hub = hubsById.get(String(hs.baseId || ""));
      const pKey = _resolveHomeTalkPortrait(hs);
      const card = document.createElement("button");
      card.type = "button";
      card.className = `sd-talk-contact-card${phoneCall.activeHs?.id === hs.id ? " active" : ""}`;
      const squadLine = hub?.teamName || hs.title || "";
      const likesLine = hub?.favorite ? `Likes: ${hub.favorite}` : (hs.title || "");
      card.innerHTML = `
        <div class="sd-talk-contact-ava">
          ${pKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(pKey)}" alt="" />` : ""}
        </div>
        <div class="sd-talk-contact-info">
          <div class="sd-talk-contact-name">${escapeHtml(hs.charName || "Unit")}</div>
          <div class="sd-talk-contact-sub">${escapeHtml(squadLine)}${hs.title && hs.title !== squadLine ? ` · ${escapeHtml(hs.title)}` : ""}</div>
          ${likesLine ? `<div class="sd-talk-contact-likes">${escapeHtml(likesLine)}</div>` : ""}
        </div>
      `;
      card.addEventListener("click", () => openHomeTalkCall(hs, { autoRing: true }));
      frag.appendChild(card);
    });
    if (!items.length) {
      dirList.innerHTML = `<div class="hint-text" style="padding:28px;text-align:center;">No Talk entries match your search.</div>`;
    } else {
      dirList.appendChild(frag);
    }
  }

  function renderSmartDeviceTweetyFeed() {
    const bodyEl = $("#sd-tweety-body");
    if (!bodyEl || !state.index) return;
    const items = _getFilteredTweetyTalks();
    bodyEl.innerHTML = "";
    const listWrap = document.createElement("div");
    listWrap.className = "tw-overview-list";
    items.slice(0, 200).forEach((tk) => {
      const avKey = _resolveTweetyThumb(tk);
      const card = document.createElement("div");
      card.className = `tw-overview-card${smartDevice.activeTalkId === String(tk.id) ? " active" : ""}`;
      card.innerHTML = `
        <div class="tw-avatar">
          ${avKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(avKey)}" alt="" />` : `<span>TW</span>`}
        </div>
        <div class="tw-post-main">
          <div class="tw-post-head">
            <span class="tw-author-name">${escapeHtml(tk.title)}</span>
            <span class="tw-stat-reply">💬 ${Math.max(1, (tk.messageCount || 1) - 1)}</span>
          </div>
          <div class="tw-post-text">${escapeHtml(tk.preview || "")}</div>
        </div>
      `;
      card.addEventListener("click", () => openSmartDeviceTweety(tk.id));
      listWrap.appendChild(card);
    });
    if (!items.length) {
      bodyEl.innerHTML = `<div class="hint-text" style="padding:28px;text-align:center;">No Tweety threads match your filter.</div>`;
    } else {
      bodyEl.appendChild(listWrap);
    }
  }

  function _syncSmartDevicePanels() {
    const isTalk = smartDevice.app === "talk";
    $("#sd-panel-talk")?.classList.toggle("hidden", !isTalk);
    $("#sd-panel-tweety")?.classList.toggle("hidden", isTalk);
    $("#sd-nav-talk-group")?.classList.toggle("hidden", !isTalk);
    $("#sd-nav-tweety-group")?.classList.toggle("hidden", isTalk);

    $$("#sd-app-tabs .chip").forEach((c) => c.classList.toggle("active", c.dataset.sdapp === smartDevice.app));
    $$("#sd-nav-tweety-group .sd-holo-tab").forEach((b) =>
      b.classList.toggle("active", b.dataset.twcat === smartDevice.tweetyCat)
    );

    if (isTalk) {
      const showDir = smartDevice.talkView !== "call" || !phoneCall.activeHs;
      $("#sd-talk-directory")?.classList.toggle("hidden", !showDir);
      $("#sd-talk-call-view")?.classList.toggle("hidden", showDir);
      $("#btn-talk-back")?.classList.toggle("hidden", showDir);
      if (showDir) {
        if (typeof suspendPhoneCallOnLeave === "function") suspendPhoneCallOnLeave();
        renderSmartDeviceTalkDirectory();
      } else if (phoneCall.activeHs) {
        _renderPhoneUiState();
        _startPhoneViz();
      }
    } else {
      if (typeof suspendPhoneCallOnLeave === "function") suspendPhoneCallOnLeave();
      const showFeed = smartDevice.tweetyView !== "thread" || !smartDevice.activeTalkId;
      $("#btn-sd-tweety-back")?.classList.toggle("hidden", showFeed);
      if (showFeed) renderSmartDeviceTweetyFeed();
    }
  }

  function renderSmartDeviceList() {
    if (!state.index) return;
    const wrap = $("#sd-list");
    if (!wrap) return;
    const q = (smartDevice.search || "").trim().toLowerCase();
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();

    if (smartDevice.app === "talk") {
      const items = (state.index.homeScenarios || []).filter(
        (h) =>
          !q ||
          (h.id || "").toLowerCase().includes(q) ||
          (h.title || "").toLowerCase().includes(q) ||
          (h.charName || "").toLowerCase().includes(q)
      );
      items.slice(0, 300).forEach((hs) => {
        const div = document.createElement("div");
        const isAct = phoneCall.activeHs && phoneCall.activeHs.id === hs.id;
        const pKey = _resolveHomeTalkPortrait(hs);
        div.className = `ep-card${isAct ? " active" : ""}`;
        div.dataset.homeId = hs.id;
        div.innerHTML = `
          <div class="ep-card-phone-thumb">
            ${pKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(pKey)}" alt="" />` : ""}
          </div>
          <div class="ep-card-body">
            <div class="ep-card-top">
              <span>${escapeHtml(hs.charName || "Unit")}</span>
            </div>
            <div class="ep-card-dots"></div>
            <div class="ep-card-title">${escapeHtml(hs.title)}</div>
          </div>
        `;
        div.addEventListener("click", () => openHomeTalkCall(hs, { autoRing: true }));
        frag.appendChild(div);
      });
      if (smartDevice.talkView === "directory") renderSmartDeviceTalkDirectory();
    } else {
      const items = _getFilteredTweetyTalks();
      items.slice(0, 300).forEach((tk) => {
        const div = document.createElement("div");
        const isAct = smartDevice.activeTalkId === String(tk.id);
        const avKey = _resolveTweetyThumb(tk);
        div.className = `ep-card sd-tweety-item${isAct ? " active" : ""}`;
        div.dataset.talkId = tk.id;
        div.innerHTML = `
          <div class="ep-card-phone-thumb">
            ${avKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(avKey)}" alt="" />` : `<span>TW</span>`}
          </div>
          <div class="ep-card-body">
            <div class="ep-card-top">
              <span>${escapeHtml(tk.title)}</span>
            </div>
            <div class="ep-card-dots"></div>
            <div class="ep-card-title sd-tweety-prev">${escapeHtml(tk.preview || "")}</div>
          </div>
        `;
        div.addEventListener("click", () => openSmartDeviceTweety(tk.id));
        frag.appendChild(div);
      });
      if (smartDevice.tweetyView === "feed") renderSmartDeviceTweetyFeed();
    }
    wrap.appendChild(frag);
  }

  async function openSmartDeviceTweety(talkId) {
    if (!talkId) return;
    const summary = (state.index?.talks || []).find((t) => String(t.id) === String(talkId));
    smartDevice.app = "tweety";
    smartDevice.tweetyView = "thread";
    if (summary) {
      smartDevice.tweetyCat = summary.category || (String(summary.id).startsWith("100") ? "main" : "solo");
    }
    smartDevice.activeTalkId = String(talkId);
    _syncSmartDevicePanels();
    renderSmartDeviceList();
    $$("#sd-list [data-talk-id]").forEach((el) =>
      el.classList.toggle("active", el.dataset.talkId === smartDevice.activeTalkId)
    );
    const bodyEl = $("#sd-tweety-body");
    if (bodyEl) bodyEl.innerHTML = `<div class="hint-text" style="padding:24px;text-align:center;">Loading conversation...</div>`;
    const reqTok = ++smartDevice.tweetyReqToken;
    try {
      const [res] = await Promise.all([
        fetch(`/api/talk/${encodeURIComponent(talkId)}`),
        window.GGXLocale?.ensureLocaleTalk ? window.GGXLocale.ensureLocaleTalk(window.GGXLocale.getLang(), talkId) : null,
      ]);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rawData = await res.json();
      _rawTalkCache.set(String(talkId), rawData);
      const data = window.GGXLocale ? window.GGXLocale.localizeTalk(talkId, rawData) : rawData;
      if (reqTok !== smartDevice.tweetyReqToken) return;
      if (bodyEl) {
        bodyEl.innerHTML = "";
        bodyEl.appendChild(_renderTweetyThreadDom(data));
        bodyEl.scrollTop = 0;
      }
    } catch (err) {
      if (reqTok !== smartDevice.tweetyReqToken) return;
      if (bodyEl) bodyEl.innerHTML = `<div class="hint-text" style="padding:24px;text-align:center;">Error loading chat: ${escapeHtml(err.message)}</div>`;
    }
  }

  const SMART_DEVICE_UI_ASSETS = [
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/frm_smartdevice_left.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/frm_smartdevice_right.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/frm_sns_talk.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bg_talk_bg.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/dialog_header.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/icon_sns_arrow_back.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bt_sns_takl_later.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bt_sns_takl_answer.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bt_toggle_on.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bt_toggle_off.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bt1_pink.png",
    "https://pub-f3d89f8979754899947e04b6f57d531f.r2.dev/engine/UI/bt1_blue.png",
  ];
  let _sdReadyPromise = null;
  let _sdAssetsReady = false;

  function _preloadImageUrl(url, timeoutMs = 4500) {
    if (!url) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (typeof img.decode === "function") {
          img.decode().then(finish, finish);
        } else {
          finish();
        }
      };
      img.onerror = finish;
      img.src = url;
      if (img.complete && img.naturalWidth > 0) {
        if (typeof img.decode === "function") img.decode().then(finish, finish);
        else finish();
      }
    });
  }

  function _setSmartDeviceWaiting(waiting) {
    const shell = $("#talk-device-shell");
    const loader = $("#sd-stage-loader");
    if (waiting) {
      shell?.classList.add("is-loading");
      loader?.classList.remove("hidden");
    } else {
      shell?.classList.remove("is-loading");
      loader?.classList.add("hidden");
    }
  }

  function _ensureSmartDeviceReady(extraPortraitKeys = []) {
    if (_sdAssetsReady) {
      if ($("#pane-smart-device")?.classList.contains("active")) {
        initSmartDeviceIfNeeded();
        _setSmartDeviceWaiting(false);
      }
      return Promise.resolve();
    }
    _setSmartDeviceWaiting(true);
    if (!_sdReadyPromise) {
      _sdReadyPromise = (async () => {
        const uiPromises = SMART_DEVICE_UI_ASSETS.map((u) => _preloadImageUrl(u, 4500));
        const inlineImgs = Array.from($$("#talk-device-shell img[src]")).map((el) => {
          const s = el.getAttribute("src") || "";
          if (!s) return Promise.resolve();
          if (el.complete && el.naturalWidth > 0) {
            return typeof el.decode === "function" ? el.decode().catch(() => {}) : Promise.resolve();
          }
          return new Promise((res) => {
            const t = setTimeout(res, 4500);
            const ok = () => { clearTimeout(t); res(); };
            el.addEventListener("load", ok, { once: true });
            el.addEventListener("error", ok, { once: true });
          });
        });

        const portraitTask = (async () => {
          if (!window.GGXCloud || !state.index) return;
          const sdKeys = [...extraPortraitKeys.filter(Boolean)];
          for (const hs of (state.index.homeScenarios || []).slice(0, 80)) {
            const k = typeof _resolveHomeTalkPortrait === "function" ? _resolveHomeTalkPortrait(hs) : "";
            if (k) sdKeys.push(k);
          }
          for (const tk of (state.index.talks || []).slice(0, 40)) {
            const k = typeof _resolveTweetyThumb === "function" ? _resolveTweetyThumb(tk) : "";
            if (k) sdKeys.push(k);
          }
          const uniqKeys = Array.from(new Set(sdKeys));
          await window.GGXCloud.preloadImages(uniqKeys).catch(() => {});
          // Decode the initial visible batch of avatars so directory/feed cards paint with zero pop-in
          const initialUrls = uniqKeys
            .slice(0, 16)
            .map((k) => window.GGXCloud.imgUrl(k))
            .filter(Boolean);
          await Promise.all(initialUrls.map((u) => _preloadImageUrl(u, 3000)));
        })();

        await Promise.race([
          Promise.all([...uiPromises, ...inlineImgs, portraitTask]),
          new Promise((res) => setTimeout(res, 5500)),
        ]);

        _sdAssetsReady = true;
        _lazyTabsReady.smartDevice = true;
      })();
    }
    return _sdReadyPromise.then(() => {
      if ($("#pane-smart-device")?.classList.contains("active")) {
        initSmartDeviceIfNeeded();
        requestAnimationFrame(() => {
          if ($("#pane-smart-device")?.classList.contains("active")) {
            _setSmartDeviceWaiting(false);
          }
        });
      }
    });
  }

  function initSmartDeviceIfNeeded() {
    _syncSmartDevicePanels();
    renderSmartDeviceList();
    if (smartDevice.app === "tweety" && smartDevice.tweetyView === "thread" && !smartDevice.activeTalkId) {
      const firstTk = _getFilteredTweetyTalks()[0] || state.index?.talks?.[0];
      if (firstTk) openSmartDeviceTweety(firstTk.id);
    }
  }

  function openSmartDevice({ app = "talk", homeScenario = null, talkId = null, search = "" } = {}) {
    smartDevice.app = app === "tweety" ? "tweety" : "talk";
    if (search !== undefined) {
      smartDevice.search = search;
      const sEl = $("#sd-search");
      if (sEl) sEl.value = search;
    }
    if (smartDevice.app === "talk") {
      smartDevice.talkView = homeScenario ? "call" : "directory";
    } else {
      smartDevice.tweetyView = talkId ? "thread" : "feed";
    }
    const extraKeys = [];
    if (homeScenario && typeof _resolveHomeTalkPortrait === "function") {
      const pk = _resolveHomeTalkPortrait(homeScenario);
      if (pk) extraKeys.push(pk);
    }
    const readyP = _sdAssetsReady ? null : _ensureSmartDeviceReady(extraKeys);
    switchTab("smart-device");
    const applyTarget = () => {
      _syncSmartDevicePanels();
      renderSmartDeviceList();
      if (smartDevice.app === "talk" && homeScenario) {
        openHomeTalkCall(homeScenario, { autoRing: true });
      } else if (smartDevice.app === "tweety" && talkId) {
        openSmartDeviceTweety(talkId);
      }
    };
    if (_sdAssetsReady) {
      applyTarget();
    } else if (readyP) {
      readyP.then(() => {
        if ($("#pane-smart-device")?.classList.contains("active")) {
          applyTarget();
        }
      });
    }
    _scheduleHistoryPush();
  }

  $("#sd-app-tabs")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    smartDevice.app = chip.dataset.sdapp === "tweety" ? "tweety" : "talk";
    _syncSmartDevicePanels();
    renderSmartDeviceList();
  });
  $("#sd-search")?.addEventListener("input", _debounce((e) => {
    smartDevice.search = e.target.value || "";
    renderSmartDeviceList();
  }, 140));
  $("#btn-sd-nav-talk")?.addEventListener("click", () => {
    smartDevice.app = "talk";
    smartDevice.talkView = "directory";
    _syncSmartDevicePanels();
    renderSmartDeviceList();
  });
  $("#sd-nav-tweety-group")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".sd-holo-tab");
    if (!btn || !btn.dataset.twcat) return;
    smartDevice.app = "tweety";
    smartDevice.tweetyCat = btn.dataset.twcat;
    smartDevice.tweetyView = "feed";
    _syncSmartDevicePanels();
    renderSmartDeviceList();
  });
  $("#btn-sd-tweety-back")?.addEventListener("click", () => {
    smartDevice.tweetyView = "feed";
    _syncSmartDevicePanels();
  });

  function renderSceneList() {
    if (!state.index) return;
    if (state.sceneMode === "home") state.sceneMode = "full";
    const q = state.sceneSearch.trim().toLowerCase();
    const wrap = $("#scene-list");
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();

    const items = state.index.scenes.filter((s) => {
      if (state.sceneMode === "full" && !s.hasFullScript) return false;
      if (state.sceneMode === "audio" && s.audioCount === 0) return false;
      if (!q) return true;
      return (
        s.id.toLowerCase().includes(q) ||
        s.title.toLowerCase().includes(q) ||
        s.episodeTitle.toLowerCase().includes(q)
      );
    });
    items.slice(0, 250).forEach((sc) => {
      const div = document.createElement("div");
      const isAct = state.activeSceneMeta && state.activeSceneMeta.id === sc.id;
      div.className = `ep-card${isAct ? " active" : ""}`;
      div.dataset.sceneId = sc.id;

      const thumbHtml = sc.thumbKey
        ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(sc.thumbKey)}" alt="" />`
        : `<span>${sc.hasFullScript ? "Story" : "Scene"}</span>`;

      div.innerHTML = `
        <div class="ep-card-thumb">${thumbHtml}</div>
        <div class="ep-card-body">
          <div class="ep-card-top">
            <span>${escapeHtml(sc.episodeTitle || sc.chapterTitle || "Story")}</span>
          </div>
          <div class="ep-card-dots"></div>
          <div class="ep-card-title">${escapeHtml(sc.title || sc.id)}</div>
        </div>
      `;
      div.addEventListener("click", () => openMasterScene(sc));
      frag.appendChild(div);
    });
    wrap.appendChild(frag);
  }

  $("#scene-search").addEventListener("input", _debounce((e) => {
    state.sceneSearch = e.target.value;
    renderSceneList();
  }, 140));
  $("#scene-filters").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    state.sceneMode = chip.dataset.mode;
    $$("#scene-filters .chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderSceneList();
  });

  // Draggable vertical splitter between VN Stage and Timeline Composer
  (function _initSceneComposerResizer() {
    const resizer = $("#scene-composer-resizer");
    const compEl = $("#composer-panel");
    const wsEl = $("#scene-vn-workspace");
    if (!resizer || !compEl || !wsEl) return;

    const STORAGE_KEY = "ggx_composer_height";
    const DEFAULT_H = 218;
    const MIN_H = 104;

    const applyComposerHeight = (rawH, save = false) => {
      const wsRect = wsEl.getBoundingClientRect();
      const maxH = wsRect.height > 320 ? Math.max(MIN_H + 60, Math.round(wsRect.height * 0.68)) : 520;
      const clamped = Math.max(MIN_H, Math.min(maxH, Math.round(rawH)));
      compEl.style.flex = `0 0 ${clamped}px`;
      compEl.style.height = `${clamped}px`;
      if (save) {
        try {
          localStorage.setItem(STORAGE_KEY, String(clamped));
        } catch (_) {}
      }
      vnStage.resize();
      vnStage.fitCamera();
      if (typeof _fitTitleBannerText === "function" && !$("#vn-title-banner")?.classList.contains("hidden")) {
        _fitTitleBannerText();
      }
      if (typeof _fitAdvDialogueText === "function" && state.typewriterFullText) {
        _fitAdvDialogueText(state.typewriterFullText);
      }
      if (hiddenCharStage.skeleton) {
        hiddenCharStage.resize();
        hiddenCharStage.fitCamera("shot");
      }
    };

    try {
      const saved = parseInt(localStorage.getItem(STORAGE_KEY) || "", 10);
      if (Number.isFinite(saved) && saved >= MIN_H) {
        compEl.style.flex = `0 0 ${saved}px`;
        compEl.style.height = `${saved}px`;
      }
    } catch (_) {}

    let dragging = false;
    let rafId = null;
    let pendingH = null;

    resizer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      resizer.classList.add("dragging");
      document.body.classList.add("is-resizing-row");
      try { resizer.setPointerCapture(e.pointerId); } catch (_) {}
    });

    resizer.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const wsRect = wsEl.getBoundingClientRect();
      pendingH = wsRect.bottom - e.clientY;
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (pendingH !== null) applyComposerHeight(pendingH, false);
        });
      }
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove("dragging");
      document.body.classList.remove("is-resizing-row");
      try { resizer.releasePointerCapture(e.pointerId); } catch (_) {}
      if (pendingH !== null) {
        applyComposerHeight(pendingH, true);
        pendingH = null;
      }
    };
    resizer.addEventListener("pointerup", endDrag);
    resizer.addEventListener("pointercancel", endDrag);
    resizer.addEventListener("dblclick", () => applyComposerHeight(DEFAULT_H, true));
  })();

  // ==================== SMART DEVICE TALK PHONE CALL CONTROLLER ====================
  const phoneCall = {
    activeHs: null,
    phase: "idle", // idle | incoming | active | ended
    lineIndex: 0,
    subtitlesOn: true,
    voicesOn: true,
    timerId: null,
    lineTimer: null,
    startTs: 0,
    elapsedSec: 0,
    token: 0,
    ringAudio: new Audio(),
    voiceAudio: new Audio(),
    audioCtx: null,
    analyser: null,
    sourceNode: null,
    dataArr: null,
    vizRaf: null,
    playedIds: new Set(),
  };
  phoneCall.ringAudio.crossOrigin = "anonymous";
  phoneCall.voiceAudio.crossOrigin = "anonymous";
  phoneCall.ringAudio.loop = true;
  phoneCall.ringAudio.volume = 0.52;

  function _formatCallTimer(sec) {
    const s = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function _syncPhoneTogglesUI() {
    const subBtn = $("#btn-talk-toggle-sub");
    const voiBtn = $("#btn-talk-toggle-voice");
    if (subBtn) {
      subBtn.dataset.on = String(phoneCall.subtitlesOn);
      subBtn.setAttribute("aria-pressed", String(phoneCall.subtitlesOn));
      const img = subBtn.querySelector("img");
      if (img) img.src = phoneCall.subtitlesOn ? window.GGXCloud.engineUrl("/engine/UI/bt_toggle_on.png") : window.GGXCloud.engineUrl("/engine/UI/bt_toggle_off.png");
    }
    if (voiBtn) {
      voiBtn.dataset.on = String(phoneCall.voicesOn);
      voiBtn.setAttribute("aria-pressed", String(phoneCall.voicesOn));
      const img = voiBtn.querySelector("img");
      if (img) img.src = phoneCall.voicesOn ? window.GGXCloud.engineUrl("/engine/UI/bt_toggle_on.png") : window.GGXCloud.engineUrl("/engine/UI/bt_toggle_off.png");
    }
    const subBox = $("#talk-subtitle-box");
    const subEl = $("#talk-subtitle-text");
    const hasSubText = Boolean(subEl && String(subEl.textContent || "").trim());
    if (subBox) {
      subBox.classList.toggle("is-hidden", !phoneCall.subtitlesOn);
      subBox.classList.toggle("is-empty", !hasSubText);
    }
    phoneCall.voiceAudio.muted = !phoneCall.voicesOn;
  }

  function _ensurePhoneAnalyser() {
    if (phoneCall.analyser) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      phoneCall.audioCtx = new AC();
      phoneCall.analyser = phoneCall.audioCtx.createAnalyser();
      phoneCall.analyser.fftSize = 128;
      phoneCall.analyser.smoothingTimeConstant = 0.36;
      phoneCall.sourceNode = phoneCall.audioCtx.createMediaElementSource(phoneCall.voiceAudio);
      phoneCall.sourceNode.connect(phoneCall.analyser);
      phoneCall.analyser.connect(phoneCall.audioCtx.destination);
      phoneCall.dataArr = new Uint8Array(phoneCall.analyser.fftSize);
      phoneCall.freqArr = new Uint8Array(phoneCall.analyser.frequencyBinCount);
    } catch (_) {
      phoneCall.analyser = null;
    }
  }

  function _stopRingtone() {
    try {
      phoneCall.ringAudio.pause();
      phoneCall.ringAudio.currentTime = 0;
    } catch (_) {}
  }

  function _startRingtone() {
    _stopRingtone();
    try {
      phoneCall.ringAudio.src = window.GGXCloud.engineUrl("/engine/UI/Gacha_Call.wav");
      const p = phoneCall.ringAudio.play();
      if (p && p.catch) p.catch(() => {});
    } catch (_) {}
  }

  function _stopPhoneViz() {
    if (phoneCall.vizRaf) {
      cancelAnimationFrame(phoneCall.vizRaf);
      phoneCall.vizRaf = null;
    }
    phoneCall.vizLevel = 0;
    phoneCall.vizBars = null;
    phoneCall.vizLastTs = 0;
    const cvs = $("#talk-visualizer-canvas");
    if (cvs) {
      const ctx = cvs.getContext("2d");
      ctx?.clearRect(0, 0, cvs.width, cvs.height);
    }
  }

  function _startPhoneViz() {
    if (phoneCall.vizRaf) cancelAnimationFrame(phoneCall.vizRaf);
    phoneCall.vizLastTs = 0;
    const drawFrame = () => {
      const cvs = $("#talk-visualizer-canvas");
      if (!cvs || phoneCall.phase === "idle") {
        phoneCall.vizRaf = null;
        return;
      }
      const ctx = cvs.getContext("2d");
      const w = cvs.width;
      const h = cvs.height;
      const cx = w / 2;
      const cy = h / 2;
      ctx.clearRect(0, 0, w, h);

      const nowMs = performance.now();
      const dt = phoneCall.vizLastTs
        ? Math.min(0.05, Math.max(0.004, (nowMs - phoneCall.vizLastTs) / 1000))
        : 1 / 60;
      phoneCall.vizLastTs = nowMs;
      const now = nowMs / 1000;

      const BARS = 36;
      const INNER_R = 109;
      const BASE_LEN = 8.5;
      const BAR_WIDTH = 8.4;

      if (phoneCall.phase === "incoming") {
        phoneCall.vizLevel = 0;
        phoneCall.vizBars = null;
        // Game-faithful pulsing ring of 36 rounded white capsules while Receiving
        const pulse = 0.72 + 0.28 * (0.5 + 0.5 * Math.sin(now * 3.8));
        ctx.strokeStyle = `rgba(255, 255, 255, ${pulse.toFixed(3)})`;
        ctx.lineWidth = BAR_WIDTH;
        ctx.lineCap = "round";
        for (let i = 0; i < BARS; i++) {
          const ang = (i / BARS) * Math.PI * 2 - Math.PI / 2;
          const x1 = cx + Math.cos(ang) * INNER_R;
          const y1 = cy + Math.sin(ang) * INNER_R;
          const x2 = cx + Math.cos(ang) * (INNER_R + BASE_LEN);
          const y2 = cy + Math.sin(ang) * (INNER_R + BASE_LEN);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }
      } else if (phoneCall.phase === "active") {
        // 36-capsule circular radial voice spectrum (matched to in-game TALK pill ring with clean gap around avatar)
        let targetRms = 0;
        let lowBand = 0;
        let midBand = 0;
        let highBand = 0;
        const isSpeaking =
          phoneCall.voicesOn &&
          !phoneCall.voiceAudio.paused &&
          !phoneCall.voiceAudio.ended &&
          phoneCall.voiceAudio.readyState >= 2;
        if (phoneCall.analyser && phoneCall.dataArr && isSpeaking) {
          phoneCall.analyser.getByteTimeDomainData(phoneCall.dataArr);
          let sumSq = 0;
          for (let i = 0; i < phoneCall.dataArr.length; i++) {
            const v = (phoneCall.dataArr[i] - 128) / 128;
            sumSq += v * v;
          }
          const raw = Math.sqrt(sumSq / phoneCall.dataArr.length);
          if (raw > 0.008) {
            const db = 20 * Math.log10(raw);
            targetRms = Math.max(0, Math.min(1, (db + 42) / 34));
          }
          if (phoneCall.freqArr) {
            phoneCall.analyser.getByteFrequencyData(phoneCall.freqArr);
            const fl = phoneCall.freqArr;
            const avgSlice = (a, b) => {
              let s = 0;
              const end = Math.min(b, fl.length);
              const cnt = Math.max(1, end - a);
              for (let k = a; k < end; k++) s += fl[k];
              return (s / cnt) / 255;
            };
            lowBand = Math.min(1, avgSlice(1, 5) * 1.35);
            midBand = Math.min(1, avgSlice(5, 14) * 1.45);
            highBand = Math.min(1, avgSlice(14, 28) * 1.55);
          }
        } else if (isSpeaking) {
          targetRms = 0.30 + 0.22 * Math.abs(Math.sin(now * 6.2));
          lowBand = targetRms * 0.92;
          midBand = targetRms * 0.88;
          highBand = targetRms * 0.72;
        }

        const curLevel = phoneCall.vizLevel || 0;
        const levelRate = targetRms > curLevel ? (1 - Math.exp(-dt * 28)) : (1 - Math.exp(-dt * 14));
        const level = curLevel + (targetRms - curLevel) * levelRate;
        phoneCall.vizLevel = level;

        if (!phoneCall.vizBars || phoneCall.vizBars.length !== BARS) {
          phoneCall.vizBars = new Float32Array(BARS).fill(BASE_LEN);
        }
        const barRise = 1 - Math.exp(-dt * 26);
        const barFall = 1 - Math.exp(-dt * 14);
        // Primary & secondary smooth localized wave crests (matching the game's rounded bell-cluster motion)
        const lobeA = now * 1.05 + 1.15;
        const lobeB = -now * 0.75 + 3.85;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = BAR_WIDTH;
        ctx.lineCap = "round";
        for (let i = 0; i < BARS; i++) {
          const ang = (i / BARS) * Math.PI * 2 - Math.PI / 2;
          const w1 = Math.pow(Math.max(0, Math.cos(ang - lobeA)), 6);
          const w2 = Math.pow(Math.max(0, Math.cos(ang - lobeB)), 8);
          const e1 = midBand * 0.65 + level * 0.35;
          const e2 = lowBand * 0.55 + highBand * 0.25 + level * 0.20;
          const env = Math.min(1.0, w1 * e1 * 1.05 + w2 * e2 * 0.55);
          const targetLen = BASE_LEN + env * 25.5;
          const prevLen = phoneCall.vizBars[i];
          const barLen = prevLen + (targetLen - prevLen) * (targetLen > prevLen ? barRise : barFall);
          phoneCall.vizBars[i] = barLen;
          const x1 = cx + Math.cos(ang) * INNER_R;
          const y1 = cy + Math.sin(ang) * INNER_R;
          const x2 = cx + Math.cos(ang) * (INNER_R + barLen);
          const y2 = cy + Math.sin(ang) * (INNER_R + barLen);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }
      } else if (phoneCall.phase === "ended" || phoneCall.phase === "paused") {
        phoneCall.vizLevel = 0;
        phoneCall.vizBars = null;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.62)";
        ctx.lineWidth = BAR_WIDTH;
        ctx.lineCap = "round";
        for (let i = 0; i < BARS; i++) {
          const ang = (i / BARS) * Math.PI * 2 - Math.PI / 2;
          const x1 = cx + Math.cos(ang) * INNER_R;
          const y1 = cy + Math.sin(ang) * INNER_R;
          const x2 = cx + Math.cos(ang) * (INNER_R + BASE_LEN);
          const y2 = cy + Math.sin(ang) * (INNER_R + BASE_LEN);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }
      }
      phoneCall.vizRaf = requestAnimationFrame(drawFrame);
    };
    phoneCall.vizRaf = requestAnimationFrame(drawFrame);
  }

  function stopPhoneCall(keepSelection = false) {
    phoneCall.token++;
    _stopRingtone();
    _stopPhoneViz();
    try {
      phoneCall.voiceAudio.pause();
      phoneCall.voiceAudio.removeAttribute("src");
    } catch (_) {}
    if (phoneCall.timerId) {
      clearInterval(phoneCall.timerId);
      phoneCall.timerId = null;
    }
    if (phoneCall.lineTimer) {
      clearTimeout(phoneCall.lineTimer);
      phoneCall.lineTimer = null;
    }
    if (!keepSelection) {
      phoneCall.phase = "idle";
    }
  }

  function suspendPhoneCallOnLeave() {
    phoneCall.token++;
    _stopRingtone();
    _stopPhoneViz();
    try {
      phoneCall.voiceAudio.pause();
      phoneCall.voiceAudio.removeAttribute("src");
    } catch (_) {}
    if (phoneCall.timerId) {
      clearInterval(phoneCall.timerId);
      phoneCall.timerId = null;
    }
    if (phoneCall.lineTimer) {
      clearTimeout(phoneCall.lineTimer);
      phoneCall.lineTimer = null;
    }
    if (phoneCall.activeHs) {
      if (phoneCall.phase === "active") {
        phoneCall.phase = "paused";
      } else if (phoneCall.phase === "incoming") {
        phoneCall.phase = "ended";
      }
      _renderPhoneUiState();
    }
  }

  function _markHomeTalkPlayed(hs) {
    if (!hs || !hs.id) return;
    phoneCall.playedIds.add(hs.id);
  }

  function _renderPhoneUiState() {
    const hs = phoneCall.activeHs;
    const pKey = _resolveHomeTalkPortrait(hs);
    const av = $("#talk-caller-avatar");
    if (av) {
      if (pKey) av.src = `${window.GGXCloud.imgUrl(pKey)}`;
      else av.removeAttribute("src");
    }
    $("#talk-caller-name").textContent = hs?.charName || _uiText("sd.selectHomeTalk", "Select a Home Talk");
    $("#talk-call-topic").textContent = hs?.title || "";

    const stEl = $("#talk-caller-status");
    const progEl = $("#talk-call-progress");
    const incEl = $("#talk-incoming-controls");
    const actEl = $("#talk-active-area");
    const actCtrlEl = $("#talk-active-controls");
    const endEl = $("#talk-ended-controls");
    const resumeBtn = $("#btn-talk-resume");

    const ph = phoneCall.phase;
    incEl?.classList.toggle("hidden", ph !== "incoming");
    actEl?.classList.toggle("hidden", ph !== "active" && ph !== "paused" && ph !== "ended");
    actCtrlEl?.classList.toggle("hidden", ph !== "active");
    endEl?.classList.toggle("hidden", ph !== "paused" && ph !== "ended");
    resumeBtn?.classList.toggle("hidden", ph !== "paused");

    if (stEl) {
      stEl.classList.toggle("ringing", ph === "incoming");
      if (ph === "incoming") {
        stEl.textContent = _uiText("sd.receiving", "Receiving");
      } else if (ph === "active") {
        stEl.textContent = _formatCallTimer(phoneCall.elapsedSec);
      } else if (ph === "paused") {
        stEl.textContent = _uiText("sd.callPaused", "Call paused · {time}", { time: _formatCallTimer(phoneCall.elapsedSec) });
      } else if (ph === "ended") {
        stEl.textContent = _uiText("sd.callEnded", "Call ended · {time}", { time: _formatCallTimer(phoneCall.elapsedSec) });
      } else {
        stEl.textContent = "";
      }
    }
    if (progEl) {
      const total = hs?.lines?.length || 0;
      progEl.textContent =
        (ph === "active" || ph === "paused") && total
          ? `${Math.min(total, phoneCall.lineIndex + 1)} / ${total}`
          : total
            ? _uiText("sd.linesCount", "{count} lines", { count: total })
            : "";
    }
    const prevBtn = $("#btn-talk-prev");
    if (prevBtn) prevBtn.disabled = phoneCall.lineIndex <= 0;
    _syncPhoneTogglesUI();
  }

  function _playPhoneCallLine(idx) {
    const hs = phoneCall.activeHs;
    if (!hs || !hs.lines?.length) return;
    if (idx >= hs.lines.length) {
      // Finish active call cleanly
      if (phoneCall.timerId) {
        clearInterval(phoneCall.timerId);
        phoneCall.timerId = null;
      }
      if (phoneCall.lineTimer) {
        clearTimeout(phoneCall.lineTimer);
        phoneCall.lineTimer = null;
      }
      phoneCall.phase = "ended";
      _markHomeTalkPlayed(hs);
      _renderPhoneUiState();
      return;
    }
    if (idx < 0) idx = 0;
    phoneCall.lineIndex = idx;
    const tok = phoneCall.token;
    const ln = hs.lines[idx];
    const cleanTxt = String(ln.text || "")
      .replace(/%usernameusernameuserna%|%username%/g, _playerTitle())
      .replace(/\\n/g, "\n")
      .trim();
    const subEl = $("#talk-subtitle-text");
    if (subEl) subEl.textContent = cleanTxt;
    _renderPhoneUiState();

    if (phoneCall.lineTimer) {
      clearTimeout(phoneCall.lineTimer);
      phoneCall.lineTimer = null;
    }
    try {
      phoneCall.voiceAudio.onended = null;
      phoneCall.voiceAudio.onerror = null;
      phoneCall.voiceAudio.pause();
    } catch (_) {}

    const advanceNext = () => {
      if (tok !== phoneCall.token || phoneCall.phase !== "active") return;
      phoneCall.lineTimer = setTimeout(() => {
        if (tok === phoneCall.token && phoneCall.phase === "active") {
          _playPhoneCallLine(idx + 1);
        }
      }, 360);
    };

    if (ln.audioKey) {
      _ensurePhoneAnalyser();
      if (phoneCall.audioCtx && phoneCall.audioCtx.state === "suspended") {
        phoneCall.audioCtx.resume().catch(() => {});
      }
      phoneCall.voiceAudio.muted = !phoneCall.voicesOn;
      phoneCall.voiceAudio.src = `${window.GGXCloud.audioUrl(ln.audioKey)}`;
      phoneCall.voiceAudio.onended = advanceNext;
      phoneCall.voiceAudio.onerror = () => {
        phoneCall.lineTimer = setTimeout(advanceNext, 2600);
      };
      const pr = phoneCall.voiceAudio.play();
      if (pr && pr.catch) {
        pr.catch(() => {
          phoneCall.lineTimer = setTimeout(advanceNext, Math.max(2200, cleanTxt.length * 48));
        });
      }
    } else {
      phoneCall.lineTimer = setTimeout(advanceNext, Math.max(2200, cleanTxt.length * 52));
    }
  }

  function openHomeTalkCall(hs, opts = {}) {
    if (!hs) return;
    if (Array.isArray(hs.lines) && hs.lines.length > 1) {
      hs.lines.sort((a, b) => {
        const oa = Number(a?.order ?? (Array.isArray(a?.raw) ? a.raw[2] : 0)) || 999999;
        const ob = Number(b?.order ?? (Array.isArray(b?.raw) ? b.raw[2] : 0)) || 999999;
        if (oa !== ob) return oa - ob;
        return Number(a?.id || 0) - Number(b?.id || 0);
      });
    }
    stopPhoneCall(true);
    phoneCall.activeHs = hs;
    phoneCall.phase = "incoming";
    phoneCall.lineIndex = 0;
    phoneCall.elapsedSec = 0;
    smartDevice.app = "talk";
    smartDevice.talkView = "call";
    $("#sd-talk-directory")?.classList.add("hidden");
    $("#sd-talk-call-view")?.classList.remove("hidden");
    $("#btn-talk-back")?.classList.remove("hidden");
    $$("#sd-list [data-home-id]").forEach((el) =>
      el.classList.toggle("active", el.dataset.homeId === hs.id)
    );
    _renderPhoneUiState();
    _startPhoneViz();
    if (opts.autoRing !== false) {
      _startRingtone();
    }
  }

  function answerPhoneCall() {
    const hs = phoneCall.activeHs;
    if (!hs) return;
    const tok = ++phoneCall.token;
    _stopRingtone();
    _markHomeTalkPlayed(hs);
    _ensurePhoneAnalyser();
    if (phoneCall.audioCtx && phoneCall.audioCtx.state === "suspended") {
      phoneCall.audioCtx.resume().catch(() => {});
    }
    phoneCall.phase = "active";
    phoneCall.lineIndex = 0;
    phoneCall.elapsedSec = 0;
    phoneCall.startTs = Date.now();
    if (phoneCall.timerId) clearInterval(phoneCall.timerId);
    phoneCall.timerId = setInterval(() => {
      if (tok !== phoneCall.token || phoneCall.phase !== "active") return;
      phoneCall.elapsedSec = Math.floor((Date.now() - phoneCall.startTs) / 1000);
      const stEl = $("#talk-caller-status");
      if (stEl) stEl.textContent = _formatCallTimer(phoneCall.elapsedSec);
    }, 500);
    _renderPhoneUiState();
    _startPhoneViz();
    _playPhoneCallLine(0);
  }

  function declinePhoneCall() {
    const hs = phoneCall.activeHs;
    if (!hs) return;
    stopPhoneCall(true);
    phoneCall.phase = "ended";
    phoneCall.lineIndex = 0;
    phoneCall.elapsedSec = 0;
    const subEl = $("#talk-subtitle-text");
    if (subEl) subEl.textContent = "";
    _renderPhoneUiState();
    _startPhoneViz();
  }

  function endPhoneCall() {
    const hs = phoneCall.activeHs;
    if (!hs) return;
    stopPhoneCall(true);
    phoneCall.phase = "ended";
    _markHomeTalkPlayed(hs);
    _renderPhoneUiState();
    _startPhoneViz();
  }

  function resumePhoneCall() {
    const hs = phoneCall.activeHs;
    if (!hs || phoneCall.phase !== "paused") return;
    const tok = ++phoneCall.token;
    _stopRingtone();
    _ensurePhoneAnalyser();
    if (phoneCall.audioCtx && phoneCall.audioCtx.state === "suspended") {
      phoneCall.audioCtx.resume().catch(() => {});
    }
    phoneCall.phase = "active";
    phoneCall.startTs = Date.now() - (phoneCall.elapsedSec || 0) * 1000;
    if (phoneCall.timerId) clearInterval(phoneCall.timerId);
    phoneCall.timerId = setInterval(() => {
      if (tok !== phoneCall.token || phoneCall.phase !== "active") return;
      phoneCall.elapsedSec = Math.floor((Date.now() - phoneCall.startTs) / 1000);
      const stEl = $("#talk-caller-status");
      if (stEl) stEl.textContent = _formatCallTimer(phoneCall.elapsedSec);
    }, 500);
    _renderPhoneUiState();
    _startPhoneViz();
    _playPhoneCallLine(phoneCall.lineIndex || 0);
  }

  $("#btn-talk-decline")?.addEventListener("click", declinePhoneCall);
  $("#btn-talk-answer")?.addEventListener("click", answerPhoneCall);
  $("#btn-talk-back")?.addEventListener("click", () => {
    if (typeof suspendPhoneCallOnLeave === "function") suspendPhoneCallOnLeave();
    smartDevice.talkView = "directory";
    _syncSmartDevicePanels();
  });
  $("#btn-talk-prev")?.addEventListener("click", () => {
    if (phoneCall.phase === "active") {
      _playPhoneCallLine(Math.max(0, phoneCall.lineIndex - 1));
    }
  });
  $("#btn-talk-next")?.addEventListener("click", () => {
    if (phoneCall.phase === "active") {
      _playPhoneCallLine(phoneCall.lineIndex + 1);
    }
  });
  $("#btn-talk-end")?.addEventListener("click", endPhoneCall);
  $("#btn-talk-resume")?.addEventListener("click", resumePhoneCall);
  $("#btn-talk-redial")?.addEventListener("click", () => {
    if (phoneCall.activeHs) openHomeTalkCall(phoneCall.activeHs, { autoRing: true });
  });
  $("#talk-subtitle-box")?.addEventListener("click", () => {
    if (phoneCall.phase === "active") _playPhoneCallLine(phoneCall.lineIndex + 1);
  });
  $("#btn-talk-toggle-sub")?.addEventListener("click", () => {
    phoneCall.subtitlesOn = !phoneCall.subtitlesOn;
    _syncPhoneTogglesUI();
  });
  $("#btn-talk-toggle-voice")?.addEventListener("click", () => {
    phoneCall.voicesOn = !phoneCall.voicesOn;
    _syncPhoneTogglesUI();
  });

  // ==================== DEDICATED EPISODES BROWSER ====================
  let epPageState = { mode: "main", mainArc: "1", chapterId: null, partId: null, search: "", showSynopsis: true };

  function _launchEpisodeFromBrowser(ep) {
    const scMeta = state.index?.scenes?.find((s) => s.id === ep.sceneId);
    if (!scMeta) return;
    state.sceneMode = scMeta.hasFullScript ? "full" : "all";
    $$("#scene-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.mode === state.sceneMode));
    switchTab("scene");
    renderSceneList();
    openMasterScene(scMeta);
  }

  function _buildBinderEpisodeCard(ep, parentCoverKey = "") {
    const row = document.createElement("div");
    const isAct = state.activeSceneMeta && state.activeSceneMeta.id === ep.sceneId;
    row.className = `ep-game-card${isAct ? " active" : ""}`;
    row.dataset.epSceneId = ep.sceneId;

    const thumbSrcKey = ep.thumbKey || ep.portraitKey || parentCoverKey;
    const thumbHtml = thumbSrcKey
      ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(thumbSrcKey)}" alt="" />`
      : `<span>Ep. ${ep.order || ""}</span>`;

    const headText = ep.charName && ep.category === "character"
      ? `${ep.charName}${ep.charVariant ? ` · ${ep.charVariant}` : ""}`
      : (ep.title || `Ep. ${ep.order || ep.episodeId}`);
    const bodyTitle = ep.subtitle || ep.title || ep.sceneId;
    const inlineTitleHtml = bodyTitle && bodyTitle !== headText
      ? `<span class="ep-game-sep" aria-hidden="true">·</span><span class="ep-game-title">${escapeHtml(bodyTitle)}</span>`
      : "";

    row.innerHTML = `
      <div class="ep-game-thumb">${thumbHtml}</div>
      <div class="ep-game-body">
        <div class="ep-game-top">
          <span class="ep-game-num">${escapeHtml(headText)}</span>
          ${inlineTitleHtml}
        </div>
      </div>
    `;
    row.addEventListener("click", () => _launchEpisodeFromBrowser(ep));
    return row;
  }

  function _buildEpEmptyState(queryText, scopeLabel = "episodes") {
    const box = document.createElement("div");
    box.className = "ep-empty-state";
    const safeQ = escapeHtml(queryText || "");
    box.innerHTML = `
      <div class="ep-empty-ico" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="11" cy="11" r="7"></circle>
          <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
      </div>
      <div class="ep-empty-title">No Matching ${escapeHtml(scopeLabel)}</div>
      <p class="ep-empty-desc">${
        safeQ
          ? `No results found for "<strong>${safeQ}</strong>" in this section.`
          : `There are currently no entries available in this section.`
      }</p>
      ${safeQ ? `<button class="btn primary tiny" type="button">${escapeHtml(_uiText("ep.resetSearch", "Reset Search"))}</button>` : ""}
    `;
    box.querySelector("button")?.addEventListener("click", () => {
      epPageState.search = "";
      const sEl = $("#ep-page-search");
      if (sEl) sEl.value = "";
      renderEpisodesPage();
    });
    return box;
  }

  function renderEpisodesPage() {
    const cat = state.index?.episodeCatalog;
    if (!cat) return;
    const subnav = $("#ep-page-subnav");
    const railControls = $("#ep-rail-controls");
    const chStrip = $("#ep-page-chapter-strip");
    const arcSelect = $("#ep-main-arc-select");
    const ptWrap = $("#ep-binder-parts");
    const subChSelect = $("#ep-subchapter-select");
    const bgImg = $("#ep-stage-bg-img");
    const synBox = $("#ep-stage-synopsis");
    const synBtn = $("#btn-ep-synopsis-toggle");
    const binder = $("#ep-binder-panel");
    const binderList = $("#ep-page-list");
    const gridWrap = $("#ep-page-grid-wrap");
    const gridList = $("#ep-page-grid");
    const searchEl = $("#ep-page-search");
    if (!chStrip || !binderList) return;

    $$("#ep-page-mode-chips .chip").forEach((c) =>
      c.classList.toggle("active", c.dataset.epmode === epPageState.mode)
    );
    chStrip.innerHTML = "";
    if (subChSelect) subChSelect.innerHTML = "";
    binderList.innerHTML = "";
    if (gridList) gridList.innerHTML = "";

    const isListMode =
      epPageState.mode === "char" ||
      epPageState.mode === "date" ||
      epPageState.mode === "memory" ||
      epPageState.mode === "other";
    const isMainMode = epPageState.mode === "main";
    const isEventsMode = epPageState.mode === "events";
    subnav?.classList.toggle("hidden", isListMode);
    subnav?.classList.toggle("is-events", isEventsMode);
    railControls?.classList.toggle("hidden", !isMainMode);
    $("#ep-stage-header-bar")?.classList.toggle("hidden", isListMode);
    binder?.classList.toggle("hidden", isListMode);
    gridWrap?.classList.toggle("hidden", !isListMode);
    searchEl?.classList.remove("hidden");
    synBtn?.classList.toggle("hidden", isListMode);

    if (isListMode) {
      synBox?.classList.add("hidden");
      ptWrap?.classList.add("hidden");
      if (bgImg) {
        const defCov = cat.chapters?.[0]?.thumbKey || "";
        if (defCov) {
          bgImg.src = `${window.GGXCloud.imgUrl(defCov)}`;
          bgImg.classList.remove("hidden");
        } else {
          bgImg.removeAttribute("src");
          bgImg.classList.add("hidden");
        }
      }
      const q = epPageState.search.trim().toLowerCase();
      const source =
        epPageState.mode === "char"
          ? cat.characterEpisodes || []
          : epPageState.mode === "date"
            ? cat.dateEpisodes || (cat.memoryEpisodes || []).filter((e) => e.category === "date" || e.category === "memory")
            : epPageState.mode === "memory"
              ? cat.memoryCardEpisodes || (cat.memoryEpisodes || []).filter((e) => e.category === "memory_card" || e.category === "special_memory")
              : cat.otherEpisodes || [];
      const filtered = source.filter(
        (ep) =>
          !q ||
          (ep.title || "").toLowerCase().includes(q) ||
          (ep.subtitle || "").toLowerCase().includes(q) ||
          (ep.charName || "").toLowerCase().includes(q) ||
          (ep.charVariant || "").toLowerCase().includes(q) ||
          (ep.teamName || "").toLowerCase().includes(q)
      );
      if (!filtered.length && gridList) {
        gridList.classList.remove("ep-grid-cards");
        gridList.classList.add("ep-char-list-flow");
        gridList.appendChild(_buildEpEmptyState(epPageState.search.trim(), "Episodes"));
        return;
      }
      if (epPageState.mode === "char" && gridList) {
        gridList.classList.remove("ep-grid-cards");
        gridList.classList.add("ep-char-list-flow");
        const squads = new Map();
        filtered.forEach((ep) => {
          const sqName = ep.teamName || "Other Characters";
          if (!squads.has(sqName)) {
            squads.set(sqName, {
              name: sqName,
              color: ep.themeColor || "#0092f8",
              emblemKey: ep.emblemKey || "",
              chars: new Map(),
            });
          }
          const sq = squads.get(sqName);
          const chKey = ep.baseId || ep.charName || ep.title || String(ep.episodeId);
          if (!sq.chars.has(chKey)) {
            sq.chars.set(chKey, {
              name: ep.charName || ep.title || "Character",
              portraitKey: ep.portraitKey || "",
              eps: [],
            });
          }
          sq.chars.get(chKey).eps.push(ep);
        });
        for (const sq of squads.values()) {
          const sec = document.createElement("section");
          sec.className = "ep-char-squad-sec";
          sec.style.setProperty("--sq-col", sq.color);
          sec.innerHTML = `
            <div class="ep-char-squad-head">
              <div class="ep-char-squad-brand">
                ${sq.emblemKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(sq.emblemKey)}" alt="" />` : ""}
                <span class="ep-char-squad-title">${escapeHtml(sq.name)}</span>
              </div>
            </div>
            <div class="ep-char-groups-grid"></div>
          `;
          const groupsGrid = sec.querySelector(".ep-char-groups-grid");
          for (const cg of sq.chars.values()) {
            const grpEl = document.createElement("div");
            grpEl.className = "ep-char-group";
            grpEl.innerHTML = `
              <div class="ep-char-group-head">
                ${cg.portraitKey ? `<img crossorigin="anonymous" class="ep-char-group-ava" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(cg.portraitKey)}" alt="" />` : ""}
                <span class="ep-char-group-name">${escapeHtml(cg.name)}</span>
              </div>
              <div class="ep-char-ep-rows"></div>
            `;
            const rowsWrap = grpEl.querySelector(".ep-char-ep-rows");
            cg.eps.forEach((ep) => {
              const row = document.createElement("div");
              const isAct = state.activeSceneMeta && state.activeSceneMeta.id === ep.sceneId;
              row.className = `ep-char-ep-row${isAct ? " active" : ""}`;
              row.dataset.epSceneId = ep.sceneId;
              const thumbSrc = ep.thumbKey || ep.portraitKey || "";
              const subTxt = ep.subtitle || ep.title || ep.sceneId;
              row.innerHTML = `
                ${thumbSrc ? `<div class="ep-char-ep-thumb"><img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(thumbSrc)}" alt="" /></div>` : ""}
                <div class="ep-char-ep-info">
                  ${ep.charVariant ? `<div class="ep-char-ep-var">${escapeHtml(ep.charVariant)}</div>` : ""}
                  <div class="ep-char-ep-sub">${escapeHtml(subTxt)}</div>
                </div>
              `;
              row.addEventListener("click", () => _launchEpisodeFromBrowser(ep));
              rowsWrap.appendChild(row);
            });
            groupsGrid.appendChild(grpEl);
          }
          gridList.appendChild(sec);
        }
        return;
      }
      if (epPageState.mode === "date" && gridList) {
        gridList.classList.remove("ep-grid-cards");
        gridList.classList.add("ep-char-list-flow");

        // Group 610xxx Date Episodes exclusively by Squad -> Individual Character Card
        const squads = new Map();
        filtered.forEach((ep) => {
          const sqName = ep.teamName || "Other Characters";
          if (!squads.has(sqName)) {
            squads.set(sqName, {
              name: sqName,
              color: ep.themeColor || "#0092f8",
              emblemKey: ep.emblemKey || "",
              cards: new Map(),
            });
          }
          const sq = squads.get(sqName);
          const cardKey = ep.cardAssetId || `${ep.baseId || ep.charName || ep.title}`;
          if (!sq.cards.has(cardKey)) {
            sq.cards.set(cardKey, {
              charName: ep.charName || ep.title || "Character",
              variant: ep.charVariant || "",
              rarity: ep.rarity || "",
              portraitKey: ep.portraitKey || ep.thumbKey || "",
              eps: [],
            });
          }
          sq.cards.get(cardKey).eps.push(ep);
        });

        for (const sq of squads.values()) {
          const sec = document.createElement("section");
          sec.className = "ep-char-squad-sec";
          sec.style.setProperty("--sq-col", sq.color);
          sec.innerHTML = `
            <div class="ep-char-squad-head">
              <div class="ep-char-squad-brand">
                ${sq.emblemKey ? `<img crossorigin="anonymous" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(sq.emblemKey)}" alt="" />` : ""}
                <span class="ep-char-squad-title">${escapeHtml(sq.name)}</span>
              </div>
            </div>
            <div class="ep-char-groups-grid"></div>
          `;
          const groupsGrid = sec.querySelector(".ep-char-groups-grid");
          for (const cg of sq.cards.values()) {
            const grpEl = document.createElement("div");
            grpEl.className = "ep-char-group ep-date-card-group";
            const rarLow = (cg.rarity || "").toLowerCase();
            const rarBadgeHtml = cg.rarity
              ? (["r", "sr", "ssr", "ur", "lr"].includes(rarLow)
                  ? `<img class="cd-rarity-inline-img" src="${window.GGXCloud.engineUrl(`/engine/UI/rarity_${escapeHtml(rarLow)}_horizontal.png`)}" alt="${escapeHtml(cg.rarity)}" />`
                  : `<span class="cd-badge-rar rar-${escapeHtml(rarLow)}">${escapeHtml(cg.rarity)}</span>`)
              : "";
            grpEl.innerHTML = `
              <div class="ep-char-group-head">
                ${cg.portraitKey ? `<img crossorigin="anonymous" class="ep-char-group-ava" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(cg.portraitKey)}" alt="" />` : ""}
                <div class="ep-date-card-meta">
                  <div class="ep-date-card-name-row">
                    <span class="ep-char-group-name">${escapeHtml(cg.charName)}</span>
                    ${rarBadgeHtml}
                  </div>
                  ${cg.variant ? `<div class="ep-date-card-variant">${escapeHtml(cg.variant)}</div>` : ""}
                </div>
              </div>
              <div class="ep-char-ep-rows"></div>
            `;
            const rowsWrap = grpEl.querySelector(".ep-char-ep-rows");
            cg.eps.forEach((ep, idx) => {
              const row = document.createElement("div");
              const isAct = state.activeSceneMeta && state.activeSceneMeta.id === ep.sceneId;
              row.className = `ep-char-ep-row ep-date-row${isAct ? " active" : ""}`;
              row.dataset.epSceneId = ep.sceneId;
              const subTxt = ep.subtitle || ep.title || ep.sceneId;
              row.innerHTML = `
                <span class="ep-date-pill">Date ${ep.dateOrder || idx + 1}</span>
                <div class="ep-char-ep-info">
                  <div class="ep-char-ep-sub">${escapeHtml(subTxt)}</div>
                </div>
              `;
              row.addEventListener("click", () => _launchEpisodeFromBrowser(ep));
              rowsWrap.appendChild(row);
            });
            groupsGrid.appendChild(grpEl);
          }
          gridList.appendChild(sec);
        }
        return;
      }
      if (epPageState.mode === "memory" && gridList) {
        // Dedicated 500xxx Memory Card Stories tab (cleanly separated from Character Date stories)
        gridList.classList.remove("ep-char-list-flow");
        gridList.classList.add("ep-grid-cards");
        filtered.forEach((ep) => gridList.appendChild(_buildBinderEpisodeCard(ep)));
        return;
      }
      gridList?.classList.remove("ep-char-list-flow");
      gridList?.classList.add("ep-grid-cards");
      filtered.slice(0, 300).forEach((ep) => gridList?.appendChild(_buildBinderEpisodeCard(ep)));
      return;
    }

    let activeCov = "";
    let activeCode = "";
    let activeTitle = "";
    let activeDesc = "";
    let episodesOut = [];

    const q = epPageState.search.trim().toLowerCase();

    if (epPageState.mode === "events") {
      const allEvParts = cat.eventParts || [];
      const evParts = q
        ? allEvParts.filter(
            (p) =>
              (p.code || "").toLowerCase().includes(q) ||
              (p.title || "").toLowerCase().includes(q) ||
              (p.subtitle || "").toLowerCase().includes(q) ||
              (p.episodes || []).some(
                (ep) => (ep.title || "").toLowerCase().includes(q) || (ep.subtitle || "").toLowerCase().includes(q)
              )
          )
        : allEvParts;
      if (!evParts.some((p) => p.id === epPageState.partId) && evParts.length) {
        epPageState.partId = evParts[0].id;
      }
      ptWrap?.classList.add("hidden");
      if (!evParts.length) {
        const empRail = document.createElement("div");
        empRail.className = "ep-rail-empty";
        empRail.textContent = _uiText("ep.noMatchingEvents", "No matching events");
        chStrip.appendChild(empRail);
      }
      const _fmtEvDate = (iso) => {
        if (!iso) return "";
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
        if (!m) return String(iso);
        const mos = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const mo = mos[Math.max(0, Math.min(11, parseInt(m[2], 10) - 1))];
        return `${mo} ${parseInt(m[3], 10)}, ${m[1]}`;
      };
      evParts.forEach((p) => {
        const pill = document.createElement("button");
        pill.className = `ep-ch-pill${p.id === epPageState.partId ? " active" : ""}`;
        const dtLbl = _fmtEvDate(p.releaseDate);
        const metaSub = [p.code || "Event", dtLbl].filter(Boolean).join(" · ");
        pill.innerHTML = `
          ${p.coverKey ? `<img crossorigin="anonymous" class="ep-ch-pill-thumb" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(p.coverKey)}" alt="" />` : ""}
          <div class="ep-ch-pill-txt">
            <span class="ep-ch-pill-t">${escapeHtml(p.subtitle || p.title || p.code)}</span>
            <span class="ep-ch-pill-s">${escapeHtml(metaSub)}</span>
          </div>
        `;
        pill.addEventListener("click", () => {
          epPageState.partId = p.id;
          renderEpisodesPage();
          _scheduleHistoryPush();
        });
        chStrip.appendChild(pill);
      });
      const activePart = evParts.find((p) => p.id === epPageState.partId);
      if (activePart) {
        const actDt = _fmtEvDate(activePart.releaseDate);
        activeCov = activePart.coverKey || "";
        activeCode = [activePart.code || "EVENT", actDt].filter(Boolean).join(" · ");
        activeTitle = activePart.subtitle || activePart.title || "Event Story";
        activeDesc = activePart.description || "";
        episodesOut = activePart.episodes || [];
      }
    } else {
      // Main Story Dual Panel: Left = Part dropdown + Chapters list, Right = Sub-Chapter/Bab dropdown + Episodes list
      // Resolve Part/Arc number from chapter.part or fallback to namedCategories.chapters raw[8] (tag=271)
      const rawChMap = new Map();
      (state.index?.namedCategories?.chapters || []).forEach((rc) => {
        if (rc && rc.id != null) rawChMap.set(String(rc.id), rc);
      });
      const getChapterArc = (ch) => {
        const direct = Number(ch?.part);
        if (Number.isFinite(direct) && direct > 0) return direct;
        const rc = rawChMap.get(String(ch?.id));
        const rawPart = Number(rc?.part ?? (Array.isArray(rc?.raw) ? rc.raw[8] : 0));
        return Number.isFinite(rawPart) && rawPart > 0 ? rawPart : 1;
      };
      const getChapterOrder = (ch) => {
        const direct = Number(ch?.order);
        if (Number.isFinite(direct) && direct > 0) return direct;
        const rc = rawChMap.get(String(ch?.id));
        const rawOrd = Number(rc?.order ?? (Array.isArray(rc?.raw) ? rc.raw[4] : 0));
        return Number.isFinite(rawOrd) && rawOrd > 0 ? rawOrd : Number(ch?.id || 0);
      };
      const allMainChapters = cat.chapters || [];
      const maxArcFound = Math.max(2, ...allMainChapters.map((c) => getChapterArc(c)));
      if (arcSelect) {
        const existingVals = new Set(Array.from(arcSelect.options).map((o) => o.value));
        for (let a = 1; a <= maxArcFound; a++) {
          if (!existingVals.has(String(a))) {
            const opt = document.createElement("option");
            opt.value = String(a);
            opt.textContent = `Part ${a}`;
            arcSelect.appendChild(opt);
          }
        }
        arcSelect.value = epPageState.mainArc || "1";
      }
      const selectedArc = Number(epPageState.mainArc || "1") || 1;
      const allChapters = allMainChapters
        .filter((ch) => getChapterArc(ch) === selectedArc)
        .sort((a, b) => getChapterOrder(a) - getChapterOrder(b) || Number(a.id || 0) - Number(b.id || 0));
      const chapters = q
        ? allChapters.filter(
            (ch) =>
              (ch.title || "").toLowerCase().includes(q) ||
              (ch.subtitle || "").toLowerCase().includes(q) ||
              (ch.parts || []).some(
                (pt) =>
                  (pt.title || "").toLowerCase().includes(q) ||
                  (pt.code || "").toLowerCase().includes(q) ||
                  (pt.episodes || []).some(
                    (ep) => (ep.title || "").toLowerCase().includes(q) || (ep.subtitle || "").toLowerCase().includes(q)
                  )
              )
          )
        : allChapters;

      if (!chapters.length) {
        const empRail = document.createElement("div");
        empRail.className = "ep-rail-empty";
        empRail.textContent = !allChapters.length ? `Part ${selectedArc} chapters are not yet available.` : "No matching chapters";
        chStrip.appendChild(empRail);
      } else {
        if (!chapters.some((c) => c.id === epPageState.chapterId)) {
          epPageState.chapterId = chapters[0].id;
        }
        chapters.forEach((ch) => {
          const pill = document.createElement("button");
          pill.className = `ep-ch-pill${ch.id === epPageState.chapterId ? " active" : ""}`;
          pill.innerHTML = `
            ${ch.thumbKey ? `<img crossorigin="anonymous" class="ep-ch-pill-thumb" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(ch.thumbKey)}" alt="" />` : ""}
            <div class="ep-ch-pill-txt">
              <span class="ep-ch-pill-t">${escapeHtml(ch.title)}</span>
              <span class="ep-ch-pill-s">${escapeHtml(ch.subtitle || "")}</span>
            </div>
          `;
          pill.addEventListener("click", () => {
            epPageState.chapterId = ch.id;
            epPageState.partId = ch.parts?.[0]?.id || null;
            renderEpisodesPage();
            _scheduleHistoryPush();
          });
          chStrip.appendChild(pill);
        });
      }

      if (!allChapters.length) {
        ptWrap?.classList.add("hidden");
        activeCov = "";
        activeCode = `PART ${selectedArc}`;
        activeTitle = `Main Story · Part ${selectedArc}`;
        activeDesc = `Main Story Part ${selectedArc} episodes are not yet available.`;
        episodesOut = [];
      } else {
        const activeCh = chapters.find((c) => c.id === epPageState.chapterId);
        if (activeCh) {
          const parts = activeCh.parts || [];
          const partMatchesQ = (p) =>
            (p.title || "").toLowerCase().includes(q) ||
            (p.code || "").toLowerCase().includes(q) ||
            (p.episodes || []).some(
              (ep) => (ep.title || "").toLowerCase().includes(q) || (ep.subtitle || "").toLowerCase().includes(q)
            );
          if (!parts.some((p) => p.id === epPageState.partId) && parts.length) {
            epPageState.partId = (q && parts.find(partMatchesQ)?.id) || parts[0].id;
          } else if (q && parts.length) {
            const curP = parts.find((p) => p.id === epPageState.partId);
            if (curP && !partMatchesQ(curP)) {
              const matchedP = parts.find(partMatchesQ);
              if (matchedP) epPageState.partId = matchedP.id;
            }
          }
          ptWrap?.classList.toggle("hidden", parts.length === 0);
          if (subChSelect && parts.length) {
            parts.forEach((p) => {
              const opt = document.createElement("option");
              opt.value = String(p.id);
              opt.textContent = p.code && p.code !== p.title ? `${p.code} · ${p.title}` : p.title;
              subChSelect.appendChild(opt);
            });
            subChSelect.value = String(epPageState.partId ?? parts[0].id);
          }
          const activePart = parts.find((p) => String(p.id) === String(epPageState.partId)) || parts[0];
          if (activePart) {
            activeCov = activePart.coverKey || activeCh.thumbKey || "";
            activeCode = activePart.code || activeCh.title;
            activeTitle = activePart.title || activeCh.subtitle || activeCh.title;
            activeDesc = activePart.description || activeCh.description || `${activePart.episodes.length} episodes.`;
            episodesOut = activePart.episodes || [];
          }
        } else {
          ptWrap?.classList.add("hidden");
        }
      }
    }

    if (bgImg) {
      if (activeCov) {
        bgImg.src = `${window.GGXCloud.imgUrl(activeCov)}`;
        bgImg.classList.remove("hidden");
      } else {
        bgImg.removeAttribute("src");
        bgImg.classList.add("hidden");
      }
    }
    $("#ep-stage-code").textContent = activeCode;
    const epSynTitle = $("#ep-stage-title");
    if (epSynTitle) {
      const showSubTitle = Boolean(activeTitle && activeTitle !== activeCode);
      epSynTitle.textContent = showSubTitle ? activeTitle : "";
      epSynTitle.classList.toggle("hidden", !showSubTitle);
    }
    $("#ep-stage-desc").textContent = activeDesc;
    const showSyn = Boolean(epPageState.showSynopsis && activeDesc);
    synBox?.classList.toggle("hidden", !showSyn);
    $("#ep-stage-header-bar")?.classList.toggle("hidden", !showSyn);
    synBtn?.classList.toggle("accent", epPageState.showSynopsis);
    const epsToShow = q
      ? episodesOut.filter(
          (ep) =>
            (ep.title || "").toLowerCase().includes(q) ||
            (ep.subtitle || "").toLowerCase().includes(q)
        )
      : episodesOut;
    const finalEps = epsToShow.length ? epsToShow : episodesOut;
    if (!finalEps.length) {
      binderList.appendChild(
        _buildEpEmptyState(epPageState.search.trim(), epPageState.mode === "events" ? "Events" : "Episodes")
      );
    } else {
      finalEps.forEach((ep) => binderList.appendChild(_buildBinderEpisodeCard(ep, activeCov)));
    }
  }

  $("#ep-page-mode-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    epPageState.mode = chip.dataset.epmode || "main";
    if (window.GGXCloud && state.index) {
      window.GGXCloud.preloadImages(_collectEpisodeImageKeys(epPageState.mode)).finally(() => {
        renderEpisodesPage();
      });
    } else {
      renderEpisodesPage();
    }
    _scheduleHistoryPush();
  });
  $("#ep-main-arc-select")?.addEventListener("change", (e) => {
    epPageState.mainArc = e.target.value || "1";
    epPageState.chapterId = null;
    epPageState.partId = null;
    renderEpisodesPage();
    _scheduleHistoryPush();
  });
  $("#ep-subchapter-select")?.addEventListener("change", (e) => {
    const rawVal = e.target.value;
    const activeCh = (state.index?.episodeCatalog?.chapters || []).find((c) => String(c.id) === String(epPageState.chapterId));
    const matched = (activeCh?.parts || []).find((p) => String(p.id) === String(rawVal));
    epPageState.partId = matched ? matched.id : rawVal;
    renderEpisodesPage();
    _scheduleHistoryPush();
  });
  $("#ep-page-search")?.addEventListener("input", _debounce((e) => {
    epPageState.search = e.target.value;
    renderEpisodesPage();
  }, 140));
  $("#btn-ep-synopsis-toggle")?.addEventListener("click", () => {
    epPageState.showSynopsis = !epPageState.showSynopsis;
    renderEpisodesPage();
  });

  function _stopTypewriter() {
    if (state.typewriterTimer) {
      cancelAnimationFrame(state.typewriterTimer);
      clearInterval(state.typewriterTimer);
      state.typewriterTimer = null;
    }
    state._typewriterSpans = null;
  }

  function _finishTypewriter() {
    _stopTypewriter();
    state.typewriterDone = true;
    const el = $("#vn-text");
    if (el) el.textContent = state.typewriterFullText || "";
    _syncAdvTailVisibility();
  }

  function _startTypewriter(fullText, textSpeed = null) {
    _stopTypewriter();
    const txt = String(fullText ?? "");
    state.typewriterFullText = txt;
    const el = $("#vn-text");
    if (!el) return;
    const chars = Array.from(txt);
    if (chars.length <= 2) {
      state.typewriterDone = true;
      el.textContent = txt;
      _syncAdvTailVisibility();
      return;
    }
    state.typewriterDone = false;
    el.innerHTML = "";
    const frag = document.createDocumentFragment();
    const spans = chars.map((ch) => {
      const sp = document.createElement("span");
      sp.className = "adv-ch";
      sp.textContent = ch;
      frag.appendChild(sp);
      return sp;
    });
    el.appendChild(frag);
    state._typewriterSpans = spans;

    const charsPerSec = textSpeed === 4 ? 90 : textSpeed === 1 ? 30 : 48;
    const startTs = performance.now();
    let shown = 0;
    const tick = (now) => {
      if (state.typewriterDone || state._typewriterSpans !== spans) return;
      const target = Math.min(spans.length, Math.max(1, Math.floor(((now - startTs) / 1000) * charsPerSec) + 1));
      while (shown < target) {
        spans[shown].classList.add("show");
        shown++;
      }
      if (shown >= spans.length) {
        state.typewriterTimer = null;
        state.typewriterDone = true;
        _syncAdvTailVisibility();
        return;
      }
      state.typewriterTimer = requestAnimationFrame(tick);
    };
    state.typewriterTimer = requestAnimationFrame(tick);
  }

  function _stopAutoCountdown() {
    if (state.sceneAdvanceTimer) {
      clearTimeout(state.sceneAdvanceTimer);
      state.sceneAdvanceTimer = null;
    }
  }

  function _stopFastForward() {
    if (state.fastForwardTimer) {
      clearTimeout(state.fastForwardTimer);
      state.fastForwardTimer = null;
    }
    state.fastForwardEnabled = false;
    $("#btn-vn-ff")?.classList.remove("active");
  }

  function _getCueVoiceKeys(cue) {
    if (!cue) return [];
    const list = Array.isArray(cue.audioKeys) && cue.audioKeys.length
      ? cue.audioKeys.filter(Boolean)
      : (cue.audioKey ? [cue.audioKey] : []);
    return Array.from(new Set(list));
  }

  function _calcAutoWaitMs(cue) {
    if (!cue) return 1500;
    if (_getCueVoiceKeys(cue).length) {
      return Number.isFinite(Number(cue.pauseMs)) && cue.pauseMs !== ""
        ? Math.max(0, Number(cue.pauseMs))
        : 450;
    }
    if (cue.pauseMs !== "" && Number(cue.pauseMs) !== 360 && Number(cue.pauseMs) > 0) {
      return Number(cue.pauseMs);
    }
    const chars = (cue.subtitle || "").replace(/\s+/g, "").length;
    const speedMul = cue.textSpeed === 4 ? 1.25 : 1.0;
    return Math.round((1200 + Math.min(5500, chars * 58)) * speedMul);
  }

  function _startAutoCountdown(totalMs, token, onDone) {
    _stopAutoCountdown();
    const safeTotal = Math.max(200, totalMs);
    state.sceneAdvanceTimer = setTimeout(() => {
      state.sceneAdvanceTimer = null;
      if (token !== state.scenePlayToken || !state.autoPlayEnabled || !state.sceneSequenceRunning) return;
      onDone();
    }, safeTotal);
  }

  function _syncAutoUi() {
    const btn = $("#btn-vn-auto");
    if (btn) btn.classList.toggle("active", state.autoPlayEnabled);
  }

  function _syncAdvTailVisibility() {
    // Next-line wing arrow is disabled in the in-game ADV textbox (Tail is [OFF]).
  }

  function _hideTitleBanner(immediate = false) {
    if (state.titleBannerTimer) {
      clearTimeout(state.titleBannerTimer);
      state.titleBannerTimer = null;
    }
    const el = $("#vn-title-banner");
    if (!el || el.classList.contains("hidden")) return;
    if (immediate) {
      el.classList.remove("fading");
      el.classList.add("hidden");
      return;
    }
    el.classList.add("fading");
    setTimeout(() => {
      el.classList.remove("fading");
      el.classList.add("hidden");
    }, 280);
  }

  function _fitAdvDialogueText(fullText) {
    const el = $("#vn-text");
    if (!el) return;
    const txt = String(fullText ?? "");
    el.style.fontSize = "";
    el.dataset.fitScale = "1";
    if (!txt.trim()) return;

    const rowEl = el.parentElement;
    if (!rowEl) return;
    const availW = el.clientWidth || rowEl.clientWidth;
    if (availW < 40) return;

    const cs = getComputedStyle(el);
    const basePx = parseFloat(cs.fontSize);
    if (!Number.isFinite(basePx) || basePx <= 4) return;
    const isMed = el.classList.contains("adv-text-size-medium");
    const isLrg = el.classList.contains("adv-text-size-large");
    const lhRatio = isLrg ? 1.18 : (isMed ? 1.28 : 1.38);
    // Reference 4-line height budget anchored to the standard ADV frame box
    const stageW = $("#vn-stage")?.clientWidth || 1280;
    const normalBasePx = Math.min(stageW * 0.0186, 36);
    const maxBudgetPx = (normalBasePx * 1.38) * 4.12;

    let meas = rowEl.querySelector(".adv-text-measurer");
    if (!meas) {
      meas = document.createElement("div");
      meas.className = "adv-text-measurer";
      meas.setAttribute("aria-hidden", "true");
      meas.style.cssText =
        "position:absolute;left:0;right:0;top:0;width:100%;height:auto;visibility:hidden;" +
        "pointer-events:none;overflow:visible;margin:0;padding:0;box-sizing:border-box;";
      rowEl.appendChild(meas);
    }
    meas.style.fontFamily = cs.fontFamily;
    meas.style.fontWeight = cs.fontWeight;
    meas.style.letterSpacing = cs.letterSpacing;
    meas.style.lineHeight = String(lhRatio);
    meas.style.whiteSpace = "pre-wrap";
    meas.style.overflowWrap = "break-word";
    meas.style.wordBreak = "break-word";
    meas.style.fontSize = `${basePx.toFixed(2)}px`;
    meas.textContent = txt;

    if (meas.scrollHeight <= maxBudgetPx) {
      meas.textContent = "";
      return;
    }

    // Binary search largest font-size in [minPx, basePx] at 100% width so text naturally expands rightward
    const minPx = Math.max(9, basePx * 0.50);
    let lo = minPx;
    let hi = basePx;
    let best = minPx;
    for (let iter = 0; iter < 12; iter++) {
      const mid = (lo + hi) * 0.5;
      meas.style.fontSize = `${mid.toFixed(2)}px`;
      if (meas.scrollHeight <= maxBudgetPx) {
        best = mid;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    meas.textContent = "";
    el.style.fontSize = `${best.toFixed(2)}px`;
    el.dataset.fitScale = (best / basePx).toFixed(4);
  }

  function _fitTitleBannerText() {
    const el = $("#vn-title-banner");
    if (!el || el.classList.contains("hidden")) return;
    const ribEl = el.querySelector(".vn-title-ribbon");
    const subEl = $("#vn-title-sub");
    const mainEl = $("#vn-title-main");
    if (!ribEl) return;
    const stageW = el.offsetWidth || $("#vn-stage")?.offsetWidth || 1280;
    const ribCs = getComputedStyle(ribEl);
    const padH = (parseFloat(ribCs.paddingLeft) || 0) + (parseFloat(ribCs.paddingRight) || 0);
    const safeGap = Math.max(4, Math.round(stageW * 0.012));
    const minRibW = Math.round(stageW * 0.36);
    const maxRibW = Math.round(stageW * 0.76);
    const hasSub = Boolean(subEl && !subEl.classList.contains("hidden") && subEl.textContent.trim());

    // Reset both lines to natural fixed-scale font size first to measure unwrapped text width
    if (subEl) {
      subEl.style.fontSize = "";
      subEl.style.whiteSpace = "nowrap";
    }
    if (mainEl) {
      mainEl.style.fontSize = "";
      mainEl.style.whiteSpace = "nowrap";
    }
    const subNatW = hasSub && subEl ? subEl.scrollWidth : 0;
    const mainNatW = mainEl && mainEl.textContent.trim() ? mainEl.scrollWidth : 0;
    const naturalTextW = Math.max(subNatW, mainNatW);

    // Stage 1: Flex ribbon frame to follow text width between [36%, 76%] of stage
    const neededRibW = Math.ceil(naturalTextW + padH + safeGap);
    const finalRibW = Math.max(minRibW, Math.min(maxRibW, neededRibW));
    ribEl.style.width = `${((finalRibW / stageW) * 100).toFixed(3)}%`;

    // Stage 2: Only if text still exceeds max safe area at max ribbon width, flex title text down
    const maxSafeW = Math.max(30, Math.floor(finalRibW - padH - safeGap));
    const minSubPx = Math.max(4, stageW * 0.0085);
    const minMainPx = Math.max(5, stageW * 0.0115);

    const fitLineIndependent = (node, minPx, allowWrapMax2 = false) => {
      if (!node || node.classList.contains("hidden") || !node.textContent.trim()) return;
      const cs = getComputedStyle(node);
      const basePx = parseFloat(cs.fontSize) || Math.max(6, stageW * 0.018);
      const measuredW = node.scrollWidth;
      if (measuredW <= maxSafeW) return;

      const exactRatio = (maxSafeW / measuredW) * 0.985;
      if (allowWrapMax2 && exactRatio < 0.72) {
        node.style.whiteSpace = "normal";
        let px = basePx;
        const lhRatio = (parseFloat(cs.lineHeight) || px * 1.15) / px;
        let guard = 0;
        while (guard++ < 28 && px > minPx) {
          if (node.scrollHeight <= px * lhRatio * 2.25 && node.scrollWidth <= maxSafeW + 1) break;
          px = Math.max(minPx, px * 0.94);
          node.style.fontSize = `${px.toFixed(2)}px`;
        }
        return;
      }

      let px = Math.max(minPx, basePx * exactRatio);
      node.style.fontSize = `${px.toFixed(2)}px`;
      let guard = 0;
      while (guard++ < 12 && px > minPx && node.scrollWidth > maxSafeW) {
        px = Math.max(minPx, px * (maxSafeW / node.scrollWidth) * 0.99);
        node.style.fontSize = `${px.toFixed(2)}px`;
      }
    };
    if (hasSub) {
      fitLineIndependent(subEl, minSubPx, false);
      fitLineIndependent(mainEl, minMainPx, false);
    } else {
      fitLineIndependent(mainEl, minMainPx, true);
    }
  }

  function _showTitleBanner(cue, token) {
    const el = $("#vn-title-banner");
    if (!el) return;
    const det = state.activeSceneDetail;
    const scMeta = state.activeSceneMeta;
    // Exact Unity ScenarioTitleBanner:
    // Top small header = Episode header (e.g. "Part 1, Ep. 3", "Olga Volkova \"Loving Mother...\"", "Flawed Stars")
    // NEVER append episodeSubtitle onto top header — episodeSubtitle & sceneTitle are two translations of the SAME main title!
    const epTitle = (det?.episodeTitle || scMeta?.episodeTitle || scMeta?.chapterTitle || "").trim();
    const epSub = (det?.episodeSubtitle || "").trim();
    const scTitle = (det?.sceneTitle || scMeta?.title || "").trim();
    const mainTxt = scTitle || epSub || (cue?.subtitle || "").trim();
    const normCmp = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const showSub = Boolean(epTitle && normCmp(epTitle) !== normCmp(mainTxt));
    $("#vn-title-sub").textContent = showSub ? epTitle : "";
    $("#vn-title-sub").classList.toggle("hidden", !showSub);
    $("#vn-title-main").textContent = mainTxt;
    el.classList.remove("hidden", "fading");
    _fitTitleBannerText();
    requestAnimationFrame(_fitTitleBannerText);
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!el.classList.contains("hidden")) _fitTitleBannerText();
      });
    }
  }

  function _hideChoiceOverlay() {
    const ov = $("#vn-choice-overlay");
    if (ov) ov.classList.add("hidden");
  }

  function _renderChoiceOverlay(cue, cueIdx) {
    const ov = $("#vn-choice-overlay");
    const list = $("#vn-choice-list");
    const caution = $("#vn-choice-caution");
    if (!ov || !list || !cue || !Array.isArray(cue.choices) || !cue.choices.length) {
      _hideChoiceOverlay();
      return;
    }
    const resumeAuto = Boolean(state.autoPlayEnabled);
    _stopFastForward();
    _stopAutoCountdown();
    state.sceneSequenceRunning = false;
    _syncSceneTransportUi();
    caution?.classList.toggle("hidden", !cue.branchCaution);
    list.innerHTML = "";
    cue.choices.forEach((opt) => {
      const btn = document.createElement("button");
      btn.className = "vn-choice-btn";
      btn.textContent = opt.label || `Option ${opt.id}`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.activeBranchSelectionId = opt.id;
        state.choiceHistory[cue.branchId || cueIdx] = opt.id;
        _hideChoiceOverlay();
        let targetIdx = state.composerCues.findIndex((c, idx) => idx > cueIdx && c.branchSelectionId === opt.id);
        if (targetIdx >= 0) {
          while (
            targetIdx < state.composerCues.length - 1 &&
            (state.composerCues[targetIdx].branchSelectionId || 0) === opt.id &&
            !state.composerCues[targetIdx].subtitle &&
            !_getCueVoiceKeys(state.composerCues[targetIdx]).length &&
            !(state.composerCues[targetIdx].choices && state.composerCues[targetIdx].choices.length)
          ) {
            targetIdx++;
          }
        } else {
          targetIdx = _findNextPlayableCueIndex(cueIdx);
          if (targetIdx < 0) targetIdx = Math.min(state.composerCues.length - 1, cueIdx + 1);
        }
        playCueAt(targetIdx, resumeAuto);
      });
      list.appendChild(btn);
    });
    ov.classList.remove("hidden");
  }

  function _findNextPlayableCueIndex(fromIdx) {
    const cues = state.composerCues || [];
    for (let i = fromIdx + 1; i < cues.length; i++) {
      const bsid = cues[i].branchSelectionId || 0;
      if (!bsid) {
        if (state.activeBranchSelectionId) state.activeBranchSelectionId = 0;
        return i;
      }
      if (bsid === state.activeBranchSelectionId) return i;
    }
    return -1;
  }

  function _findPrevPlayableCueIndex(fromIdx) {
    const cues = state.composerCues || [];
    for (let i = fromIdx - 1; i >= 0; i--) {
      const bsid = cues[i].branchSelectionId || 0;
      if (!bsid || bsid === state.activeBranchSelectionId) return i;
    }
    return -1;
  }

  function _hardClearCockpitDom() {
    const cBg = $("#vn-cockpit-bg-layer");
    if (cBg) cBg.innerHTML = "";
    const cFg = $("#vn-cockpit-fg-layer");
    if (cFg) cFg.innerHTML = "";
  }

  if (window.GGXVfxEngine) {
    window.GGXVfxEngine.attach({
      vnCanvas: $("#vn-vfx-canvas"),
      shotCanvas: $("#vn-hidden-emo-canvas"),
      getVnStage: () => vnStage,
      getShotStage: () => hiddenCharStage,
    });
  }

  let _stageCamShakeRaf = null;
  let _bgShakeRaf = null;

  function _stopStageCameraShake() {
    if (_stageCamShakeRaf !== null) {
      cancelAnimationFrame(_stageCamShakeRaf);
      _stageCamShakeRaf = null;
    }
    const stg = $("#vn-stage");
    if (stg) {
      stg.classList.remove("vn-shake");
      stg.style.transform = "";
    }
  }

  function _triggerStageCameraShake(strength, axisFlags = 3) {
    _stopStageCameraShake();
    const str = Number(strength || 0);
    if (str <= 0) return;
    const stg = $("#vn-stage");
    if (!stg) return;
    const flags = Number(axisFlags || 3) || 3;
    const durMs = Math.max(260, Math.min(720, 260 + str * 1.6));
    const maxAmp1080 = Math.max(4, Math.min(28, str * 0.14));
    const t0 = performance.now();
    const step = (now) => {
      const el = now - t0;
      if (el >= durMs) {
        stg.style.transform = "";
        _stageCamShakeRaf = null;
        return;
      }
      const decay = 1 - el / durMs;
      const amp = maxAmp1080 * decay;
      const sxPct = (flags & 1) ? (Math.sin(el * 0.065) * amp / 1920) * 100 : 0;
      const syPct = (flags & 2) ? (Math.cos(el * 0.082) * amp * 0.85 / 1080) * 100 : 0;
      stg.style.transform = `translate(${sxPct.toFixed(3)}%, ${syPct.toFixed(3)}%)`;
      _stageCamShakeRaf = requestAnimationFrame(step);
    };
    _stageCamShakeRaf = requestAnimationFrame(step);
  }

  function _stopBgShake() {
    if (_bgShakeRaf !== null) {
      cancelAnimationFrame(_bgShakeRaf);
      _bgShakeRaf = null;
    }
    const bgEl = $("#vn-bg-img");
    if (bgEl && bgEl.dataset.baseTf !== undefined) {
      bgEl.style.transform = bgEl.dataset.baseTf;
      delete bgEl.dataset.baseTf;
    }
  }

  function _triggerBgShake(strength, axisFlags = 3, once = 0) {
    _stopBgShake();
    const str = Number(strength || 0);
    if (str <= 0) return;
    const bgEl = $("#vn-bg-img");
    if (!bgEl) return;
    const baseTf = state._lastVnBgTransform || bgEl.style.transform || "";
    bgEl.dataset.baseTf = baseTf;
    const flags = Number(axisFlags || 3) || 3;
    const durMs = once ? 380 : 620;
    const maxAmp1080 = Math.max(4, Math.min(26, str * 0.16));
    const t0 = performance.now();
    const step = (now) => {
      const el = now - t0;
      if (el >= durMs) {
        bgEl.style.transform = baseTf;
        delete bgEl.dataset.baseTf;
        _bgShakeRaf = null;
        return;
      }
      const decay = 1 - el / durMs;
      const amp = maxAmp1080 * decay;
      const sxPct = (flags & 1) ? (Math.sin(el * 0.062) * amp / 1920) * 100 : 0;
      const syPct = (flags & 2) ? (Math.cos(el * 0.078) * amp * 0.85 / 1080) * 100 : 0;
      bgEl.style.transform = `${baseTf} translate(${sxPct.toFixed(3)}%, ${syPct.toFixed(3)}%)`;
      _bgShakeRaf = requestAnimationFrame(step);
    };
    _bgShakeRaf = requestAnimationFrame(step);
  }

  function _renderVnItemOverlay(item1) {
    const layer = $("#vn-item-layer");
    const img = $("#vn-item-img");
    if (!layer || !img) return;
    if (!item1 || !item1.imageKey) {
      layer.classList.add("hidden");
      img.removeAttribute("src");
      return;
    }
    // Exact Unity Scenario ItemAnimationParent: Container anch=(0, +90) on 1920x1080, ItemContainer 500x500
    const pxX = (Number(item1.x || 0) / 1000);
    const pxY = 90 + (Number(item1.y || 0) / 1000);
    const sc = Math.max(0.1, Number(item1.scale || 1000) / 1000);
    const leftPct = 50 + (pxX / 1920) * 100;
    const topPct = 50 - (pxY / 1080) * 100;
    img.style.left = `${leftPct.toFixed(3)}%`;
    img.style.top = `${topPct.toFixed(3)}%`;
    img.style.transform = `translate(-50%, -50%) scale(${sc.toFixed(4)})`;
    const url = `${window.GGXCloud.imgUrl(item1.imageKey)}`;
    if (img.getAttribute("src") !== url) img.src = url;
    layer.classList.remove("hidden");
  }

  function _clearAdvEffects(preserveOneShotVfx = false) {
    const fx = $("#vn-fx-layer");
    if (fx) fx.classList.remove("fx-flash", "fx-hit", "fx-explode", "fx-slash", "fx-speedline");
    _stopStageCameraShake();
    _stopBgShake();
    _renderVnItemOverlay(null);
    const emo = $("#vn-emotion-layer");
    if (emo) emo.innerHTML = "";
    window.GGXVfxEngine?.clearEmotions();
    window.GGXVfxEngine?.clearScreenVfx(Boolean(preserveOneShotVfx));
  }

  function _syncEmotionPositions() {
    // Handled natively every frame in world-space by GGXVfxEngine
  }

  function _syncCockpitHighlight() {
    const nowMs = performance.now();
    const allActors = [...(vnStage.dyingActors || []), ...(vnStage.multiActors || [])];
    for (const act of allActors) {
      const hiEl = act._hiEl;
      if (!hiEl) continue;
      const cr = act.cockpitRect;
      const hidden = !cr || cr.monScale <= 0.015 || cr.size < 2 || (act._showDelayUntilMs && nowMs < act._showDelayUntilMs);
      let targetAlpha = 0;
      if (!hidden && !act.dying && !vnStage.paused && vnStage.lipSyncAllowed && vnAudio.isPlaying && Boolean(act.spec?.isSpeaker)) {
        const tIdx = Number.isInteger(act.spec?.voiceTrackIndex) ? act.spec.voiceTrackIndex : -1;
        const vol = vnAudio.sampleVoiceVolume(tIdx);
        targetAlpha = calcCockpitHighlightAlpha(vol);
      }
      const prevAlpha = act._hiAlpha ?? -1;
      if (Math.abs(targetAlpha - prevAlpha) >= 0.003 || (targetAlpha === 0 && prevAlpha !== 0) || (targetAlpha === 1 && prevAlpha !== 1)) {
        act._hiAlpha = targetAlpha;
        hiEl.style.opacity = targetAlpha > 0.001 ? targetAlpha.toFixed(3) : "0";
      }
    }
  }

  function _syncCockpitBoxStyles() {
    const cam = vnStage.renderer?.camera;
    if (!cam || !cam.viewportWidth || !cam.viewportHeight) return;
    const nowMs = performance.now();
    const viewW = cam.viewportWidth * cam.zoom;
    const viewH = cam.viewportHeight * cam.zoom;
    const allActors = [...(vnStage.dyingActors || []), ...(vnStage.multiActors || [])];
    for (const act of allActors) {
      const cr = act.cockpitRect;
      if (!cr) continue;
      const delayed = Boolean(act._showDelayUntilMs && nowMs < act._showDelayUntilMs);
      const hiddenSmall = delayed || cr.monScale <= 0.015 || cr.size < 2;
      const shk = act._cockpitShake || { x: 0, y: 0 };
      const leftPct = `${(50 + ((cr.cx + shk.x - cam.position.x) / viewW) * 100).toFixed(3)}%`;
      const topPct = `${(50 - ((cr.cy + shk.y - cam.position.y) / viewH) * 100).toFixed(3)}%`;
      const wPct = `${((cr.size / viewW) * 100).toFixed(3)}%`;
      const hPct = `${((cr.size / viewH) * 100).toFixed(3)}%`;
      // Inset cockpit BG slightly (0.980 => ~510/520) so frm_adv_wipe_bg sits 100% flush behind frm_adv_wipe_top rounded corners/edges
      const bgW = `${(((cr.size * 0.980) / viewW) * 100).toFixed(3)}%`;
      const bgH = `${(((cr.size * 0.980) / viewH) * 100).toFixed(3)}%`;
      // Exact Unity Scenario.prefab CockpitView: monitor frame (frm_adv_wipe_bg + frm_adv_wipe_top)
      // has NO CanvasGroup fade; only the pilot Spine (SkeletonGraphic) inside fades via WebGL alpha.
      const boxOpacity = hiddenSmall ? "0" : "1";
      if (hiddenSmall && act._hiEl) {
        act._hiEl.style.opacity = "0";
        act._hiAlpha = 0;
      }
      if (act._bgBoxEl) {
        act._bgBoxEl.style.left = leftPct;
        act._bgBoxEl.style.top = topPct;
        act._bgBoxEl.style.width = bgW;
        act._bgBoxEl.style.height = bgH;
        act._bgBoxEl.style.setProperty("--cp-scale", Number(cr.monScale || 1).toFixed(4));
        act._bgBoxEl.style.opacity = boxOpacity;
        act._bgBoxEl.style.visibility = hiddenSmall ? "hidden" : "visible";
      }
      if (act._fgBoxEl) {
        act._fgBoxEl.style.left = leftPct;
        act._fgBoxEl.style.top = topPct;
        act._fgBoxEl.style.width = wPct;
        act._fgBoxEl.style.height = hPct;
        act._fgBoxEl.style.setProperty("--cp-scale", Number(cr.monScale || 1).toFixed(4));
        act._fgBoxEl.style.opacity = boxOpacity;
        act._fgBoxEl.style.visibility = hiddenSmall ? "hidden" : "visible";
      }
    }
  }

  vnStage.onCockpitLayoutUpdate = _syncCockpitBoxStyles;
  vnStage.onCockpitHighlightUpdate = _syncCockpitHighlight;
  vnStage.onEmotionLayoutUpdate = _syncEmotionPositions;

  function _renderCockpitFramesOverlay(chars) {
    const bgLayer = $("#vn-cockpit-bg-layer");
    const fgLayer = $("#vn-cockpit-fg-layer");
    if (!bgLayer || !fgLayer) return;
    const cam = vnStage.renderer?.camera;
    if (!cam || !cam.viewportWidth || !cam.viewportHeight) return;
    const cockpitActors = (vnStage.multiActors || []).filter((a) => a.cockpitRect);
    const allLiveAndDying = [...cockpitActors, ...(vnStage.dyingActors || []).filter((a) => a.cockpitRect)];
    const validBg = new Set(allLiveAndDying.map((a) => a._bgBoxEl).filter(Boolean));
    const validFg = new Set(allLiveAndDying.map((a) => a._fgBoxEl).filter(Boolean));
    Array.from(bgLayer.children).forEach((el) => { if (!validBg.has(el)) el.remove(); });
    Array.from(fgLayer.children).forEach((el) => { if (!validFg.has(el)) el.remove(); });

    for (const da of vnStage.dyingActors || []) {
      if (da._hiEl) da._hiEl.style.opacity = "0";
      da._hiAlpha = 0;
    }

    for (const act of cockpitActors) {
      let bgBox = act._bgBoxEl;
      if (!bgBox || bgBox.parentElement !== bgLayer) {
        bgBox = document.createElement("div");
        bgBox.className = "vn-cockpit-box";
        bgLayer.appendChild(bgBox);
        act._bgBoxEl = bgBox;
      }
      let fgBox = act._fgBoxEl;
      if (!fgBox || fgBox.parentElement !== fgLayer) {
        fgBox = document.createElement("div");
        fgBox.className = "vn-cockpit-box";
        const bezel = document.createElement("div");
        bezel.className = "vn-cockpit-bezel";
        fgBox.appendChild(bezel);
        const hi = document.createElement("div");
        hi.className = "vn-cockpit-highlight";
        hi.style.opacity = "0";
        fgBox.appendChild(hi);
        fgLayer.appendChild(fgBox);
        act._fgBoxEl = fgBox;
        act._hiEl = hi;
        act._hiAlpha = 0;
      } else if (!act._hiEl) {
        let hi = fgBox.querySelector(".vn-cockpit-highlight");
        if (!hi) {
          hi = document.createElement("div");
          hi.className = "vn-cockpit-highlight";
          hi.style.opacity = "0";
          fgBox.appendChild(hi);
        }
        act._hiEl = hi;
        act._hiAlpha = 0;
      }
    }
    _syncCockpitBoxStyles();
    _syncCockpitHighlight();
  }

  function _syncAdvStageOverlays(cue) {
    const hasNewFx = Boolean(cue?.screenEffects && cue.screenEffects.length);
    _clearAdvEffects(!hasNewFx);
    if (!cue) return;
    _renderCockpitFramesOverlay(cue.characters || []);
    _renderVnItemOverlay(cue.item1 || null);
  }

  function _triggerAdvVfxAndEmotions(cue) {
    if (!cue) return;
    const fxList = cue.screenEffects || [];
    if (fxList.length && window.GGXVfxEngine) {
      window.GGXVfxEngine.triggerScreenEffects(fxList);
    }
    const chars = cue.characters || [];
    if (chars.length && window.GGXVfxEngine) {
      window.GGXVfxEngine.triggerEmotions(chars);
    }
    if (cue.cameraShakeStrength > 0) {
      _triggerStageCameraShake(cue.cameraShakeStrength, cue.cameraShakeAxisFlags || 3);
    }
    if (cue.bgShakeStrength > 0) {
      if (cue.bgBlackout) {
        _triggerStageCameraShake(cue.bgShakeStrength, cue.bgShakeAxisFlags || 3);
      } else {
        _triggerBgShake(cue.bgShakeStrength, cue.bgShakeAxisFlags || 3, cue.bgShakeOnce || 0);
      }
    }
  }

  function _finalizeHiddenCharHide() {
    $("#vn-hidden-char-img")?.classList.add("hidden");
    window.GGXVfxEngine?.clearHiddenEmotions();
    hiddenCharStage.stopLoop();
  }

  function _hideHiddenCharBust(immediate = false) {
    const wrap = $("#vn-hidden-char-wrap");
    if (state._hiddenCharHideTimer) {
      clearTimeout(state._hiddenCharHideTimer);
      state._hiddenCharHideTimer = null;
    }
    if (!wrap) {
      _finalizeHiddenCharHide();
      return;
    }
    const wasShown = !wrap.classList.contains("is-off");
    wrap.classList.add("is-off");
    wrap.setAttribute("aria-hidden", "true");
    if (immediate || !wasShown) {
      _finalizeHiddenCharHide();
      return;
    }
    // Keep the mini-Spine loop alive during the shared ADV-box fade so the last pose fades
    // out smoothly instead of cutting; finalize right after the 200ms CSS transition.
    state._hiddenCharHideTimer = setTimeout(() => {
      state._hiddenCharHideTimer = null;
      const w = $("#vn-hidden-char-wrap");
      if (!w || w.classList.contains("is-off")) _finalizeHiddenCharHide();
    }, 220);
  }

  function _showHiddenCharBust() {
    const wrap = $("#vn-hidden-char-wrap");
    if (!wrap) return;
    if (state._hiddenCharHideTimer) {
      clearTimeout(state._hiddenCharHideTimer);
      state._hiddenCharHideTimer = null;
    }
    wrap.classList.remove("is-off");
    wrap.setAttribute("aria-hidden", "false");
  }

  function _setAdvBoxVisible(visible) {
    // The bottom-left hidden-character Spine lives inside the same ADV wrapper as the dialogue
    // box, so both fade out / fade in together (never display:none cuts).
    $("#vn-adv-box")?.classList.toggle("adv-box-off", !visible);
    const dlgBox = $("#vn-dialogue-box");
    if (dlgBox) dlgBox.setAttribute("aria-hidden", visible ? "false" : "true");
  }

  function _clearBgVeilDom() {
    if (state._bgVeilTimer) {
      clearTimeout(state._bgVeilTimer);
      state._bgVeilTimer = null;
    }
    state._veilHolding = 0;
    const fxEl = $("#vn-fx-layer");
    if (fxEl) fxEl.classList.remove("veil-black", "veil-white", "veil-active", "veil-instant");
    const curtEl = $("#vn-curtain-layer");
    if (curtEl) curtEl.classList.remove("curtain-in", "curtain-hold", "curtain-out", "curtain-instant", "curtain-visible", "curtain-diag");
  }

  function _resolveActiveIntroWait() {
    if (typeof state._introSkipResolve === "function") {
      const fn = state._introSkipResolve;
      state._introSkipResolve = null;
      fn();
      return true;
    }
    return false;
  }

  function _syncSceneTransportUi() {
    const isPlaying = Boolean(state.sceneSequenceRunning);
    const playBtn = $("#btn-scene-play-all");
    const stopBtn = $("#btn-scene-stop");
    playBtn?.classList.toggle("accent", isPlaying);
    playBtn?.setAttribute("aria-pressed", isPlaying ? "true" : "false");
    stopBtn?.classList.toggle("accent", !isPlaying);
    stopBtn?.setAttribute("aria-pressed", !isPlaying ? "true" : "false");
  }

  function stopScenePlayback(stopBgm = true) {
    state.scenePlayToken++;
    state.sceneSequenceRunning = false;
    _syncSceneTransportUi();
    state.pendingSceneBgmKey = "";
    _resolveActiveIntroWait();
    _hideHiddenCharBust(true);
    _clearBgVeilDom();
    _resetVnBlackoutDom();
    window.GGXVfxEngine?.clearAll();
    _stopAutoCountdown();
    _stopFastForward();
    _hideTitleBanner(true);
    _hideChoiceOverlay();
    _stopTypewriter();
    vnAudio.stop();
    _syncCockpitHighlight();
    if (state.seAudio) {
      state.seAudio.onended = null;
      state.seAudio.pause();
      try {
        state.seAudio.currentTime = 0;
      } catch (_) {}
    }
    if (stopBgm && state.bgmAudio) {
      state.bgmAudio.pause();
      if (stopBgm !== "pause") {
        state.bgmAudio.datasetKey = "";
        try {
          state.bgmAudio.currentTime = 0;
        } catch (_) {}
      }
    }
  }

  function ensureSceneBgm(bgmKey) {
    if (!bgmKey) {
      state.pendingSceneBgmKey = "";
      if (state.bgmAudio) {
        state.bgmAudio.datasetKey = "";
        state.bgmAudio.pause();
        try {
          state.bgmAudio.currentTime = 0;
        } catch (_) {}
      }
      return;
    }
    if (typeof gameBgmPlayer !== "undefined" && gameBgmPlayer._isPlaying) {
      gameBgmPlayer.stop();
    }
    const url = `${window.GGXCloud.audioUrl(bgmKey)}`;
    if (!url) {
      state.pendingSceneBgmKey = "";
      return;
    }
    if (!state.bgmAudio) {
      state.bgmAudio = new Audio();
      state.bgmAudio.loop = true;
    }
    const rawVol = parseFloat($("#rng-comp-bgm-vol")?.value);
    state.bgmAudio.volume = Number.isFinite(rawVol) ? Math.max(0, Math.min(1, rawVol)) : 1.0;
    if (state.bgmAudio.datasetKey !== bgmKey || state.bgmAudio.paused) {
      if (state.bgmAudio.datasetKey !== bgmKey) {
        state.bgmAudio.datasetKey = bgmKey;
        state.bgmAudio.src = url;
      }
      state.bgmAudio.play().then(() => {
        state.pendingSceneBgmKey = "";
      }).catch(() => {
        state.pendingSceneBgmKey = bgmKey;
      });
    }
  }

  async function probeAudioDuration(key) {
    if (!key) return 0;
    if (state.audioDurationCache[key] !== undefined) return state.audioDurationCache[key];
    try {
      const r = await fetch(`/api/audio-info?key=${encodeURIComponent(key)}`);
      if (r.ok) {
        const info = await r.json();
        const dur = Number(info.durationSec || 0);
        state.audioDurationCache[key] = dur;
        return dur;
      }
    } catch (_) {}
    return 0;
  }

  function buildSceneCuesFromOriginal(scMeta, detail) {
    if (detail && detail.hasFullScript) {
      return detail.frames.map((fr) => {
        const vKeys = Array.isArray(fr.voiceKeys) ? fr.voiceKeys.filter(Boolean) : [];
        return {
          audioKey: vKeys[0] || "",
          audioKeys: vKeys,
          seKey: fr.seKey || "",
        spineKey: fr.primarySpine || "",
        bgKey: fr.bgKey || "",
        bgX: fr.bgX || 0,
        bgY: fr.bgY || 0,
        bgScale: fr.bgScale || 1000,
        bgAnimSpeed: fr.bgAnimSpeed || 1.0,
        bgHasMove: Boolean(fr.bgHasMove),
        bgMoveX: fr.bgMoveX ?? (fr.bgX || 0),
        bgMoveY: fr.bgMoveY ?? (fr.bgY || 0),
        bgMoveScale: fr.bgMoveScale ?? (fr.bgScale || 1000),
        bgMoveDuration: fr.bgMoveDuration || 0,
        bgShakeStrength: fr.bgShakeStrength || 0,
        bgShakeAxisFlags: fr.bgShakeAxisFlags || 0,
        bgShakeOnce: fr.bgShakeOnce || 0,
        cameraShakeStrength: fr.cameraShakeStrength || 0,
        cameraShakeAxisFlags: fr.cameraShakeAxisFlags || 0,
        item1: fr.item1 || null,
        bgmKey: fr.bgmKey || "",
        isFullSpine: Boolean(fr.isFullSpine),
        anim: fr.primaryAnim || vnStage.animations[0] || "Normal",
        animTrigger: Boolean(fr.animTrigger),
        eyeMode: "auto",
        speed: fr.isFullSpine ? (fr.bgAnimSpeed || 1.0) : 1.0,
        pauseMs: 360,
        lipSync: true,
        speaker: fr.speaker || "",
        team: fr.team || "",
        teamColor: fr.teamColor || "",
        logCharacterAssetId: fr.logCharacterAssetId || "",
        logIconType: fr.logIconType ?? null,
        branchId: fr.branchId || 0,
        branchSelectionId: fr.branchSelectionId || 0,
        branchLabel: fr.branchLabel || "",
        choices: fr.choices || [],
        branchCaution: Boolean(fr.branchCaution),
        titleAssetId: fr.titleAssetId || "",
        needsHideText: Boolean(fr.needsHideText),
        textSpeed: fr.textSpeed || null,
        textSize: fr.textSize || 0,
        subtitle: fr.text || "",
        characters: fr.characters || [],
        bgColorType: fr.bgColorType || 0,
        bgBlackout: Boolean(fr.bgBlackout),
        screenEffects: fr.screenEffects || [],
        fadeType: fr.fadeType || 0,
        bgFadeType: fr.bgFadeType || fr.fadeType || 0,
        bgFadeInDuration: fr.bgFadeInDuration || 0,
        bgFadeOutDuration: fr.bgFadeOutDuration || 0,
        bgFadeWaitDuration: fr.bgFadeWaitDuration || 0,
        bgFadeWaitDurationBefore: fr.bgFadeWaitDurationBefore || 0,
        bgFadeFlashDuration: fr.bgFadeFlashDuration || 0,
        bgFadeTiming: fr.bgFadeTiming || 0,
        bgFadeFlashCount: fr.bgFadeFlashCount || 0,
        waitAnimation: Boolean(fr.waitAnimation),
        isCockpitFrame: Boolean(fr.isCockpitFrame),
        cockpitFadeOuts: fr.cockpitFadeOuts || {},
        hiddenCharacter: fr.hiddenCharacter || null,
      };
      });
    }
    return ((scMeta && scMeta.audioTracks) || []).map((k, idx) => ({
      audioKey: k,
      seKey: "",
      spineKey: "",
      bgKey: "",
      bgmKey: "",
      isFullSpine: false,
      anim: vnStage.animations[0] || "Normal",
      eyeMode: "auto",
      speed: 1.0,
      pauseMs: 360,
      lipSync: true,
      speaker: (scMeta && scMeta.title) || "",
      team: "",
      branchLabel: "",
      textSpeed: null,
      subtitle: `Voice Cue #${idx + 1}`,
    }));
  }

  function _bgTransformCss(x, y, scale) {
    const txPct = ((x || 0) / 1000 / 1920) * 100;
    const tyPct = -((y || 0) / 1000 / 1080) * 100;
    const sc = Math.max(1, (scale || 1000) / 1000);
    return `translate(${txPct.toFixed(3)}%, ${tyPct.toFixed(3)}%) scale(${sc.toFixed(4)})`;
  }

  function _waitMsToken(ms, token, skipSignal) {
    if (ms <= 0 || (token !== null && token !== state.scenePlayToken) || skipSignal?.skipped) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let tid = null;
      const done = () => {
        if (tid) { clearTimeout(tid); tid = null; }
        resolve();
      };
      if (skipSignal) skipSignal.onSkip.push(done);
      tid = setTimeout(done, ms);
    });
  }

  function _waitBgElementReady(imgEl, timeoutMs = 1500) {
    if (!imgEl || !imgEl.getAttribute("src")) return Promise.resolve();
    if (imgEl.complete && imgEl.naturalWidth > 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(tid);
        resolve();
      };
      const tid = setTimeout(finish, timeoutMs);
      imgEl.addEventListener("load", finish, { once: true });
      imgEl.addEventListener("error", finish, { once: true });
    });
  }

  function _preloadBgUrl(url, timeoutMs = 1500) {
    if (!url) return Promise.resolve();
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(tid);
        resolve();
      };
      const tid = setTimeout(finish, timeoutMs);
      img.onload = finish;
      img.onerror = finish;
      img.src = url;
    });
  }

  function _setVnBlackoutMode(visible, instant = false) {
    const stageEl = $("#vn-stage");
    const boEl = $("#vn-bg-blackout");
    state._vnBlackoutActive = Boolean(visible);
    if (!visible) {
      if (boEl) {
        if (instant) {
          boEl.classList.add("no-trans");
          boEl.classList.remove("visible");
          requestAnimationFrame(() => boEl.classList.remove("no-trans"));
        } else {
          boEl.classList.remove("no-trans");
          void boEl.offsetWidth;
          boEl.classList.remove("visible");
        }
      }
      stageEl?.classList.remove("is-blackout");
      return;
    }
    stageEl?.classList.add("is-blackout");
    if (!boEl) return;
    if (instant) {
      boEl.classList.add("no-trans");
      boEl.classList.add("visible");
      requestAnimationFrame(() => boEl.classList.remove("no-trans"));
      return;
    }
    if (boEl.classList.contains("visible")) return;
    boEl.classList.add("no-trans");
    boEl.classList.remove("visible");
    void boEl.offsetWidth;
    boEl.classList.remove("no-trans");
    boEl.classList.add("visible");
  }

  function _resetVnBlackoutDom() {
    state._vnBlackoutActive = false;
    const boEl = $("#vn-bg-blackout");
    if (boEl) {
      boEl.classList.add("no-trans");
      boEl.classList.remove("visible");
      requestAnimationFrame(() => boEl.classList.remove("no-trans"));
    }
    $("#vn-stage")?.classList.remove("is-blackout");
  }

  function _applyVnBackground(bgEl, bgKey, cue = null, options = {}) {
    if (!bgEl || bgKey === null || bgKey === undefined) return;
    const prevEl = $("#vn-bg-prev");
    const fxEl = $("#vn-fx-layer");
    const instant = Boolean(options.instant);
    const keepHeldVeil = Boolean(options.keepHeldVeil);
    const clearBgVeil = () => {
      if (!keepHeldVeil) _clearBgVeilDom();
    };
    const stageEl = $("#vn-stage");
    if (cue?.bgBlackout) {
      clearBgVeil();
      state._bgFadeToken = (state._bgFadeToken || 0) + 1;
      if (state._bgFadeTimer) {
        clearTimeout(state._bgFadeTimer);
        state._bgFadeTimer = null;
      }
      // Keep the current background image underneath the fading blackout layer so the stage
      // smoothly fades to black instead of cutting.
      _setVnBlackoutMode(true, instant);
      if (prevEl) {
        prevEl.classList.add("no-trans");
        prevEl.classList.remove("visible");
        prevEl.removeAttribute("src");
      }
      state._lastVnBgKey = "";
      state._lastVnBgTransform = "";
      return;
    }
    const cameFromBlackout = Boolean(state._vnBlackoutActive);
    state._vnBlackoutActive = false;
    bgEl.classList.remove("no-trans", "blackout");
    if (!bgKey) {
      clearBgVeil();
      state._bgFadeToken = (state._bgFadeToken || 0) + 1;
      const fadeTok = state._bgFadeToken;
      if (state._bgFadeTimer) {
        clearTimeout(state._bgFadeTimer);
        state._bgFadeTimer = null;
      }
      if (prevEl) {
        prevEl.classList.remove("visible");
        prevEl.removeAttribute("src");
      }
      bgEl.classList.remove("no-trans", "visible", "blackout");
      state._lastVnBgKey = "";
      state._lastVnBgTransform = "";
      if (instant) {
        bgEl.removeAttribute("src");
        bgEl.style.transform = "";
      } else {
        state._bgFadeTimer = setTimeout(() => {
          if (state._bgFadeToken === fadeTok && !state._lastVnBgKey) {
            bgEl.removeAttribute("src");
            bgEl.style.transform = "";
          }
        }, 380);
      }
      if (cameFromBlackout) _setVnBlackoutMode(false, instant);
      return;
    }
    const sameBg = bgKey === state._lastVnBgKey && Boolean(bgEl.getAttribute("src"));
    const startTf = _bgTransformCss(cue?.bgX, cue?.bgY, cue?.bgScale);
    const endTf = cue?.bgHasMove
      ? _bgTransformCss(cue.bgMoveX, cue.bgMoveY, cue.bgMoveScale)
      : startTf;

    if (!sameBg) {
      clearBgVeil();
      state._bgFadeToken = (state._bgFadeToken || 0) + 1;
      const fadeTok = state._bgFadeToken;
      if (state._bgFadeTimer) {
        clearTimeout(state._bgFadeTimer);
        state._bgFadeTimer = null;
      }
      const ft = Number(cue?.bgFadeType || cue?.fadeType || 0);
      const nextUrl = `${window.GGXCloud.imgUrl(bgKey)}`;
      if (!nextUrl) return;

      // Hard Cut or immediate swap (used inside Veil transitions & instant swaps)
      if (ft === 0 || instant) {
        if (prevEl) {
          prevEl.classList.add("no-trans");
          prevEl.classList.remove("visible");
          prevEl.removeAttribute("src");
        }
        bgEl.classList.add("no-trans");
        bgEl.classList.toggle("blackout", Boolean(cue?.bgBlackout));
        bgEl.style.transition = "none";
        bgEl.style.transform = startTf;
        bgEl.src = nextUrl;
        bgEl.classList.add("visible");
        state._lastVnBgKey = bgKey;
        state._lastVnBgTransform = startTf;
        const finishHardCutMove = () => {
          if (state._bgFadeToken !== fadeTok) return;
          bgEl.classList.remove("no-trans");
          bgEl.style.transition = "";
          if (cameFromBlackout) _setVnBlackoutMode(false, instant);
          if (cue?.bgHasMove && endTf !== startTf) {
            requestAnimationFrame(() => {
              if (state._bgFadeToken !== fadeTok) return;
              const durMs = Math.max(250, cue.bgMoveDuration || 900);
              bgEl.style.transition = `transform ${durMs}ms cubic-bezier(0.25, 0.46, 0.45, 0.94)`;
              bgEl.style.transform = endTf;
              state._lastVnBgTransform = endTf;
            });
          }
        };
        if (bgEl.complete && bgEl.naturalWidth > 0) finishHardCutMove();
        else {
          bgEl.onload = finishHardCutMove;
          bgEl.onerror = finishHardCutMove;
        }
        return;
      }

      // Cross-Fade (FadeType 3: Curtain / Dissolve) - preload before starting reveal so line 1 never stalls
      const fadeDurMs = Math.max(180, cue?.bgFadeInDuration || 360);
      const prevSrc = bgEl.getAttribute("src");
      if (prevEl && prevSrc && bgEl.classList.contains("visible")) {
        prevEl.classList.add("no-trans");
        prevEl.src = prevSrc;
        prevEl.style.transform = state._lastVnBgTransform || "";
        prevEl.classList.add("visible");
        void prevEl.offsetWidth;
        prevEl.classList.remove("no-trans");
      }
      _preloadBgUrl(nextUrl, 1600).then(() => {
        if (state._bgFadeToken !== fadeTok) return;
        bgEl.classList.add("no-trans");
        bgEl.classList.remove("visible");
        bgEl.classList.toggle("blackout", Boolean(cue?.bgBlackout));
        bgEl.style.transition = "none";
        bgEl.style.transform = startTf;
        void bgEl.offsetWidth;
        bgEl.classList.remove("no-trans");
        bgEl.src = nextUrl;
        state._lastVnBgKey = bgKey;
        state._lastVnBgTransform = startTf;
        if (cameFromBlackout) _setVnBlackoutMode(false, false);
        requestAnimationFrame(() => {
          if (state._bgFadeToken !== fadeTok) return;
          bgEl.style.transition = `opacity ${fadeDurMs}ms ease, filter 0.32s ease`;
          bgEl.classList.add("visible");
          if (cue?.bgHasMove && endTf !== startTf) {
            const durMs = Math.max(250, cue.bgMoveDuration || 900);
            bgEl.style.transition = `opacity ${fadeDurMs}ms ease, filter 0.32s ease, transform ${durMs}ms cubic-bezier(0.25, 0.46, 0.45, 0.94)`;
            bgEl.style.transform = endTf;
            state._lastVnBgTransform = endTf;
          }
          state._bgFadeTimer = setTimeout(() => {
            if (state._bgFadeToken === fadeTok && prevEl) {
              prevEl.classList.remove("visible");
            }
          }, fadeDurMs + 30);
        });
      });
      return;
    }

    bgEl.classList.toggle("blackout", Boolean(cue?.bgBlackout));
    if (!bgEl.classList.contains("visible") && bgEl.complete && bgEl.naturalWidth > 0) {
      bgEl.classList.add("visible");
    }

    if (cue?.bgHasMove && endTf !== state._lastVnBgTransform) {
      if (startTf !== state._lastVnBgTransform) {
        bgEl.style.transition = "none";
        bgEl.style.transform = startTf;
        void bgEl.offsetWidth;
      }
      const durMs = Math.max(250, cue.bgMoveDuration || 900);
      bgEl.style.transition = `opacity 0.36s ease, filter 0.32s ease, transform ${durMs}ms cubic-bezier(0.25, 0.46, 0.45, 0.94)`;
      bgEl.style.transform = endTf;
      state._lastVnBgTransform = endTf;
    } else if (endTf !== state._lastVnBgTransform) {
      // Instant cut to new BG framing when HasMove is not set
      bgEl.style.transition = "none";
      bgEl.style.transform = endTf;
      void bgEl.offsetWidth;
      bgEl.style.transition = "";
      state._lastVnBgTransform = endTf;
    }
    if (cameFromBlackout) _setVnBlackoutMode(false, instant);
  }

  async function _runVnVeilTransition({ cue, expectedToken, instant = false, skipSignal, swapAssetsFn }) {
    const fxEl = $("#vn-fx-layer");
    const curtEl = $("#vn-curtain-layer");
    const ft = Number(cue?.bgFadeType || cue?.fadeType || 0);

    // FadeType 3 / 4: ScenarioFadeTypes.Curtain / CurtainDiagonal
    // Exact Unity StageChangeCurtain AnimationClip timings: Close=1500ms, Loading=167ms, Open=1333ms
    if ((ft === 3 || ft === 4) && curtEl) {
      if (instant || skipSignal?.skipped) {
        _clearBgVeilDom();
        await swapAssetsFn();
        return;
      }
      const inMs = Number(cue?.bgFadeInDuration) > 0 ? Math.max(900, Number(cue.bgFadeInDuration)) : 1500;
      const waitMs = Math.max(167, Number(cue?.bgFadeWaitDuration || 167));
      const outMs = Number(cue?.bgFadeOutDuration) > 0 ? Math.max(800, Number(cue.bgFadeOutDuration)) : 1333;
      const picoEl = $("#vn-curtain-pico");
      const pullPoses = [window.GGXCloud.engineUrl("/engine/UI/pico_screen2.png"), window.GGXCloud.engineUrl("/engine/UI/pico_screen1.png"), window.GGXCloud.engineUrl("/engine/UI/pico_screen3.png")];
      const pullPose = pullPoses[Math.floor(Math.random() * pullPoses.length)];
      if (picoEl) picoEl.src = pullPose;

      curtEl.classList.add("curtain-instant");
      curtEl.classList.remove("curtain-in", "curtain-hold", "curtain-out", "curtain-visible", "curtain-diag");
      if (ft === 4) curtEl.classList.add("curtain-diag");
      curtEl.style.setProperty("--curtain-ms", `${inMs}ms`);
      void curtEl.offsetWidth;
      curtEl.classList.remove("curtain-instant");
      curtEl.classList.add("curtain-visible", "curtain-in");
      await _waitMsToken(inMs, expectedToken, skipSignal);
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;

      // Lock white sheet solidly at full coverage (52.083cqw) before swapping assets so zero blink can ever occur
      curtEl.classList.add("curtain-hold");
      curtEl.classList.remove("curtain-in");

      await swapAssetsFn();
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;

      const bgEl = $("#vn-bg-img");
      if (bgEl && bgEl.getAttribute("src")) {
        await _waitBgElementReady(bgEl, 1500);
        if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
      }
      if (!skipSignal?.skipped) {
        await _waitMsToken(waitMs, expectedToken, skipSignal);
        if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
      }
      if (skipSignal?.skipped) {
        _clearBgVeilDom();
        return;
      }
      if (picoEl && pullPose.endsWith("pico_screen2.png")) {
        picoEl.src = window.GGXCloud.engineUrl("/engine/UI/pico_screen1.png");
      }
      curtEl.style.setProperty("--curtain-ms", `${outMs}ms`);
      curtEl.classList.add("curtain-out");
      curtEl.classList.remove("curtain-hold");
      await _waitMsToken(outMs + 40, expectedToken, skipSignal);
      if (expectedToken === null || expectedToken === state.scenePlayToken) {
        curtEl.classList.add("curtain-instant");
        curtEl.classList.remove("curtain-out", "curtain-hold", "curtain-visible", "curtain-diag");
        void curtEl.offsetWidth;
        curtEl.classList.remove("curtain-instant");
      }
      return;
    }

    const hasVeil = (ft === 1 || ft === 2) && Boolean(fxEl);

    if (!hasVeil) {
      if (state._veilHolding && !instant) {
        // Release held veil cleanly when moving to a non-veil frame
        await swapAssetsFn();
        if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
        if (fxEl) {
          fxEl.style.setProperty("--bg-veil-ms", "260ms");
          fxEl.classList.remove("veil-active");
          await _waitMsToken(270, expectedToken, skipSignal);
        }
        _clearBgVeilDom();
        return;
      }
      _clearBgVeilDom();
      await swapAssetsFn();
      return;
    }

    if (instant || skipSignal?.skipped) {
      _clearBgVeilDom();
      await swapAssetsFn();
      return;
    }

    const cls = ft === 1 ? "veil-white" : "veil-black";
    const beforeMs = Math.max(0, Number(cue?.bgFadeWaitDurationBefore || 0));
    const rawIn = Number(cue?.bgFadeInDuration || 0);
    const rawWait = Math.max(0, Number(cue?.bgFadeWaitDuration || 0));
    const rawOut = Number(cue?.bgFadeOutDuration || 0);
    const flashCnt = Math.max(0, Number(cue?.bgFadeFlashCount || 0));
    const flashDur = Math.max(30, Number(cue?.bgFadeFlashDuration || 50));

    if (beforeMs > 0) {
      await _waitMsToken(beforeMs, expectedToken, skipSignal);
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
    }

    // Flash pulses prior to main veil (e.g. FadeFlashCount=2/3 in adult climax frames)
    if (flashCnt > 0 && !skipSignal?.skipped) {
      fxEl.classList.remove("veil-black", "veil-white", "veil-active", "veil-instant");
      fxEl.classList.add(cls);
      for (let f = 0; f < flashCnt; f++) {
        if ((expectedToken !== null && expectedToken !== state.scenePlayToken) || skipSignal?.skipped) break;
        fxEl.style.setProperty("--bg-veil-ms", `${flashDur}ms`);
        void fxEl.offsetWidth;
        fxEl.classList.add("veil-active");
        await _waitMsToken(flashDur, expectedToken, skipSignal);
        fxEl.classList.remove("veil-active");
        await _waitMsToken(flashDur, expectedToken, skipSignal);
      }
    }

    if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;

    const alreadyHeld = Boolean(state._veilHolding) && rawIn === 0;
    if (alreadyHeld || (rawIn === 0 && rawOut > 0)) {
      // Hold already active or starts covered, swap underneath cleanly then fade out
      fxEl.classList.add("veil-instant", cls, "veil-active");
      void fxEl.offsetWidth;
    } else {
      const inMs = rawIn > 0 ? rawIn : 320;
      fxEl.classList.remove("veil-black", "veil-white", "veil-active", "veil-instant");
      fxEl.style.setProperty("--bg-veil-ms", `${inMs}ms`);
      fxEl.classList.add(cls);
      void fxEl.offsetWidth;
      fxEl.classList.add("veil-active");
      await _waitMsToken(inMs, expectedToken, skipSignal);
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
    }

    await swapAssetsFn();
    if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;

    const bgEl = $("#vn-bg-img");
    if (bgEl && bgEl.getAttribute("src")) {
      await _waitBgElementReady(bgEl, 1500);
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
    }

    if (rawWait > 0 && !skipSignal?.skipped) {
      await _waitMsToken(rawWait, expectedToken, skipSignal);
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
    }

    // FadeOutDuration === -1 holds the veil on screen until next frame
    if (rawOut === -1 && !skipSignal?.skipped) {
      state._veilHolding = ft;
      return;
    }

    state._veilHolding = 0;
    const outMs = rawOut > 0 ? rawOut : 420;
    if (skipSignal?.skipped) {
      _clearBgVeilDom();
      return;
    }
    fxEl.classList.remove("veil-instant");
    fxEl.style.setProperty("--bg-veil-ms", `${outMs}ms`);
    void fxEl.offsetWidth;
    fxEl.classList.remove("veil-active");
    await _waitMsToken(outMs + 25, expectedToken, skipSignal);
    if ((expectedToken === null || expectedToken === state.scenePlayToken) && !state._veilHolding) {
      fxEl.classList.remove("veil-black", "veil-white");
    }
  }

  async function loadVnSpineAndBg(spineKey, bgKey, expectedToken = null, cue = null, options = {}) {
    const bgEl = $("#vn-bg-img");
    if (!options.skipBg) {
      _applyVnBackground(bgEl, bgKey, cue, options);
    }
    if (spineKey === "") {
      if (options.instant) {
        vnStage.clear();
      } else if (!vnStage.fadeOutAllMultiActors(240, cue?.cockpitFadeOuts || null) && !vnStage.fadeOutSingleToDying(240)) {
        vnStage.clear();
      }
      return;
    }
    if (spineKey && vnStage.manifest?.key !== spineKey) {
      try {
        const isFullSp = /^(SBSX|SBES|SBC|SAS)\//i.test(spineKey);
        const modeToUse = isFullSp ? "full" : "vn";
        const resMan = await vnStage.load(spineKey, { frameMode: modeToUse, animation: cue?.anim || "" });
        if (!resMan || (expectedToken !== null && expectedToken !== state.scenePlayToken)) return;
      } catch (err) {
        console.error("VN Spine load error:", spineKey, err);
        if (options.throwOnError) throw err;
      }
    } else if (spineKey) {
      const isFullSp = /^(SBSX|SBES|SBC|SAS)\//i.test(spineKey);
      const wantMode = isFullSp ? "full" : "vn";
      if (vnStage.frameMode !== wantMode) vnStage.fitCamera(wantMode);
    }
  }

  function _setHeaderSpineValue(spKey) {
    const sel = $("#comp-spine-select");
    if (!sel) return;
    if (spKey && !Array.from(sel.options).some((o) => o.value === spKey)) {
      const spMeta = state.index?.spines.find((s) => s.key === spKey);
      const opt = document.createElement("option");
      opt.value = spKey;
      opt.textContent = spMeta ? `[${spMeta.prefix}] ${spMeta.label} (${spMeta.stem})` : spKey;
      sel.appendChild(opt);
    }
    sel.value = spKey || "";
    sel.dataset.prevVal = sel.value;
  }

  function _findAdjacentAutoScene(curScMeta, dir = 1) {
    if (!curScMeta || !dir) return null;
    const step = dir > 0 ? 1 : -1;
    const scenes = state.index?.scenes || [];
    const byId = new Map(scenes.map((s) => [String(s.id), s]));
    const isPlayable = (s) => Boolean(s && (s.hasFullScript || Number(s.audioCount || 0) > 0));
    const curId = String(curScMeta.id || "");
    const epId = Number(curScMeta.episodeId || 0);

    // 1. Same-episode continuation (Story 01 <-> H-CG 02, or multi-scene episode 01 <-> 02 <-> 03)
    if (epId > 0) {
      const sameEp = scenes
        .filter((s) => Number(s.episodeId) === epId && isPlayable(s))
        .sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
      const sameIdx = sameEp.findIndex((s) => String(s.id) === curId);
      if (sameIdx >= 0) {
        const targetIdx = sameIdx + step;
        if (targetIdx >= 0 && targetIdx < sameEp.length) {
          return sameEp[targetIdx];
        }
      }
    }

    const cat = state.index?.episodeCatalog || {};
    const _resolveEpScene = (epObj, pickLast = false) => {
      if (!epObj) return null;
      const cands = [epObj.sceneId, ...(Array.isArray(epObj.altSceneIds) ? epObj.altSceneIds : [])].filter(Boolean);
      const uniqueCands = Array.from(new Set(cands.map(String))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const playable = uniqueCands.map((sid) => byId.get(sid)).filter(isPlayable);
      if (!playable.length) return null;
      return pickLast ? playable[playable.length - 1] : playable[0];
    };
    const _matchesEp = (epObj) => {
      if (!epObj) return false;
      if (epId > 0 && Number(epObj.episodeId) === epId) return true;
      if (String(epObj.sceneId || "") === curId) return true;
      return Array.isArray(epObj.altSceneIds) && epObj.altSceneIds.some((x) => String(x) === curId);
    };
    const _scanList = (epList) => {
      const idx = epList.findIndex(_matchesEp);
      if (idx < 0) return { found: false, target: null };
      for (let i = idx + step; i >= 0 && i < epList.length; i += step) {
        const sc = _resolveEpScene(epList[i], step < 0);
        if (sc && String(sc.id) !== curId) return { found: true, target: sc };
      }
      return { found: true, target: null };
    };

    // 2. Main Story: seamlessly chain across all episodes, parts, and chapters in story order
    const allMainEps = [];
    for (const ch of cat.chapters || []) {
      for (const part of ch.parts || []) {
        for (const ep of part.episodes || []) allMainEps.push(ep);
      }
    }
    const mainRes = _scanList(allMainEps);
    if (mainRes.found) return mainRes.target;

    // 3. Event Story: group FIRST + SECOND parts of the same event arc and chain seamlessly
    const sortedEvParts = [...(cat.eventParts || [])].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
    const eventArcs = [];
    for (let i = 0; i < sortedEvParts.length; i++) {
      const p = sortedEvParts[i];
      const nextP = sortedEvParts[i + 1];
      if (
        String(p.code || "").toUpperCase() === "FIRST" &&
        nextP &&
        String(nextP.code || "").toUpperCase() === "SECOND" &&
        Number(nextP.id || 0) === Number(p.id || 0) + 1
      ) {
        eventArcs.push([...(p.episodes || []), ...(nextP.episodes || [])]);
        i++;
      } else {
        eventArcs.push([...(p.episodes || [])]);
      }
    }
    for (const arcEps of eventArcs) {
      const evRes = _scanList(arcEps);
      if (evRes.found) return evRes.target;
    }

    // 4. Date Memories: chain sequentially across Date 1 <-> Date 2 <-> ... of the same character card
    const dateEps = cat.dateEpisodes || [];
    const curDate = dateEps.find(_matchesEp);
    if (curDate && curDate.cardAssetId) {
      const sameCardDates = dateEps
        .filter((d) => String(d.cardAssetId) === String(curDate.cardAssetId))
        .sort((a, b) => (Number(a.dateOrder || a.order || 0) - Number(b.dateOrder || b.order || 0)) || (Number(a.episodeId) - Number(b.episodeId)));
      const dRes = _scanList(sameCardDates);
      if (dRes.found) return dRes.target;
    }

    // 5. Other Episodes (e.g. Maze Dive): chain sequentially
    const otherRes = _scanList(cat.otherEpisodes || []);
    if (otherRes.found) return otherRes.target;

    return null;
  }

  function _findNextAutoScene(curScMeta) {
    return _findAdjacentAutoScene(curScMeta, 1);
  }

  function _findPrevAutoScene(curScMeta) {
    return _findAdjacentAutoScene(curScMeta, -1);
  }

  async function openMasterScene(scMeta, options = {}) {
    _ensureSceneSelectors();
    _lazyTabsReady.scene = true;
    vnAudio.unlock();
    if (state.sceneMode === "home") {
      state.sceneMode = scMeta.hasFullScript ? "full" : "all";
      $$("#scene-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.mode === state.sceneMode));
    }
    if (typeof _syncSceneWorkspaceMode === "function") _syncSceneWorkspaceMode();
    if (!options.fromAutoLink) {
      state.autoPlayEnabled = false;
      _syncAutoUi();
    }
    stopScenePlayback(true);
    _hardClearCockpitDom();
    const bgPrev = $("#vn-bg-prev");
    if (bgPrev) { bgPrev.classList.remove("visible"); bgPrev.removeAttribute("src"); }
    const token = state.scenePlayToken;
    state._lastCueIndex = -1;
    state.composerHeaderSpineOverride = false;
    state.activeHomeScenario = null;
    state.activeSceneMeta = scMeta;
    state.activeBranchSelectionId = 0;
    state.choiceHistory = {};
    state._lastVnBgKey = "";
    state._lastVnBgTransform = "";
    state._lastCueIndex = -1;
    vnStage.frameMode = "vn";
    const rows = $$("#scene-list [data-scene-id]");
    if (rows.length) {
      let activeRow = null;
      rows.forEach((r) => {
        const isAct = r.dataset.sceneId === scMeta.id;
        r.classList.toggle("active", isAct);
        if (isAct) activeRow = r;
      });
      if (activeRow && (options.fromAutoLink || options.startAtEnd)) {
        activeRow.scrollIntoView({ block: "nearest" });
      }
    } else {
      renderSceneList();
    }

    $("#active-scene-title").textContent = scMeta.title && !scMeta.title.startsWith("Scene ") ? scMeta.title : (scMeta.title || scMeta.id);
    const vnLoader = $("#vn-stage .zartum-stage-loader");
    vnLoader?.classList.remove("hidden");
    let detail;
    try {
      const [res] = await Promise.all([
        fetch(`/api/scene/${encodeURIComponent(scMeta.id)}`),
        window.GGXLocale?.ensureLocaleScene ? window.GGXLocale.ensureLocaleScene(window.GGXLocale.getLang(), scMeta.id) : null,
      ]);
      const rawDetail = await res.json();
      if (token !== state.scenePlayToken) return;
      _rawActiveSceneDetail = rawDetail;
      detail = window.GGXLocale ? window.GGXLocale.localizeScene(scMeta.id, rawDetail) : rawDetail;
    } finally {
      if (token === state.scenePlayToken) vnLoader?.classList.add("hidden");
    }
    if (token !== state.scenePlayToken) return;
    state.activeSceneDetail = detail;

    const firstVoiceFrame = (detail.frames || []).find((f) => f.primarySpine);
    const fallbackSpine = state.index.spines.find((s) => s.key === "SCS/100201")?.key || state.index.spines[0]?.key || "";
    const defaultSpine =
      (firstVoiceFrame && firstVoiceFrame.primarySpine) ||
      (detail.discoveredSpines && detail.discoveredSpines[0]) ||
      (detail.hasFullScript ? "" : ((scMeta.suggestedSpines && scMeta.suggestedSpines[0]) || fallbackSpine));

    _setHeaderSpineValue(defaultSpine);
    const defaultBg =
      (detail.discoveredBgs && detail.discoveredBgs[0]) ||
      "";
    $("#comp-bg-select").value = defaultBg;
    $("#comp-bgm-select").value =
      ((detail.frames || []).find((f) => f.bgmKey)?.bgmKey) ||
      "";

    const hasInlineCues = Boolean(detail.hasFullScript && detail.frames && detail.frames.length);
    if (!hasInlineCues) {
      if (window.GGXCloud && Array.isArray(scMeta?.audioTracks) && scMeta.audioTracks.length) {
        window.GGXCloud.preloadAudio(scMeta.audioTracks);
      }
      const isDefaultFullSp = /^(SBSX|SBES|SBC|SAS)\//i.test(defaultSpine);
      await loadVnSpineAndBg(defaultSpine, isDefaultFullSp && !defaultBg ? "" : defaultBg, token);
      if (token !== state.scenePlayToken) return;
    }

    state.composerCues = buildSceneCuesFromOriginal(scMeta, detail);
    state.scenePlayIndex = 0;
    renderComposerTable();
    if (state.composerCues.length) {
      if (options.startAtEnd) {
        let endIdx = state.composerCues.length - 1;
        for (let i = state.composerCues.length - 1; i >= 0; i--) {
          const c = state.composerCues[i];
          if ((c.branchSelectionId || 0) !== 0) continue;
          if (c.subtitle || _getCueVoiceKeys(c).length || (c.choices && c.choices.length)) {
            endIdx = i;
            break;
          }
        }
        playCueAt(endIdx, false);
        return;
      }
      const startIdx = detail.hasFullScript
        ? (state.composerCues[0]?.titleAssetId === "title" ? 0 : Math.max(0, state.composerCues.findIndex((c) => c.audioKey || c.subtitle)))
        : 0;
      const firstCue = state.composerCues[startIdx];
      const forceTitleIntro = Boolean(options.fromAutoLink && firstCue && firstCue.titleAssetId !== "title");
      if (firstCue?.titleAssetId === "title" || forceTitleIntro) {
        if (options.fromAutoLink && state.autoPlayEnabled) {
          state.sceneSequenceRunning = true;
          _syncSceneTransportUi();
        }
        await showCueVisual(startIdx, token);
        if (forceTitleIntro) {
          _setAdvBoxVisible(false);
          _showTitleBanner(firstCue, token);
          state._titleBannerTargetIdx = startIdx;
        } else {
          state._titleBannerTargetIdx = null;
        }
        if (firstCue?.bgmKey) {
          ensureSceneBgm(firstCue.bgmKey);
        }
        if (token === state.scenePlayToken) {
          state.titleBannerTimer = setTimeout(() => {
            state.titleBannerTimer = null;
            if (token !== state.scenePlayToken) return;
            _hideTitleBanner();
            const targetStart = forceTitleIntro ? startIdx : _findNextPlayableCueIndex(startIdx);
            state._titleBannerTargetIdx = null;
            if (targetStart >= 0) playCueAt(targetStart, state.autoPlayEnabled);
          }, 1850);
        }
      } else if (state.autoPlayEnabled && token === state.scenePlayToken) {
        playCueAt(startIdx, true);
      } else {
        await showCueVisual(startIdx, token);
        if (firstCue?.bgmKey) {
          ensureSceneBgm(firstCue.bgmKey);
        }
      }
    } else {
      $("#adv-name-row")?.classList.add("nameless");
      $("#vn-speaker").textContent = "";
      $("#vn-text").textContent = _uiText("scene.noFrames", "No dialogue frames available for this scene.");
      _syncAdvTailVisibility(null);
    }
  }

  async function openHomeScenario(hs) {
    _ensureSceneSelectors();
    _lazyTabsReady.scene = true;
    vnAudio.unlock();
    stopScenePlayback(true);
    _hardClearCockpitDom();
    if (window.GGXCloud && Array.isArray(hs?.lines)) {
      const hsAudKeys = hs.lines.map((l) => l.audioKey).filter(Boolean);
      if (hsAudKeys.length) window.GGXCloud.preloadAudio(hsAudKeys);
    }
    const bgPrev = $("#vn-bg-prev");
    if (bgPrev) { bgPrev.classList.remove("visible"); bgPrev.removeAttribute("src"); }
    const token = state.scenePlayToken;
    state._lastCueIndex = -1;
    state.composerHeaderSpineOverride = false;
    state.activeSceneMeta = {
      id: hs.id,
      title: hs.title,
      baseId: hs.baseId || "",
      audioTracks: hs.lines.map((l) => l.audioKey).filter(Boolean),
    };
    state.activeSceneDetail = null;
    state.activeHomeScenario = hs;
    renderSceneList();

    $("#active-scene-title").textContent = `${hs.charName} — ${hs.title}`;
    const defaultSpine =
      (hs.suggestedSpines && hs.suggestedSpines.find((s) => s.startsWith("SCS/"))) ||
      (hs.suggestedSpines && hs.suggestedSpines[0]) ||
      "SCS/100201";

    _setHeaderSpineValue(defaultSpine);
    await loadVnSpineAndBg(defaultSpine, $("#comp-bg-select").value, token);
    if (token !== state.scenePlayToken) return;

    state.composerCues = hs.lines.map((ln) => ({
      audioKey: ln.audioKey || "",
      seKey: "",
      spineKey: "",
      bgKey: "",
      bgmKey: "",
      isFullSpine: false,
      anim: vnStage.animations.find((a) => /normal|delighted/i.test(a)) || vnStage.animations[0] || "",
      eyeMode: "auto",
      speed: 1.0,
      pauseMs: 360,
      lipSync: true,
      speaker: hs.charName,
      subtitle: (ln.text || "").replace(/%usernameusernameuserna%|%username%/g, _playerTitle()),
    }));
    state.scenePlayIndex = 0;
    renderComposerTable();
    if (state.composerCues.length) await showCueVisual(0, token);
  }

  async function showCueVisual(index, expectedToken = null, options = {}) {
    if (!state.composerCues.length || index < 0 || index >= state.composerCues.length) return;
    const prevCueIdx = state._lastCueIndex;
    state._lastCueIndex = index;
    state.scenePlayIndex = index;
    _updateComposerTotalMeta();
    const cue = state.composerCues[index];
    if (cue && cue.branchSelectionId) {
      state.activeBranchSelectionId = cue.branchSelectionId;
    }

    let targetSpine = "";
    if (cue.spineKey) {
      targetSpine = cue.spineKey;
    } else if (state.activeSceneDetail?.hasFullScript && !state.composerHeaderSpineOverride) {
      targetSpine = "";
    } else {
      targetSpine = $("#comp-spine-select").value || "";
    }
    const slotChars = Array.isArray(cue.characters) ? cue.characters.filter((c) => c && c.spineKey) : [];
    const manualCockpit = (!slotChars.length && /^SBCV\//i.test(targetSpine || ""))
      ? [{ slot: "Cockpit1", spineKey: targetSpine, animation: cue.anim || "IdlingLoop", x: 0, y: 120000, scale: 1000, isCockpit: true, isSpeaker: Boolean(cue.speaker && cue.speaker.trim()), orderInLayer: 1 }]
      : null;
    const effectiveSlots = manualCockpit || slotChars;
    const useMultiSlots = !cue.isFullSpine && !state.composerHeaderSpineOverride && effectiveSlots.length >= 1;
    const isFullSp = Boolean(cue.isFullSpine) || /^(SBSX|SBES|SBC|SAS)\//i.test(targetSpine);
    const targetBg = isFullSp && !cue.bgKey ? "" : (cue.bgKey !== undefined && cue.bgKey !== "" ? cue.bgKey : $("#comp-bg-select").value);
    const bgEl = $("#vn-bg-img");

    const prevSpineKey = vnStage.manifest?.key || "";
    const isChoiceFrame = Boolean(Array.isArray(cue.choices) && cue.choices.length > 0);
    const dlgBox = $("#vn-dialogue-box");
    const isTitleFrame = cue.titleAssetId === "title";
    const fastMode = Boolean(options.instantText || state.fastForwardEnabled);
    const ft = Number(cue?.bgFadeType || cue?.fadeType || 0);
    const willTriggerIntroAnim = Boolean(
      /(?:CameraIn|SequenceIn|_In)(?:\||$)/i.test(cue.anim || "") &&
      (Boolean(cue.animTrigger) || prevSpineKey !== targetSpine)
    );
    const hasVeilOrIntroHint = Boolean(
      !fastMode && (
        ft === 1 || ft === 2 || ft === 3 || ft === 4 || cue.needsHideText || willTriggerIntroAnim
      )
    );

    _resolveActiveIntroWait();
    const skipSignal = { skipped: false, onSkip: [] };
    if (hasVeilOrIntroHint && expectedToken !== null) {
      state._introSkipResolve = () => {
        if (skipSignal.skipped) return;
        skipSignal.skipped = true;
        _clearBgVeilDom();
        vnStage.skipIntroToLoop();
        for (const fn of skipSignal.onSkip) {
          try { fn(); } catch (_) {}
        }
      };
      if (dlgBox && !isTitleFrame) {
        _stopTypewriter();
        _setAdvBoxVisible(false);
      }
    }

    const swapVisualAssets = async () => {
      if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
      const isCoveredSwap = ft === 1 || ft === 2 || ft === 3 || ft === 4;
      const isInstantCut = isCoveredSwap || fastMode;
      if (useMultiSlots) {
        _applyVnBackground(bgEl, targetBg, cue, { instant: isInstantCut, keepHeldVeil: isCoveredSwap });
        await vnStage.loadMultiSlots(effectiveSlots, { frameMode: "vn", isChoiceFrame, instant: isInstantCut, cockpitFadeOuts: cue.cockpitFadeOuts || null });
        if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
      } else {
        _applyVnBackground(bgEl, targetBg, cue, { instant: isInstantCut, keepHeldVeil: isCoveredSwap });
        await loadVnSpineAndBg(targetSpine, targetBg, expectedToken, cue, { skipBg: true, instant: isInstantCut });
        if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;

        if (prevSpineKey !== (vnStage.manifest?.key || "")) {
          _setHeaderSpineValue(targetSpine);
          const rowAnimSel = $(`#composer-tbody tr:nth-child(${index + 1}) .c-anim`);
          if (rowAnimSel) {
            const animOpts = vnStage.animations.length ? vnStage.animations : ["Normal"];
            const resolved = vnStage._resolveAnimationName(cue.anim) || animOpts[0];
            rowAnimSel.innerHTML = animOpts
              .map((a) => `<option value="${escapeHtml(a)}"${a === resolved ? " selected" : ""}>${escapeHtml(a)}</option>`)
              .join("");
          }
        }
      }

      if (bgEl) bgEl.classList.remove("tinted");
      _syncAdvStageOverlays(cue);
      if (state.activeSceneDetail?.hasFullScript) {
        $("#comp-bgm-select").value = cue.bgmKey || "";
      }

      const hcWrap = $("#vn-hidden-char-wrap");
      const hcCanvas = $("#vn-hidden-char-canvas");
      const hcImg = $("#vn-hidden-char-img");
      const hc = cue.hiddenCharacter;
      if (hcWrap && hc && (hc.spineKey || hc.portraitKey)) {
        const wasHidden = hcWrap.classList.contains("is-off");
        _showHiddenCharBust();
        if (hc.spineKey && hcCanvas) {
          hcCanvas.classList.remove("hidden");
          hcImg?.classList.add("hidden");
          hiddenCharStage.lipSyncAllowed = Boolean(hc.isSpeaker) && cue.lipSync !== false;
          hiddenCharStage.startLoop();
          const animTarget = hc.animation || "Normal";
          if ((hiddenCharStage.manifest?.key || "") !== hc.spineKey) {
            if (wasHidden) hiddenCharStage.clear();
            try {
              await hiddenCharStage.load(hc.spineKey, { frameMode: "shot", animation: animTarget, loop: true, fadeInMs: wasHidden ? 0 : 180 });
            } catch (_) {
              if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
              if (hc.portraitKey && hcImg) {
                hcCanvas.classList.add("hidden");
                hcImg.src = `${window.GGXCloud.imgUrl(hc.portraitKey)}`;
                hcImg.classList.remove("hidden");
              }
            }
            if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;
          } else {
            if (animTarget && animTarget !== hiddenCharStage.currentAnimSpec) {
              hiddenCharStage.setAnimation(animTarget, true);
            }
            hiddenCharStage.fitCamera("shot");
          }
        } else if (hc.portraitKey && hcImg) {
          hcCanvas?.classList.add("hidden");
          window.GGXVfxEngine?.clearHiddenEmotions();
          hiddenCharStage.stopLoop();
          hiddenCharStage.clear();
          hcImg.src = `${window.GGXCloud.imgUrl(hc.portraitKey)}`;
          hcImg.classList.remove("hidden");
        }
      } else {
        _hideHiddenCharBust();
        // Portrait fallback shares the wrapper; hide its <img> immediately so only the canvas
        // pose fades via the shared wrapper opacity.
        hcImg?.classList.add("hidden");
      }

      vnStage.eyeMode = cue.eyeMode || "auto";
      if (!useMultiSlots && cue.anim) {
        const sameSpineStillLoaded = prevSpineKey !== "" && prevSpineStillLoadedCheck(prevSpineKey, vnStage.manifest?.key || "");
        const isSeqNext = prevCueIdx === index - 1;
        const shouldTriggerAnim = sameSpineStillLoaded && (
          Boolean(cue.animTrigger) ||
          (!isFullSp && cue.anim !== vnStage.currentAnimSpec) ||
          (!isSeqNext && cue.anim !== vnStage.currentAnimSpec)
        );
        if (shouldTriggerAnim) {
          vnStage.setAnimation(cue.anim, true);
        }
      }
      vnStage.speed = isFullSp ? (Number(cue.bgAnimSpeed) || 1.0) : (parseFloat(cue.speed) || 1.0);

      // Update active row highlight right away
      $$("#composer-tbody tr").forEach((tr, i) => tr.classList.toggle("active-cue", i === index));
      const row = $(`#composer-tbody tr:nth-child(${index + 1})`);
      const scrollBox = $(".composer-scroll");
      if (row && scrollBox) {
        const top = row.offsetTop;
        const bot = top + row.offsetHeight;
        if (top < scrollBox.scrollTop || bot > scrollBox.scrollTop + scrollBox.clientHeight) {
          scrollBox.scrollTop = Math.max(0, top - 34);
        }
      }
    };

    const prevSpineStillLoadedCheck = (a, b) => a !== "" && a === b;

    await _runVnVeilTransition({
      cue,
      expectedToken,
      instant: fastMode,
      skipSignal,
      swapAssetsFn: swapVisualAssets,
    });
    if (expectedToken !== null && expectedToken !== state.scenePlayToken) {
      state._introSkipResolve = null;
      return;
    }

    // If a non-looping *In / CameraIn spine intro animation is active, wait for it to reach Idle before showing dialogue text
    if (!fastMode && !skipSignal.skipped && vnStage.hasPendingIntroTrack()) {
      await new Promise((resolve) => {
        let done = false;
        let rafId = null;
        let maxTid = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (rafId) cancelAnimationFrame(rafId);
          if (maxTid) clearTimeout(maxTid);
          resolve();
        };
        skipSignal.onSkip.push(finish);
        const startCheck = performance.now();
        maxTid = setTimeout(finish, 4800);
        const tickCheck = () => {
          if (done) return;
          if ((expectedToken !== null && expectedToken !== state.scenePlayToken) || skipSignal.skipped) {
            finish();
            return;
          }
          if (!vnStage.hasPendingIntroTrack() && performance.now() - startCheck > 60) {
            finish();
            return;
          }
          rafId = requestAnimationFrame(tickCheck);
        };
        rafId = requestAnimationFrame(tickCheck);
      });
    }
    state._introSkipResolve = null;
    if (expectedToken !== null && expectedToken !== state.scenePlayToken) return;

    if (isTitleFrame) {
      _showTitleBanner(cue, expectedToken);
    } else {
      _hideTitleBanner();
    }

    const hasChoices = Array.isArray(cue.choices) && cue.choices.length > 0;
    if (hasChoices) {
      _renderChoiceOverlay(cue, index);
    } else {
      _hideChoiceOverlay();
    }

    let speakerTxt = cue.speaker || "";
    let displayTxt = cue.subtitle || "";
    if (!displayTxt && hasChoices && index > 0) {
      const prevCue = state.composerCues[index - 1];
      if (prevCue && prevCue.subtitle) {
        displayTxt = prevCue.subtitle;
        if (!speakerTxt) speakerTxt = prevCue.speaker || "";
      }
    }
    const hideBox = Boolean(isTitleFrame || (!displayTxt && !speakerTxt && !hasChoices));
    _setAdvBoxVisible(!hideBox);

    const hasSpeaker = Boolean(speakerTxt && speakerTxt.trim());
    $("#vn-speaker").textContent = hasSpeaker ? speakerTxt : "";
    $("#adv-name-row")?.classList.toggle("nameless", !hasSpeaker);
    const teamTag = $("#vn-team-tag");
    if (teamTag) {
      teamTag.textContent = (hasSpeaker && cue.team) ? cue.team : "";
      teamTag.style.color = cue.teamColor || "";
      teamTag.classList.toggle("hidden", !(hasSpeaker && cue.team));
    }

    const vnTxtEl = $("#vn-text");
    if (vnTxtEl) {
      vnTxtEl.classList.toggle("adv-text-size-medium", cue.textSize === 1);
      vnTxtEl.classList.toggle("adv-text-size-large", cue.textSize === 2);
    }

    if (!displayTxt) {
      _stopTypewriter();
      state.typewriterFullText = "";
      state.typewriterDone = true;
      _fitAdvDialogueText("");
      $("#vn-text").textContent = "";
      _syncAdvTailVisibility(cue);
    } else if (options.instantText || state.fastForwardEnabled) {
      _stopTypewriter();
      state.typewriterFullText = displayTxt;
      state.typewriterDone = true;
      _fitAdvDialogueText(displayTxt);
      $("#vn-text").textContent = displayTxt;
      _syncAdvTailVisibility(cue);
    } else {
      _fitAdvDialogueText(displayTxt);
      _startTypewriter(displayTxt, cue.textSpeed);
      _syncAdvTailVisibility(cue);
    }

    // Line-start presentation: fire character/hidden emotions, screen VFX and shakes at the exact
    // moment the subtitle, voice and sound effect start (after any data-driven veil/fade/intro waits).
    // playCueAt() resumes immediately after this returns to start SE + voice on the same frame.
    if (!fastMode) {
      _triggerAdvVfxAndEmotions(cue);
    }
    const hcCue = cue.hiddenCharacter;
    if (hcCue && hcCue.spineKey) {
      if (hiddenCharStage.skeleton && (hiddenCharStage.manifest?.key || "") === hcCue.spineKey) {
        window.GGXVfxEngine?.triggerHiddenEmotion(hcCue);
      } else {
        window.GGXVfxEngine?.clearHiddenEmotions();
      }
    }
  }

  async function playCueAt(index, keepSequence = state.autoPlayEnabled) {
    vnAudio.unlock();
    if (!state.composerCues.length) return;
    if (index < 0 || index >= state.composerCues.length) {
      stopScenePlayback(false);
      return;
    }

    _stopAutoCountdown();
    vnAudio.stop();
    _syncCockpitHighlight();
    if (state.seAudio) {
      state.seAudio.onended = null;
      state.seAudio.pause();
      try {
        state.seAudio.currentTime = 0;
      } catch (_) {}
    }

    _resolveActiveIntroWait();
    const token = ++state.scenePlayToken;
    state.sceneSequenceRunning = Boolean(keepSequence && state.autoPlayEnabled);
    _syncSceneTransportUi();

    await showCueVisual(index, token, { instantText: state.fastForwardEnabled });
    if (token !== state.scenePlayToken) return;
    const cue = state.composerCues[index];
    if (cue && cue.branchSelectionId) {
      state.activeBranchSelectionId = cue.branchSelectionId;
    }

    ensureSceneBgm(cue.bgmKey || "");

    const isChoiceCue = Boolean(Array.isArray(cue.choices) && cue.choices.length);
    if (isChoiceCue) {
      state.sceneSequenceRunning = false;
      _syncSceneTransportUi();
      _stopFastForward();
      _syncAdvTailVisibility(cue);
      // Do NOT return early — allow SE and dialogue voice (e.g. Evi line 127/161) to play normally while choices are shown
    }

    const advanceNext = () => {
      if (isChoiceCue || token !== state.scenePlayToken || !state.sceneSequenceRunning || !state.autoPlayEnabled) return;
      const nextPlayable = _findNextPlayableCueIndex(index);
      if (nextPlayable >= 0) {
        playCueAt(nextPlayable, true);
      } else {
        // Auto-chain to next episode / paired H-CG story (Main Story, Event Story, Date, Character/Memory Story)
        const nextAutoScene = _findNextAutoScene(state.activeSceneMeta);
        if (nextAutoScene) {
          openMasterScene(nextAutoScene, { fromAutoLink: true });
          return;
        }
        state.sceneSequenceRunning = false;
        _syncSceneTransportUi();
        _stopAutoCountdown();
        _syncAdvTailVisibility(cue);
      }
    };

    if (!isChoiceCue && cue.titleAssetId === "title") {
      state.titleBannerTimer = setTimeout(() => {
        state.titleBannerTimer = null;
        if (token !== state.scenePlayToken) return;
        _hideTitleBanner();
        const nextPlayable = _findNextPlayableCueIndex(index);
        if (nextPlayable >= 0) {
          playCueAt(nextPlayable, state.autoPlayEnabled);
        }
      }, state.fastForwardEnabled ? 300 : 1850);
      return;
    }

    // Play optional concurrent SFX on dedicated seAudio channel
    if (cue.seKey && !state.fastForwardEnabled) {
      state.seAudio.src = `${window.GGXCloud.audioUrl(cue.seKey)}`;
      state.seAudio.play().catch(() => {});
    }

    if (!isChoiceCue && state.fastForwardEnabled) {
      state.fastForwardTimer = setTimeout(() => {
        state.fastForwardTimer = null;
        if (token !== state.scenePlayToken || !state.fastForwardEnabled) return;
        const nextPlayable = _findNextPlayableCueIndex(index);
        if (nextPlayable >= 0) playCueAt(nextPlayable, false);
        else _stopFastForward();
      }, 170);
      return;
    }

    const voiceKeys = _getCueVoiceKeys(cue);
    if (!isChoiceCue && !cue.subtitle && !voiceKeys.length) {
      const nextPlayable = _findNextPlayableCueIndex(index);
      if (nextPlayable >= 0) {
        const hasVfxOrSe = Boolean((cue.screenEffects && cue.screenEffects.length) || cue.seKey);
        const fxDurMs = window.GGXVfxEngine?.getScreenVfxDurationMs(cue.screenEffects || []) || 0;
        const beatMs = hasVfxOrSe ? Math.max(680, Math.min(2200, fxDurMs + 180)) : 320;
        state.sceneAdvanceTimer = setTimeout(() => {
          state.sceneAdvanceTimer = null;
          if (token !== state.scenePlayToken) return;
          playCueAt(nextPlayable, Boolean(keepSequence || state.sceneSequenceRunning));
        }, beatMs);
        return;
      }
    }

    const waitMs = _calcAutoWaitMs(cue);
    if (voiceKeys.length) {
      try {
        vnStage.lipSyncAllowed = cue.lipSync !== false;
        vnStage.lipThreshold = cue.lipSync === false ? 99 : 0.08;
        await vnAudio.playUrls(
          voiceKeys.map((k) => `${window.GGXCloud.audioUrl(k)}`),
          () => {
            if (!isChoiceCue && token === state.scenePlayToken && state.autoPlayEnabled && state.sceneSequenceRunning) {
              _startAutoCountdown(waitMs, token, advanceNext);
            }
          },
          false
        );
      } catch (err) {
        console.warn("Audio cue error:", voiceKeys, err);
        _syncCockpitHighlight();
        if (!isChoiceCue && token === state.scenePlayToken && state.autoPlayEnabled && state.sceneSequenceRunning) {
          _startAutoCountdown(Math.max(1200, waitMs), token, advanceNext);
        }
      }
    } else {
      // Unvoiced line -> keep cockpit audio-sync highlight and mouth lip-sync strictly silent (0)
      vnStage.lipSyncAllowed = false;
      vnStage.lipThreshold = 99;
      _syncCockpitHighlight();
      if (!isChoiceCue && state.autoPlayEnabled && state.sceneSequenceRunning) {
        // Unvoiced / narration line -> natural silent auto-advance delay
        _startAutoCountdown(waitMs, token, advanceNext);
      }
    }
  }

  function _updateComposerTotalMeta() {
    let totalSec = 0;
    state.composerCues.forEach((c) => {
      const d = c.audioDurationSec || state.audioDurationCache[c.audioKey] || 0;
      if (c.audioKey) {
        totalSec += d + (Number(c.pauseMs ?? 360) / 1000);
      } else {
        totalSec += Number(c.pauseMs || (c.subtitle ? 2200 : 1000)) / 1000;
      }
    });
    const meta = $("#comp-total-meta");
    if (!meta) return;
    const total = state.composerCues.length;
    const current = total ? Math.max(1, Math.min(total, (Number(state.scenePlayIndex) || 0) + 1)) : 0;
    const duration = totalSec > 0 ? ` · ~${totalSec.toFixed(1)}s` : "";
    meta.textContent = `${current} / ${total}${duration}`;
    const label = total
      ? (totalSec > 0
          ? _uiText("scene.cueMetaDur", "Cue {cur} of {total}, about {sec} seconds", { cur: current, total, sec: totalSec.toFixed(1) })
          : _uiText("scene.cueMeta", "Cue {cur} of {total}", { cur: current, total }))
      : _uiText("scene.noCues", "No cues in timeline");
    meta.title = label;
    meta.setAttribute("aria-label", label);
  }

  function _getComposerSpineChoices() {
    const prio = { SCS: 0, SCBS: 1, SBSX: 2, SBCV: 3, SBC: 4 };
    return state.index.spines
      .filter((s) => !s.isEnemy && ["SCS", "SCBS", "SBSX", "SBCV", "SBC"].includes(s.prefix))
      .sort((a, b) => (prio[a.prefix] ?? 9) - (prio[b.prefix] ?? 9) || a.label.localeCompare(b.label));
  }

  function _buildCompactSelectOpts(baseKeys, selectedKey, labelLookup, emptyLabel = "Default") {
    const seen = new Set();
    const out = [`<option value="">${escapeHtml(emptyLabel)}</option>`];
    const add = (k) => {
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(`<option value="${escapeHtml(k)}"${k === selectedKey ? " selected" : ""}>${escapeHtml(labelLookup(k))}</option>`);
    };
    baseKeys.forEach(add);
    if (selectedKey) add(selectedKey);
    return out.join("");
  }

  function _hydrateFullSelectOnFocus(sel, sourceSelectId, selectedKey) {
    if (sel.dataset.hydrated === "1") return;
    sel.dataset.hydrated = "1";
    const src = $(sourceSelectId);
    if (!src) return;
    const curVal = selectedKey ?? sel.value;
    const frag = document.createDocumentFragment();
    Array.from(src.options).forEach((o, idx) => {
      const clone = document.createElement("option");
      clone.value = o.value;
      clone.textContent = idx === 0 ? _uiText("scene.default", "Default") : o.textContent;
      frag.appendChild(clone);
    });
    if (curVal && !Array.from(src.options).some((o) => o.value === curVal)) {
      const extra = document.createElement("option");
      extra.value = curVal;
      extra.textContent = curVal;
      frag.insertBefore(extra, frag.children[1] || null);
    }
    sel.innerHTML = "";
    sel.appendChild(frag);
    sel.value = curVal || "";
  }

  function renderComposerTable() {
    const tbody = $("#composer-tbody");
    tbody.innerHTML = "";
    const animOptions = vnStage.animations.length ? vnStage.animations : ["Normal"];
    const spineLabelMap = new Map();
    state.index.spines.forEach((s) => spineLabelMap.set(s.key, `[${s.prefix}] ${s.label} (${s.stem || s.key})`));
    const bgLabelMap = new Map();
    state.index.illustrations.forEach((i) => bgLabelMap.set(i.key, i.title));

    // Only include scene-relevant Spines/BGs per row to avoid creating 60k+ <option> nodes;
    // full game lists hydrate lazily when user focuses a dropdown.
    const relevantSpines = [];
    const headerSpine = $("#comp-spine-select").value;
    if (headerSpine) relevantSpines.push(headerSpine);
    (state.activeSceneDetail?.discoveredSpines || []).forEach((k) => relevantSpines.push(k));
    (state.activeSceneMeta?.suggestedSpines || []).forEach((k) => relevantSpines.push(k));
    state.composerCues.forEach((c) => {
      if (c.spineKey && relevantSpines.length < 24) relevantSpines.push(c.spineKey);
    });

    const relevantBgs = [];
    const headerBg = $("#comp-bg-select").value;
    if (headerBg) relevantBgs.push(headerBg);
    (state.activeSceneDetail?.discoveredBgs || []).forEach((k) => relevantBgs.push(k));
    state.composerCues.forEach((c) => {
      if (c.bgKey && relevantBgs.length < 20) relevantBgs.push(c.bgKey);
    });

    const frag = document.createDocumentFragment();
    state.composerCues.forEach((cue, idx) => {
      const tr = document.createElement("tr");
      if (idx === state.scenePlayIndex) tr.classList.add("active-cue");

      const curAnim = cue.anim && animOptions.includes(cue.anim) ? cue.anim : animOptions[0];
      const optsHtml = animOptions
        .map((a) => `<option value="${escapeHtml(a)}"${curAnim === a ? " selected" : ""}>${escapeHtml(a)}</option>`)
        .join("");

      const voiceDur = cue.audioKey ? (cue.audioDurationSec || state.audioDurationCache[cue.audioKey] || 0) : 0;
      const voiceLabel = cue.audioKey ? cue.audioKey.split("/").slice(-2).join("/") : _uiText("scene.silentPause", "Silent / Pause");
      const seLabel = cue.seKey ? cue.seKey.split("/").pop() : "+ SFX";

      const spOptsHtml =
        _buildCompactSelectOpts(relevantSpines, cue.spineKey, (k) => spineLabelMap.get(k) || k, _uiText("scene.defaultNone", "Default / None")) +
        `<option value="__PICK__">${escapeHtml(_uiText("scene.browseAllSpines", "Browse All Spines..."))}</option>`;
      const bgOptsHtml = _buildCompactSelectOpts(relevantBgs, cue.bgKey, (k) => bgLabelMap.get(k) || k, _uiText("scene.default", "Default"));

      const eyeModeLabels = {
        auto: _uiText("spine.eyeAuto", "Auto"),
        opened: _uiText("spine.eyeOpen", "Open"),
        halfed: _uiText("spine.eyeHalf", "Half"),
        closed: _uiText("spine.eyeClosed", "Closed"),
      };
      const eyeOpts = ["auto", "opened", "halfed", "closed"]
        .map((m) => `<option value="${m}"${(cue.eyeMode || "auto") === m ? " selected" : ""}>${escapeHtml(_uiText("scene.eyesMode", "Eyes: {mode}", { mode: eyeModeLabels[m] || m }))}</option>`)
        .join("");

      tr.innerHTML = `
        <td>${idx + 1}</td>
        <td>
          <button class="composer-cue-btn ${cue.audioKey ? "" : "empty"} c-pick-voice" title="${escapeHtml(_uiText("scene.selectVoice", "Select Voice"))}">
            <span class="clip-lbl">${cue.audioKey ? "♪ " : ""}${escapeHtml(voiceLabel)}</span>
            ${voiceDur > 0 ? `<span class="cue-dur">${voiceDur.toFixed(1)}s</span>` : ""}
          </button>
        </td>
        <td>
          <button class="composer-cue-btn ${cue.seKey ? "" : "empty"} c-pick-se" title="${escapeHtml(_uiText("scene.selectSfx", "Select Sound Effect"))}">
            <span class="clip-lbl">${escapeHtml(seLabel)}</span>
          </button>
        </td>
        <td>
          <div class="cue-dual-stack">
            <select class="c-spine">${spOptsHtml}</select>
            <select class="c-bg">${bgOptsHtml}</select>
          </div>
        </td>
        <td>
          <div class="cue-dual-stack">
            <select class="c-anim">${optsHtml}</select>
            <select class="c-eye">${eyeOpts}</select>
          </div>
        </td>
        <td><input type="number" class="c-speed" min="0.2" max="2.5" step="0.1" value="${Math.max(0.2, Math.min(2.5, Number(cue.speed) || 1.0))}"></td>
        <td><input type="number" class="c-pause" min="0" max="15000" step="100" value="${Math.max(0, Math.min(15000, Math.round(Number(cue.pauseMs ?? 360) || 0)))}"></td>
        <td style="text-align:center"><input type="checkbox" class="c-lip" ${cue.lipSync !== false ? "checked" : ""}></td>
        <td><input type="text" class="c-spk" value="${escapeHtml(cue.speaker || "")}"></td>
        <td><input type="text" class="c-sub" value="${escapeHtml(cue.subtitle || "")}"></td>
        <td>
          <div class="cue-actions">
            <button class="btn micro accent c-test" title="${escapeHtml(_uiText("spine.play", "Play"))}">▶</button>
            <button class="btn micro c-up" title="${escapeHtml(_uiText("scene.moveUp", "Move up"))}">↑</button>
            <button class="btn micro c-down" title="${escapeHtml(_uiText("scene.moveDown", "Move down"))}">↓</button>
            <button class="btn micro c-dup" title="${escapeHtml(_uiText("scene.duplicate", "Duplicate"))}">⧉</button>
            <button class="btn micro c-del" title="${escapeHtml(_uiText("scene.remove", "Remove"))}">✕</button>
          </div>
        </td>
      `;

      const spSel = tr.querySelector(".c-spine");
      const bgSel = tr.querySelector(".c-bg");
      spSel.value = cue.spineKey || "";
      bgSel.value = cue.bgKey || "";
      bgSel.addEventListener("pointerdown", () => _hydrateFullSelectOnFocus(bgSel, "#comp-bg-select", cue.bgKey));
      bgSel.addEventListener("focus", () => _hydrateFullSelectOnFocus(bgSel, "#comp-bg-select", cue.bgKey));

      tr.querySelector(".c-pick-voice").addEventListener("click", () => openAudioPicker(idx, "audioKey"));
      tr.querySelector(".c-pick-se").addEventListener("click", () => openAudioPicker(idx, "seKey"));
      spSel.addEventListener("change", async (e) => {
        const val = e.target.value;
        if (val === "__PICK__") {
          spSel.value = cue.spineKey || "";
          openSpinePicker(idx);
          return;
        }
        cue.spineKey = val;
        cue.isFullSpine = /^(SBSX|SBES|SBC|SAS)\//i.test(val);
        await showCueVisual(idx);
        if (vnStage.animations.length && (!cue.anim || !vnStage._resolveAnimationName(cue.anim))) {
          cue.anim = vnStage.animations[0];
          vnStage.setAnimation(cue.anim, true);
        }
        renderComposerTable();
      });
      bgSel.addEventListener("change", (e) => {
        cue.bgKey = e.target.value;
        showCueVisual(idx);
      });
      tr.querySelector(".c-anim").addEventListener("change", (e) => {
        cue.anim = e.target.value;
        vnStage.setAnimation(cue.anim, true);
      });
      tr.querySelector(".c-eye").addEventListener("change", (e) => {
        cue.eyeMode = e.target.value;
        vnStage.eyeMode = cue.eyeMode;
      });
      tr.querySelector(".c-speed").addEventListener("change", (e) => (cue.speed = parseFloat(e.target.value) || 1));
      tr.querySelector(".c-pause").addEventListener("change", (e) => {
        cue.pauseMs = Math.max(0, parseInt(e.target.value, 10) || 0);
        _updateComposerTotalMeta();
      });
      tr.querySelector(".c-lip").addEventListener("change", (e) => (cue.lipSync = e.target.checked));
      tr.querySelector(".c-spk").addEventListener("input", (e) => (cue.speaker = e.target.value));
      tr.querySelector(".c-sub").addEventListener("input", (e) => (cue.subtitle = e.target.value));

      tr.querySelector(".c-test").addEventListener("click", () => {
        state.autoPlayEnabled = false;
        _syncAutoUi();
        playCueAt(idx, false);
      });
      tr.querySelector(".c-up").addEventListener("click", () => moveCue(idx, -1));
      tr.querySelector(".c-down").addEventListener("click", () => moveCue(idx, 1));
      tr.querySelector(".c-dup").addEventListener("click", () => duplicateCue(idx));
      tr.querySelector(".c-del").addEventListener("click", () => deleteCue(idx));

      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
    _updateComposerTotalMeta();
  }

  function insertCueAfter(index, isPause = false) {
    const newCue = {
      audioKey: "",
      seKey: "",
      spineKey: "",
      bgKey: "",
      bgmKey: "",
      anim: vnStage.animations[0] || "Normal",
      eyeMode: "auto",
      speed: 1.0,
      pauseMs: isPause ? 1200 : 360,
      lipSync: true,
      speaker: isPause ? "" : (state.activeSceneMeta ? state.activeSceneMeta.title : ""),
      subtitle: isPause ? "" : "New dialogue cue",
    };
    const at = Math.max(0, Math.min(state.composerCues.length, index + 1));
    state.composerCues.splice(at, 0, newCue);
    state.scenePlayIndex = at;
    renderComposerTable();
  }

  function moveCue(idx, delta) {
    const to = idx + delta;
    if (to < 0 || to >= state.composerCues.length) return;
    const [item] = state.composerCues.splice(idx, 1);
    state.composerCues.splice(to, 0, item);
    state.scenePlayIndex = to;
    renderComposerTable();
  }

  function duplicateCue(idx) {
    const src = state.composerCues[idx];
    if (!src) return;
    state.composerCues.splice(idx + 1, 0, { ...src });
    state.scenePlayIndex = idx + 1;
    renderComposerTable();
  }

  function deleteCue(idx) {
    if (idx < 0 || idx >= state.composerCues.length) return;
    state.composerCues.splice(idx, 1);
    state.scenePlayIndex = Math.max(0, Math.min(state.composerCues.length - 1, state.scenePlayIndex));
    renderComposerTable();
  }

  // ==================== MULTI-BANK AUDIO PICKER MODAL ====================
  function _getPickerGroups() {
    if (!state.index) return [];
    const bank = state.picker.bank;
    const q = state.picker.search.trim().toLowerCase();
    const groups = [];

    const cue = state.composerCues[state.picker.cueIndex] || {};
    const targetSpineKey = cue.spineKey || $("#comp-spine-select").value;
    const targetSpMeta = state.index.spines.find((s) => s.key === targetSpineKey);
    const activeBid = (targetSpMeta && targetSpMeta.baseId) || (state.activeSceneMeta && state.activeSceneMeta.baseId) || "";

    if (bank === "SUGGESTED") {
      if (state.activeSceneMeta && state.activeSceneMeta.audioTracks && state.activeSceneMeta.audioTracks.length) {
        groups.push({
          bucket: "ASA",
          groupId: state.activeSceneMeta.id,
          label: `Current Scene Audio (${state.activeSceneMeta.id})`,
          tracks: state.activeSceneMeta.audioTracks,
        });
      }
      if (targetSpMeta && targetSpMeta.sfxKeys && targetSpMeta.sfxKeys.length) {
        groups.push({
          bucket: "SE",
          groupId: targetSpMeta.charAssetId || "Unit SE",
          label: `Unit SFX (${targetSpMeta.label})`,
          tracks: targetSpMeta.sfxKeys,
        });
      }
      if (activeBid) {
        state.index.voiceGroups.forEach((vg) => {
          if (vg.baseId === activeBid) groups.push(vg);
        });
      }
    }

    if (bank === "ASA" || bank === "ALL") {
      state.index.scenes.forEach((sc) => {
        if (sc.audioTracks && sc.audioTracks.length) {
          groups.push({
            bucket: "ASA",
            groupId: sc.id,
            label: `${sc.title} (${sc.id})`,
            tracks: sc.audioTracks,
          });
        }
      });
    }

    if (["ASCS", "ASS", "ASCB", "ASCM", "ASTM", "ASASE", "SE", "LocalSFX", "ALL"].includes(bank)) {
      state.index.voiceGroups.forEach((vg) => {
        if (bank === "ALL" || vg.bucket === bank) groups.push(vg);
      });
    }

    return groups.filter((g) => {
      if (!q) return true;
      return (
        g.label.toLowerCase().includes(q) ||
        g.groupId.toLowerCase().includes(q) ||
        g.bucket.toLowerCase().includes(q) ||
        g.tracks.some((t) => t.toLowerCase().includes(q))
      );
    });
  }

  function openAudioPicker(cueIndex, field = "audioKey") {
    state.picker.cueIndex = cueIndex;
    state.picker.field = field;
    state.picker.bank = field === "seKey" ? "ASASE" : "SUGGESTED";
    state.picker.search = "";
    $("#picker-search").value = "";
    $("#picker-title").textContent = field === "seKey" ? `Cue #${cueIndex + 1} — Assign Sound Effect (SE)` : `Cue #${cueIndex + 1} — Assign Voice Audio`;
    $$("#picker-bank-chips .chip").forEach((c) => c.classList.toggle("active", c.dataset.bank === state.picker.bank));
    $("#picker-duration-info").textContent = "—";
    $("#picker-preview-label").textContent = _uiText("modal.selectTrackPreview", "Select a track to preview");
    $("#audio-picker-modal").classList.remove("hidden");
    renderPickerColumns();
  }

  function renderPickerColumns() {
    const groups = _getPickerGroups();
    const gWrap = $("#picker-group-list");
    gWrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    groups.slice(0, 200).forEach((g, idx) => {
      if (idx === 0 && !groups.some((x) => `${x.bucket}:${x.groupId}` === state.picker.activeGroupId)) {
        state.picker.activeGroupId = `${g.bucket}:${g.groupId}`;
      }
      const key = `${g.bucket}:${g.groupId}`;
      const div = document.createElement("div");
      div.className = `list-row${state.picker.activeGroupId === key ? " active" : ""}`;
      div.innerHTML = `<div class="lr-top"><span class="lr-title">${escapeHtml(g.label)}</span><span class="badge">${g.tracks.length}</span></div><div class="lr-sub">${escapeHtml(g.bucket)} · ${escapeHtml(g.groupId)}</div>`;
      div.addEventListener("click", () => {
        state.picker.activeGroupId = key;
        renderPickerColumns();
      });
      frag.appendChild(div);
    });
    gWrap.appendChild(frag);

    const activeGrp = groups.find((g) => `${g.bucket}:${g.groupId}` === state.picker.activeGroupId) || groups[0];
    const tWrap = $("#picker-track-list");
    tWrap.innerHTML = "";
    if (!activeGrp) {
      tWrap.innerHTML = `<div class="hint-text" style="padding:14px">No audio tracks matched. Try another bank tab above.</div>`;
      return;
    }
    const q = state.picker.search.trim().toLowerCase();
    const cue = state.composerCues[state.picker.cueIndex] || {};
    const curAssigned = cue[state.picker.field] || "";
    const tFrag = document.createDocumentFragment();

    activeGrp.tracks
      .filter((tk) => !q || tk.toLowerCase().includes(q) || activeGrp.label.toLowerCase().includes(q))
      .slice(0, 250)
      .forEach((tk) => {
        const row = document.createElement("div");
        row.className = `picker-track-row${tk === curAssigned ? " selected" : ""}`;
        const fname = tk.split("/").pop();
        const cachedDur = state.audioDurationCache[tk];
        row.innerHTML = `
          <div style="min-width:0; flex:1">
            <div class="lr-title">${escapeHtml(fname)}</div>
            <div class="lr-sub">${escapeHtml(tk)}${cachedDur ? ` · ${cachedDur.toFixed(2)}s` : ""}</div>
          </div>
          <div class="row">
            <button class="btn tiny p-audition">▶ Preview</button>
            <button class="btn tiny accent p-assign">Assign</button>
          </div>
        `;
        row.querySelector(".p-audition").addEventListener("click", async (e) => {
          e.stopPropagation();
          $("#picker-preview-label").textContent = tk;
          const pa = $("#picker-preview-audio");
          pa.src = `${window.GGXCloud.audioUrl(tk)}`;
          pa.play().catch(() => {});
          const dur = await probeAudioDuration(tk);
          $("#picker-duration-info").textContent = dur > 0 ? `${dur.toFixed(2)}s WAV` : "Ready";
        });
        row.querySelector(".p-assign").addEventListener("click", async (e) => {
          e.stopPropagation();
          const cObj = state.composerCues[state.picker.cueIndex];
          if (cObj) {
            cObj[state.picker.field] = tk;
            if (state.picker.field === "audioKey") {
              const dur = await probeAudioDuration(tk);
              if (dur > 0) cObj.audioDurationSec = dur;
              if (!cObj.speaker && activeGrp.label) cObj.speaker = activeGrp.label.split("(")[0].trim();
            }
          }
          closeAudioPicker();
          renderComposerTable();
        });
        tFrag.appendChild(row);
      });
    tWrap.appendChild(tFrag);
  }

  function closeAudioPicker() {
    const pa = $("#picker-preview-audio");
    pa.pause();
    $("#audio-picker-modal").classList.add("hidden");
  }

  $("#picker-bank-chips").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    state.picker.bank = chip.dataset.bank;
    state.picker.activeGroupId = null;
    $$("#picker-bank-chips .chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderPickerColumns();
  });
  $("#picker-search").addEventListener("input", _debounce((e) => {
    state.picker.search = e.target.value;
    renderPickerColumns();
  }, 140));
  $("#btn-picker-clear").addEventListener("click", () => {
    const cObj = state.composerCues[state.picker.cueIndex];
    if (cObj) {
      cObj[state.picker.field] = "";
      if (state.picker.field === "audioKey") {
        delete cObj.audioDurationSec;
        delete cObj.audioKeys;
      }
    }
    closeAudioPicker();
    renderComposerTable();
  });
  $("#btn-picker-close").addEventListener("click", closeAudioPicker);
  $("#picker-close-bg").addEventListener("click", closeAudioPicker);

  function stepScene(delta) {
    if (!state.composerCues.length) return;
    if (delta < 0) {
      const targetIdx = _findPrevPlayableCueIndex(state.scenePlayIndex);
      const isTitleOnlyPrev = targetIdx === 0 && state.composerCues[0]?.titleAssetId === "title";
      if (targetIdx < 0 || isTitleOnlyPrev) {
        const prevAuto = _findPrevAutoScene(state.activeSceneMeta);
        if (prevAuto) {
          openMasterScene(prevAuto, { startAtEnd: true });
          return;
        }
      }
      if (targetIdx >= 0) {
        playCueAt(targetIdx, state.autoPlayEnabled);
      }
      return;
    }
    const targetIdx = _findNextPlayableCueIndex(state.scenePlayIndex);
    if (targetIdx >= 0) {
      playCueAt(targetIdx, state.autoPlayEnabled);
    } else {
      const nextAuto = _findNextAutoScene(state.activeSceneMeta);
      if (nextAuto) {
        openMasterScene(nextAuto, { fromAutoLink: true });
      }
    }
  }

  function advanceStageManualTap() {
    if (!state.composerCues.length) return;
    const stageEl = $("#vn-stage");
    if (stageEl && stageEl.classList.contains("adv-ui-hidden")) {
      stageEl.classList.remove("adv-ui-hidden");
      return;
    }
    if (_resolveActiveIntroWait()) {
      return;
    }
    const titleBanner = $("#vn-title-banner");
    if (titleBanner && !titleBanner.classList.contains("hidden")) {
      _hideTitleBanner(true);
      const forcedIdx = Number.isInteger(state._titleBannerTargetIdx) ? state._titleBannerTargetIdx : null;
      state._titleBannerTargetIdx = null;
      const nextIdx = forcedIdx !== null ? forcedIdx : _findNextPlayableCueIndex(state.scenePlayIndex);
      if (nextIdx >= 0) playCueAt(nextIdx, state.autoPlayEnabled);
      return;
    }
    if (!$("#vn-choice-overlay")?.classList.contains("hidden")) {
      return;
    }
    if (!state.typewriterDone) {
      _finishTypewriter();
      return;
    }
    const nextIdx = _findNextPlayableCueIndex(state.scenePlayIndex);
    if (nextIdx >= 0) {
      playCueAt(nextIdx, state.autoPlayEnabled);
    } else {
      const nextAuto = _findNextAutoScene(state.activeSceneMeta);
      if (nextAuto) {
        openMasterScene(nextAuto, { fromAutoLink: true });
      }
    }
  }

  function _resolveBacklogAvatar(cue) {
    const spk = (cue.speaker || "").trim();
    if (!spk) return { url: "", isPlayer: false, isNarration: true };
    if (cue.logIconType === 2 || /^(lumi|commander|player|protagonist|\?\?\?)$/i.test(spk)) {
      return { url: window.GGXCloud.engineUrl("/engine/UI/log_icon_player.png"), isPlayer: true, isNarration: false };
    }
    const chars = Array.isArray(cue.characters) ? cue.characters : [];
    const spkChar = chars.find((c) => c.isSpeaker) || chars[0];
    const hubs = state.index?.characterHubs || [];
    const rawCardAid = (
      cue.logCharacterAssetId ||
      spkChar?.assetId ||
      cue.hiddenCharacter?.assetId ||
      ""
    ).trim();
    const cardStem = rawCardAid ? rawCardAid.replace(/[sc]+$/i, "") : "";
    const spStemDig = spkChar?.spineKey?.match(/(\d{6})/)?.[1] || "";
    const epAid = (state.activeSceneDetail?.episodeAssetId || "").trim();

    let hub = null;
    if (spkChar?.spineKey) {
      const spObj = state.index?.spines?.find((s) => s.key === spkChar.spineKey);
      if (spObj?.baseId) hub = hubs.find((h) => h.baseId === spObj.baseId);
    }
    if (!hub && cardStem) {
      hub = hubs.find((h) =>
        (h.variants || []).some((v) => String(v.assetId) === cardStem || String(v.assetId) === rawCardAid)
      );
    }
    if (!hub) {
      const lowSpk = spk.toLowerCase();
      hub = hubs.find((h) => {
        const hn = (h.name || "").toLowerCase();
        return hn === lowSpk || hn.startsWith(lowSpk + " ") || hn.split(" ")[0] === lowSpk;
      });
    }
    if (hub) {
      const lookupVariantIcon = (aidCand) => {
        if (!aidCand) return "";
        const cleanAid = aidCand.replace(/[sc]+$/i, "");
        const vMatch = (hub.variants || []).find(
          (v) => String(v.assetId) === cleanAid || String(v.assetId) === aidCand
        );
        if (vMatch) {
          return vMatch.cardArtKey || vMatch.portraitKey || vMatch.iconKey || "";
        }
        const illMatch = (hub.illustrations || []).find(
          (i) => (i.prefix === "ICV" || i.prefix === "ICS") && (i.stem === cleanAid || i.stem === aidCand || i.key.endsWith(`/${cleanAid}`))
        );
        return illMatch?.key || "";
      };
      const icKey =
        lookupVariantIcon(cardStem || rawCardAid) ||
        lookupVariantIcon(spStemDig) ||
        lookupVariantIcon(epAid) ||
        hub.avatarKey ||
        hub.illustrations?.find((i) => i.prefix === "ICV")?.key ||
        hub.coverImage ||
        "";
      if (icKey) return { url: `${window.GGXCloud.imgUrl(icKey)}`, isPlayer: false, isNarration: false };
    }
    return { url: window.GGXCloud.engineUrl("/engine/UI/log_icon_mob.png"), isPlayer: false, isNarration: false };
  }

  function renderAdvLogOverlay() {
    const listWrap = $("#adv-log-list");
    if (!listWrap) return;
    listWrap.innerHTML = "";
    const curIdx = Math.max(0, state.scenePlayIndex || 0);
    const chosenSet = new Set(Object.values(state.choiceHistory || {}));
    const frag = document.createDocumentFragment();
    state.composerCues.forEach((c, i) => {
      if (i > curIdx) return;
      if (c.branchSelectionId && c.branchSelectionId > 0) {
        if (!chosenSet.has(c.branchSelectionId) && c.branchSelectionId !== state.activeBranchSelectionId) return;
      }
      const cVoices = _getCueVoiceKeys(c);
      if (!c.subtitle && !cVoices.length) return;
      const av = _resolveBacklogAvatar(c);
      const row = document.createElement("div");
      row.className = `adv-log-row${av.isNarration ? " narration" : ""}${i === curIdx ? " current" : ""}`;
      const avatarHtml = av.isNarration
        ? ""
        : `<div class="adv-log-avatar${av.isPlayer ? " is-player" : ""}"><img src="${escapeHtml(av.url)}" loading="lazy" decoding="async" alt="" /></div>`;
      const spkHtml = av.isNarration
        ? ""
        : `<div class="adv-log-meta"><span class="adv-log-spk">${escapeHtml(c.speaker || "")}</span>${c.team ? `<span class="adv-log-team"${c.teamColor ? ` style="color: ${escapeHtml(c.teamColor)}"` : ""}>${escapeHtml(c.team)}</span>` : ""}</div>`;
      const textVal = c.subtitle || `[Audio: ${cVoices[0] || c.audioKey}]`;
      row.innerHTML = `
        ${avatarHtml}
        <div class="adv-log-main">
          ${spkHtml}
          <div class="adv-log-bubble">
            <div class="adv-log-bubble-text">${escapeHtml(textVal)}</div>
            <div class="adv-log-actions">
              <button class="adv-log-btn voice" title="${escapeHtml(_uiText("scene.replayVoice", "Replay Voice"))}"${cVoices.length ? "" : " disabled"}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 9.5v5h4l5 4.5V5L8 9.5H4z" fill="currentColor"/>
                  <path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
                </svg>
              </button>
              <button class="adv-log-btn jump" title="${escapeHtml(_uiText("scene.jumpLine", "Jump to this line"))}">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6v12" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
                  <path d="M18 6.5L9.5 12L18 17.5V6.5Z" fill="currentColor"/>
                </svg>
              </button>
            </div>
          </div>
        </div>
      `;
      const vb = row.querySelector(".adv-log-btn.voice");
      if (vb && cVoices.length) {
        vb.addEventListener("click", (e) => {
          e.stopPropagation();
          playHubInlineAudio(cVoices);
        });
      }
      row.querySelector(".adv-log-btn.jump").addEventListener("click", (e) => {
        e.stopPropagation();
        $("#adv-log-overlay").classList.add("hidden");
        playCueAt(i, false);
      });
      frag.appendChild(row);
    });
    listWrap.appendChild(frag);
    const curRow = listWrap.querySelector(".adv-log-row.current") || listWrap.lastElementChild;
    if (curRow) curRow.scrollIntoView({ block: "end" });
  }

  $("#rng-comp-bgm-vol").addEventListener("input", (e) => {
    if (state.bgmAudio) state.bgmAudio.volume = parseFloat(e.target.value) || 0;
  });

  $("#btn-scene-play-all").addEventListener("click", () => {
    if (!state.composerCues.length) return;
    // Keep same BGM playing continuously (never restart BGM from 0:00 when transitioning Stop -> Play)
    stopScenePlayback(false);
    state.autoPlayEnabled = true;
    _syncAutoUi();
    const startAt = state.scenePlayIndex < state.composerCues.length ? state.scenePlayIndex : 0;
    const cueBgm = state.composerCues[startAt]?.bgmKey || $("#comp-bgm-select").value || "";
    if (cueBgm) ensureSceneBgm(cueBgm);
    playCueAt(startAt, true);
  });

  $("#btn-scene-stop").addEventListener("click", () => {
    state.autoPlayEnabled = false;
    _syncAutoUi();
    // Pause BGM without resetting its track position so resuming via Play continues smoothly
    stopScenePlayback("pause");
  });
  $("#btn-vn-auto").addEventListener("click", () => {
    _stopFastForward();
    state.autoPlayEnabled = !state.autoPlayEnabled;
    _syncAutoUi();
    const cue = state.composerCues[state.scenePlayIndex];
    _syncAdvTailVisibility(cue);
    if (state.autoPlayEnabled && state.composerCues.length) {
      state.sceneSequenceRunning = true;
      _syncSceneTransportUi();
      const bgmKey = $("#comp-bgm-select").value;
      if (bgmKey) ensureSceneBgm(bgmKey);
      if (!vnAudio.isPlaying && !(cue?.choices?.length)) {
        const token = state.scenePlayToken;
        _startAutoCountdown(_calcAutoWaitMs(cue), token, () => {
          const nextIdx = _findNextPlayableCueIndex(state.scenePlayIndex);
          if (nextIdx >= 0) {
            playCueAt(nextIdx, true);
          } else {
            const nextAutoScene = _findNextAutoScene(state.activeSceneMeta);
            if (nextAutoScene) {
              openMasterScene(nextAutoScene, { fromAutoLink: true });
              return;
            }
            state.sceneSequenceRunning = false;
            _syncSceneTransportUi();
          }
        });
      }
    } else {
      state.sceneSequenceRunning = false;
      _syncSceneTransportUi();
      _stopAutoCountdown();
    }
  });
  $("#btn-vn-ff")?.addEventListener("click", () => {
    const willEnable = !state.fastForwardEnabled;
    if (!willEnable) {
      _stopFastForward();
      _syncAdvTailVisibility();
      return;
    }
    if (!state.composerCues.length) return;
    state.autoPlayEnabled = false;
    state.sceneSequenceRunning = false;
    _stopAutoCountdown();
    _syncAutoUi();
    state.fastForwardEnabled = true;
    $("#btn-vn-ff")?.classList.add("active");
    const nextIdx = _findNextPlayableCueIndex(state.scenePlayIndex);
    if (nextIdx >= 0) playCueAt(nextIdx, false);
    else _stopFastForward();
  });
  $("#btn-vn-log").addEventListener("click", () => {
    const ov = $("#adv-log-overlay");
    const willOpen = ov.classList.contains("hidden");
    ov.classList.toggle("hidden", !willOpen);
    if (willOpen) renderAdvLogOverlay();
  });
  $("#btn-adv-log-close").addEventListener("click", () => {
    $("#adv-log-overlay").classList.add("hidden");
  });
  $("#vn-stage").addEventListener("pointerdown", () => {
    if (state.pendingSceneBgmKey) {
      ensureSceneBgm(state.pendingSceneBgmKey);
    }
  });
  $("#vn-stage").addEventListener("click", (e) => {
    if (state.pendingSceneBgmKey) {
      ensureSceneBgm(state.pendingSceneBgmKey);
    }
    if (e.target.closest("button, input, select, a, .vn-overlay-top, .adv-log-overlay, .vn-choice-overlay")) return;
    advanceStageManualTap();
  });
  document.addEventListener("keydown", (e) => {
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName || "")) return;
    if ($("#pane-lobby")?.classList.contains("active")) {
      if (e.code === "KeyH" || (e.code === "Escape" && $("#lobby-stage")?.classList.contains("ui-hidden"))) {
        const stg = $("#lobby-stage");
        const hid = e.code === "Escape" ? (stg?.classList.remove("ui-hidden"), false) : stg?.classList.toggle("ui-hidden");
        $("#btn-lobby-hide-ui")?.classList.toggle("active", Boolean(hid));
      }
      return;
    }
    if (!$("#pane-scene").classList.contains("active")) return;
    if (e.code === "Space" || e.code === "Enter" || e.code === "ArrowRight") {
      e.preventDefault();
      advanceStageManualTap();
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      stepScene(-1);
    } else if (e.code === "KeyH") {
      $("#vn-stage").classList.toggle("adv-ui-hidden");
    } else if (e.code === "KeyL") {
      const ov = $("#adv-log-overlay");
      const willOpen = ov.classList.contains("hidden");
      ov.classList.toggle("hidden", !willOpen);
      if (willOpen) renderAdvLogOverlay();
    }
  });

  $("#btn-vn-shot")?.addEventListener("click", () => {
    const clean = (state.activeSceneMeta?.id || state.activeSceneMeta?.title || "scene").replace(/[^A-Za-z0-9_-]+/g, "_");
    captureStageNative1080({
      stage: vnStage,
      stageEl: $("#vn-stage"),
      bgImgEl: $("#vn-bg-img"),
      bgMode: "dark",
      filename: `${clean}.png`,
      includeCockpits: true,
      includeAdv: true,
    });
  });
  $("#btn-vn-full").addEventListener("click", () => toggleFullscreen($("#vn-stage")));
  $("#btn-vn-fs-inner").addEventListener("click", () => toggleFullscreen($("#vn-stage")));
  $("#btn-vn-prev").addEventListener("click", () => stepScene(-1));
  $("#btn-vn-prev-top").addEventListener("click", () => stepScene(-1));
  $("#btn-vn-next").addEventListener("click", () => stepScene(1));
  $("#btn-vn-next-top").addEventListener("click", () => stepScene(1));
  $("#btn-vn-replay").addEventListener("click", () => playCueAt(state.scenePlayIndex, state.autoPlayEnabled));

  function openSpinePicker(cueIndex) {
    state.spinePicker.cueIndex = cueIndex;
    state.spinePicker.search = "";
    $("#spine-picker-search").value = "";
    $("#spine-picker-modal").classList.remove("hidden");
    renderSpinePickerList();
  }

  function closeSpinePicker() {
    $("#spine-picker-modal").classList.add("hidden");
  }

  function renderSpinePickerList() {
    const wrap = $("#spine-picker-list");
    if (!wrap || !state.index) return;
    const pref = state.spinePicker.prefix || "ALL";
    const q = state.spinePicker.search.trim().toLowerCase();
    const items = state.index.spines.filter((sp) => {
      if (pref !== "ALL" && sp.prefix !== pref) return false;
      if (!q) return true;
      return (
        sp.key.toLowerCase().includes(q) ||
        sp.label.toLowerCase().includes(q) ||
        (sp.subtitle && sp.subtitle.toLowerCase().includes(q))
      );
    });
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    const cue = state.composerCues[state.spinePicker.cueIndex];
    const curKey = cue?.spineKey || "";
    items.slice(0, 200).forEach((sp) => {
      const row = document.createElement("div");
      row.className = `picker-track-row${sp.key === curKey ? " selected" : ""}`;
      row.innerHTML = `
        <div style="min-width:0; flex:1">
          <div class="lr-title">${escapeHtml(sp.label)}</div>
          <div class="lr-sub">${escapeHtml(SPINE_ROLE_LABELS[sp.prefix] || sp.category || "")}</div>
        </div>
        <button class="btn tiny accent">Select</button>
      `;
      row.addEventListener("click", async () => {
        const idx = state.spinePicker.cueIndex;
        const cObj = state.composerCues[idx];
        if (cObj) {
          cObj.spineKey = sp.key;
          cObj.isFullSpine = /^(SBSX|SBES|SBC|SAS)\//i.test(sp.key);
        }
        closeSpinePicker();
        if (cObj) {
          await showCueVisual(idx);
          if (vnStage.animations.length && (!cObj.anim || !vnStage._resolveAnimationName(cObj.anim))) {
            cObj.anim = vnStage.animations[0];
            vnStage.setAnimation(cObj.anim, true);
          }
          renderComposerTable();
        }
      });
      frag.appendChild(row);
    });
    if (!items.length) {
      wrap.innerHTML = `<div class="hint-text" style="padding:14px">No matching Spine models.</div>`;
    }
    wrap.appendChild(frag);
  }

  $("#spine-picker-chips").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    state.spinePicker.prefix = chip.dataset.prefix;
    $$("#spine-picker-chips .chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderSpinePickerList();
  });
  $("#spine-picker-search").addEventListener("input", _debounce((e) => {
    state.spinePicker.search = e.target.value;
    renderSpinePickerList();
  }, 140));
  $("#btn-spine-picker-clear").addEventListener("click", async () => {
    const idx = state.spinePicker.cueIndex;
    const cObj = state.composerCues[idx];
    if (cObj) {
      cObj.spineKey = "";
      cObj.isFullSpine = false;
    }
    closeSpinePicker();
    await showCueVisual(idx);
    renderComposerTable();
  });
  $("#btn-spine-picker-close").addEventListener("click", closeSpinePicker);
  $("#spine-picker-close-bg").addEventListener("click", closeSpinePicker);

  $("#btn-vn-hud-toggle").addEventListener("click", (e) => {
    e.stopPropagation();
    const wrap = $("#adv-hud-actions");
    const btn = $("#btn-vn-hud-toggle");
    if (!wrap || !btn) return;
    const collapsed = wrap.classList.toggle("collapsed");
    btn.title = collapsed ? _uiText("scene.expandMenu", "Expand menu") : _uiText("scene.collapseMenu", "Hide menu");
    btn.setAttribute("aria-expanded", String(!collapsed));
  });

  $("#btn-vn-hide-ui").addEventListener("click", () => {
    $("#vn-stage").classList.toggle("adv-ui-hidden");
  });

  $("#comp-spine-select").addEventListener("change", async (e) => {
    const sel = e.target;
    const prevKey = sel.dataset.prevVal || "";
    const newKey = sel.value;
    sel.dataset.prevVal = newKey;
    state.composerHeaderSpineOverride = Boolean(newKey);
    const isFullSp = /^(SBSX|SBES|SBC|SAS)\//i.test(newKey);

    const activeCue = state.composerCues[state.scenePlayIndex];
    state.composerCues.forEach((c) => {
      if (c === activeCue || (prevKey && c.spineKey === prevKey) || !state.activeSceneDetail?.hasFullScript) {
        c.spineKey = newKey;
        c.isFullSpine = isFullSp;
      }
    });

    await loadVnSpineAndBg(newKey, isFullSp ? "" : $("#comp-bg-select").value);
    if (activeCue && vnStage.animations.length && (!activeCue.anim || !vnStage._resolveAnimationName(activeCue.anim))) {
      activeCue.anim = vnStage.animations[0];
      vnStage.setAnimation(activeCue.anim, true);
    }
    renderComposerTable();
  });
  $("#comp-bg-select").addEventListener("change", (e) => {
    loadVnSpineAndBg(null, e.target.value);
  });
  $("#btn-comp-add").addEventListener("click", () => insertCueAfter(state.scenePlayIndex, false));
  $("#btn-comp-add-pause").addEventListener("click", () => insertCueAfter(state.scenePlayIndex, true));
  $("#btn-comp-autopop").addEventListener("click", () => {
    if (!state.activeSceneMeta) return;
    state.composerCues = buildSceneCuesFromOriginal(state.activeSceneMeta, state.activeSceneDetail);
    renderComposerTable();
  });
  $("#btn-comp-export").addEventListener("click", () => {
    const sid = (state.activeSceneMeta && state.activeSceneMeta.id) || "timeline";
    const payload = {
      sceneId: sid,
      title: (state.activeSceneMeta && state.activeSceneMeta.title) || sid,
      spineKey: $("#comp-spine-select").value,
      bgKey: $("#comp-bg-select").value,
      bgmKey: $("#comp-bgm-select").value,
      cues: state.composerCues,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${sid}_timeline.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
  $("#btn-comp-import").addEventListener("click", () => $("#file-comp-import").click());
  $("#file-comp-import").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const MAX_PRESET_BYTES = 5 * 1024 * 1024;
    const MAX_PRESET_CUES = 10000;
    const warnings = [];
    const spineSel = $("#comp-spine-select");
    const bgSel = $("#comp-bg-select");
    const bgmSel = $("#comp-bgm-select");
    const hasOption = (sel, value) => Array.from(sel.options).some((o) => o.value === value);
    const prevSpine = spineSel.value;
    const prevBg = bgSel.value;
    const prevBgm = bgmSel.value;
    const prevCues = state.composerCues;
    const prevOverride = state.composerHeaderSpineOverride;
    const prevPlayIndex = state.scenePlayIndex;
    let mutated = false;

    try {
      if (file.size > MAX_PRESET_BYTES) throw new Error("Timeline JSON is too large");
      let imported;
      try {
        imported = JSON.parse(await file.text());
      } catch (_parseErr) {
        throw new Error("Invalid JSON file");
      }
      if (!imported || typeof imported !== "object" || Array.isArray(imported)) {
        throw new Error("Invalid timeline JSON (expected an object)");
      }
      if (!Array.isArray(imported.cues)) throw new Error("Invalid timeline JSON (missing cues array)");
      if (imported.cues.length > MAX_PRESET_CUES) throw new Error("Timeline JSON has too many cues");
      if (imported.cues.some((c) => !c || typeof c !== "object" || Array.isArray(c))) {
        throw new Error("Invalid timeline JSON (each cue must be an object)");
      }

      // sceneId/title in the file are informational only: uploads always apply
      // to the currently open scene and are never persisted on the server.
      let nextSpine = prevSpine;
      if (imported.spineKey !== undefined) {
        if (typeof imported.spineKey !== "string") {
          warnings.push("spineKey is not a string; keeping the current spine.");
        } else if (imported.spineKey === "" || hasOption(spineSel, imported.spineKey)) {
          nextSpine = imported.spineKey;
        } else {
          warnings.push(`Unknown spineKey "${imported.spineKey}"; keeping the current spine.`);
        }
      }
      let nextBg = prevBg;
      if (imported.bgKey !== undefined) {
        if (typeof imported.bgKey !== "string") {
          warnings.push("bgKey is not a string; using no background.");
          nextBg = "";
        } else if (imported.bgKey === "" || hasOption(bgSel, imported.bgKey)) {
          nextBg = imported.bgKey;
        } else {
          warnings.push(`Unknown bgKey "${imported.bgKey}"; using no background.`);
          nextBg = "";
        }
      }
      let nextBgm = prevBgm;
      if (imported.bgmKey !== undefined) {
        if (typeof imported.bgmKey !== "string") {
          warnings.push("bgmKey is not a string; using no BGM.");
          nextBgm = "";
        } else if (imported.bgmKey === "" || hasOption(bgmSel, imported.bgmKey)) {
          nextBgm = imported.bgmKey;
        } else {
          warnings.push(`Unknown bgmKey "${imported.bgmKey}"; using no BGM.`);
          nextBgm = "";
        }
      }

      mutated = true;
      spineSel.value = nextSpine;
      spineSel.dataset.prevVal = nextSpine;
      state.composerHeaderSpineOverride = Boolean(nextSpine);
      bgSel.value = nextBg;
      bgmSel.value = nextBgm;
      state.composerCues = imported.cues;
      state.scenePlayIndex = 0;
      await loadVnSpineAndBg(nextSpine, nextBg, null, null, { throwOnError: true });
      renderComposerTable();
      if (state.composerCues.length) await showCueVisual(0);
      if (warnings.length) alert("Timeline uploaded with warnings:\n" + warnings.join("\n"));
    } catch (err) {
      if (mutated) {
        // Roll back all composer/state changes; failed uploads must not stick.
        spineSel.value = prevSpine;
        spineSel.dataset.prevVal = prevSpine;
        state.composerHeaderSpineOverride = prevOverride;
        bgSel.value = prevBg;
        bgmSel.value = prevBgm;
        state.composerCues = prevCues;
        state.scenePlayIndex = prevPlayIndex;
        try {
          await loadVnSpineAndBg(prevSpine, prevBg, null, null, { throwOnError: true });
        } catch (rollbackErr) {
          console.error("Failed to restore timeline after upload error:", rollbackErr);
        }
        renderComposerTable();
      }
      alert("Upload failed: " + (err && err.message ? err.message : String(err)));
    }
  });

  function nativeNameFromKey(key, ext = ".png") {
    if (!key) return "asset" + ext;
    const base = String(key).split("/").pop() || "asset";
    if (!ext) return base;
    return base.toLowerCase().endsWith(ext.toLowerCase()) ? base : `${base.replace(/\.[^.]+$/, "")}${ext}`;
  }

  // ==================== 3. TWO-LAYER ILLUSTRATIONS GALLERY & COLLECTIBLES ====================
  let galleryObserver = null;
  let _lbList = [];
  let _lbIndex = -1;

  const GALLERY_SUBCATS = {
    all1080: [
      { id: "ALL", label: "All" },
      { id: "main_story", label: "Main Story", test: (it) => it.storySubGroup === "main_story" || it.subGroup === "main_story" },
      { id: "event_story", label: "Event Story", test: (it) => it.storySubGroup === "event_story" || it.subGroup === "event_story" },
      { id: "card_art", label: "Card Art", test: (it) => it.group === "char" && it.subGroup !== "main_story" && it.subGroup !== "event_story" },
      { id: "memory", label: "Memories", test: (it) => it.group === "memory" },
      { id: "cg", label: "H-CG", test: (it) => it.group === "cg" },
      { id: "bg", label: "Backgrounds", test: (it) => it.group === "bg" },
    ],
    story: [
      { id: "ALL", label: "All Story & Event" },
      { id: "main_story", label: "Main Story", test: (it) => it.storySubGroup === "main_story" || it.subGroup === "main_story" },
      { id: "event_story", label: "Event Story", test: (it) => (it.storySubGroup === "event_story" || it.subGroup === "event_story") && it.subGroup !== "event_banner" },
      { id: "covers", label: "Episode Covers", test: (it) => it.group === "episode_cover" && it.subGroup !== "event_banner" },
      { id: "event_banner", label: "Event Banners", test: (it) => it.subGroup === "event_banner" },
      { id: "stills", label: "Story & Event CG", test: (it) => it.group !== "episode_cover" },
    ],
    char: [
      { id: "ALL", label: "All Characters" },
      { id: "card_art", label: "Card Key Art", test: (it) => it.subGroup === "card_art" || (it.group === "char" && it.prefix === "TMB") },
      { id: "standing_portrait", label: "Standing Portraits", test: (it) => it.subGroup === "standing_portrait" || (it.group === "portrait" && it.subGroup !== "npc_portrait") },
      { id: "npc_portrait", label: "NPC Portraits", test: (it) => it.subGroup === "npc_portrait" },
    ],
    memory: [
      { id: "ALL", label: "All Memories" },
      { id: "squad_memory", label: "Squad Memory", test: (it) => it.subGroup === "squad_memory" },
      { id: "ssr_memory", label: "SSR Memory", test: (it) => it.subGroup === "ssr_memory" },
      { id: "sr_memory", label: "SR Memory", test: (it) => it.subGroup === "sr_memory" },
      { id: "bond_memory", label: "Bond Memory", test: (it) => it.subGroup === "bond_memory" },
      { id: "event_still", label: "Event & Story Stills", test: (it) => Boolean(it.storySubGroup) },
    ],
    cg: [
      { id: "ALL", label: "All H-CG" },
      { id: "char_hcg", label: "Character H-CG", test: (it) => it.subGroup === "char_hcg" },
      { id: "memory_hcg", label: "Memory H-CG", test: (it) => it.subGroup === "memory_hcg" },
    ],
    bg: [
      { id: "ALL", label: "All Backgrounds" },
      { id: "adventure_bg", label: "Adventure BG", test: (it) => it.subGroup === "adventure_bg" || it.prefix === "TAB" },
      { id: "battle_bg", label: "Battle Stage", test: (it) => it.subGroup === "battle_bg" || it.prefix === "BFA" },
      { id: "stage_banner", label: "Stage Banner", test: (it) => it.subGroup === "stage_banner" || it.prefix === "TMGIB" },
      { id: "feature_banner", label: "Feature Visuals", test: (it) => it.subGroup === "feature_banner" || it.prefix === "TFB" },
    ],
    collectibles: [
      { id: "ALL", label: "All Collectibles" },
      { id: "stickers", label: "Stickers & Chibi", test: (c) => c.group === "stickers" },
      { id: "badges", label: "Profile Badges", test: (c) => c.group === "badges" },
      { id: "frames", label: "Frames & Circle", test: (c) => c.group === "frames" },
      { id: "emblems", label: "Emblems & Logos", test: (c) => c.group === "emblems" },
      { id: "items", label: "Items & Relics", test: (c) => c.group === "items" },
      { id: "jackets", label: "OST Covers", test: (c) => c.group === "jackets" },
    ],
    direct: [
      { id: "ALL", label: "All Media" },
      { id: "video", label: "Videos", test: (d) => d.kind === "video" },
      { id: "image", label: "Images", test: (d) => d.kind !== "video" },
    ],
  };

  function _galleryBasePool(grp, showAdult) {
    const allIll = state.index?.illustrations || [];
    if (grp === "collectibles") return state.index?.collectibles || [];
    if (grp === "direct") return state.index?.directCache || [];
    return allIll.filter((it) => {
      if (!showAdult && it.isAdult) return false;
      if (grp === "all1080") {
        return it.group !== "portrait" && it.group !== "enemy";
      }
      if (grp === "story") {
        return (
          it.group === "episode_cover" ||
          Boolean(it.storySubGroup) ||
          it.subGroup === "main_story" ||
          it.subGroup === "event_story" ||
          it.subGroup === "story_cg"
        );
      }
      if (grp === "char") {
        return (
          (it.group === "char" && !it.storySubGroup && it.subGroup !== "story_cg") ||
          it.group === "portrait"
        );
      }
      return it.group === grp;
    });
  }

  function _renderGallerySubBar(grp, basePool) {
    const row = $("#gallery-sub-row");
    const strip = $("#gallery-subfilters");
    if (!row || !strip) return;
    const defs = GALLERY_SUBCATS[grp];
    if (!defs || defs.length <= 1) {
      row.classList.add("hidden");
      strip.innerHTML = "";
      state.gallerySubGroup = "ALL";
      return;
    }
    const validDefs = defs.filter((d) => {
      if (d.id === "ALL") return true;
      return basePool.some((item) => d.test(item));
    });
    if (validDefs.length <= 2) {
      row.classList.add("hidden");
      strip.innerHTML = "";
      state.gallerySubGroup = "ALL";
      return;
    }
    if (!validDefs.some((d) => d.id === state.gallerySubGroup)) {
      state.gallerySubGroup = "ALL";
    }
    strip.innerHTML = "";
    validDefs.forEach((d) => {
      const cnt = d.id === "ALL" ? basePool.length : basePool.filter((item) => d.test(item)).length;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `chip${state.gallerySubGroup === d.id ? " active" : ""}`;
      btn.dataset.subgroup = d.id;
      btn.innerHTML = `${escapeHtml(d.label)}<span class="sub-chip-cnt">${cnt}</span>`;
      btn.addEventListener("click", () => {
        state.gallerySubGroup = d.id;
        state.galleryLimit = grp === "collectibles" ? 120 : 80;
        renderGallery();
        $("#gallery-grid").scrollTop = 0;
      });
      strip.appendChild(btn);
    });
    row.classList.remove("hidden");
  }

  function _buildGalleryEmptyState(q) {
    const box = document.createElement("div");
    box.className = "gal-empty-state";
    box.innerHTML = `
      <div class="gal-empty-title">${q ? escapeHtml(_uiText("gal.emptyMatch", 'No artwork matched "{q}"', { q })) : escapeHtml(_uiText("gal.emptyCategory", "No items in this category"))}</div>
      <div class="gal-empty-sub">${escapeHtml(_uiText("gal.emptySub", "Try another keyword or clear your active filters."))}</div>
      <button type="button" class="btn accent" id="btn-gal-reset-filters">${escapeHtml(_uiText("gal.resetFilters", "Reset Filters"))}</button>
    `;
    box.querySelector("#btn-gal-reset-filters")?.addEventListener("click", () => {
      state.gallerySearch = "";
      state.gallerySubGroup = "ALL";
      const sInp = $("#gallery-search");
      if (sInp) sInp.value = "";
      $("#btn-gallery-search-clear")?.classList.add("hidden");
      renderGallery();
    });
    return box;
  }

  let _galleryRenderSeq = 0;

  function renderGallery(_skipPreload = false) {
    if (!state.index) return;
    const renderSeq = ++_galleryRenderSeq;
    // Normalize legacy portrait group into Characters -> Standing Portraits
    if (state.galleryGroup === "portrait") {
      state.galleryGroup = "char";
      state.gallerySubGroup = "standing_portrait";
    }
    const q = state.gallerySearch.trim().toLowerCase();
    const grp = state.galleryGroup;
    const showAdult = state.galleryShowAdult;
    const grid = $("#gallery-grid");
    if (!grid) return;

    $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.group === grp));
    $("#btn-gallery-search-clear")?.classList.toggle("hidden", !state.gallerySearch);

    const adultToggleWrap = $("#chk-gallery-adult")?.closest("label");
    if (adultToggleWrap) adultToggleWrap.classList.toggle("hidden", grp === "collectibles" || grp === "direct" || grp === "enemy" || grp === "bg");

    const basePool = _galleryBasePool(grp, showAdult);
    _renderGallerySubBar(grp, basePool);

    const subDefs = GALLERY_SUBCATS[grp] || [];
    const activeSubDef = subDefs.find((d) => d.id === state.gallerySubGroup);
    const isPortraitView =
      grp === "enemy" ||
      (grp === "char" && (state.gallerySubGroup === "standing_portrait" || state.gallerySubGroup === "npc_portrait"));
    grid.classList.toggle("portraits-mode", isPortraitView);
    grid.classList.toggle("collectibles-mode", grp === "collectibles");

    if (grp === "collectibles") {
      const colItems = basePool.filter((col) => {
        if (activeSubDef && activeSubDef.test && !activeSubDef.test(col)) return false;
        if (!q) return true;
        return (
          (col.title || "").toLowerCase().includes(q) ||
          (col.subLabel || "").toLowerCase().includes(q) ||
          (col.groupLabel || "").toLowerCase().includes(q) ||
          (col.description || "").toLowerCase().includes(q) ||
          (col.key || "").toLowerCase().includes(q)
        );
      });
      $("#gallery-count").textContent = colItems.length;
      grid.innerHTML = "";
      if (galleryObserver) galleryObserver.disconnect();
      if (!colItems.length) {
        grid.appendChild(_buildGalleryEmptyState(state.gallerySearch.trim()));
        return;
      }
      galleryObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            const img = entry.target;
            const gk = img.dataset.ggxKey;
            if (gk && window.GGXCloud && typeof window.GGXCloud.imgUrl === "function") {
              img.src = window.GGXCloud.imgUrl(gk);
              delete img.dataset.src;
            } else if (img.dataset.src) {
              img.src = img.dataset.src;
              delete img.dataset.src;
            }
            galleryObserver.unobserve(img);
          });
        },
        { root: grid, rootMargin: "260px" }
      );
      const lbColList = colItems.map((c) => ({
        kind: "image",
        title: c.title,
        subtitle: c.description ? `${c.subLabel} — ${c.description}` : c.subLabel,
        key: c.key,
        group: "collectible",
        baseId: c.baseId || "",
        nativeName: c.nativeName,
        url: `${window.GGXCloud.imgUrl(c.key)}`,
      }));
      const frag = document.createDocumentFragment();
      const visible = colItems.slice(0, state.galleryLimit);
      if (!_skipPreload && window.GGXCloud && typeof window.GGXCloud.preloadImages === "function") {
        const pending = visible
          .map((c) => c.key)
          .filter((k) => k && window.GGXCloud.imgUrl(k).includes("/m/i?"));
        if (pending.length > 0) {
          window.GGXCloud.preloadImages(pending).finally(() => {
            if (_galleryRenderSeq === renderSeq && $("#pane-gallery")?.classList.contains("active")) {
              renderGallery(true);
            }
          });
          return;
        }
      }
      visible.forEach((col, idx) => {
        const url = `${window.GGXCloud.imgUrl(col.key)}`;
        const card = document.createElement("div");
        const isTiny = col.prefix === "TTS";
        card.className = `col-card${col.wide ? " wide" : ""}${isTiny ? " tiny-icon" : ""}`;
        const eagerAttr = idx < 36 ? `src="${escapeHtml(url)}"` : `data-src="${escapeHtml(url)}" data-ggx-key="${escapeHtml(col.key || "")}"`;
        card.innerHTML = `
          <div class="col-media">
            <img crossorigin="anonymous" alt="${escapeHtml(col.title)}" ${eagerAttr} loading="lazy" decoding="async" />
            <span class="col-badge-tag">${escapeHtml(col.subLabel)}</span>
          </div>
          <div class="col-info">
            <div class="col-title" title="${escapeHtml(col.title)}">${escapeHtml(col.title)}</div>
            <div class="col-sub" title="${escapeHtml(col.description || col.title)}">${escapeHtml(col.description || col.stem)}</div>
          </div>
        `;
        if (idx >= 36) galleryObserver.observe(card.querySelector("img"));
        card.addEventListener("click", () => {
          const itemObj = lbColList[idx];
          if (itemObj && itemObj.key) itemObj.url = window.GGXCloud.imgUrl(itemObj.key);
          openLightbox(itemObj, lbColList, idx);
        });
        frag.appendChild(card);
      });
      if (colItems.length > visible.length) {
        const moreWrap = document.createElement("div");
        moreWrap.className = "gal-more-wrap";
        const moreBtn = document.createElement("button");
        moreBtn.className = "btn accent";
        moreBtn.textContent = `Show More (${colItems.length - visible.length} remaining)`;
        moreBtn.addEventListener("click", async () => {
          const nextSlice = colItems.slice(state.galleryLimit, state.galleryLimit + 120);
          if (window.GGXCloud && typeof window.GGXCloud.preloadImages === "function") {
            await window.GGXCloud.preloadImages(nextSlice.map((c) => c.key).filter(Boolean));
          }
          state.galleryLimit += 120;
          renderGallery();
        });
        moreWrap.appendChild(moreBtn);
        frag.appendChild(moreWrap);
      }
      grid.appendChild(frag);
      return;
    }

    let items = [];
    if (grp === "direct") {
      items = basePool
        .filter((d) => {
          if (activeSubDef && activeSubDef.test && !activeSubDef.test(d)) return false;
          if (!q) return true;
          return d.name.toLowerCase().includes(q) || d.rel.toLowerCase().includes(q);
        })
        .map((d) => ({
          kind: d.kind,
          title: d.name,
          subtitle: `${d.ext.toUpperCase()} · ${(d.size / 1024).toFixed(1)} KB`,
          badge: d.kind === "video" ? "Video" : d.ext.replace(/^\./, "").toUpperCase(),
          nativeName: d.ext.toLowerCase() === ".dds" ? `${d.name.replace(/\.dds$/i, "")}.png` : d.name,
          url: `${window.GGXCloud.directUrl(d.rel)}`,
          rawRel: d.rel,
        }));
    } else {
      items = basePool
        .filter((it) => {
          if (activeSubDef && activeSubDef.test && !activeSubDef.test(it)) return false;
          if (!q) return true;
          const charStr = Array.isArray(it.charNames) ? it.charNames.join(" ").toLowerCase() : "";
          return (
            (it.title || "").toLowerCase().includes(q) ||
            (it.subtitle || "").toLowerCase().includes(q) ||
            (it.subLabel || "").toLowerCase().includes(q) ||
            charStr.includes(q) ||
            (it.key || "").toLowerCase().includes(q)
          );
        })
        .map((it) => ({
          kind: "image",
          title: it.title || it.nativeName || it.stem,
          subtitle: it.subtitle || ILLUST_PREFIX_LABELS[it.prefix] || it.category || "",
          badge:
            it.storySubGroup === "event_story" && grp === "story"
              ? "Event Story"
              : it.storySubGroup === "main_story" && grp === "story"
                ? "Main Story"
                : it.subLabel || ILLUST_PREFIX_LABELS[it.prefix] || "",
          isAdult: Boolean(it.isAdult),
          nativeName: it.nativeName || nativeNameFromKey(it.key, ".png"),
          url: `${window.GGXCloud.imgUrl(it.key)}`,
          key: it.key,
          baseId: it.baseId || "",
          memoryCardId: it.memoryCardId || "",
          charCardAssetId: it.charCardAssetId || "",
        }));
    }

    $("#gallery-count").textContent = items.length;
    grid.innerHTML = "";
    if (galleryObserver) galleryObserver.disconnect();

    if (!items.length) {
      grid.appendChild(_buildGalleryEmptyState(state.gallerySearch.trim()));
      return;
    }

    galleryObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const img = entry.target;
          const gk = img.dataset.ggxKey;
          if (gk && window.GGXCloud && typeof window.GGXCloud.imgUrl === "function") {
            img.src = window.GGXCloud.imgUrl(gk);
            delete img.dataset.src;
          } else if (img.dataset.src) {
            img.src = img.dataset.src;
            delete img.dataset.src;
          }
          galleryObserver.unobserve(img);
        });
      },
      { root: grid, rootMargin: "250px" }
    );

    const frag = document.createDocumentFragment();
    const visibleItems = items.slice(0, state.galleryLimit);
    if (!_skipPreload && window.GGXCloud) {
      if (grp === "direct" && typeof window.GGXCloud.preloadDirect === "function") {
        const pending = visibleItems
          .map((i) => i.rawRel)
          .filter((r) => r && window.GGXCloud.directUrl(r).includes("/m/d?"));
        if (pending.length > 0) {
          window.GGXCloud.preloadDirect(pending).finally(() => {
            if (_galleryRenderSeq === renderSeq && $("#pane-gallery")?.classList.contains("active")) {
              renderGallery(true);
            }
          });
          return;
        }
      } else if (typeof window.GGXCloud.preloadImages === "function") {
        const pending = visibleItems
          .map((i) => i.key)
          .filter((k) => k && window.GGXCloud.imgUrl(k).includes("/m/i?"));
        if (pending.length > 0) {
          window.GGXCloud.preloadImages(pending).finally(() => {
            if (_galleryRenderSeq === renderSeq && $("#pane-gallery")?.classList.contains("active")) {
              renderGallery(true);
            }
          });
          return;
        }
      }
    }
    visibleItems.forEach((item, idx) => {
      const card = document.createElement("div");
      card.className = "gal-card";
      const tagHtml = item.badge ? `<span class="gal-tag-pill${item.isAdult ? " is-adult" : ""}">${escapeHtml(item.badge)}</span>` : "";
      if (item.kind === "video") {
        card.innerHTML = `
          <div class="gal-media"><span class="video-tag">▶ Video</span>${tagHtml}</div>
          <div class="gal-info">
            <div class="gal-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
            <div class="gal-sub" title="${escapeHtml(item.subtitle)}">${escapeHtml(item.subtitle)}</div>
          </div>
        `;
      } else {
        const eagerAttr = idx < 24 ? `src="${escapeHtml(item.url)}"` : `data-src="${escapeHtml(item.url)}" data-ggx-key="${escapeHtml(item.key || "")}"`;
        card.innerHTML = `
          <div class="gal-media">
            <img crossorigin="anonymous" alt="${escapeHtml(item.title)}" ${eagerAttr} loading="lazy" decoding="async" />
            ${tagHtml}
          </div>
          <div class="gal-info">
            <div class="gal-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
            <div class="gal-sub" title="${escapeHtml(item.subtitle)}">${escapeHtml(item.subtitle)}</div>
          </div>
        `;
        if (idx >= 24) galleryObserver.observe(card.querySelector("img"));
      }
      card.addEventListener("click", () => {
        if (item.key && window.GGXCloud?.imgUrl) item.url = window.GGXCloud.imgUrl(item.key);
        else if (item.rawRel && window.GGXCloud?.directUrl) item.url = window.GGXCloud.directUrl(item.rawRel);
        openLightbox(item, items, idx);
      });
      frag.appendChild(card);
    });
    if (items.length > visibleItems.length) {
      const moreWrap = document.createElement("div");
      moreWrap.className = "gal-more-wrap";
      const moreBtn = document.createElement("button");
      moreBtn.className = "btn accent";
      moreBtn.textContent = `Show More (${items.length - visibleItems.length} remaining)`;
      moreBtn.addEventListener("click", async () => {
        const nextSlice = items.slice(state.galleryLimit, state.galleryLimit + 120);
        if (window.GGXCloud) {
          if (grp === "direct") await window.GGXCloud.preloadDirect(nextSlice.map((i) => i.rawRel).filter(Boolean));
          else await window.GGXCloud.preloadImages(nextSlice.map((i) => i.key).filter(Boolean));
        }
        state.galleryLimit += 120;
        renderGallery();
      });
      moreWrap.appendChild(moreBtn);
      frag.appendChild(moreWrap);
    }
    grid.appendChild(frag);
  }

  async function downloadCachedAsset(url, filename, meta = {}) {
    if (!url) return;
    if (window.GGXCloud && typeof window.GGXCloud.requestProtectedDownload === "function") {
      const gate = await window.GGXCloud.requestProtectedDownload({
        key: meta.key || filename || "",
        kind: meta.kind || "image",
        filename: filename || "asset.png",
        dwellMs: Number(meta.dwellMs || 0),
        listIdx: typeof meta.listIdx === "number" ? meta.listIdx : -1,
      });
      if (!gate || !gate.allowed) return;
    }
    // Reuse cached bytes cleanly; if non-CORS cache entry causes TypeError, retry once with CORS reload
    // Never navigate the SPA tab away to a cross-origin raw asset URL
    const doBlobDownload = async (cacheMode) => {
      const res = await fetch(url, { cache: cacheMode, mode: "cors" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = filename || "asset.png";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 2500);
    };
    try {
      await doBlobDownload("force-cache");
    } catch (_) {
      try {
        await doBlobDownload("reload");
      } catch (err2) {
        console.warn("[Download] Failed to download asset:", err2);
      }
    }
  }

  const _lbZoom = { scale: 1, tx: 0, ty: 0 };
  let _lbGesturesBound = false;

  function _clampLbPan() {
    const body = $("#lb-body");
    const img = $("#lb-img");
    if (!body || !img || _lbZoom.scale <= 1.001) {
      _lbZoom.scale = 1;
      _lbZoom.tx = 0;
      _lbZoom.ty = 0;
      return;
    }
    const bw = img.clientWidth || body.clientWidth || 1;
    const bh = img.clientHeight || body.clientHeight || 1;
    const maxTx = Math.max(0, (bw * _lbZoom.scale - body.clientWidth) / 2 + 40);
    const maxTy = Math.max(0, (bh * _lbZoom.scale - body.clientHeight) / 2 + 40);
    _lbZoom.tx = Math.max(-maxTx, Math.min(maxTx, _lbZoom.tx));
    _lbZoom.ty = Math.max(-maxTy, Math.min(maxTy, _lbZoom.ty));
  }

  function _applyLbZoom() {
    const body = $("#lb-body");
    const img = $("#lb-img");
    if (!body || !img) return;
    _clampLbPan();
    const zoomed = _lbZoom.scale > 1.001;
    img.classList.toggle("is-zoomed", zoomed);
    body.classList.toggle("is-zoomed", zoomed);
    if (zoomed) {
      img.style.transform = `translate3d(${_lbZoom.tx.toFixed(2)}px, ${_lbZoom.ty.toFixed(2)}px, 0) scale(${_lbZoom.scale.toFixed(4)})`;
    } else {
      img.style.transform = "";
    }
  }

  function _resetLbZoom() {
    _lbZoom.scale = 1;
    _lbZoom.tx = 0;
    _lbZoom.ty = 0;
    _applyLbZoom();
  }

  function _zoomLbAt(nextScale, clientX, clientY) {
    const body = $("#lb-body");
    const img = $("#lb-img");
    if (!body || !img) return;
    const clamped = Math.max(1, Math.min(5, nextScale));
    const prev = _lbZoom.scale;
    if (clamped <= 1.001) {
      _resetLbZoom();
      return;
    }
    const rect = body.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    const ratio = clamped / prev;
    _lbZoom.tx = cx - (cx - _lbZoom.tx) * ratio;
    _lbZoom.ty = cy - (cy - _lbZoom.ty) * ratio;
    _lbZoom.scale = clamped;
    _applyLbZoom();
  }

  function _bindLightboxGestures() {
    if (_lbGesturesBound) return;
    const body = $("#lb-body");
    if (!body) return;
    _lbGesturesBound = true;

    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let pinchLastMidX = 0;
    let pinchLastMidY = 0;
    let panActive = false;
    let panLastX = 0;
    let panLastY = 0;
    let touchMoved = false;
    let lastTapTs = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let mousePanActive = false;
    let mouseLastX = 0;
    let mouseLastY = 0;

    body.addEventListener("wheel", (e) => {
      const img = $("#lb-img");
      if (!img) return;
      if (e.ctrlKey || e.metaKey || _lbZoom.scale > 1.001) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.004);
        _zoomLbAt(_lbZoom.scale * factor, e.clientX, e.clientY);
      }
    }, { passive: false });

    body.addEventListener("dblclick", (e) => {
      const img = $("#lb-img");
      if (!img) return;
      e.preventDefault();
      if (_lbZoom.scale > 1.05) _resetLbZoom();
      else _zoomLbAt(2.5, e.clientX, e.clientY);
    });

    body.addEventListener("touchstart", (e) => {
      if (!$("#lb-img")) return;
      if (e.touches.length === 2) {
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        pinchStartDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1;
        pinchStartScale = _lbZoom.scale;
        pinchLastMidX = (t0.clientX + t1.clientX) / 2;
        pinchLastMidY = (t0.clientY + t1.clientY) / 2;
        panActive = false;
        touchMoved = true;
      } else if (e.touches.length === 1) {
        panActive = _lbZoom.scale > 1.01;
        panLastX = e.touches[0].clientX;
        panLastY = e.touches[0].clientY;
        touchMoved = false;
      }
    }, { passive: true });

    body.addEventListener("touchmove", (e) => {
      if (!$("#lb-img")) return;
      if (e.touches.length === 2) {
        e.preventDefault();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1;
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        _lbZoom.tx += midX - pinchLastMidX;
        _lbZoom.ty += midY - pinchLastMidY;
        pinchLastMidX = midX;
        pinchLastMidY = midY;
        _zoomLbAt(pinchStartScale * (dist / pinchStartDist), midX, midY);
        touchMoved = true;
      } else if (e.touches.length === 1 && panActive && _lbZoom.scale > 1.01) {
        e.preventDefault();
        const t = e.touches[0];
        const dx = t.clientX - panLastX;
        const dy = t.clientY - panLastY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) touchMoved = true;
        _lbZoom.tx += dx;
        _lbZoom.ty += dy;
        panLastX = t.clientX;
        panLastY = t.clientY;
        _applyLbZoom();
      }
    }, { passive: false });

    body.addEventListener("touchend", (e) => {
      if (!$("#lb-img")) return;
      if (e.touches.length < 2) pinchStartDist = 0;
      if (e.touches.length === 0) {
        panActive = false;
        if (!touchMoved && e.changedTouches && e.changedTouches.length === 1) {
          const t = e.changedTouches[0];
          const now = Date.now();
          if (now - lastTapTs > 0 && now - lastTapTs < 320 && Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY) < 42) {
            lastTapTs = 0;
            if (_lbZoom.scale > 1.05) _resetLbZoom();
            else _zoomLbAt(2.5, t.clientX, t.clientY);
          } else {
            lastTapTs = now;
            lastTapX = t.clientX;
            lastTapY = t.clientY;
          }
        }
      }
    }, { passive: true });

    body.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "mouse" || e.button !== 0 || _lbZoom.scale <= 1.01) return;
      if (!$("#lb-img")) return;
      mousePanActive = true;
      mouseLastX = e.clientX;
      mouseLastY = e.clientY;
      body.classList.add("is-dragging");
      e.preventDefault();
    });
    window.addEventListener("pointermove", (e) => {
      if (!mousePanActive) return;
      _lbZoom.tx += e.clientX - mouseLastX;
      _lbZoom.ty += e.clientY - mouseLastY;
      mouseLastX = e.clientX;
      mouseLastY = e.clientY;
      _applyLbZoom();
    });
    window.addEventListener("pointerup", () => {
      if (!mousePanActive) return;
      mousePanActive = false;
      body.classList.remove("is-dragging");
    });
  }

  let _lbCloseToken = 0;
  function _closeLightbox() {
    const body = $("#lb-body");
    const modal = $("#lightbox-modal");
    const closeTok = ++_lbCloseToken;
    body?.querySelectorAll("video, audio").forEach((m) => {
      try { m.pause(); } catch (_) {}
    });
    modal?.classList.add("hidden");
    _lbList = [];
    _lbIndex = -1;
    setTimeout(() => {
      if (closeTok !== _lbCloseToken) return;
      if (modal && !modal.classList.contains("hidden")) return;
      _resetLbZoom();
      if (body) {
        body.classList.remove("is-zoomed", "is-dragging");
        body.innerHTML = "";
      }
    }, 210);
  }

  function openLightbox(item, list = null, index = -1) {
    ++_lbCloseToken;
    if (Array.isArray(list) && list.length > 1 && index >= 0) {
      _lbList = list;
      _lbIndex = index;
    } else if (list === null) {
      _lbList = [];
      _lbIndex = -1;
    }
    const hasNav = _lbList.length > 1 && _lbIndex >= 0;
    $("#lb-prev")?.classList.toggle("hidden", !hasNav);
    $("#lb-next")?.classList.toggle("hidden", !hasNav);
    const idxPill = $("#lb-index-pill");
    if (idxPill) {
      idxPill.classList.toggle("hidden", !hasNav);
      if (hasNav) idxPill.textContent = `${_lbIndex + 1} / ${_lbList.length}`;
    }

    const lbOpenedAt = Date.now();
    if (window.GGXCloud) {
      if (item.key && typeof window.GGXCloud.imgUrl === "function") {
        item.url = window.GGXCloud.imgUrl(item.key) || item.url;
      } else if (item.rawRel && typeof window.GGXCloud.directUrl === "function") {
        item.url = window.GGXCloud.directUrl(item.rawRel) || item.url;
      }
      if (typeof window.GGXCloud.trackAssetView === "function" && (item.key || item.rawRel)) {
        window.GGXCloud.trackAssetView("lightbox", item.key || item.rawRel, _lbIndex);
      }
    }
    const dlName = item.nativeName || nativeNameFromKey(item.key || item.rawRel || "asset", item.kind === "image" ? ".png" : "");
    $("#lb-title").textContent = item.title;
    $("#lb-sub").textContent = `${item.key || item.rawRel || item.subtitle} · File: ${dlName}`;
    const lbDl = $("#lb-download");
    lbDl.href = item.url || "#";
    lbDl.setAttribute("download", dlName);
    lbDl.onclick = (ev) => {
      ev.preventDefault();
      downloadCachedAsset(item.url, dlName, {
        key: item.key || item.rawRel || dlName,
        kind: item.kind || "image",
        dwellMs: Math.max(0, Date.now() - lbOpenedAt),
        listIdx: _lbIndex,
      });
    };
    const cardBtn = $("#lb-jump-card");
    if (cardBtn) {
      const hubs = state.index?.characterHubs || [];
      const allMcs = state.index?.memoryCards || [];
      const mcId = String(item.memoryCardId || "");
      const chAid = String(item.charCardAssetId || "");
      const preferCharCard = Boolean(chAid && item.group !== "memory" && !/^TCBX\/s|^TSTX\/s/i.test(String(item.key || "")));
      let matchedMc = (!preferCharCard && mcId) ? allMcs.find((m) => String(m.id) === mcId) : null;
      let matchedMcHub = null;
      if (matchedMc) {
        const mcOwnerBids = Array.isArray(matchedMc.baseIds) ? matchedMc.baseIds.map(String) : [];
        const isMultiMc = Boolean(matchedMc.isGroupCard || matchedMc.duoLabel || mcOwnerBids.length > 1);
        if (isMultiMc) {
          matchedMcHub = null;
        } else {
          const mcBid = String(mcOwnerBids[0] || item.baseId || "");
          matchedMcHub = mcBid ? hubs.find((h) => String(h.baseId) === mcBid) : null;
        }
      } else if (!preferCharCard && mcId) {
        for (const h of hubs) {
          const hit = (h.memoryCards || []).find((m) => String(m.id) === mcId);
          if (hit) { matchedMc = hit; matchedMcHub = h; break; }
        }
      }
      let matchedVar = null;
      let matchedVarHub = null;
      if (!matchedMc && chAid) {
        for (const h of hubs) {
          const hit = (h.variants || []).find((v) => String(v.assetId || "") === chAid);
          if (hit) { matchedVar = hit; matchedVarHub = h; break; }
        }
      }
      if (matchedMc) {
        cardBtn.textContent = _uiText("modal.memoryCardInfo", "Memory Card Info");
        cardBtn.classList.remove("hidden");
        cardBtn.onclick = () => {
          _closeLightbox();
          if (matchedMcHub) {
            switchTab("characters");
            openCharacterHub(matchedMcHub.baseId, false);
            openMemoryCardDetail(matchedMcHub, matchedMc);
          } else {
            openMemoryCardDetail(null, matchedMc);
          }
        };
      } else if (matchedVar && matchedVarHub) {
        cardBtn.textContent = _uiText("modal.charCardInfo", "Character Card Info");
        cardBtn.classList.remove("hidden");
        cardBtn.onclick = () => {
          _closeLightbox();
          switchTab("characters");
          openCharacterHub(matchedVarHub.baseId, false);
          openCharacterCardDetail(matchedVarHub, matchedVar);
        };
      } else {
        cardBtn.classList.add("hidden");
        cardBtn.onclick = null;
      }
    }
    const jumpBtn = $("#lb-jump-char");
    if (item.baseId) {
      jumpBtn.classList.remove("hidden");
      jumpBtn.onclick = () => {
        _closeLightbox();
        switchTab("characters");
        openCharacterHub(item.baseId);
      };
    } else {
      jumpBtn.classList.add("hidden");
      jumpBtn.onclick = null;
    }
    const body = $("#lb-body");
    _resetLbZoom();
    _bindLightboxGestures();
    body.classList.remove("is-zoomed", "is-dragging");
    body.innerHTML = "";
    const keyOrRel = String(item.key || item.rawRel || "");
    const fitFill = item.kind !== "video" && (/^(TSTX|ICV)\//i.test(keyOrRel) || item.group === "story" || item.group === "portraits");
    body.classList.toggle("fit-fill", fitFill);
    body.classList.toggle("collectible-view", item.group === "collectible");
    body.classList.toggle("tiny-view", item.group === "collectible" && /^TTS\//i.test(keyOrRel));
    if (item.kind === "video") {
      const vid = document.createElement("video");
      vid.src = item.url;
      vid.controls = true;
      vid.autoplay = true;
      body.appendChild(vid);
    } else {
      const loader = document.createElement("div");
      loader.className = "zartum-stage-loader";
      loader.innerHTML = `<div class="zartum-loader-emblem"><img class="zartum-zg-ring" src="${window.GGXCloud.engineUrl(`/engine/UI/img_loading_txt_blue.png`)}" alt="" /><img class="zartum-zg-core" src="${window.GGXCloud.engineUrl(`/engine/UI/img_loading_blue.png`)}" alt="" /></div>`;
      const img = document.createElement("img");
      img.id = "lb-img";
      img.crossOrigin = "anonymous";
      img.draggable = false;
      const clearLoader = () => loader.remove();
      img.addEventListener("load", clearLoader, { once: true });
      img.addEventListener("error", clearLoader, { once: true });
      if (item.url) {
        img.src = item.url;
      } else {
        clearLoader();
      }
      body.appendChild(img);
      if (item.url && !img.complete) body.appendChild(loader);
    }
    $("#lightbox-modal").classList.remove("hidden");
  }

  function _stepLightbox(delta) {
    if (_lbList.length <= 1 || _lbIndex < 0) return;
    _lbIndex = (_lbIndex + delta + _lbList.length) % _lbList.length;
    openLightbox(_lbList[_lbIndex], _lbList, _lbIndex);
  }

  $("#lb-prev")?.addEventListener("click", (e) => { e.stopPropagation(); _stepLightbox(-1); });
  $("#lb-next")?.addEventListener("click", (e) => { e.stopPropagation(); _stepLightbox(1); });
  $("#lb-full").addEventListener("click", () => toggleFullscreen($("#lb-body")));
  $("#lb-close").addEventListener("click", _closeLightbox);
  $("#lightbox-close-bg").addEventListener("click", _closeLightbox);

  // Global UX keyboard shortcuts: Lightbox arrows/Esc, Global Search (/ or Ctrl+K)
  document.addEventListener("keydown", (e) => {
    const lbOpen = !$("#lightbox-modal")?.classList.contains("hidden");
    if (lbOpen) {
      if (e.key === "Escape") { e.preventDefault(); _closeLightbox(); return; }
      if (e.key === "ArrowLeft") { e.preventDefault(); _stepLightbox(-1); return; }
      if (e.key === "ArrowRight") { e.preventDefault(); _stepLightbox(1); return; }
      return;
    }
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(e.target?.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const gs = $("#global-wiki-search");
      if (gs) { gs.focus(); gs.select(); }
      return;
    }
    if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "/") {
      e.preventDefault();
      const gs = $("#global-wiki-search");
      if (gs) { gs.focus(); gs.select(); }
    }
  });

  // Floating Back-to-Top button on long scrollable views
  let _activeScrollHost = null;
  const _scrollTopBtn = $("#btn-scroll-top");
  function _bindScrollTopHost(el) {
    if (!el || !_scrollTopBtn) return;
    el.addEventListener("scroll", () => {
      if (el.scrollTop > 360) {
        _activeScrollHost = el;
        _scrollTopBtn.classList.remove("hidden");
      } else if (_activeScrollHost === el) {
        _scrollTopBtn.classList.add("hidden");
      }
    }, { passive: true });
  }
  _bindScrollTopHost($(".wiki-home-scroll"));
  _bindScrollTopHost($("#gallery-grid"));
  _bindScrollTopHost($(".hub-scroll"));
  _scrollTopBtn?.addEventListener("click", () => {
    if (_activeScrollHost) {
      _activeScrollHost.scrollTo({ top: 0, behavior: "smooth" });
    }
  });

  $("#gallery-filters")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    state.galleryGroup = chip.dataset.group;
    state.gallerySubGroup = "ALL";
    state.galleryLimit = state.galleryGroup === "collectibles" ? 120 : 80;
    $$("#gallery-filters .chip").forEach((c) => c.classList.toggle("active", c === chip));
    const finishRender = () => {
      renderGallery();
      $("#gallery-grid").scrollTop = 0;
    };
    if (window.GGXCloud && state.index) {
      if (state.galleryGroup === "collectibles") {
        const keys = (state.index.collectibles || []).slice(0, state.galleryLimit).map((c) => c.key).filter(Boolean);
        window.GGXCloud.preloadImages(keys).finally(finishRender);
        return;
      }
      if (state.galleryGroup === "direct") {
        const rels = (state.index.directCache || []).map((d) => d.rel).filter(Boolean);
        window.GGXCloud.preloadDirect(rels).finally(finishRender);
        return;
      }
      const pool = typeof _galleryBasePool === "function"
        ? _galleryBasePool(state.galleryGroup, state.galleryShowAdult)
        : (state.index.illustrations || []);
      const keys = pool.slice(0, state.galleryLimit).map((i) => i.key).filter(Boolean);
      window.GGXCloud.preloadImages(keys).finally(finishRender);
      return;
    }
    finishRender();
  });
  $("#gallery-search")?.addEventListener("input", _debounce((e) => {
    state.gallerySearch = e.target.value;
    state.galleryLimit = 80;
    renderGallery();
    $("#gallery-grid").scrollTop = 0;
  }, 150));
  $("#btn-gallery-search-clear")?.addEventListener("click", () => {
    const inp = $("#gallery-search");
    if (!inp) return;
    inp.value = "";
    state.gallerySearch = "";
    state.galleryLimit = 80;
    renderGallery();
    inp.focus();
  });
  $("#chk-gallery-adult").addEventListener("change", (e) => {
    state.galleryShowAdult = e.target.checked;
    state.galleryLimit = 80;
    renderGallery();
    $("#gallery-grid").scrollTop = 0;
  });

  // ==================== 2B. INTERACTIVE HOME LOBBY ====================
  function _readLobbyPreset() {
    try {
      localStorage.removeItem("ggx_lobby_preset");
      const raw = sessionStorage.getItem("ggx_lobby_preset");
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function populateLobbySelectors() {
    if (!state.index) return;
    const bgSel = $("#lobby-bg-select");
    const bgmSel = $("#lobby-bgm-select");
    const bgs = state.index.homeBackgrounds || [];
    const bgms = state.index.bgm || [];
    if (bgSel) {
      bgSel.innerHTML = bgs.map((b) => `<option value="${escapeHtml(b.key)}">${escapeHtml(b.title)}</option>`).join("");
    }
    if (bgmSel) {
      bgmSel.innerHTML = `<option value="">(BGM Off)</option>` + bgms.map((b) => `<option value="${escapeHtml(b.key)}">${escapeHtml(b.title)}</option>`).join("");
    }
    const preset = _readLobbyPreset();
    if (preset?.bgKey && bgs.some((b) => b.key === preset.bgKey)) {
      state.lobbyBgKey = preset.bgKey;
      if (bgSel) bgSel.value = preset.bgKey;
    } else if (bgs.length) {
      state.lobbyBgKey = bgs[0].key;
    }
    if (preset?.bgmKey && bgms.some((b) => b.key === preset.bgmKey)) {
      state.lobbyBgmKey = preset.bgmKey;
      if (bgmSel) bgmSel.value = preset.bgmKey;
    }
  }

  function _findLobbyUnit(key) {
    return (state.index?.lobbyUnits || []).find((u) => u.spineKey === key) || null;
  }

  function _getFilteredLobbyUnits() {
    if (!state.index) return [];
    const q = state.lobbySearch.trim().toLowerCase();
    return (state.index.lobbyUnits || []).filter((u) => {
      if (state.lobbyKind !== "all" && u.kind !== state.lobbyKind) return false;
      if (!q) return true;
      return (
        u.title.toLowerCase().includes(q) ||
        u.spineKey.toLowerCase().includes(q) ||
        (u.teamName || "").toLowerCase().includes(q)
      );
    });
  }

  function initLobbyStageIfNeeded() {
    _ensureLobbySelectors();
    if (state.lobbyInitialized || !state.index) return;
    state.lobbyInitialized = true;
    const units = state.index.lobbyUnits || [];
    if (!units.length) return;
    const preset = _readLobbyPreset();
    let target = (preset?.spineKey && _findLobbyUnit(preset.spineKey)) || units.find((u) => u.spineKey === "SBC/100301") || units.find((u) => u.kind === "sbc") || units[0];
    if (target) {
      if (target.kind !== state.lobbyKind && state.lobbyKind !== "all") {
        state.lobbyKind = target.kind;
        const lfSel = $("#lobby-filters");
        if (lfSel) lfSel.value = target.kind;
        renderLobbyList();
      }
      selectLobbyUnit(target, { bgKey: preset?.bgKey || "", greet: false });
    }
  }

  function openSpineInLobby(spineKey) {
    _ensureLobbySelectors();
    _lazyTabsReady.lobby = true;
    if (!state.index || !spineKey) return;
    let unit = _findLobbyUnit(spineKey);
    if (!unit) {
      const sp = state.index.spines.find((s) => s.key === spineKey);
      unit = {
        id: spineKey,
        spineKey,
        kind: (sp?.prefix || spineKey.split("/")[0] || "sbc").toLowerCase(),
        title: sp?.label || spineKey,
        speaker: sp?.label || spineKey,
        variantTitle: sp?.category || "",
        teamName: sp?.teamName || "",
        baseId: sp?.baseId || "",
        charAssetId: sp?.charAssetId || "",
        thumbKey: "",
        defaultBgKey: state.lobbyBgKey || state.index.homeBackgrounds?.[0]?.key || "",
        speeches: [],
      };
    }
    state.lobbyInitialized = true;
    const lfSel = $("#lobby-filters");
    const kindOpt = lfSel && Array.from(lfSel.options).some((o) => o.value === unit.kind) ? unit.kind : "all";
    state.lobbyKind = kindOpt;
    if (lfSel) lfSel.value = kindOpt;
    renderLobbyList();
    selectLobbyUnit(unit, { greet: false });
  }

  const _isStandingLobbyKind = (unit) => Boolean(unit && (unit.kind === "character" || unit.kind === "costume" || unit.kind === "scs"));

  function renderLobbyList() {
    if (!state.index) return;
    const wrap = $("#lobby-list");
    const list = _getFilteredLobbyUnits();
    const limit = Math.max(120, Number(state.lobbyLimit) || 120);
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    let lastGroup = "";
    list.slice(0, limit).forEach((u) => {
      const grpLabel =
        state.lobbyKind === "all"
          ? `${u.categoryLabel || "Models"}${u.teamName ? ` · ${u.teamName}` : ""}`
          : (u.teamName || u.categoryLabel || "");
      if (grpLabel && grpLabel !== lastGroup) {
        lastGroup = grpLabel;
        const hdr = document.createElement("div");
        hdr.className = "group-hdr";
        hdr.textContent = grpLabel;
        frag.appendChild(hdr);
      }
      const row = document.createElement("div");
      row.className = `list-row with-thumb${u.spineKey === state.lobbyActiveId ? " active" : ""}`;
      row.dataset.id = u.spineKey;
      const catText = u.categoryLabel || "";
      const subParts = [];
      if (u.teamName) subParts.push(u.teamName);
      if (u.variantTitle && u.variantTitle !== u.teamName) subParts.push(u.variantTitle);
      if (!subParts.length && catText) subParts.push(catText);
      const subStr = subParts.join(" · ");
      const thumbHtml = u.thumbKey
        ? `<img crossorigin="anonymous" class="row-thumb" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(u.thumbKey)}" alt="" />`
        : `<div class="row-thumb empty">•</div>`;
      row.innerHTML = `
        ${thumbHtml}
        <div class="lr-body">
          <div class="lr-top">
            <span class="lr-title">${escapeHtml(u.title)}</span>
          </div>
          ${subStr ? `<div class="lr-sub">${escapeHtml(subStr)}</div>` : ""}
        </div>
      `;
      row.addEventListener("click", () => selectLobbyUnit(u));
      frag.appendChild(row);
    });
    if (list.length > limit) {
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "btn tiny";
      moreBtn.style.cssText = "width:100%;margin:8px 0 4px;";
      moreBtn.textContent = _uiText("lobby.loadMore", "Load more ({count} remaining)", { count: list.length - limit });
      moreBtn.addEventListener("click", () => {
        const nextLimit = limit + 120;
        state.lobbyLimit = nextLimit;
        if (window.GGXCloud) {
          const batchKeys = list.slice(limit, nextLimit).map((u) => u.thumbKey).filter(Boolean);
          if (batchKeys.length) {
            window.GGXCloud.preloadImages(batchKeys).finally(renderLobbyList);
            return;
          }
        }
        renderLobbyList();
      });
      frag.appendChild(moreBtn);
    }
    wrap.appendChild(frag);
  }

  function _stopLobbyTypewriter() {
    if (state.lobbyTypewriterTimer) {
      cancelAnimationFrame(state.lobbyTypewriterTimer);
      state.lobbyTypewriterTimer = null;
    }
    state.lobbyTypewriterSpans = null;
  }

  function _finishLobbyTypewriter() {
    _stopLobbyTypewriter();
    state.lobbyTypewriterDone = true;
    const el = $("#lobby-speech-text");
    if (el) el.textContent = state.lobbyTypewriterFullText || "";
  }

  function _startLobbyTypewriter(fullText) {
    _stopLobbyTypewriter();
    const txt = String(fullText ?? "").replace(/\r\n/g, "\n");
    state.lobbyTypewriterFullText = txt;
    const el = $("#lobby-speech-text");
    if (!el) return;
    const chars = Array.from(txt);
    if (chars.length <= 2) {
      state.lobbyTypewriterDone = true;
      el.textContent = txt;
      return;
    }
    state.lobbyTypewriterDone = false;
    el.innerHTML = "";
    const frag = document.createDocumentFragment();
    const spans = chars.map((ch) => {
      const sp = document.createElement("span");
      sp.className = "adv-ch";
      sp.textContent = ch;
      frag.appendChild(sp);
      return sp;
    });
    el.appendChild(frag);
    state.lobbyTypewriterSpans = spans;

    const charsPerSec = 48;
    const startTs = performance.now();
    let shown = 0;
    const tick = (now) => {
      if (state.lobbyTypewriterDone || state.lobbyTypewriterSpans !== spans) return;
      const target = Math.min(spans.length, Math.max(1, Math.floor(((now - startTs) / 1000) * charsPerSec) + 1));
      while (shown < target) {
        spans[shown].classList.add("show");
        shown++;
      }
      if (shown >= spans.length) {
        state.lobbyTypewriterTimer = null;
        state.lobbyTypewriterDone = true;
        return;
      }
      state.lobbyTypewriterTimer = requestAnimationFrame(tick);
    };
    state.lobbyTypewriterTimer = requestAnimationFrame(tick);
  }

  function _applyLobbyBackground(unit, overrideBgKey = "") {
    const bgSel = $("#lobby-bg-select");
    const bgImg = $("#lobby-bg-img");
    const showBg = _isStandingLobbyKind(unit);
    if (bgSel) bgSel.classList.toggle("hidden", !showBg);
    if (!showBg) {
      bgImg?.classList.remove("visible");
      bgImg?.removeAttribute("src");
      return;
    }
    const targetBg = overrideBgKey || state.lobbyBgKey || unit.defaultBgKey || (state.index?.homeBackgrounds?.[0]?.key || "");
    if (targetBg) {
      state.lobbyBgKey = targetBg;
      if (bgSel) bgSel.value = targetBg;
      if (bgImg) {
        bgImg.src = `${window.GGXCloud.imgUrl(targetBg)}`;
        bgImg.classList.add("visible");
      }
    }
  }

  function _renderLobbySpeechButtons(unit) {
    const wrap = $("#lobby-speech-buttons");
    const meta = $("#lobby-speech-meta");
    if (!wrap) return;
    wrap.innerHTML = "";
    const speeches = unit.speeches || [];
    if (!speeches.length) {
      if (meta) meta.textContent = _uiText("lobby.cycleMotions", "{title} · Click stage to cycle motions", { title: unit.title });
      lobbyStage.animations.forEach((aname) => {
        const b = document.createElement("button");
        b.className = "lobby-speech-btn";
        b.textContent = aname;
        b.addEventListener("click", () => {
          if (/In$/i.test(aname)) lobbyStage.playOnceThenLoop(aname, "IdlingLoop");
          else lobbyStage.setAnimation(aname, true);
        });
        wrap.appendChild(b);
      });
      return;
    }
    if (meta) meta.textContent = _uiText("lobby.interactiveSpeeches", "{count} interactive speeches · Click character on stage to react", { count: speeches.length });
    speeches.forEach((sp) => {
      const btn = document.createElement("button");
      btn.className = `lobby-speech-btn${sp.category === "motion" ? " motion" : ""}`;
      btn.dataset.speechId = String(sp.id);
      btn.textContent = sp.label;
      btn.title = sp.text || sp.label;
      btn.addEventListener("click", () => triggerLobbySpeech(unit, sp));
      wrap.appendChild(btn);
    });
  }

  function _clearLobbyTimers() {
    if (state.lobbyIdleTimer) {
      clearTimeout(state.lobbyIdleTimer);
      state.lobbyIdleTimer = null;
    }
    if (state.lobbyHideTimer) {
      clearTimeout(state.lobbyHideTimer);
      state.lobbyHideTimer = null;
    }
  }

  function _scheduleLobbyIdleSpeech(unit) {
    if (state.lobbyIdleTimer) {
      clearTimeout(state.lobbyIdleTimer);
      state.lobbyIdleTimer = null;
    }
    if (!unit || !unit.speeches || !unit.speeches.length) return;
    const delayMs = 15000 + Math.round(Math.random() * 6000);
    state.lobbyIdleTimer = setTimeout(() => {
      state.lobbyIdleTimer = null;
      if (!$("#pane-lobby")?.classList.contains("active")) return;
      if (state.lobbyActiveId !== unit.spineKey) return;
      if (lobbyAudio.isPlaying) return;
      const idlePool = unit.speeches.filter((s) => s.category === "idle" || s.category === "normal");
      const pick = idlePool.length ? idlePool[Math.floor(Math.random() * idlePool.length)] : unit.speeches[0];
      if (pick) triggerLobbySpeech(unit, pick, "Character1");
    }, delayMs);
  }

  function _positionLobbySpeechBox(unit, actorSlot = "Character1") {
    const box = $("#lobby-speech-box");
    if (!box) return;
    const isBubble = !_isStandingLobbyKind(unit);
    box.classList.toggle("mode-bubble", isBubble);
    box.classList.toggle("mode-standing", !isBubble);
    box.classList.remove("tail-left", "tail-right", "dir-left-top", "dir-right-top", "dir-left-bottom", "dir-right-bottom");
    if (!isBubble) {
      box.style.left = "";
      box.style.top = "";
      box.style.maxWidth = "";
      return;
    }
    const anchor = lobbyStage.projectLobbySpeechAnchor(actorSlot);
    const leftPct = anchor ? anchor.leftPct : 38;
    const topPct = anchor ? anchor.topPct : 36;
    const tailSide = anchor ? anchor.tailDir : "right";
    const dir = anchor ? anchor.dir : "right-top";
    const maxAvailPct =
      tailSide === "right"
        ? Math.max(24, Math.min(48, leftPct - 3.2))
        : Math.max(24, Math.min(48, 96.8 - leftPct));
    box.style.left = `${leftPct.toFixed(2)}%`;
    box.style.top = `${topPct.toFixed(2)}%`;
    box.style.maxWidth = `min(${maxAvailPct.toFixed(1)}%, 560px)`;
    box.classList.add(`dir-${dir}`);
  }

  function _showLobbySpeechBox(unit, actorSlot = "Character1") {
    const box = $("#lobby-speech-box");
    if (!box) return;
    _positionLobbySpeechBox(unit, actorSlot);
    box.classList.remove("hidden", "no-trans");
    void box.offsetWidth;
    box.classList.add("is-visible");
  }

  function _hideLobbySpeechBox(immediate = false) {
    const box = $("#lobby-speech-box");
    if (!box) return;
    if (immediate) {
      box.classList.add("no-trans");
      box.classList.remove("is-visible");
      void box.offsetWidth;
      box.classList.remove("no-trans");
    } else {
      box.classList.remove("is-visible");
    }
  }

  function _detectLobbyTapZone(clientX, clientY) {
    const canvas = $("#lobby-canvas");
    const skel = lobbyStage.skeleton;
    const cam = lobbyStage.renderer?.camera;
    if (!canvas || !skel || !cam || !cam.viewportWidth || !cam.viewportHeight) return 0;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return 0;
    const fx = (clientX - rect.left) / rect.width - 0.5;
    const fy = 0.5 - (clientY - rect.top) / rect.height;
    const wx = cam.position.x + fx * cam.viewportWidth * cam.zoom;
    const wy = cam.position.y + fy * cam.viewportHeight * cam.zoom;
    let bestZone = 0;
    let bestDist = Infinity;
    for (let z = 1; z <= 3; z++) {
      const b = skel.findBone(`tap_point_c_${z}`);
      if (!b || !isFinite(b.worldX) || !isFinite(b.worldY)) continue;
      const d = Math.hypot(wx - b.worldX, wy - b.worldY);
      if (d < bestDist) {
        bestDist = d;
        bestZone = z;
      }
    }
    return bestDist <= 420 ? bestZone : 0;
  }

  async function selectLobbyUnit(unit, opts = {}) {
    if (!unit) return;
    const staticImg = $("#lobby-static-art");
    const canvasEl = $("#lobby-canvas");
    const tapModeEl = $("#lobby-tap-mode");
    const expectedImgKey = unit.imageKey || unit.spineKey;
    const isAlreadyShown = unit.isStaticArt
      ? Boolean(staticImg && !staticImg.classList.contains("hidden") && staticImg.dataset.key === expectedImgKey)
      : Boolean(lobbyStage.skeleton || lobbyStage.multiActors?.length || state.lobbyLoadingId === unit.spineKey);
    if (!opts.force && state.lobbyActiveId === unit.spineKey && isAlreadyShown) {
      $$("#lobby-list .list-row").forEach((r) => r.classList.toggle("active", r.dataset.id === unit.spineKey));
      return;
    }

    state.lobbySpeechToken++;
    _clearLobbyTimers();
    lobbyAudio.stop();
    _stopLobbyTypewriter();
    state.lobbyActiveId = unit.spineKey;
    state.lobbyLoadingId = unit.spineKey;
    state.lobbyLastSpeech = null;
    state.lobbyLastActorSlot = "Character1";
    state.lobbyTapIndices = {};
    $$("#lobby-list .list-row").forEach((r) => r.classList.toggle("active", r.dataset.id === unit.spineKey));

    $("#lobby-active-title").textContent = unit.title;
    const spBox = $("#lobby-speech-box");
    if (spBox) {
      _hideLobbySpeechBox(true);
      spBox.classList.toggle("mode-bubble", !_isStandingLobbyKind(unit));
      spBox.classList.toggle("mode-standing", _isStandingLobbyKind(unit));
    }
    $("#lobby-error")?.classList.add("hidden");
    _applyLobbyBackground(unit, opts.bgKey || "");

    const tok = state.lobbySpeechToken;
    if (unit.isStaticArt) {
      state.lobbyLoadingId = "";
      lobbyStage.stopLoop();
      lobbyStage.clear();
      canvasEl?.classList.add("hidden");
      tapModeEl?.classList.add("hidden");
      if (staticImg) {
        staticImg.dataset.key = expectedImgKey;
        staticImg.src = `${window.GGXCloud.imgUrl(expectedImgKey)}`;
        staticImg.alt = unit.title || "";
        staticImg.classList.remove("hidden");
      }
      const spBtns = $("#lobby-speech-buttons");
      if (spBtns) spBtns.innerHTML = "";
      const meta = $("#lobby-speech-meta");
      if (meta) {
        const subLbl = [unit.teamName, unit.categoryLabel || "Static Artwork"].filter(Boolean).join(" · ");
        meta.textContent = `${unit.title}${subLbl ? ` · ${subLbl}` : ""} · Static Artwork (Non-interactive)`;
      }
      return;
    }

    if (staticImg) {
      staticImg.classList.add("hidden");
      staticImg.removeAttribute("src");
      delete staticImg.dataset.key;
    }
    canvasEl?.classList.remove("hidden");
    tapModeEl?.classList.remove("hidden");
    lobbyStage.startLoop();

    try {
      const fMode = _isStandingLobbyKind(unit) ? "lobby" : "wide16x9";
      await lobbyStage.load(unit.spineKey, { frameMode: fMode });
      if (tok !== state.lobbySpeechToken) return;
      const idleAnim =
        lobbyStage._resolveAnimationName("IdlingLoop") ||
        lobbyStage._resolveAnimationName("Normal") ||
        lobbyStage._resolveAnimationName("Animation_1_Loop") ||
        lobbyStage.animations[0] ||
        "";
      if (idleAnim) lobbyStage.setAnimation(idleAnim, true);
      lobbyStage.fitCamera(fMode);
      requestAnimationFrame(() => {
        if (tok === state.lobbySpeechToken) {
          lobbyStage.resize();
          lobbyStage.fitCamera(fMode);
        }
      });
      lobbyStage.cameraLocked = true;
      lobbyStage.lipSyncAllowed = _isStandingLobbyKind(unit);
      _renderLobbySpeechButtons(unit);

      if (opts.greet === true) {
        const greetSp = unit.speeches.find((s) => s.category === "normal") || unit.speeches[0];
        if (greetSp) triggerLobbySpeech(unit, greetSp, "Character1");
      } else {
        _scheduleLobbyIdleSpeech(unit);
      }
    } catch (err) {
      if (tok !== state.lobbySpeechToken) return;
      const errEl = $("#lobby-error");
      if (errEl) {
        errEl.textContent = `Could not load ${unit.spineKey}: ${err.message}`;
        errEl.classList.remove("hidden");
      }
    } finally {
      if (tok === state.lobbySpeechToken) state.lobbyLoadingId = "";
    }
  }

  async function triggerLobbySpeech(unit, speech, actorSlot = "Character1") {
    if (!unit || !speech) return;
    const tok = ++state.lobbySpeechToken;
    _clearLobbyTimers();
    lobbyAudio.stop();
    state.lobbyLastSpeech = speech;
    state.lobbyLastActorSlot = actorSlot;

    $$("#lobby-speech-buttons .lobby-speech-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.speechId === String(speech.id))
    );

    if (lobbyStage.multiActors?.length) {
      lobbyStage.multiActors.forEach((a) => {
        a.spec.isSpeaker = a.spec.slot === actorSlot;
        if (a.spec.isSpeaker && _isStandingLobbyKind(unit)) {
          const mood = speech.category === "motion"
            ? lobbyStage._resolveAnimInList(a.animations, "Delighted") || lobbyStage._resolveAnimInList(a.animations, "Shy")
            : lobbyStage._resolveAnimInList(a.animations, "Normal");
          if (mood) {
            a.currentAnim = mood;
            a.animState.setAnimation(0, mood, true);
          }
        }
      });
    } else if (speech.anim && lobbyStage.playOnceThenLoop(speech.anim, "IdlingLoop")) {
      // Camera motion plays once and smoothly returns to IdlingLoop
    } else if (_isStandingLobbyKind(unit)) {
      const moodAnim =
        speech.category === "motion"
          ? lobbyStage._resolveAnimationName("Delighted") || lobbyStage._resolveAnimationName("Shy")
          : lobbyStage._resolveAnimationName("Normal");
      if (moodAnim) lobbyStage.setAnimation(moodAnim, true);
    }

    _showLobbySpeechBox(unit, actorSlot);

    const phrases = Array.isArray(speech.phrases) && speech.phrases.length
      ? speech.phrases
      : (speech.text ? [speech.text] : []);
    const clips = speech.audioKeys || [];
    const steps = Math.max(1, clips.length);
    let hadVoice = false;
    let lastShownPhrase = "";

    for (let i = 0; i < steps; i++) {
      if (tok !== state.lobbySpeechToken) return;
      const phrase = i < phrases.length ? (phrases[i] || "") : (i === 0 ? (speech.text || "") : "");
      if (phrase && phrase !== lastShownPhrase) {
        lastShownPhrase = phrase;
        _startLobbyTypewriter(phrase);
      }
      if (clips[i]) {
        hadVoice = true;
        await new Promise((resolve) => {
          lobbyAudio
            .playUrl(`${window.GGXCloud.audioUrl(clips[i])}`, resolve, false)
            .catch(() => resolve());
        });
      }
    }
    if (tok !== state.lobbySpeechToken) return;
    const lingerMs = hadVoice ? 2400 : 3800;
    state.lobbyHideTimer = setTimeout(() => {
      state.lobbyHideTimer = null;
      if (tok !== state.lobbySpeechToken) return;
      _hideLobbySpeechBox(false);
      _scheduleLobbyIdleSpeech(unit);
    }, lingerMs);
  }

  function _spawnLobbyRipple(clientX, clientY) {
    const layer = $("#lobby-ripple-layer");
    if (!layer) return;
    const rect = layer.getBoundingClientRect();
    const rip = document.createElement("div");
    rip.className = "lobby-tap-ripple";
    rip.style.left = `${clientX - rect.left}px`;
    rip.style.top = `${clientY - rect.top}px`;
    layer.appendChild(rip);
    setTimeout(() => rip.remove(), 600);
  }

  $("#lobby-stage")?.addEventListener(
    "click",
    (e) => {
      const stg = $("#lobby-stage");
      if (stg && stg.classList.contains("ui-hidden")) {
        stg.classList.remove("ui-hidden");
        $("#btn-lobby-hide-ui")?.classList.remove("active");
        e.stopPropagation();
        e.preventDefault();
      }
    },
    true
  );

  $("#lobby-canvas").addEventListener("click", (e) => {
    const stg = $("#lobby-stage");
    if (stg && stg.classList.contains("ui-hidden")) {
      stg.classList.remove("ui-hidden");
      $("#btn-lobby-hide-ui")?.classList.remove("active");
      return;
    }
    _spawnLobbyRipple(e.clientX, e.clientY);
    const activeUnit = _findLobbyUnit(state.lobbyActiveId) || {
      spineKey: state.lobbyActiveId,
      kind: "sbc",
      title: $("#lobby-active-title")?.textContent || state.lobbyActiveId,
      speaker: $("#lobby-active-title")?.textContent || state.lobbyActiveId,
      speeches: [],
    };
    const actorSlot = "Character1";

    const speeches = activeUnit.speeches || [];
    if (!speeches.length) {
      const anims = lobbyStage.animations || [];
      if (anims.length) {
        const curIdx = Math.max(0, anims.indexOf(lobbyStage.currentAnim));
        const nextAnim = anims[(curIdx + 1) % anims.length];
        if (/In$/i.test(nextAnim)) lobbyStage.playOnceThenLoop(nextAnim, "IdlingLoop");
        else lobbyStage.setAnimation(nextAnim, true);
        $("#lobby-speech-meta").textContent = `${activeUnit.spineKey} · Playing ${nextAnim}`;
      }
      return;
    }

    const mode = state.lobbyTapMode || "all";
    const zone = _detectLobbyTapZone(e.clientX, e.clientY);
    let pool = [];
    if (zone >= 1 && mode === "all") {
      const zoneSpType = zone + 1;
      pool = speeches.filter((s) => s.speechType === zoneSpType || s.motionKey === `HomeMotion${zone * 2 - 1}`);
    }
    if (!pool.length) {
      pool = speeches;
      if (mode === "motion") pool = speeches.filter((s) => s.category === "motion");
      else if (mode === "normal") pool = speeches.filter((s) => s.category === "normal" || s.category === "idle");
      else if (mode === "seasonal") pool = speeches.filter((s) => s.category === "seasonal" || s.category === "birthday");
      if (!pool.length) pool = speeches;
    }

    const tapKey = `${activeUnit.spineKey}:${mode}:${zone}`;
    const idx = state.lobbyTapIndices[tapKey] || 0;
    const picked = pool[idx % pool.length];
    state.lobbyTapIndices[tapKey] = (idx + 1) % pool.length;
    triggerLobbySpeech(activeUnit, picked, actorSlot);
  });

  $("#lobby-speech-box").addEventListener("click", () => {
    if (!state.lobbyTypewriterDone) {
      _finishLobbyTypewriter();
    } else {
      _hideLobbySpeechBox(false);
      _scheduleLobbyIdleSpeech(_findLobbyUnit(state.lobbyActiveId));
    }
  });
  $("#lobby-search").addEventListener("input", _debounce((e) => {
    state.lobbySearch = e.target.value;
    state.lobbyLimit = 120;
    renderLobbyList();
  }, 140));
  $("#lobby-filters")?.addEventListener("change", (e) => {
    state.lobbyKind = e.target.value || "all";
    state.lobbyLimit = 120;
    renderLobbyList();
  });
  $("#lobby-tap-mode").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    state.lobbyTapMode = chip.dataset.mode;
    $$("#lobby-tap-mode .chip").forEach((c) => c.classList.toggle("active", c === chip));
  });
  $("#lobby-bg-select").addEventListener("change", (e) => {
    state.lobbyBgKey = e.target.value;
    const unit = _findLobbyUnit(state.lobbyActiveId);
    if (unit) _applyLobbyBackground(unit, state.lobbyBgKey);
  });
  $("#lobby-bgm-select").addEventListener("change", (e) => {
    state.lobbyBgmKey = e.target.value;
    if (!state.lobbyBgmKey) {
      gameBgmPlayer.stop();
    } else if (gameBgmPlayer._isPlaying || state.lobbyBgmKey) {
      const meta = (state.index?.bgm || []).find((b) => b.key === state.lobbyBgmKey);
      if (meta) gameBgmPlayer.playTrack(meta, state.index.bgm);
    }
  });
  $("#btn-lobby-bgm-toggle").addEventListener("click", () => {
    if (!state.lobbyBgmKey) {
      const sel = $("#lobby-bgm-select");
      if (sel && sel.options.length > 1) {
        sel.selectedIndex = 1;
        state.lobbyBgmKey = sel.value;
      }
    }
    if (!state.lobbyBgmKey) return;
    const meta = (state.index?.bgm || []).find((b) => b.key === state.lobbyBgmKey);
    if (gameBgmPlayer._track?.key !== state.lobbyBgmKey) {
      if (meta) gameBgmPlayer.playTrack(meta, state.index.bgm);
    } else {
      gameBgmPlayer.togglePlayPause();
    }
  });
  $("#btn-lobby-save").addEventListener("click", () => {
    try {
      sessionStorage.setItem(
        "ggx_lobby_preset",
        JSON.stringify({
          spineKey: state.lobbyActiveId,
          bgKey: state.lobbyBgKey,
          bgmKey: state.lobbyBgmKey,
        })
      );
      const btn = $("#btn-lobby-save");
      btn.textContent = _uiText("lobby.saved", "Saved!");
      setTimeout(() => (btn.textContent = _uiText("lobby.setActive", "Set Active")), 1200);
    } catch (_) {}
  });
  $("#btn-lobby-hide-ui").addEventListener("click", () => {
    const stg = $("#lobby-stage");
    const hid = stg.classList.toggle("ui-hidden");
    $("#btn-lobby-hide-ui").classList.toggle("active", hid);
  });
  $("#btn-lobby-shot")?.addEventListener("click", () => {
    const activeUnit = _findLobbyUnit(state.lobbyActiveId);
    if (activeUnit?.isStaticArt && (activeUnit.imageKey || activeUnit.spineKey)) {
      const imgKey = activeUnit.imageKey || activeUnit.spineKey;
      downloadCachedAsset(`${window.GGXCloud.imgUrl(imgKey)}`, nativeNameFromKey(imgKey, ".png"), {
        key: imgKey,
        kind: "image",
      });
      return;
    }
    const clean = (state.lobbyActiveId || "lobby").replace(/[^A-Za-z0-9_-]+/g, "_");
    captureStageNative1080({
      stage: lobbyStage,
      stageEl: $("#lobby-stage"),
      bgImgEl: $("#lobby-bg-img"),
      bgMode: "zartum",
      filename: `${clean}.png`,
      includeCockpits: false,
    });
  });
  $("#btn-lobby-fs").addEventListener("click", () => toggleFullscreen($("#lobby-stage")));
  $("#btn-lobby-fs-inner").addEventListener("click", () => toggleFullscreen($("#lobby-stage")));

  // ==================== 3B. COLLECTIBLES ARCHIVE ====================
  let collectiblesObserver = null;

  function openCollectibleLightbox(col) {
    openLightbox({
      kind: "image",
      title: col.title,
      subtitle: col.description ? `${col.subLabel} — ${col.description}` : col.subLabel,
      key: col.key,
      group: "collectible",
      baseId: col.baseId || "",
      nativeName: col.nativeName,
      url: `${window.GGXCloud.imgUrl(col.key)}`,
    });
  }

  // Collectibles are now unified into Gallery (single-layer category: "collectibles").
  function renderCollectibles() {
    state.galleryGroup = "collectibles";
    renderGallery();
  }

  // ==================== 4. AUDIO ARCHIVE ====================
  function renderAudioArchive() {
    if (!state.index) return;
    renderBgmList();
    renderVoiceGroupList();
  }

  function _getFilteredBgmList() {
    if (!state.index?.bgm) return [];
    const q = state.bgmSearch.trim().toLowerCase();
    const cat = state.bgmCategory || "all";
    return state.index.bgm.filter((b) => {
      if (cat === "vocal" && !b.isVocal && b.category !== "vocal") return false;
      if (cat === "instrumental" && (b.isVocal || b.category === "vocal")) return false;
      if (!q) return true;
      return (
        b.title.toLowerCase().includes(q) ||
        (b.artist && b.artist.toLowerCase().includes(q)) ||
        b.key.toLowerCase().includes(q)
      );
    });
  }

  function _setBgmCategory(cat) {
    state.bgmCategory = cat || "all";
    $$("#bgm-category-chips .chip, #bgm-fs-cat-chips .chip").forEach((c) =>
      c.classList.toggle("active", c.dataset.cat === state.bgmCategory)
    );
    renderBgmList();
    if ($("#bgm-fs-overlay")?.classList.contains("open")) _renderBgmFsQueue();
  }

  function renderBgmList() {
    const list = _getFilteredBgmList();
    const bgmCnt = $("#bgm-count");
    if (bgmCnt) bgmCnt.textContent = list.length;
    const wrap = $("#bgm-list");
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    list.forEach((b, qIdx) => {
      const hasCover = Boolean(b.coverKey);
      const div = document.createElement("div");
      div.className = `list-row${hasCover ? " with-thumb" : ""}${gameBgmPlayer._track?.key === b.key ? " active" : ""}`;
      div.dataset.bgmKey = b.key;
      const coverHtml = hasCover
        ? `<img crossorigin="anonymous" class="row-thumb square" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(b.coverKey)}" alt="" />`
        : "";
      const isVoc = Boolean(b.isVocal || b.category === "vocal");
      const badgeHtml = isVoc
        ? `<span class="badge pink">${escapeHtml(_uiText("audio.vocal", "Vocal"))}</span>`
        : `<span class="badge ok">Inst</span>`;
      const durTxt = b.durationSec ? formatAudioTime(b.durationSec) : "";
      const subParts = [durTxt, b.artist || (isVoc ? _uiText("audio.vocalTrack", "Vocal Track") : _uiText("audio.instrumental", "Instrumental"))].filter(Boolean);
      div.innerHTML = `
        ${coverHtml}
        <div class="lr-body">
          <div class="lr-top">
            <span class="lr-title">♪ ${escapeHtml(b.title)}</span>
            ${badgeHtml}
          </div>
          <div class="lr-sub">${escapeHtml(subParts.join(" · "))}</div>
        </div>
      `;
      div.addEventListener("click", () => {
        gameBgmPlayer.playTrack(b, list, qIdx);
      });
      frag.appendChild(div);
    });
    wrap.appendChild(frag);
  }

  function renderVoiceGroupList() {
    const q = state.voiceGroupSearch.trim().toLowerCase();
    const bk = state.audioBank || "ALL";
    const groups = state.index.voiceGroups.filter((g) => {
      if (bk !== "ALL" && g.bucket !== bk) return false;
      if (!q) return true;
      return (
        g.label.toLowerCase().includes(q) ||
        g.bucket.toLowerCase().includes(q) ||
        g.groupId.toLowerCase().includes(q) ||
        g.tracks.some((t) => t.toLowerCase().includes(q))
      );
    });
    const vgCnt = $("#voice-group-count");
    if (vgCnt) vgCnt.textContent = groups.length;
    const wrap = $("#voice-group-list");
    wrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    const visible = groups.slice(0, state.voiceGroupLimit || 200);
    visible.forEach((g) => {
      const div = document.createElement("div");
      const active =
        state.activeVoiceGroup &&
        state.activeVoiceGroup.bucket === g.bucket &&
        state.activeVoiceGroup.groupId === g.groupId;
      div.className = `list-row${active ? " active" : ""}`;
      const bktName = _voiceBucketLabel(g.bucket);
      div.innerHTML = `
        <div class="lr-top">
          <span class="lr-title">${escapeHtml(g.label)}</span>
          <span class="badge">${g.count}</span>
        </div>
        <div class="lr-sub">${escapeHtml(bktName)}</div>
      `;
      div.addEventListener("click", () => selectVoiceGroup(g));
      frag.appendChild(div);
    });
    if (groups.length > visible.length) {
      const more = document.createElement("button");
      more.className = "btn tiny accent";
      more.style.margin = "6px auto";
      more.textContent = _uiText("audio.showMore", "Show More ({count} remaining)", { count: groups.length - visible.length });
      more.addEventListener("click", () => {
        state.voiceGroupLimit += 250;
        renderVoiceGroupList();
      });
      frag.appendChild(more);
    }
    wrap.appendChild(frag);
  }

  function selectVoiceGroup(g) {
    state.activeVoiceGroup = g;
    renderVoiceGroupList();
    $("#active-voice-group-title").textContent = `${g.label} (${g.tracks.length})`;
    const wrap = $("#voice-track-list");
    wrap.innerHTML = "";
    const subs = state.index.voiceSubtitles || {};
    const isSfxBucket = ["SE", "ASASE", "LocalSFX"].includes(g.bucket);
    const frag = document.createDocumentFragment();
    g.tracks.forEach((key) => {
      const div = document.createElement("div");
      div.className = "list-row";
      const file = key.split("/").pop().replace(/\.ogg$/i, "");
      const sub = subs[key];
      const title = sub?.title || file;
      const bktName = _voiceBucketLabel(g.bucket);
      div.innerHTML = `
        <div class="lr-top">
          <span class="lr-title">${isSfxBucket ? "⚡" : "▶"} ${escapeHtml(title)}</span>
          <span class="badge">${isSfxBucket ? "SFX" : escapeHtml(bktName)}</span>
        </div>
        <div class="lr-sub">${escapeHtml(sub?.text || file)}</div>
      `;
      div.addEventListener("click", () => {
        if (isSfxBucket) {
          gameSePlayer.playOneShot(key, `${g.label} — ${title}`);
        } else {
          gameVoicePlayer.play(key, `${g.label} — ${title}`, sub?.text || file);
        }
      });
      frag.appendChild(div);
    });
    wrap.appendChild(frag);
  }

  function formatAudioTime(sec) {
    if (!isFinite(sec) || sec < 0) return "00:00";
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function bindCustomAudioPlayer({ audioEl, playBtnEl, seekTrackEl, seekFillEl, seekThumbEl, timeEl, eqEl, loopBtnEl, muteBtnEl, volEl }) {
    if (!audioEl) return;
    const updateUi = () => {
      const playing = !audioEl.paused && !audioEl.ended && Boolean(audioEl.currentSrc || audioEl.src);
      if (playBtnEl) playBtnEl.textContent = playing ? "❚❚" : "▶";
      if (eqEl) eqEl.classList.toggle("playing", playing);
      const dur = isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
      const cur = isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      if (seekFillEl) seekFillEl.style.width = `${pct.toFixed(2)}%`;
      if (seekThumbEl) seekThumbEl.style.left = `${pct.toFixed(2)}%`;
      if (timeEl) timeEl.textContent = `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`;
    };

    if (playBtnEl) {
      playBtnEl.addEventListener("click", () => {
        if (!audioEl.currentSrc && !audioEl.src) return;
        if (audioEl.paused) audioEl.play().catch(() => {});
        else audioEl.pause();
      });
    }
    if (seekTrackEl) {
      let dragging = false;
      const seekAt = (clientX) => {
        if (!isFinite(audioEl.duration) || audioEl.duration <= 0) return;
        const rect = seekTrackEl.getBoundingClientRect();
        const frac = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
        audioEl.currentTime = frac * audioEl.duration;
        updateUi();
      };
      seekTrackEl.addEventListener("pointerdown", (e) => {
        dragging = true;
        seekAt(e.clientX);
      });
      window.addEventListener("pointermove", (e) => {
        if (dragging) seekAt(e.clientX);
      });
      window.addEventListener("pointerup", () => {
        dragging = false;
      });
    }
    if (loopBtnEl) {
      loopBtnEl.addEventListener("click", () => {
        audioEl.loop = !audioEl.loop;
        loopBtnEl.classList.toggle("active", audioEl.loop);
      });
    }
    if (muteBtnEl) {
      muteBtnEl.addEventListener("click", () => {
        audioEl.muted = !audioEl.muted;
        muteBtnEl.textContent = audioEl.muted ? "🔇" : "🔊";
      });
    }
    if (volEl) {
      audioEl.volume = parseFloat(volEl.value) || 0.9;
      volEl.addEventListener("input", () => {
        audioEl.volume = parseFloat(volEl.value) || 0;
        if (muteBtnEl) muteBtnEl.textContent = audioEl.muted || audioEl.volume === 0 ? "🔇" : "🔊";
      });
    }
    ["play", "pause", "ended", "timeupdate", "loadedmetadata", "emptied"].forEach((ev) => {
      audioEl.addEventListener(ev, updateUi);
    });
    updateUi();
  }

  bindCustomAudioPlayer({
    audioEl: $("#picker-preview-audio"),
    playBtnEl: $("#btn-picker-play"),
    seekTrackEl: $("#picker-seek-track"),
    seekFillEl: $("#picker-seek-fill"),
    timeEl: $("#picker-time"),
  });

  function _updateVoiceChannelUi() {
    const tEl = $("#voice-ch-title");
    const sEl = $("#voice-ch-sub");
    if (tEl) {
      tEl.textContent = gameVoicePlayer.isPlaying
        ? gameVoicePlayer.title
        : (gameVoicePlayer.title ? _uiText("audio.doneSuffix", "{title} (Done)", { title: gameVoicePlayer.title }) : _uiText("audio.idle", "Idle"));
    }
    if (sEl) sEl.textContent = gameVoicePlayer.sub || _uiText("audio.selectClipPlay", "Select a dialogue clip to play");
  }

  function _updateSfxChannelUi() {
    const tEl = $("#sfx-ch-title");
    const cEl = $("#sfx-ch-active");
    const mBtn = $("#btn-sfx-mute");
    if (tEl) tEl.textContent = gameSePlayer.lastTitle || _uiText("audio.sfxReady", "Ready (One-Shot Polyphonic)");
    if (cEl) cEl.textContent = _uiText("audio.sfxActive", "{count} active", { count: gameSePlayer._active.size });
    if (mBtn) mBtn.textContent = gameSePlayer._muted || gameSePlayer._volume === 0 ? "🔇" : "🔊";
  }

  function _renderBgmFsQueue() {
    const qWrap = $("#bgm-fs-queue");
    if (!qWrap || !state.index?.bgm?.length) return;
    const list = _getFilteredBgmList();
    const activeKey = gameBgmPlayer._track?.key || "";
    qWrap.innerHTML = "";
    const frag = document.createDocumentFragment();
    list.forEach((b, qIdx) => {
      const isVoc = Boolean(b.isVocal || b.category === "vocal");
      const subParts = [b.durationSec ? formatAudioTime(b.durationSec) : "", b.artist || (isVoc ? _uiText("audio.vocal", "Vocal") : _uiText("audio.instrumental", "Instrumental"))].filter(Boolean);
      const row = document.createElement("div");
      row.className = `bgm-fs-q-item${b.key === activeKey ? " active" : ""}`;
      row.dataset.bgmKey = b.key;
      row.innerHTML = `
        ${b.coverKey ? `<img crossorigin="anonymous" class="bgm-fs-q-thumb" loading="lazy" decoding="async" src="${window.GGXCloud.imgUrl(b.coverKey)}" alt="" />` : `<div class="bgm-fs-q-thumb empty">♪</div>`}
        <div class="bgm-fs-q-meta">
          <div class="bgm-fs-q-title">${escapeHtml(b.title)}</div>
          <div class="bgm-fs-q-sub">${escapeHtml(subParts.join(" · "))}</div>
        </div>
      `;
      row.addEventListener("click", () => gameBgmPlayer.playTrack(b, list, qIdx));
      frag.appendChild(row);
    });
    qWrap.appendChild(frag);
  }

  let _bgmFsCloseTimer = null;
  let _bgmFsOpenRaf = 0;

  function openBgmFullscreen() {
    const ov = $("#bgm-fs-overlay");
    if (!ov) return;
    if (_bgmFsCloseTimer) {
      clearTimeout(_bgmFsCloseTimer);
      _bgmFsCloseTimer = null;
    }
    if (_bgmFsOpenRaf) {
      cancelAnimationFrame(_bgmFsOpenRaf);
      _bgmFsOpenRaf = 0;
    }
    if (!gameBgmPlayer._track && state.index?.bgm?.length) {
      gameBgmPlayer.playTrack(state.index.bgm[0], state.index.bgm, 0);
    }
    _renderBgmFsQueue();
    _updateBgmDeckUi();
    const wasHidden = ov.classList.contains("hidden");
    if (wasHidden) {
      ov.classList.remove("open");
      ov.classList.remove("hidden");
      void ov.offsetWidth;
    }
    _bgmFsOpenRaf = requestAnimationFrame(() => {
      _bgmFsOpenRaf = requestAnimationFrame(() => {
        _bgmFsOpenRaf = 0;
        if (!ov.classList.contains("hidden")) ov.classList.add("open");
      });
    });
  }

  function closeBgmFullscreen() {
    const ov = $("#bgm-fs-overlay");
    if (!ov || ov.classList.contains("hidden")) return;
    if (_bgmFsOpenRaf) {
      cancelAnimationFrame(_bgmFsOpenRaf);
      _bgmFsOpenRaf = 0;
    }
    if (_bgmFsCloseTimer) {
      clearTimeout(_bgmFsCloseTimer);
      _bgmFsCloseTimer = null;
    }
    ov.classList.remove("open");
    const finishClose = () => {
      if (_bgmFsCloseTimer) {
        clearTimeout(_bgmFsCloseTimer);
        _bgmFsCloseTimer = null;
      }
      if (!ov.classList.contains("open")) ov.classList.add("hidden");
    };
    const onEnd = (ev) => {
      if (ev.target !== ov || (ev.propertyName !== "opacity" && ev.propertyName !== "transform")) return;
      ov.removeEventListener("transitionend", onEnd);
      finishClose();
    };
    ov.addEventListener("transitionend", onEnd);
    _bgmFsCloseTimer = setTimeout(() => {
      ov.removeEventListener("transitionend", onEnd);
      finishClose();
    }, 340);
  }

  let _bgmDomCache = null;
  let _bgmLastTrackKey = "__init__";
  let _bgmLastTimeStr = "";
  let _bgmLastPctStr = "";
  let _bgmMeterRaf = 0;
  let _bgmMeterLastTs = 0;

  function _getBgmDom() {
    if (_bgmDomCache) return _bgmDomCache;
    _bgmDomCache = {
      playBtn: $("#btn-deck-play"),
      fsPlayBtn: $("#btn-bgm-fs-play"),
      eqEl: $("#deck-eq"),
      fsEqEl: $("#bgm-fs-eq"),
      titleEl: $("#deck-title"),
      fsTitleEl: $("#bgm-fs-title"),
      artistEl: $("#bgm-fs-artist"),
      catBadge: $("#bgm-fs-cat-badge"),
      covEl: $("#bgm-deck-cover"),
      fsCovEl: $("#bgm-fs-cover"),
      fsCovEmpty: $("#bgm-fs-cover-empty"),
      fsArtHint: $("#bgm-fs-art-hint"),
      fsBgImg: $("#bgm-fs-backdrop-img"),
      loopBadge: $("#bgm-loop-badge"),
      fsLoopBadge: $("#bgm-fs-loop-badge"),
      loopRange: $("#deck-loop-range"),
      fsLoopRange: $("#bgm-fs-loop-range"),
      timeEl: $("#deck-time"),
      fsTimeEl: $("#bgm-fs-time"),
      fillEl: $("#deck-seek-fill"),
      fsFillEl: $("#bgm-fs-seek-fill"),
      thumbEl: $("#deck-seek-thumb"),
      fsThumbEl: $("#bgm-fs-seek-thumb"),
      loopBtn: $("#btn-deck-loop"),
      fsLoopBtn: $("#btn-bgm-fs-loop"),
      muteBtn: $("#btn-deck-mute"),
      fsMuteBtn: $("#btn-bgm-fs-mute"),
      lbyBtn: $("#btn-lobby-bgm-toggle"),
      fsVol: $("#rng-bgm-fs-vol"),
      fsOverlay: $("#bgm-fs-overlay"),
    };
    return _bgmDomCache;
  }

  function _updateBgmProgressOnly(force = false) {
    const d = _getBgmDom();
    const dur = gameBgmPlayer.getDuration();
    const cur = gameBgmPlayer.getCurrentTime();
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    const pctStr = `${pct.toFixed(2)}%`;
    const timeStr = `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`;
    if (force || pctStr !== _bgmLastPctStr) {
      _bgmLastPctStr = pctStr;
      if (d.fillEl) d.fillEl.style.width = pctStr;
      if (d.fsFillEl) d.fsFillEl.style.width = pctStr;
      if (d.thumbEl) d.thumbEl.style.left = pctStr;
      if (d.fsThumbEl) d.fsThumbEl.style.left = pctStr;
    }
    if (force || timeStr !== _bgmLastTimeStr) {
      _bgmLastTimeStr = timeStr;
      if (d.timeEl) d.timeEl.textContent = timeStr;
      if (d.fsTimeEl) d.fsTimeEl.textContent = timeStr;
    }
  }

  function _stopBgmMeterLoop() {
    if (_bgmMeterRaf) {
      cancelAnimationFrame(_bgmMeterRaf);
      _bgmMeterRaf = 0;
    }
  }

  function _syncBgmMeterLoop() {
    if (!gameBgmPlayer._isPlaying || document.hidden) {
      _stopBgmMeterLoop();
      return;
    }
    if (_bgmMeterRaf) return;
    _bgmMeterLastTs = 0;
    const step = (now) => {
      _bgmMeterRaf = 0;
      if (!gameBgmPlayer._isPlaying || document.hidden) return;
      const d = _getBgmDom();
      const fsOpen = Boolean(d.fsOverlay && d.fsOverlay.classList.contains("open"));
      const minInterval = fsOpen ? 50 : 140;
      if (now - _bgmMeterLastTs >= minInterval) {
        _bgmMeterLastTs = now;
        _updateBgmProgressOnly(false);
      }
      _bgmMeterRaf = requestAnimationFrame(step);
    };
    _bgmMeterRaf = requestAnimationFrame(step);
  }

  function _updateBgmDeckUi() {
    const tr = gameBgmPlayer._track;
    const d = _getBgmDom();
    const volStr = String(gameBgmPlayer._volume ?? 0.8);
    if (d.fsVol && Math.abs(parseFloat(d.fsVol.value) - gameBgmPlayer._volume) > 0.01) {
      d.fsVol.value = volStr;
      _syncRangeFill(d.fsVol);
    }

    const iconPlay = gameBgmPlayer._isPlaying ? "❚❚" : "▶";
    const muteIco = gameBgmPlayer._muted || gameBgmPlayer._volume === 0 ? "🔇" : "🔊";
    if (d.playBtn) d.playBtn.textContent = iconPlay;
    if (d.fsPlayBtn) d.fsPlayBtn.textContent = iconPlay;
    if (d.eqEl) d.eqEl.classList.toggle("playing", gameBgmPlayer._isPlaying);
    if (d.fsEqEl) d.fsEqEl.classList.toggle("playing", gameBgmPlayer._isPlaying);
    if (d.lbyBtn) d.lbyBtn.classList.toggle("accent", gameBgmPlayer._isPlaying);
    if (d.loopBtn) d.loopBtn.classList.toggle("active", gameBgmPlayer._gameLoop);
    if (d.fsLoopBtn) d.fsLoopBtn.classList.toggle("active", gameBgmPlayer._gameLoop);
    if (d.muteBtn) d.muteBtn.textContent = muteIco;
    if (d.fsMuteBtn) d.fsMuteBtn.textContent = muteIco;

    const titleText = tr ? tr.title : _uiText("audio.noBgm", "No BGM track selected");
    if (d.titleEl) d.titleEl.textContent = titleText;
    if (d.fsTitleEl) d.fsTitleEl.textContent = titleText;

    if (d.artistEl) {
      d.artistEl.textContent = tr?.artist || "";
      d.artistEl.classList.toggle("hidden", !(tr && tr.artist));
    }
    if (d.catBadge) {
      const isVoc = Boolean(tr && (tr.isVocal || tr.category === "vocal"));
      d.catBadge.textContent = tr ? (isVoc ? _uiText("audio.vocalUpper", "VOCAL") : _uiText("audio.instUpper", "INSTRUMENTAL")) : "";
      d.catBadge.className = `badge ${isVoc ? "pink" : "ok"}${tr ? "" : " hidden"}`;
    }

    const covUrl = tr?.coverKey ? `${window.GGXCloud.imgUrl(tr.coverKey)}` : "";
    [d.covEl, d.fsCovEl, d.fsBgImg].forEach((img) => {
      if (!img) return;
      if (covUrl) {
        if (img.getAttribute("src") !== covUrl) img.src = covUrl;
        img.classList.remove("hidden");
      } else {
        img.classList.add("hidden");
      }
    });
    if (d.fsCovEmpty) d.fsCovEmpty.classList.toggle("hidden", Boolean(covUrl));
    if (d.fsArtHint) d.fsArtHint.classList.toggle("hidden", !covUrl);

    const trackKey = tr ? tr.key : "";
    if (trackKey !== _bgmLastTrackKey) {
      _bgmLastTrackKey = trackKey;
      $$("#bgm-list .list-row").forEach((r) => r.classList.toggle("active", Boolean(trackKey && r.dataset.bgmKey === trackKey)));
      $$("#bgm-fs-queue .bgm-fs-q-item").forEach((r) => {
        r.classList.toggle("active", Boolean(trackKey && r.dataset.bgmKey === trackKey));
      });
    }

    _updateBgmProgressOnly(true);

    const dur = gameBgmPlayer.getDuration();
    const ls = Number(gameBgmPlayer._loopStartSec) || 0;
    const le = Number(gameBgmPlayer._loopEndSec) || 0;
    const hasSampleLoop = Boolean(tr && (tr.loopEndSample || 0) > (tr.loopStartSample || 0) && dur > 0 && le > ls);
    const loopTxt = hasSampleLoop ? `Loop ${formatAudioTime(ls)} → ${formatAudioTime(le)}` : "";
    [d.loopBadge, d.fsLoopBadge].forEach((el) => {
      if (!el) return;
      if (hasSampleLoop) {
        el.textContent = loopTxt;
        el.classList.remove("hidden");
      } else {
        el.textContent = "";
        el.classList.add("hidden");
      }
    });
    [d.loopRange, d.fsLoopRange].forEach((el) => {
      if (!el) return;
      if (hasSampleLoop) {
        const lPct = Math.min(100, Math.max(0, (ls / dur) * 100));
        const rPct = Math.min(100, Math.max(lPct, (le / dur) * 100));
        el.style.left = `${lPct.toFixed(2)}%`;
        el.style.width = `${Math.max(1, rPct - lPct).toFixed(2)}%`;
        el.classList.remove("hidden");
      } else {
        el.classList.add("hidden");
      }
    });
    _syncBgmMeterLoop();
  }

  gameBgmPlayer.onUpdate = _updateBgmDeckUi;
  gameSePlayer.onChange = _updateSfxChannelUi;

  $("#bgm-category-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (chip) _setBgmCategory(chip.dataset.cat);
  });
  $("#bgm-fs-cat-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (chip) _setBgmCategory(chip.dataset.cat);
  });
  $("#btn-deck-play")?.addEventListener("click", () => gameBgmPlayer.togglePlayPause());
  $("#btn-deck-prev")?.addEventListener("click", () => gameBgmPlayer.stepQueue(-1));
  $("#btn-deck-next")?.addEventListener("click", () => gameBgmPlayer.stepQueue(1));
  $("#btn-deck-loop")?.addEventListener("click", () => gameBgmPlayer.setGameLoop(!gameBgmPlayer._gameLoop));
  $("#btn-deck-mute")?.addEventListener("click", () => gameBgmPlayer.setMuted(!gameBgmPlayer._muted));
  $("#bgm-footer-deck")?.addEventListener("click", (e) => {
    if (e.target.closest("button, input, a, .ggx-seek-wrap, .ggx-vol-slider")) return;
    openBgmFullscreen();
  });
  $("#bgm-deck-cover")?.addEventListener("click", openBgmFullscreen);
  $("#bgm-fs-topbar")?.addEventListener("click", (e) => {
    if (e.target.closest("button, input, a")) return;
    closeBgmFullscreen();
  });
  $("#btn-bgm-fs-close")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeBgmFullscreen();
  });
  $("#btn-bgm-fs-play")?.addEventListener("click", () => gameBgmPlayer.togglePlayPause());
  $("#btn-bgm-fs-prev")?.addEventListener("click", () => gameBgmPlayer.stepQueue(-1));
  $("#btn-bgm-fs-next")?.addEventListener("click", () => gameBgmPlayer.stepQueue(1));
  $("#btn-bgm-fs-loop")?.addEventListener("click", () => gameBgmPlayer.setGameLoop(!gameBgmPlayer._gameLoop));
  $("#btn-bgm-fs-mute")?.addEventListener("click", () => gameBgmPlayer.setMuted(!gameBgmPlayer._muted));
  $("#bgm-fs-cover-trigger")?.addEventListener("click", () => {
    const tr = gameBgmPlayer._track;
    if (!tr?.coverKey) return;
    openLightbox({
      kind: "image",
      title: `${tr.title} — OST Cover`,
      subtitle: "Soundtrack Jacket Illustration",
      key: tr.coverKey,
      group: "collectible",
      nativeName: nativeNameFromKey(tr.coverKey, ".png"),
      url: `${window.GGXCloud.imgUrl(tr.coverKey)}`,
    });
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#bgm-fs-overlay")?.classList.contains("open")) {
      closeBgmFullscreen();
    }
  });
  $("#rng-deck-vol")?.addEventListener("input", (e) => {
    gameBgmPlayer.setVolume(parseFloat(e.target.value) || 0);
    _updateBgmDeckUi();
  });
  $("#rng-bgm-fs-vol")?.addEventListener("input", (e) => {
    const v = parseFloat(e.target.value) || 0;
    const footerVol = $("#rng-deck-vol");
    if (footerVol) {
      footerVol.value = String(v);
      _syncRangeFill(footerVol);
    }
    gameBgmPlayer.setVolume(v);
    _updateBgmDeckUi();
  });
  (function _bindBgmSeek() {
    [$("#deck-seek-track"), $("#bgm-fs-seek-track")].forEach((track) => {
      if (!track) return;
      let dragging = false;
      const seekAt = (clientX) => {
        const dur = gameBgmPlayer.getDuration();
        if (!dur || dur <= 0) return;
        const rect = track.getBoundingClientRect();
        const frac = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
        gameBgmPlayer.seek(frac * dur);
      };
      track.addEventListener("pointerdown", (e) => {
        dragging = true;
        seekAt(e.clientX);
      });
      window.addEventListener("pointermove", (e) => {
        if (dragging) seekAt(e.clientX);
      });
      window.addEventListener("pointerup", () => {
        dragging = false;
      });
    });
  })();

  $("#btn-voice-stop")?.addEventListener("click", () => gameVoicePlayer.stop());
  $("#btn-voice-duck")?.addEventListener("click", () => {
    state.voiceDuckEnabled = !state.voiceDuckEnabled;
    $("#btn-voice-duck")?.classList.toggle("accent", state.voiceDuckEnabled);
    syncBgmDucking();
  });
  $("#rng-voice-vol")?.addEventListener("input", (e) => {
    const v = parseFloat(e.target.value);
    const vol = Number.isFinite(v) ? v : 0.95;
    gameVoicePlayer.setVolume(vol);
    vnAudio.setVolume(vol);
    lobbyAudio.setVolume(vol);
  });

  $("#btn-sfx-stop")?.addEventListener("click", () => gameSePlayer.stopAll());
  $("#btn-sfx-mute")?.addEventListener("click", () => gameSePlayer.setMuted(!gameSePlayer._muted));
  $("#rng-sfx-vol")?.addEventListener("input", (e) => {
    const v = parseFloat(e.target.value);
    const vol = Number.isFinite(v) ? v : 0.85;
    gameSePlayer.setVolume(vol);
    if (state.seAudio) state.seAudio.volume = vol;
    _updateSfxChannelUi();
  });

  $("#audio-bank-chips").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    state.audioBank = chip.dataset.bank;
    state.voiceGroupLimit = 200;
    $$("#audio-bank-chips .chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderVoiceGroupList();
  });
  $("#bgm-search").addEventListener("input", _debounce((e) => {
    state.bgmSearch = e.target.value;
    renderBgmList();
  }, 140));
  $("#voice-group-search").addEventListener("input", _debounce((e) => {
    state.voiceGroupSearch = e.target.value;
    state.voiceGroupLimit = 200;
    renderVoiceGroupList();
  }, 140));

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  window.addEventListener("resize", () => {
    const activeTab = $(".tab-pane.active")?.id?.replace(/^pane-/, "") || "home";
    if (activeTab === "spine" || $("#studio-stage")?.classList.contains("stage-fs")) {
      studioStage.resize(true);
    }
    if (activeTab === "scene" || $("#vn-stage")?.classList.contains("stage-fs")) {
      vnStage.resize(true);
      if (typeof _fitTitleBannerText === "function" && !$("#vn-title-banner")?.classList.contains("hidden")) {
        _fitTitleBannerText();
      }
      if (typeof _fitAdvDialogueText === "function" && state.typewriterFullText) {
        _fitAdvDialogueText(state.typewriterFullText);
      }
      if (hiddenCharStage.skeleton) {
        hiddenCharStage.resize(true);
        hiddenCharStage.fitCamera("shot");
      }
    }
    if (activeTab === "lobby" || $("#lobby-stage")?.classList.contains("stage-fs")) {
      lobbyStage.resize(true);
      const lbyBox = $("#lobby-speech-box");
      if (lbyBox?.classList.contains("is-visible")) {
        const curUnit = typeof _findLobbyUnit === "function" ? _findLobbyUnit(state.lobbyActiveId) : null;
        if (curUnit && typeof _positionLobbySpeechBox === "function") {
          _positionLobbySpeechBox(curUnit, state.lobbyLastActorSlot || "Character1");
        }
      }
    }
  });

  // ==================== THEME & FULL-SCOPE LOCALIZATION ====================
  const GGX_THEME_KEY = "ggx_theme";
  const GGX_LANG_KEY = "ggx_lang";

  const _localeRegistry = new Map([
    [
      "en",
      {
        code: "en",
        label: "English",
        ui: {
          "nav.home": "Home",
          "nav.characters": "Characters",
          "nav.episodes": "Episodes",
          "nav.scene": "Scenes",
          "nav.smartDevice": "Smart Device",
          "nav.lobby": "Lobby",
          "nav.spine": "Spine",
          "nav.gallery": "Gallery",
          "nav.audio": "Audio",
          "nav.about": "About",
          "nav.menu": "Menu",
          "nav.openMenu": "Open navigation menu",
          "nav.closeMenu": "Close navigation menu",
          "nav.mobileNav": "Mobile Navigation",
          "nav.search": "Search",
          "nav.searchPlaceholder": "Search...",
          "nav.toggleSearch": "Toggle search",
          "nav.clearSearch": "Clear search",
          "nav.backToTop": "Back to top",

          "home.featuredSquads": "Featured Squads",
          "home.prevSquad": "Previous Squad",
          "home.nextSquad": "Next Squad",
          "home.squadSlides": "Squad Slides",
          "home.quickBrowse": "Quick Browse",
          "home.squadsAndChars": "Squads & Characters",
          "home.squads": "Squads",
          "home.portalOverview": "Portal Overview",
          "home.category": "Category",
          "home.total": "Total",
          "home.featuredUnit": "FEATURED UNIT",
          "home.exploreSquad": "Explore Squad",
          "home.openProfile": "Open {name} profile",
          "home.membersCount": "{count} Members",
          "home.unitsCount": "{count} UNITS",
          "home.squadLabel": "SQUAD {num}",
          "home.kpi.chars": "Characters",
          "home.kpi.spines": "Spine Models",
          "home.kpi.lobby": "Home Lobby",
          "home.kpi.scenes": "Scenes & Stories",
          "home.kpi.art": "Art & CGs",
          "home.kpi.collectibles": "Collectibles",
          "home.kpi.ost": "OST Tracks",
          "home.kpi.voices": "Voice & SFX Clips",
          "home.qb.charsSquads": "Characters & Squads",
          "home.qb.allChars": "All Characters",
          "home.qb.squads": "Squads",
          "home.qb.npcs": "NPCs",
          "home.qb.storiesEps": "Stories & Episodes",
          "home.qb.mainStory": "Main Story",
          "home.qb.eventStories": "Event Stories",
          "home.qb.charStories": "Character Stories",
          "home.qb.scenePlayer": "Scene Player",
          "home.qb.sdLobby": "Smart Device & Lobby",
          "home.qb.talkCalls": "Talk Calls",
          "home.qb.tweetyChat": "Tweety Chat",
          "home.qb.interactiveLobby": "Interactive Lobby",
          "home.qb.spineModels": "Spine Models",
          "home.qb.galleryCol": "Gallery & Collectibles",
          "home.qb.storyEvent": "Story & Event",
          "home.qb.memories": "Memories",
          "home.qb.collectibles": "Collectibles",
          "home.qb.audioOst": "Audio & OST",
          "home.qb.soundtrack": "Soundtrack",
          "home.qb.homeVoices": "Home Voices",
          "home.qb.battleVoices": "Battle Voices",
          "home.ov.standing": "Standing Models",
          "home.ov.hcgAnim": "H-CG Animations",
          "home.ov.cockpit": "Cockpit Models",
          "home.ov.backView": "Back View Models",
          "home.ov.battleUnit": "Battle Unit Models",
          "home.ov.mecha": "MG / Mecha Models",
          "home.ov.skillCutin": "Skill Cut-In Animations",
          "home.ov.chibi": "Minigame Chibi Models",
          "home.ov.titleAnim": "Title Animations",
          "home.ov.hcgIll": "H-CG Illustrations",
          "home.ov.keyArt": "Key Art & Cards",
          "home.ov.memScenes": "Memory Scenes",
          "home.ov.backgrounds": "Backgrounds",
          "home.ov.battlefields": "Battlefields",
          "home.ov.portraits": "Character Portraits",
          "home.ov.lobbyUnits": "Lobby Interactive Units",
          "home.ov.collectiblesIcons": "Collectibles & Icons",
          "home.ov.bgm": "Soundtrack BGM",
          "home.ov.homeVoices": "Home & Lounge Voices",
          "home.ov.specialVoices": "Special Voices",
          "home.ov.battleVoices": "Battle Voices",
          "home.ov.exprVoices": "Expression Voices",
          "home.ov.talkVoices": "Talk Voices",
          "home.ov.storySfx": "Story SFX",
          "home.ov.battleSfx": "Battle SFX",
          "home.ov.systemSfx": "System SFX",
          "home.search.noResults": "No matching results.",
          "home.search.noResultsFor": "No matching archive entries for \"{query}\".",
          "home.search.char": "Character",
          "home.search.chapter": "Chapter",
          "home.search.npc": "NPC",
          "home.search.scene": "Scene",
          "home.search.bgm": "BGM",
          "home.search.voice": "Voice",
          "home.search.talk": "Tweety",
          "home.search.guide": "Guide",
          "home.search.art": "Art",

          "chars.directory": "Directory",
          "chars.filterDir": "Filter directory...",
          "chars.dirCategory": "Directory Category",
          "chars.allSquads": "All Squads",
          "chars.browseChars": "Browse Characters",
          "chars.selectEntry": "Select an entry from the list.",
          "chars.opt.chars": "Characters",
          "chars.opt.squads": "Squads",
          "chars.opt.chapters": "Chapters & Events",
          "chars.opt.talks": "Talks",
          "chars.opt.guides": "Guides & Lore",
          "chars.opt.npcs": "NPCs",
          "chars.opt.mecha": "Enemies & Mecha",
          "chars.opt.ambient": "Title Spines",
          "chars.storyChapters": "Story Chapters",
          "chars.eventsCampaigns": "Events & Campaigns",
          "chars.viewFullArt": "View Full Artwork",
          "chars.noBio": "No profile biography available.",
          "chars.bio.team": "Team",
          "chars.bio.school": "School",
          "chars.bio.birthday": "Birthday",
          "chars.bio.height": "Height",
          "chars.bio.origin": "Origin",
          "chars.bio.hobbies": "Hobbies",
          "chars.bio.likes": "Likes",
          "chars.tab.cards": "Cards",
          "chars.tab.spines": "Spine Models",
          "chars.tab.gallery": "Gallery",
          "chars.tab.scenes": "Scenes",
          "chars.tab.talks": "Tweety Talks",
          "chars.tab.voices": "Voices & SFX",
          "chars.sec.cards": "Character Cards",
          "chars.sec.spines": "Spine Models",
          "chars.sec.gallery": "Gallery",
          "chars.sec.scenes": "Scenes & Talk",
          "chars.tbl.category": "Category",
          "chars.tbl.title": "Title",
          "chars.tbl.content": "Content",
          "chars.tbl.action": "Action",
          "chars.closeList": "Close List",
          "chars.media.portrait": "Portrait",
          "chars.media.memory": "Memory",
          "chars.allAudio": "All Audio",

          "spine.models": "Models",
          "spine.searchModel": "Search character or model...",
          "spine.allCategories": "All Categories",
          "spine.modelType": "Spine Model Type",
          "spine.allTypes": "All Types",
          "spine.browseModels": "Browse Models",
          "spine.selectModel": "Select a Spine model",
          "spine.opt.standing": "Standing",
          "spine.opt.hcg": "H-CG",
          "spine.opt.cockpit": "Cockpit",
          "spine.opt.battle": "Battle",
          "spine.opt.backView": "Back View",
          "spine.opt.mecha": "MG / Mecha",
          "spine.opt.skillCutin": "Skill Cut-In",
          "spine.opt.chibi": "Minigame Chibi",
          "spine.opt.enemyNpc": "Enemy / NPC",
          "spine.opt.title": "Title",
          "spine.bg.studio": "Studio",
          "spine.bg.default": "Default",
          "spine.bg.stage": "Stage",
          "spine.bg.checkered": "Checkered",
          "spine.bg.greenScreen": "Green Screen",
          "spine.bg.otherLocations": "Other Locations",
          "spine.fit": "Fit",
          "spine.freeCam": "Free Cam",
          "spine.setLobby": "Set as Lobby",
          "spine.openInLobby": "Open in Lobby",
          "spine.fullscreen": "⛶ Fullscreen",
          "spine.savePng": "Save PNG",
          "spine.inspector": "Inspector",
          "spine.model": "Model",
          "spine.motion": "Motion",
          "spine.pause": "Pause",
          "spine.play": "Play",
          "spine.restart": "Restart",
          "spine.loop": "Loop",
          "spine.displayRender": "Display & Render",
          "spine.eyes": "Eyes",
          "spine.eyeAuto": "Auto",
          "spine.eyeOpen": "Open",
          "spine.eyeHalf": "Half",
          "spine.eyeClosed": "Closed",
          "spine.physics": "Physics",
          "spine.pmaAlpha": "PMA Alpha",
          "spine.skin": "Skin",
          "spine.voiceLipSync": "Voice Lip-Sync",
          "spine.dialogueVoiceLipSync": "Dialogue Voice (Lip-Sync)",
          "spine.bgMusic": "Background Music",
          "spine.selectBgmTrack": "Select BGM track",
          "spine.skillVoice": "Skill Voice",
          "spine.builtinSkillVoice": "Built-in skill voice",
          "spine.sceneAudioBgm": "Scene Audio & BGM",
          "spine.unitVoiceSfx": "Unit Voice & SFX",
          "spine.builtinModelAudio": "Built-in model audio",
          "spine.noBuiltInClips": "No built-in voice or SFX matched for this model.",
          "spine.stop": "Stop",
          "spine.ready": "Ready",
          "spine.mouthThreshold": "Mouth Threshold",
          "spine.playWithAudio": "▶ Play with Audio",
          "spine.filterClips": "Filter built-in clips...",
          "spine.audio": "Audio",
          "spine.noAudioMsg": "Visual animation only — no native voice or lip-sync for this model.",
          "spine.slots": "Slots",
          "spine.all": "All",
          "spine.hideFx": "Hide FX",
          "spine.filterSlots": "Filter slots...",

          "ep.mainStory": "Main Story",
          "ep.events": "Events",
          "ep.character": "Character",
          "ep.date": "Date",
          "ep.memoryCards": "Memory Cards",
          "ep.specialIntro": "Special / Intro",
          "ep.searchPlaceholder": "Search chapter, event, character, or card...",
          "ep.synopsis": "Synopsis",
          "ep.synopsisTitle": "Show / Hide Part Synopsis",
          "ep.mainStoryPart": "Main Story Part",
          "ep.part1": "Part 1",
          "ep.part2": "Part 2",
          "ep.chapterSection": "Chapter Section",
          "ep.prologueCode": "PROLOGUE",
          "ep.prologue": "Prologue",

          "scene.title": "Scenes",
          "scene.searchPlaceholder": "Search story scenes or episodes...",
          "scene.story": "Story",
          "scene.voiced": "Voiced",
          "scene.all": "All",
          "scene.browseEpisodes": "Browse Episodes",
          "scene.selectScene": "Select a scene to play or compose",
          "scene.prevTop": "◀ Prev",
          "scene.playTop": "▶ Play",
          "scene.stopTop": "■ Stop",
          "scene.nextTop": "Next ▶",
          "scene.savePng": "Save PNG",
          "scene.fullscreen": "⛶ Fullscreen",
          "scene.choiceCaution": "This choice will affect the story",
          "scene.prevLine": "Previous Line",
          "scene.nextLine": "Next Line",
          "scene.fastForward": "Fast Forward",
          "scene.dialogueLog": "Dialogue Log",
          "scene.autoPlay": "Auto-Play",
          "scene.replayVoice": "Replay Voice",
          "scene.hideUi": "Hide Interface",
          "scene.fullscreenTip": "Fullscreen",
          "scene.expandMenu": "Expand menu",
          "scene.collapseMenu": "Hide menu",
          "scene.selectToBegin": "Select a story scene or talk scenario to begin.",
          "scene.closeBacklog": "Close Backlog",
          "scene.resizeHint": "Drag to resize Scene & Timeline (double-click to reset)",
          "scene.showTimeline": "Show Timeline",
          "scene.hideTimeline": "Hide Timeline",
          "scene.composer": "Timeline Composer",
          "scene.noCues": "No cues in timeline",
          "scene.cueMeta": "Cue {cur} of {total}",
          "scene.cueMetaDur": "Cue {cur} of {total}, about {sec} seconds",
          "scene.vol": "Vol",
          "scene.bgmVol": "BGM Volume",
          "scene.addCue": "+ Cue",
          "scene.addPause": "+ Pause",
          "scene.reset": "Reset",
          "scene.resetScene": "Reset Scene",
          "scene.downloadScene": "Download Scene",
          "scene.downloadSceneTip": "Download this scene's timeline as a reusable JSON file",
          "scene.uploadScene": "Upload Scene",
          "scene.uploadSceneTip": "Upload a timeline JSON file to this scene",
          "scene.col.voice": "Voice Audio",
          "scene.col.sfx": "Sound Effect",
          "scene.col.spineBg": "Spine / BG",
          "scene.col.motionEyes": "Motion / Eyes",
          "scene.col.speed": "Speed",
          "scene.col.hold": "Hold ms",
          "scene.col.lip": "Lip",
          "scene.col.speaker": "Speaker",
          "scene.col.subtitle": "Subtitle",
          "scene.col.actions": "Actions",
          "scene.silentPause": "Silent / Pause",
          "scene.defaultNone": "Default / None",
          "scene.default": "Default",
          "scene.selectVoice": "Select Voice",
          "scene.selectSfx": "Select Sound Effect",
          "scene.moveUp": "Move up",
          "scene.moveDown": "Move down",
          "scene.duplicate": "Duplicate",
          "scene.remove": "Remove",
          "scene.noneOpt": "-- None --",
          "scene.chooseSpineOpt": "-- Choose Spine --",
          "scene.browseAllSpines": "Browse All Spines...",
          "scene.eyesMode": "Eyes: {mode}",

          "sd.title": "Smart Device",
          "sd.talk": "Talk",
          "sd.tweety": "Tweety",
          "sd.searchPlaceholder": "Search character, call, or Tweety...",
          "sd.browseContacts": "Browse Contacts",
          "sd.main": "Main",
          "sd.solo": "Solo",
          "sd.backToTalk": "Back to Talk List",
          "sd.selectTalk": "Select a Talk",
          "sd.selectHomeTalk": "Select a Home Talk",
          "sd.receiving": "Receiving",
          "sd.callPaused": "Call paused · {time}",
          "sd.callEnded": "Call ended · {time}",
          "sd.linesCount": "{count} lines",
          "sd.later": "Later",
          "sd.respond": "Respond",
          "sd.clickNextLine": "Click for next line",
          "sd.endCall": "End Call",
          "sd.resume": "Resume",
          "sd.ringAgain": "Ring Again",
          "sd.subtitles": "Subtitles",
          "sd.toggleSubtitles": "Toggle Subtitles",
          "sd.voices": "Voices",
          "sd.toggleVoices": "Toggle Voices",
          "sd.backToTweety": "Back to Tweety Feed",
          "sd.chooseTweety": "Choose a Tweety thread from the list to read.",
          "sd.initializing": "Initializing Smart Device...",

          "lobby.title": "Lobby Stage",
          "lobby.searchPlaceholder": "Search character or unit...",
          "lobby.category": "Lobby Stage Category",
          "lobby.opt.all": "All",
          "lobby.opt.sbc": "Animated Cards",
          "lobby.opt.character": "Characters",
          "lobby.opt.costume": "Outfits",
          "lobby.opt.sbsx": "Event CG",
          "lobby.opt.sas": "Title Screens",
          "lobby.opt.memoryArt": "Memory Art",
          "lobby.opt.hcgArt": "H-CG Stills",
          "lobby.opt.storyArt": "Story Art",
          "lobby.browseUnits": "Browse Units",
          "lobby.activeTitle": "Interactive Home Lobby",
          "lobby.bg": "Background",
          "lobby.bgm": "Background Music",
          "lobby.bgmTip": "Play / Pause Music",
          "lobby.setActive": "Set Active",
          "lobby.saveSetup": "Save Setup",
          "lobby.fullscreen": "Fullscreen",
          "lobby.tapAll": "Tap All",
          "lobby.specialMotions": "Special Motions",
          "lobby.homeLines": "Home Lines",
          "lobby.seasonalBirthday": "Seasonal & Birthday",
          "lobby.defaultMeta": "Select a motion or click the live Spine stage",
          "lobby.cycleMotions": "{title} · Click stage to cycle motions",
          "lobby.interactiveSpeeches": "{count} interactive speeches · Click character on stage to react",
          "lobby.loadMore": "Load more ({count} remaining)",

          "gal.all": "All",
          "gal.storyEvent": "Story & Event",
          "gal.characters": "Characters",
          "gal.memories": "Memories",
          "gal.hcg": "H-CG",
          "gal.backgrounds": "Backgrounds",
          "gal.collectibles": "Collectibles",
          "gal.enemies": "Enemies",
          "gal.media": "Media",
          "gal.searchPlaceholder": "Search artwork, character...",

          "audio.allVoicesSfx": "All Voices & SFX",
          "audio.homeLounge": "Home & Lounge",
          "audio.special": "Special",
          "audio.battle": "Battle",
          "audio.expressions": "Expressions",
          "audio.talk": "Talk",
          "audio.storySfx": "Story SFX",
          "audio.battleSfx": "Battle SFX",
          "audio.systemSfx": "System SFX",
          "audio.soundtrackBgm": "Soundtrack BGM",
          "audio.bgmSearch": "Search BGM title or artist...",
          "audio.all": "All",
          "audio.instrumental": "Instrumental",
          "audio.vocal": "Vocal",
          "audio.vocalUpper": "VOCAL",
          "audio.instUpper": "INSTRUMENTAL",
          "audio.vocalTrack": "Vocal Track",
          "audio.voicesSfx": "Voices & Sound Effects",
          "audio.voice": "Voice",
          "audio.idle": "Idle",
          "audio.doneSuffix": "{title} (Done)",
          "audio.clickClip": "Click a dialogue clip below",
          "audio.selectClipPlay": "Select a dialogue clip to play",
          "audio.stopVoice": "Stop Voice",
          "audio.duck": "Duck",
          "audio.duckTip": "Lower music while speaking",
          "audio.voiceVol": "Voice Volume",
          "audio.sfx": "SFX",
          "audio.sfxOneShot": "One-Shot Polyphonic",
          "audio.sfxReady": "Ready (One-Shot Polyphonic)",
          "audio.sfxActive": "{count} active",
          "audio.clear": "Clear",
          "audio.stopSfx": "Stop Sound Effects",
          "audio.muteTip": "Mute / Unmute",
          "audio.sfxVol": "Sound Effects Volume",
          "audio.voiceGroupSearch": "Filter character or category...",
          "audio.selectVoiceCat": "Select a voice or SFX category",
          "audio.openPlayer": "Open Player",
          "audio.prevTrack": "Previous Track",
          "audio.playPause": "Play / Pause",
          "audio.nextTrack": "Next Track",
          "audio.noBgm": "No BGM track selected",
          "audio.loopBtn": "↻ Loop",
          "audio.loopTrack": "Loop Track",
          "audio.musicVol": "Music Volume",
          "audio.expandPlayer": "Expand Fullscreen Player",
          "audio.soundtrackPlayer": "Soundtrack Player",
          "audio.minimizeBar": "Click bar to minimize to footer",
          "audio.nowPlaying": "NOW PLAYING",
          "audio.minimizePlayer": "Minimize player",
          "audio.minimizeFooter": "Minimize to footer",
          "audio.viewCover": "View Cover Art",
          "audio.playlistQueue": "Playlist Queue",
          "audio.showMore": "Show More ({count} remaining)",

          "about.heroDesc": "Interactive archive and viewer for Muv-Luv Girls Garden X — browse student directories, story & event episodes, 2D live ADV scenes, Smart Device Talk & Tweety, Lobby, Spine models, gallery artwork, and soundtracks.",
          "about.modules.title": "Modules",
          "about.modules.charsTitle": "Characters & Episodes",
          "about.modules.charsDesc": "Student profiles, squad rosters, card stats, memories, and full Main Story & Event episode browser.",
          "about.modules.scenesTitle": "Scenes & Composer",
          "about.modules.scenesDesc": "ADV scene player with multi-actor Spine, cockpit views, reactions, VFX, voice sync, and capture.",
          "about.modules.sdTitle": "Smart Device & Lobby",
          "about.modules.sdDesc": "Interactive Talk voice calls, Tweety threads, and customizable Spine or artwork Lobby stage.",
          "about.modules.mediaTitle": "Spine, Gallery & Audio",
          "about.modules.mediaDesc": "Spine animation inspector (including MG Units & H-CG), artwork gallery, and audio player.",
          "about.importer.title": "Data Importer",
          "about.importer.desc": "Import or update PC game files into GGXView. Unchanged files are skipped via MD5 check.",
          "about.importer.lastImport": "Last import: {date}",
          "about.importer.mobileNote": "Open GGXView on PC to import or update local game files.",
          "about.importer.openBtn": "Open Asset Importer",
          "about.importer.syncBtn": "Sync Scenes",
          "about.importer.syncTip": "Sync community scenes from Git",
          "about.prefs.title": "Preferences",
          "prefs.theme.label": "Theme",
          "prefs.theme.aria": "Theme mode",
          "prefs.theme.light": "Light",
          "prefs.theme.auto": "Auto",
          "prefs.theme.dark": "Dark",
          "prefs.lang.label": "Language",
          "about.credits.title": "Credits & Non-Commercial Notice",
          "about.credits.disclaimer": "All characters, illustrations, Spine & Live2D animations, voice recordings, music, story scripts, UI graphics, names, and trademarks of Muv-Luv Girls Garden X are the exclusive property of their respective copyright holders and publishers (Muv-Luv: The Answer, EXNOA LLC, and KMS, Inc.).",
          "about.credits.p1Title": "Strictly Non-Commercial & Ad-Free",
          "about.credits.p1Desc": "GGXView is operated entirely free of charge with no advertisements, paywalls, sponsorships, donations, or commercial monetization of any kind.",
          "about.credits.p2Title": "Independent Fan Archive",
          "about.credits.p2Desc": "Created strictly for archival preservation, study, and community reference. This project is unofficial and is not affiliated with, sponsored by, or endorsed by the rights holders.",
          "about.credits.p3Title": "No Ownership Claimed",
          "about.credits.p3Desc": "GGXView claims no ownership over any game assets displayed on this site. All original copyrights and trademarks remain solely with their respective creators and publishers.",
          "about.credits.p4Title": "Official Support & Rights Holder Requests",
          "about.credits.p4Desc": "Please support the official release of Muv-Luv Girls Garden X. Any legitimate removal or modification request from the copyright holders will be honored promptly.",

          "modal.illustration": "Illustration",
          "modal.cardInfo": "Card Info",
          "modal.openChar": "Open Character",
          "modal.save": "Save",
          "modal.close": "Close",
          "modal.prevKey": "Previous (←)",
          "modal.nextKey": "Next (→)",
          "modal.prevImg": "Previous image",
          "modal.nextImg": "Next image",
          "modal.assignAudio": "Assign Audio Clip",
          "modal.assignAudioSub": "Browse character voices & sound effects with instant preview",
          "modal.setSilent": "Set Silent",
          "modal.suggested": "Suggested",
          "modal.scene": "Scene",
          "modal.searchClip": "Search character or clip title...",
          "modal.previewTip": "Play / Pause preview",
          "modal.clickPreview": "Click any clip to preview",
          "modal.selectSpine": "Select Spine Model",
          "modal.selectSpineSub": "Filter by category or search heroine/CG Spine model",
          "modal.noSpine": "No Spine",
          "modal.cardDetails": "Card Details",
          "modal.viewFullArt": "View Full Art",
          "modal.importData": "Import Data",
          "modal.defaultLocations": "Default Game Data Locations",
          "modal.selectFolder": "Select folder...",
          "modal.browse": "Browse",
          "modal.added": "Added",
          "modal.updated": "Updated",
          "modal.skipped": "Skipped",
          "modal.errors": "Errors",
          "modal.cancel": "Cancel",
          "modal.importBtn": "Import",
          "modal.opening": "Opening...",
          "modal.memoryCardInfo": "Memory Card Info",
          "modal.charCardInfo": "Character Card Info",
          "modal.selectTrackPreview": "Select a track to preview",

          "card.squadMemory": "Squad Memory",
          "card.memoryCard": "Memory Card",
          "card.memoryArt": "Memory Art",
          "card.duoMemory": "Duo Memory",
          "card.charNone": "Character: —",
          "card.charBond": "Character Bond",
          "card.memorySkills": "Memory Skills & Effects",
          "card.skillSlot": "Skill {num}",
          "card.memorySkill": "Memory Skill",
          "card.maxPrefix": "Max",
          "card.fieldEffect": "Field Effect",
          "card.effect": "Effect",
          "card.memoryQuote": "Memory Quote",
          "card.clickDetails": "Click for details",

          "chars.openSpineStudio": "Open in Spine Studio",
          "chars.openTweety": "Open in Tweety",
          "chars.tacticalSquad": "Tactical Squad",
          "chars.squadMembers": "Squad Members",
          "chars.memberCompare": "Member Comparison Table",
          "chars.col.char": "Character",
          "chars.col.academy": "Academy",
          "chars.col.artwork": "Artwork",
          "chars.enemySpines": "Enemy Spine Models (Showing {count})",
          "chars.browseSpineStudio": "Browse All in Spine Studio",
          "chars.enemyPortraits": "Enemy Portraits (Showing {count})",
          "chars.browseGallery": "Browse All in Gallery",
          "ep.resetSearch": "Reset Search",
          "ep.noMatchingEvents": "No matching events",
          "scene.noFrames": "No dialogue frames available for this scene.",
          "scene.replayVoice": "Replay Voice",
          "scene.jumpLine": "Jump to this line",
          "gal.emptyMatch": "No artwork matched \"{q}\"",
          "gal.emptyCategory": "No items in this category",
          "gal.emptySub": "Try another keyword or clear your active filters.",
          "gal.resetFilters": "Reset Filters",
          "lobby.saved": "Saved!",
          "lobby.setActive": "Set Active",

          "cloud.turnstile.title": "Verification Required",
          "cloud.turnstile.sub": "Please complete verification to continue saving files.",
          "cloud.turnstile.browseSub": "Please complete verification to continue browsing.",
          "cloud.turnstile.downloadSub": "Please verify you are human to continue downloading.",
          "cloud.download.cancelled": "Download cancelled.",
          "cloud.download.cooldown": "Please wait {sec}s before saving another file.",
          "cloud.download.limitReached": "Download limit reached. Please try again later.",
          "cloud.import.unityLabel": "1. Unity Data Folder",
          "cloud.import.localLabel": "2. Local Data Folder",
          "cloud.import.copyTip": "Click to copy path",
          "cloud.import.copy": "Copy",
          "cloud.import.copied": "Copied!",
          "cloud.import.preparing": "Preparing...",
          "cloud.import.bundlesDetected": "{count} bundles detected",
          "cloud.import.noValidBundles": "No valid bundles",
          "cloud.import.validFilesDetected": "{count} valid files detected",
          "cloud.import.noValidCache": "No valid cache files",
          "cloud.import.scanReady": "Scan ready",
          "cloud.import.newChanged": "{count} new/changed files",
          "cloud.import.checkingState": "Checking archive state...",
          "cloud.import.comparing": "Comparing local files with archive",
          "cloud.import.scanning": "Scanning local files...",
          "cloud.import.checked": "{done} / {total} files checked",
          "cloud.import.upToDate": "Up to date",
          "cloud.import.noNewFiles": "No new or changed files detected.",
          "cloud.import.captchaHint": "Scan complete! Please verify Turnstile above, then click Import again (no re-scan needed).",
          "cloud.import.preparingUpload": "Preparing upload...",
          "cloud.import.uploading": "Uploading files...",
          "cloud.import.uploaded": "{done} / {total} uploaded",
          "cloud.import.starting": "Starting import...",
          "cloud.import.submitting": "Submitting update",
          "cloud.import.complete": "Import complete!",
          "cloud.import.reloading": "Reloading archive...",
          "cloud.import.processing": "Processing update...",
          "cloud.import.queued": "Queued for processing...",
          "cloud.import.prepFiles": "Preparing update files...",
          "cloud.import.verifying": "Verifying file integrity...",
          "cloud.import.updatingIdx": "Updating archive index...",
          "cloud.import.extracting": "Extracting archive assets...",
          "cloud.import.finalizing": "Finalizing archive data...",
          "cloud.import.publishing": "Publishing update...",
          "cloud.import.verifyNeeded": "Verification needed",
          "cloud.import.failed": "Import failed",
          "cloud.import.errCode": "Import error (Code: {code})",
          "cloud.import.errHint": "{hint} (Code: {code})",

          "cloud.sync.checking": "Checking Git scenes repository...",
          "cloud.sync.netErr": "Network error while contacting sync server.",
          "cloud.sync.rateLimit": "Please wait a minute before checking again.",
          "cloud.sync.failedCheck": "Sync check failed. Please try again later.",
          "cloud.sync.upToDateCount": "Already up to date ({count} scenes).",
          "cloud.sync.upToDate": "Already up to date.",
          "cloud.sync.completed": "Sync check completed.",
          "cloud.sync.joining": "Joining active Git scenes sync...",
          "cloud.sync.queued": "Queued Git scenes sync...",
          "cloud.sync.newPart": "+{count} new",
          "cloud.sync.updPart": "{count} updated",
          "cloud.sync.updWord": "updated",
          "cloud.sync.syncedReload": "Synced ({detail}; {total} total scenes). Reloading...",
          "cloud.sync.noChangesCount": "Already up to date — no scene changes ({count} scenes).",
          "cloud.sync.noChanges": "Already up to date — no scene changes.",
          "cloud.sync.failed": "Scene sync failed. Please try again later.",
          "cloud.sync.syncing": "Syncing scenes from Git...",
          "cloud.sync.queuedPhase": "Queued for Git sync...",
          "cloud.sync.fetching": "Fetching Git repository...",
          "cloud.sync.crosschecking": "Crosschecking scene files...",
          "cloud.sync.updatingIdx": "Updating archive index...",
          "cloud.sync.finalizing": "Finalizing archive data...",
          "cloud.sync.publishing": "Publishing archive update...",
          "cloud.sync.timeout": "Sync timed out while waiting for server. Refresh page shortly to check.",
        },
        strings: null,
        domains: null,
        scenes: null,
        talks: null,
        index: null,
      },
    ],
    [
      "id",
      {
        code: "id",
        label: "Bahasa Indonesia",
        ui: null,
        strings: null,
        domains: null,
        scenes: null,
        talks: null,
        index: null,
      },
    ],
  ]);
  const _localePackLoaders = [
    async (lang) => {
      if (lang !== "id") return null;
      const [uiRes, dataOverlay] = await Promise.all([
        fetch("./locales/id.json?v=5").then((r) => (r.ok ? r.json() : null)).catch(() => null),
        window.GGXCloud?.fetchLocaleIndex ? window.GGXCloud.fetchLocaleIndex(lang).catch(() => null) : null,
      ]);
      if (!uiRes && !dataOverlay) return null;
      return {
        ...(uiRes || { code: lang, label: "Bahasa Indonesia", ui: {} }),
        domains: dataOverlay?.domains || uiRes?.domains || null,
        speakerMap: dataOverlay?.speakerMap || uiRes?.speakerMap || null,
      };
    },
  ];
  const _loadedPackCodes = new Set(["en"]);
  const _localeSceneOverlays = new Map(); // `${lang}:${sid}` -> overlay | null
  const _localeTalkOverlays = new Map(); // `${lang}:${tid}` -> overlay | null

  let _activeLang = "en";
  try {
    const savedLang = localStorage.getItem(GGX_LANG_KEY);
    if (savedLang && _localeRegistry.has(savedLang)) _activeLang = savedLang;
  } catch (_) {}

  function _playerTitle(lang = _activeLang) {
    const pack = _localeRegistry.get(lang);
    if (pack?.speakerMap?.Commander) return pack.speakerMap.Commander;
    return lang === "id" ? "Komandan" : "Commander";
  }

  function _translateSpeaker(name, pack) {
    if (typeof name !== "string" || !name) return name;
    const sm = pack?.speakerMap;
    if (sm && Object.prototype.hasOwnProperty.call(sm, name)) return sm[name];
    return name;
  }

  function _hasDataOverrides(pack) {
    return Boolean(pack && (pack.strings || pack.domains || pack.speakerMap || pack.scenes || pack.talks || pack.index));
  }

  function _applyObjOverlay(obj, ov, fields) {
    if (!obj || !ov || typeof ov !== "object") return obj;
    let out = obj;
    for (const f of fields) {
      if (typeof ov[f] === "string" && ov[f]) {
        if (out === obj) out = { ...obj };
        out[f] = ov[f];
      }
    }
    return out;
  }

  function _localizeEpisodeList(list, pack, epDom) {
    if (!Array.isArray(list)) return list;
    return list.map((ep) => {
      const id = String(ep?.episodeId ?? ep?.sceneId ?? ep?.id ?? "");
      const ov = epDom?.[id];
      return ov ? _applyObjOverlay(ep, ov, ["title", "subtitle", "description", "charVariant"]) : ep;
    });
  }

  function _localizeIndex(rawIndex, lang = _activeLang) {
    if (!rawIndex || typeof rawIndex !== "object") return rawIndex;
    const pack = _localeRegistry.get(lang);
    if (!_hasDataOverrides(pack)) return rawIndex;

    const dom = pack.domains || {};
    const out = { ...rawIndex };

    if (Array.isArray(rawIndex.characterHubs) && dom.characterHubs) {
      out.characterHubs = rawIndex.characterHubs.map((h) => {
        const hid = String(h?.baseId ?? h?.id ?? "");
        const hov = dom.characterHubs[hid];
        if (!hov) return h;
        const nh = _applyObjOverlay({ ...h }, hov, ["bio", "hobby", "favorite", "birthPlace", "profile", "description"]);
        if (Array.isArray(h.variants) && hov.variants) {
          nh.variants = h.variants.map((v) => {
            const vid = String(v?.id ?? v?.assetId ?? "");
            const vov = hov.variants[vid];
            if (!vov) return v;
            const nv = _applyObjOverlay({ ...v }, vov, ["title", "subtitle", "variantTitle", "description", "quote"]);
            if (Array.isArray(v.skills) && vov.skills) {
              nv.skills = v.skills.map((sk, idx) => _applyObjOverlay(sk, vov.skills[String(idx)], ["name", "title", "description", "desc"]));
            }
            return nv;
          });
        }
        return nh;
      });
    }

    if (Array.isArray(rawIndex.memoryCards) && dom.memoryCards) {
      out.memoryCards = rawIndex.memoryCards.map((mc) => {
        const mid = String(mc?.id ?? "");
        const mov = dom.memoryCards[mid];
        if (!mov) return mc;
        const nm = _applyObjOverlay({ ...mc }, mov, ["name", "title", "subtitle", "quote", "description"]);
        if (Array.isArray(mc.skills) && mov.skills) {
          nm.skills = mc.skills.map((sk, idx) => _applyObjOverlay(sk, mov.skills[String(idx)], ["name", "title", "description", "desc"]));
        }
        return nm;
      });
    }

    if (rawIndex.episodeCatalog && typeof rawIndex.episodeCatalog === "object" && dom.episodeCatalog) {
      const cat = { ...rawIndex.episodeCatalog };
      const ecat = dom.episodeCatalog;
      const epDom = ecat.episodes || {};
      if (Array.isArray(cat.chapters)) {
        cat.chapters = cat.chapters.map((ch) => {
          const cov = ecat.chapters?.[String(ch?.id ?? "")];
          const nch = cov ? _applyObjOverlay({ ...ch }, cov, ["title", "subtitle", "description"]) : { ...ch };
          if (Array.isArray(ch.parts)) {
            nch.parts = ch.parts.map((pt) => {
              const pov = cov?.parts?.[String(pt?.id ?? "")];
              const npt = pov ? _applyObjOverlay({ ...pt }, pov, ["title", "description"]) : { ...pt };
              if (Array.isArray(pt.episodes)) npt.episodes = _localizeEpisodeList(pt.episodes, pack, epDom);
              return npt;
            });
          }
          return nch;
        });
      }
      if (Array.isArray(cat.eventParts)) {
        cat.eventParts = cat.eventParts.map((ev) => {
          const eov = ecat.eventParts?.[String(ev?.id ?? "")];
          const nev = eov ? _applyObjOverlay({ ...ev }, eov, ["title", "description"]) : { ...ev };
          if (Array.isArray(ev.episodes)) nev.episodes = _localizeEpisodeList(ev.episodes, pack, epDom);
          return nev;
        });
      }
      for (const k of ["characterEpisodes", "dateEpisodes", "memoryCardEpisodes", "memoryEpisodes", "otherEpisodes"]) {
        if (Array.isArray(cat[k])) cat[k] = _localizeEpisodeList(cat[k], pack, epDom);
      }
      out.episodeCatalog = cat;
    }

    if (Array.isArray(rawIndex.scenes) && dom.scenes) {
      out.scenes = rawIndex.scenes.map((sc) =>
        _applyObjOverlay(sc, dom.scenes[String(sc?.id ?? "")], ["title", "episodeTitle", "episodeSubtitle", "chapterTitle", "subChapterTitle"])
      );
    }

    if (Array.isArray(rawIndex.talks) && dom.talks) {
      out.talks = rawIndex.talks.map((tk) => _applyObjOverlay(tk, dom.talks[String(tk?.id ?? "")], ["title", "preview"]));
    }

    if (Array.isArray(rawIndex.homeScenarios) && dom.homeScenarios) {
      out.homeScenarios = rawIndex.homeScenarios.map((hs) => {
        const hov = dom.homeScenarios[String(hs?.id ?? "")];
        if (!hov) return hs;
        const nh = _applyObjOverlay({ ...hs }, hov, ["title"]);
        if (Array.isArray(hs.lines) && hov.lines) {
          nh.lines = hs.lines.map((ln, idx) => {
            const tr = hov.lines[String(idx)];
            return typeof tr === "string" && tr ? { ...ln, text: tr } : ln;
          });
        }
        return nh;
      });
    }

    if (Array.isArray(rawIndex.lobbyUnits) && dom.lobbyUnits) {
      out.lobbyUnits = rawIndex.lobbyUnits.map((u) => {
        const uov = dom.lobbyUnits[String(u?.spineKey ?? u?.id ?? "")];
        if (!uov) return u;
        const nu = _applyObjOverlay({ ...u }, uov, ["variantTitle", "categoryLabel"]);
        if (Array.isArray(u.speeches) && uov.speeches) {
          nu.speeches = u.speeches.map((sp, idx) => {
            const spId = String(sp?.id ?? idx);
            return _applyObjOverlay(sp, uov.speeches[spId], ["label", "text"]);
          });
        }
        return nu;
      });
    }

    if (rawIndex.voiceSubtitles && typeof rawIndex.voiceSubtitles === "object" && dom.voiceSubtitles) {
      const vs = { ...rawIndex.voiceSubtitles };
      for (const [ak, vov] of Object.entries(dom.voiceSubtitles)) {
        if (vs[ak] && vov) vs[ak] = _applyObjOverlay(vs[ak], vov, ["title", "text"]);
      }
      out.voiceSubtitles = vs;
    }

    if (Array.isArray(rawIndex.collectibles) && dom.collectibles) {
      out.collectibles = rawIndex.collectibles.map((c) =>
        _applyObjOverlay(c, dom.collectibles[String(c?.key ?? "")], ["title", "subLabel", "description"])
      );
    }

    if (Array.isArray(rawIndex.illustrations) && dom.illustrations) {
      out.illustrations = rawIndex.illustrations.map((il) =>
        _applyObjOverlay(il, dom.illustrations[String(il?.key ?? "")], ["title", "subtitle", "subLabel"])
      );
    }

    if (rawIndex.namedCategories && typeof rawIndex.namedCategories === "object" && dom.namedCategories) {
      const nc = { ...rawIndex.namedCategories };
      const ncov = dom.namedCategories;
      if (Array.isArray(nc.teams) && ncov.teams) {
        nc.teams = nc.teams.map((t) => _applyObjOverlay(t, ncov.teams[String(t?.name ?? "")], ["description"]));
      }
      if (Array.isArray(nc.districts) && ncov.districts) {
        nc.districts = nc.districts.map((d) => _applyObjOverlay(d, ncov.districts[String(d?.id ?? d?.name ?? "")], ["description"]));
      }
      if (Array.isArray(nc.guides) && ncov.guides) {
        nc.guides = nc.guides.map((g) => _applyObjOverlay(g, ncov.guides[String(g?.id ?? "")], ["title", "description"]));
      }
      if (Array.isArray(nc.chapters) && ncov.chapters) {
        nc.chapters = nc.chapters.map((c) => _applyObjOverlay(c, ncov.chapters[String(c?.id ?? "")], ["title", "subtitle", "description"]));
      }
      if (Array.isArray(nc.events) && ncov.events) {
        nc.events = nc.events.map((e) => _applyObjOverlay(e, ncov.events[String(e?.id ?? "")], ["title", "subtitle", "description"]));
      }
      if (Array.isArray(nc.mecha) && ncov.mecha) {
        nc.mecha = nc.mecha.map((m) => _applyObjOverlay(m, ncov.mecha[String(m?.name ?? "")], ["category", "description"]));
      }
      out.namedCategories = nc;
    }

    // BGM / OST song titles intentionally remain original art titles (untranslated).
    return out;
  }

  function _localizeScene(sceneId, rawScene, lang = _activeLang) {
    if (!rawScene || typeof rawScene !== "object" || lang === "en") return rawScene;
    const pack = _localeRegistry.get(lang);
    const sid = String(sceneId ?? rawScene.scene?.id ?? rawScene.id ?? "");
    const sceneOv = _localeSceneOverlays.get(`${lang}:${sid}`) || pack?.scenes?.[sid] || null;
    if (!sceneOv && !pack?.speakerMap) return rawScene;

    const out = _applyObjOverlay({ ...rawScene }, sceneOv, ["episodeTitle", "episodeSubtitle", "sceneTitle", "title", "subtitle"]);
    if (Array.isArray(rawScene.frames)) {
      out.frames = rawScene.frames.map((fr, idx) => {
        const ordKey = fr?.order != null ? String(fr.order) : String(idx);
        const fOv = sceneOv?.frames?.[ordKey] || sceneOv?.frames?.[idx] || null;
        let nf = fOv ? _applyObjOverlay({ ...fr }, fOv, ["speaker", "team", "text", "branchLabel", "subtitle", "title"]) : { ...fr };
        if (!fOv?.speaker && nf.speaker) {
          nf.speaker = _translateSpeaker(nf.speaker, pack);
        }
        if (Array.isArray(fr.choices) && fOv?.choices) {
          nf.choices = fr.choices.map((ch, ci) => {
            const cid = ch?.id != null ? String(ch.id) : String(ci);
            const cTr = fOv.choices[cid] ?? fOv.choices[ci];
            if (typeof cTr !== "string" || !cTr) return ch;
            return typeof ch === "string" ? cTr : { ...ch, label: cTr, text: ch.text != null ? cTr : ch.text };
          });
        }
        return nf;
      });
    }
    return out;
  }

  function _localizeTalk(talkId, rawTalk, lang = _activeLang) {
    if (!rawTalk || typeof rawTalk !== "object" || lang === "en") return rawTalk;
    const pack = _localeRegistry.get(lang);
    const tid = String(talkId ?? rawTalk.id ?? "");
    const talkOv = _localeTalkOverlays.get(`${lang}:${tid}`) || pack?.talks?.[tid] || null;
    if (!talkOv && !pack?.speakerMap) return rawTalk;

    const out = _applyObjOverlay({ ...rawTalk }, talkOv, ["title", "preview"]);
    if (Array.isArray(rawTalk.messages)) {
      out.messages = rawTalk.messages.map((m, idx) => {
        const mid = m?.id != null ? String(m.id) : String(idx);
        const mOv = talkOv?.messages?.[mid] || talkOv?.messages?.[idx] || null;
        let nm = mOv ? _applyObjOverlay({ ...m }, mOv, ["senderName", "speaker", "name", "text"]) : { ...m };
        if (!mOv?.senderName && nm.senderName) {
          nm.senderName = _translateSpeaker(nm.senderName, pack);
        }
        if (Array.isArray(m.choices) && mOv?.choices) {
          nm.choices = m.choices.map((ch, ci) => {
            const cid = ch?.id != null ? String(ch.id) : String(ci);
            const cTr = mOv.choices[cid] ?? mOv.choices[ci];
            if (typeof cTr !== "string" || !cTr) return ch;
            return typeof ch === "string" ? cTr : { ...ch, text: cTr };
          });
        }
        return nm;
      });
    }
    return out;
  }

  async function _ensureLocaleScene(lang, sid) {
    if (!lang || lang === "en" || !sid) return null;
    const ck = `${lang}:${String(sid)}`;
    if (_localeSceneOverlays.has(ck)) return _localeSceneOverlays.get(ck);
    const ov = window.GGXCloud?.fetchLocaleScene ? await window.GGXCloud.fetchLocaleScene(lang, sid) : null;
    _localeSceneOverlays.set(ck, ov || null);
    return ov || null;
  }

  async function _ensureLocaleTalk(lang, tid) {
    if (!lang || lang === "en" || !tid) return null;
    const ck = `${lang}:${String(tid)}`;
    if (_localeTalkOverlays.has(ck)) return _localeTalkOverlays.get(ck);
    const ov = window.GGXCloud?.fetchLocaleTalk ? await window.GGXCloud.fetchLocaleTalk(lang, tid) : null;
    _localeTalkOverlays.set(ck, ov || null);
    return ov || null;
  }

  function _uiText(key, fallback = "", vars = null) {
    const cur = _localeRegistry.get(_activeLang);
    const en = _localeRegistry.get("en");
    let text = cur?.ui?.[key] ?? en?.ui?.[key] ?? fallback ?? key;
    if (vars && typeof vars === "object") {
      for (const [vk, vv] of Object.entries(vars)) {
        text = text.replace(new RegExp(`\\{${vk}\\}`, "g"), String(vv));
      }
    }
    return text;
  }

  function _applyUiTranslations(root = document) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (!k) return;
      const val = _uiText(k, el.textContent || "");
      if (val) el.textContent = val;
    });
    root.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const k = el.getAttribute("data-i18n-placeholder");
      if (!k) return;
      const val = _uiText(k, el.getAttribute("placeholder") || "");
      if (val) el.setAttribute("placeholder", val);
    });
    root.querySelectorAll("[data-i18n-title]").forEach((el) => {
      const k = el.getAttribute("data-i18n-title");
      if (!k) return;
      const val = _uiText(k, el.getAttribute("title") || "");
      if (val) el.setAttribute("title", val);
    });
    root.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
      const k = el.getAttribute("data-i18n-aria-label");
      if (!k) return;
      const val = _uiText(k, el.getAttribute("aria-label") || "");
      if (val) el.setAttribute("aria-label", val);
    });
    root.querySelectorAll("[data-i18n-label]").forEach((el) => {
      const k = el.getAttribute("data-i18n-label");
      if (!k) return;
      const val = _uiText(k, el.getAttribute("label") || "");
      if (val) el.setAttribute("label", val);
    });
  }

  function _syncLanguageDropdown() {
    const sel = $("#pref-language-select");
    if (!sel) return;
    const existing = new Set(Array.from(sel.options).map((o) => o.value));
    for (const [code, loc] of _localeRegistry.entries()) {
      if (!existing.has(code)) {
        const opt = document.createElement("option");
        opt.value = code;
        opt.textContent = loc.label || code;
        sel.appendChild(opt);
      }
    }
    sel.value = _activeLang;
    if (sel.__ggxEntry) _syncThemedSelectEntry(sel.__ggxEntry);
  }

  function _rerenderAllForLanguage() {
    _applyUiTranslations(document);
    renderAboutPage();
    _updateBgmDeckUi();
    _updateVoiceChannelUi();
    _updateSfxChannelUi();
    const animBtn = $("#btn-anim-toggle");
    if (animBtn) animBtn.textContent = studioStage.paused ? _uiText("spine.play", "Play") : _uiText("spine.pause", "Pause");
    const compToggle = $("#btn-mobile-composer-toggle");
    const compPanel = $("#composer-panel");
    if (compToggle && compPanel) {
      const collapsed = compPanel.classList.contains("mobile-collapsed");
      compToggle.textContent = collapsed ? _uiText("scene.showTimeline", "Show Timeline") : _uiText("scene.hideTimeline", "Hide Timeline");
    }
    const hudToggle = $("#btn-vn-hud-toggle");
    const hudWrap = $("#adv-hud-actions");
    if (hudToggle && hudWrap) {
      const collapsed = hudWrap.classList.contains("collapsed");
      hudToggle.title = collapsed ? _uiText("scene.expandMenu", "Expand menu") : _uiText("scene.collapseMenu", "Hide menu");
    }
    if (!_rawIndex) {
      document.querySelectorAll(".mobile-has-dropdown").forEach((s) => s.__ggxSyncMobileChips?.());
      _syncAllThemedSelects();
      return;
    }

    state.index = _localizeIndex(_rawIndex, _activeLang);
    populateSelectors();
    renderWikiHome();
    if (_lazyTabsReady.spine) {
      renderSpineList();
      if (state.activeSpineMeta) {
        updateInspectorCapabilities(state.activeSpineMeta);
        renderStudioVoices();
      }
    }
    if (_lazyTabsReady.scene) renderSceneList();
    if (_lazyTabsReady.characters) {
      renderHubSidebar();
      if (state.activeHubBaseId) openCharacterHub(state.activeHubBaseId, false);
    }
    if (_lazyTabsReady.episodes && typeof renderEpisodesPage === "function") renderEpisodesPage();
    if (_lazyTabsReady.gallery && typeof renderGallery === "function") renderGallery();
    if (_lazyTabsReady.audio && typeof renderAudioArchive === "function") {
      renderAudioArchive();
      if ($("#bgm-fs-overlay")?.classList.contains("open")) _renderBgmFsQueue();
    }
    if (_lazyTabsReady.lobby && typeof renderLobbyList === "function") {
      renderLobbyList();
      if (state.lobbyActiveId && typeof _findLobbyUnit === "function") {
        const curUnit = _findLobbyUnit(state.lobbyActiveId);
        if (curUnit) _renderLobbySpeechButtons(curUnit);
      }
    }
    if (_lazyTabsReady.smartDevice && typeof renderSmartDeviceList === "function") {
      renderSmartDeviceList();
      _renderPhoneUiState();
      if (smartDevice.app === "tweety" && smartDevice.activeTalkId && _rawTalkCache.has(String(smartDevice.activeTalkId))) {
        const bodyEl = $("#sd-tweety-body");
        if (bodyEl) {
          bodyEl.innerHTML = "";
          bodyEl.appendChild(_renderTweetyThreadDom(_localizeTalk(smartDevice.activeTalkId, _rawTalkCache.get(String(smartDevice.activeTalkId)), _activeLang)));
        }
      }
    }
    if (state.activeSceneMeta && _rawActiveSceneDetail) {
      const updatedMeta = (state.index.scenes || []).find((s) => s.id === state.activeSceneMeta.id) || state.activeSceneMeta;
      state.activeSceneMeta = updatedMeta;
      const locDetail = _localizeScene(updatedMeta.id, _rawActiveSceneDetail, _activeLang);
      state.activeSceneDetail = locDetail;
      $("#active-scene-title").textContent = updatedMeta.title && !updatedMeta.title.startsWith("Scene ") ? updatedMeta.title : (updatedMeta.title || updatedMeta.id);
      const prevIdx = state.scenePlayIndex || 0;
      state.composerCues = buildSceneCuesFromOriginal(updatedMeta, locDetail);
      renderComposerTable();
      const curCue = state.composerCues[Math.min(prevIdx, Math.max(0, state.composerCues.length - 1))];
      if (curCue) {
        const spkEl = $("#vn-speaker");
        const txtEl = $("#vn-text");
        const teamEl = $("#vn-team-tag");
        if (spkEl) spkEl.textContent = curCue.speaker || "";
        if (teamEl) {
          teamEl.textContent = curCue.speaker && curCue.team ? curCue.team : "";
          teamEl.classList.toggle("hidden", !(curCue.speaker && curCue.team));
        }
        if (txtEl && curCue.subtitle != null) {
          _stopTypewriter();
          state.typewriterFullText = curCue.subtitle || "";
          state.typewriterDone = true;
          txtEl.textContent = curCue.subtitle || "";
        }
      }
    }
    document.querySelectorAll(".mobile-has-dropdown").forEach((s) => s.__ggxSyncMobileChips?.());
    _syncAllThemedSelects();
  }

  async function _ensureLocalePack(lang) {
    if (_loadedPackCodes.has(lang)) return;
    for (const loader of _localePackLoaders) {
      try {
        const pack = await loader(lang);
        if (pack && typeof pack === "object") {
          const prev = _localeRegistry.get(lang) || { code: lang, label: pack.label || lang, ui: {} };
          _localeRegistry.set(lang, {
            ...prev,
            label: pack.label || prev.label,
            ui: { ...(prev.ui || {}), ...(pack.ui || {}) },
            strings: pack.strings || prev.strings || null,
            domains: pack.domains || prev.domains || null,
            speakerMap: pack.speakerMap || prev.speakerMap || null,
            scenes: pack.scenes || prev.scenes || null,
            talks: pack.talks || prev.talks || null,
            index: pack.index || prev.index || null,
          });
          _loadedPackCodes.add(lang);
          return;
        }
      } catch (_) {}
    }
  }

  window.GGXLocale = {
    getLang: () => _activeLang,
    getAvailable: () => Array.from(_localeRegistry.values()).map(({ code, label }) => ({ code, label })),
    ui: _uiText,
    applyUiTranslations: _applyUiTranslations,
    localizeIndex: _localizeIndex,
    localizeScene: _localizeScene,
    localizeTalk: _localizeTalk,
    ensureLocalePack: _ensureLocalePack,
    ensureLocaleScene: _ensureLocaleScene,
    ensureLocaleTalk: _ensureLocaleTalk,
    registerPackLoader: (fn) => {
      if (typeof fn === "function") _localePackLoaders.push(fn);
    },
    registerLocale: (code, def = {}) => {
      const c = String(code || "").trim();
      if (!c) return;
      const prev = _localeRegistry.get(c) || { code: c, label: def.label || c, ui: {} };
      _localeRegistry.set(c, {
        ...prev,
        label: def.label || prev.label,
        ui: { ...(prev.ui || {}), ...(def.ui || {}) },
        strings: def.strings ?? prev.strings ?? null,
        domains: def.domains ?? prev.domains ?? null,
        speakerMap: def.speakerMap ?? prev.speakerMap ?? null,
        scenes: def.scenes ?? prev.scenes ?? null,
        talks: def.talks ?? prev.talks ?? null,
        index: def.index ?? prev.index ?? null,
      });
      if (_hasDataOverrides(def) || def.ui) _loadedPackCodes.add(c);
      _syncLanguageDropdown();
    },
    setLang: async (lang) => {
      const next = _localeRegistry.has(lang) ? lang : "en";
      _activeLang = next;
      try { localStorage.setItem(GGX_LANG_KEY, next); } catch (_) {}
      document.documentElement.lang = next;
      await _ensureLocalePack(next);
      if (next !== "en") {
        const pre = [];
        if (state.activeSceneMeta?.id) pre.push(_ensureLocaleScene(next, state.activeSceneMeta.id));
        if (smartDevice.activeTalkId) pre.push(_ensureLocaleTalk(next, smartDevice.activeTalkId));
        if (pre.length) await Promise.all(pre);
      }
      _syncLanguageDropdown();
      _rerenderAllForLanguage();
      window.dispatchEvent(new CustomEvent("ggx:languagechange", { detail: { lang: next } }));
      return next;
    },
  };

  // Theme controller (default: "light", cached in localStorage, live OS tracking when "auto")
  const _themeMediaQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  let _themeMode = "light";
  try {
    const savedTheme = localStorage.getItem(GGX_THEME_KEY);
    if (savedTheme === "light" || savedTheme === "dark" || savedTheme === "auto") {
      _themeMode = savedTheme;
    }
  } catch (_) {}

  function _resolveTheme(mode) {
    if (mode === "auto") {
      return _themeMediaQuery && _themeMediaQuery.matches ? "dark" : "light";
    }
    return mode === "dark" ? "dark" : "light";
  }

  function _updateThemeUi(mode) {
    const sw = $("#pref-theme-switch");
    if (sw) {
      sw.dataset.mode = mode;
      sw.querySelectorAll(".theme-slider-opt").forEach((btn) => {
        const active = btn.dataset.themeChoice === mode;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-checked", active ? "true" : "false");
      });
    }
  }

  function _applyTheme(mode, { persist = true } = {}) {
    const norm = mode === "dark" || mode === "auto" ? mode : "light";
    _themeMode = norm;
    const resolved = _resolveTheme(norm);
    const root = document.documentElement;
    root.dataset.themeMode = norm;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
    if (persist) {
      try { localStorage.setItem(GGX_THEME_KEY, norm); } catch (_) {}
    }
    _updateThemeUi(norm);
    window.dispatchEvent(new CustomEvent("ggx:themechange", { detail: { mode: norm, resolved } }));
  }

  window.GGXTheme = {
    getMode: () => _themeMode,
    getResolved: () => _resolveTheme(_themeMode),
    setMode: (mode) => _applyTheme(mode, { persist: true }),
  };

  function _initPreferencesUi() {
    _applyTheme(_themeMode, { persist: false });
    document.documentElement.lang = _activeLang;
    _syncLanguageDropdown();
    _applyUiTranslations(document);
    if (_activeLang !== "en") {
      _ensureLocalePack(_activeLang).then(() => {
        _applyUiTranslations(document);
        document.querySelectorAll(".mobile-has-dropdown").forEach((s) => s.__ggxSyncMobileChips?.());
        _syncAllThemedSelects();
      });
    }

    const sw = $("#pref-theme-switch");
    if (sw) {
      sw.addEventListener("click", (e) => {
        const btn = e.target.closest(".theme-slider-opt");
        if (!btn) return;
        _applyTheme(btn.dataset.themeChoice, { persist: true });
      });
      sw.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const order = ["light", "auto", "dark"];
        const curIdx = Math.max(0, order.indexOf(_themeMode));
        const nextIdx = (curIdx + (e.key === "ArrowRight" ? 1 : -1) + order.length) % order.length;
        _applyTheme(order[nextIdx], { persist: true });
        sw.querySelector(`[data-theme-choice="${order[nextIdx]}"]`)?.focus();
      });
    }

    if (_themeMediaQuery) {
      const onOsThemeChange = () => {
        if (_themeMode === "auto") _applyTheme("auto", { persist: false });
      };
      if (typeof _themeMediaQuery.addEventListener === "function") {
        _themeMediaQuery.addEventListener("change", onOsThemeChange);
      } else if (typeof _themeMediaQuery.addListener === "function") {
        _themeMediaQuery.addListener(onOsThemeChange);
      }
    }

    $("#pref-language-select")?.addEventListener("change", (e) => {
      window.GGXLocale.setLang(e.target.value);
    });
  }

  _initPreferencesUi();
  _initMobileChipDropdowns();
  _initThemedSelects();
  _initRangeFills();
  _syncDeviceMode();
  fetchIndex().catch((err) => {
    console.error("Boot error:", err);
  });
})();