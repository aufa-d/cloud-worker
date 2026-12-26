/**
 * GGXView Data-Driven Unity ParticleSystem Engine (Emotions + Screen VFX)
 * Renders exact Unity ParticleSystem specs extracted from:
 *  - /engine/UI/emotion_vfx_spec.json   (EmotionsIconVfx.prefab + EmotionEffect + TypeToBoneName)
 *  - /engine/VFX/screen_vfx_spec.json   (VE/ADV_* + VE/linesp + catalog dependency textures)
 * Zero hardcoded emoji coordinates or fake CSS gradient fallbacks.
 */
(() => {
  "use strict";

  function evalCurve(curveSpec, tNorm, randSeed = 0.5) {
    if (curveSpec == null) return 0;
    if (typeof curveSpec === "number") return curveSpec;
    const mode = curveSpec.mode || 0;
    if (mode === 0) return Number(curveSpec.val || 0);
    if (mode === 3) {
      const mn = Number(curveSpec.min ?? 0);
      const mx = Number(curveSpec.max ?? mn);
      return mn + (mx - mn) * randSeed;
    }
    const pts = curveSpec.pts;
    if (!Array.isArray(pts) || !pts.length) return Number(curveSpec.val || 0);
    const sample = (arr, t, postInf = 2) => {
      const first = arr[0];
      const last = arr[arr.length - 1];
      if (t <= first[0]) return first[1];
      if (t > last[0]) {
        const span = last[0] - first[0];
        if (postInf === 1 && span > 1e-6) {
          // Unity WrapMode.Cycle (Loop) — used by Heart rotOverLife, Angry/Sparkle/Shock/Silence sizeOverLife
          t = first[0] + (((t - first[0]) % span) + span) % span;
        } else if (postInf === 0 && span > 1e-6) {
          // Unity WrapMode.Oscillate (PingPong)
          const cyc = Math.floor((t - first[0]) / span);
          const rem = (((t - first[0]) % span) + span) % span;
          t = cyc % 2 === 1 ? last[0] - rem : first[0] + rem;
        } else {
          return last[1];
        }
      }
      for (let i = 0; i < arr.length - 1; i++) {
        const a = arr[i];
        const b = arr[i + 1];
        if (t >= a[0] && t <= b[0]) {
          const span = b[0] - a[0];
          const k = span > 1e-6 ? (t - a[0]) / span : 0;
          return a[1] + (b[1] - a[1]) * k;
        }
      }
      return last[1];
    };
    const vMax = sample(pts, tNorm, curveSpec.postInf ?? 2);
    if (mode === 2 && Array.isArray(curveSpec.minPts) && curveSpec.minPts.length) {
      const vMin = sample(curveSpec.minPts, tNorm, curveSpec.minPostInf ?? 2);
      return vMin + (vMax - vMin) * randSeed;
    }
    return vMax;
  }

  function evalGradient(grad, u) {
    let r = 1, g = 1, b = 1, a = 1;
    if (!grad) return [r, g, b, a];
    const cols = grad.colors;
    if (Array.isArray(cols) && cols.length) {
      if (u <= cols[0][0]) {
        r = cols[0][1]; g = cols[0][2]; b = cols[0][3];
      } else if (u >= cols[cols.length - 1][0]) {
        const l = cols[cols.length - 1];
        r = l[1]; g = l[2]; b = l[3];
      } else {
        for (let i = 0; i < cols.length - 1; i++) {
          const c0 = cols[i], c1 = cols[i + 1];
          if (u >= c0[0] && u <= c1[0]) {
            const k = c1[0] > c0[0] ? (u - c0[0]) / (c1[0] - c0[0]) : 0;
            r = c0[1] + (c1[1] - c0[1]) * k;
            g = c0[2] + (c1[2] - c0[2]) * k;
            b = c0[3] + (c1[3] - c0[3]) * k;
            break;
          }
        }
      }
    }
    const alps = grad.alphas;
    if (Array.isArray(alps) && alps.length) {
      if (u <= alps[0][0]) {
        a = alps[0][1];
      } else if (u >= alps[alps.length - 1][0]) {
        a = alps[alps.length - 1][1];
      } else {
        for (let i = 0; i < alps.length - 1; i++) {
          const a0 = alps[i], a1 = alps[i + 1];
          if (u >= a0[0] && u <= a1[0]) {
            const k = a1[0] > a0[0] ? (u - a0[0]) / (a1[0] - a0[0]) : 0;
            a = a0[1] + (a1[1] - a0[1]) * k;
            break;
          }
        }
      }
    }
    return [r, g, b, a];
  }

  // Apply Unity ZXY intrinsic Euler rotation (degrees) to a 3D vector
  function rotateEulerZXY(x, y, z, rxDeg, ryDeg, rzDeg) {
    if (!rxDeg && !ryDeg && !rzDeg) return [x, y, z];
    const D2R = Math.PI / 180;
    const cx = Math.cos(rxDeg * D2R), sx = Math.sin(rxDeg * D2R);
    const cy = Math.cos(ryDeg * D2R), sy = Math.sin(ryDeg * D2R);
    const cz = Math.cos(rzDeg * D2R), sz = Math.sin(rzDeg * D2R);
    // Unity Euler order: first Z, then X, then Y (Ry * Rx * Rz)
    const x1 = x * cz - y * sz;
    const y1 = x * sz + y * cz;
    const z1 = z;
    const x2 = x1;
    const y2 = y1 * cx - z1 * sx;
    const z2 = y1 * sx + z1 * cx;
    return [
      x2 * cy + z2 * sy,
      y2,
      -x2 * sy + z2 * cy,
    ];
  }

  // Deterministic fast PRNG so screen VFX looks crisp and rich without frame jitter
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class UnityVfxEngine {
    constructor() {
      this.emotionSpec = null;
      this.screenVfxSpec = null;
      this.images = new Map();
      this.polarSlashCache = new Map();
      this.tintCanvas = document.createElement("canvas");
      this.tintCanvas.width = 256;
      this.tintCanvas.height = 256;
      this.tintCtx = this.tintCanvas.getContext("2d");

      // Active emotion instances on main VN stage & HiddenCharacter Shot canvas
      this.activeEmotions = [];
      this.activeHiddenEmotions = [];
      // Active screen VFX instances on main VN stage
      this.activeScreenVfx = [];

      this._vnCanvas = null;
      this._vnCtx = null;
      this._shotCanvas = null;
      this._shotCtx = null;
      this._stageProvider = null;
      this._shotStageProvider = null;
      this._rafId = null;
      this._lastMs = 0;
      this._seedCounter = 1;
      this._readyPromise = this._preloadSpecs();
    }

    async _preloadSpecs() {
      const loadJson = async (url) => {
        try {
          const res = await fetch(url);
          if (res.ok) return await res.json();
        } catch (_) {}
        return null;
      };
      const [emo, vfx] = await Promise.all([
        loadJson("/engine/UI/emotion_vfx_spec.json"),
        loadJson("/engine/VFX/screen_vfx_spec.json"),
      ]);
      this.emotionSpec = emo;
      this.screenVfxSpec = vfx;
      if (emo?.atlas) this.getImage(emo.atlas);
      if (vfx?.effects) {
        const urls = new Set();
        for (const eff of Object.values(vfx.effects)) {
          for (const layer of eff.layers || []) {
            if (layer.material?.texture) urls.add(layer.material.texture);
          }
        }
        urls.forEach((u) => this.getImage(u));
      }
    }

    getImage(url) {
      if (!url) return null;
      let entry = this.images.get(url);
      if (!entry) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        entry = { img, loaded: false };
        img.onload = () => {
          entry.loaded = true;
        };
        img.onerror = () => {
          // Evict failed texture entry so transient network/CORS errors can recover
          if (this.images.get(url) === entry) this.images.delete(url);
        };
        img.src = (window.GGXCloud && window.GGXCloud.engineUrl) ? window.GGXCloud.engineUrl(url) : url;
        this.images.set(url, entry);
      }
      return entry.loaded && entry.img.naturalWidth > 0 ? entry.img : null;
    }

    attach({ vnCanvas, shotCanvas, getVnStage, getShotStage }) {
      this._vnCanvas = vnCanvas || null;
      this._vnCtx = this._vnCanvas ? this._vnCanvas.getContext("2d") : null;
      this._shotCanvas = shotCanvas || null;
      this._shotCtx = this._shotCanvas ? this._shotCanvas.getContext("2d") : null;
      this._stageProvider = getVnStage || null;
      this._shotStageProvider = getShotStage || null;
      if (this.activeEmotions.length || this.activeHiddenEmotions.length || this.activeScreenVfx.length) {
        this._ensureLoop();
      }
    }

    _ensureLoop() {
      if (this._rafId !== null) return;
      this._lastMs = performance.now();
      const tick = (now) => {
        const dt = Math.min(0.05, Math.max(0.001, (now - this._lastMs) / 1000));
        this._lastMs = now;
        if (!document.hidden) {
          try {
            this.renderFrame(dt, now);
          } catch (err) {
            console.warn("[GGXVfxEngine] renderFrame error:", err);
          }
        }
        if (
          this.activeEmotions.length ||
          this.activeHiddenEmotions.length ||
          this.activeScreenVfx.length
        ) {
          this._rafId = requestAnimationFrame(tick);
        } else {
          this._rafId = null;
        }
      };
      this._rafId = requestAnimationFrame(tick);
    }

    clearEmotions() {
      this.activeEmotions = [];
      this._clearCanvas(this._vnCanvas, this._vnCtx);
    }

    clearHiddenEmotions() {
      this.activeHiddenEmotions = [];
      this._clearCanvas(this._shotCanvas, this._shotCtx);
    }

    clearScreenVfx(onlyLooping = false) {
      if (onlyLooping) {
        this.activeScreenVfx = this.activeScreenVfx.filter((fx) => !fx.def?.looping && fx.name !== "linesp");
      } else {
        this.activeScreenVfx = [];
      }
      if (!this.activeEmotions.length && !this.activeScreenVfx.length) {
        this._clearCanvas(this._vnCanvas, this._vnCtx);
      }
    }

    clearAll() {
      this.activeEmotions = [];
      this.activeHiddenEmotions = [];
      this.activeScreenVfx = [];
      this._clearCanvas(this._vnCanvas, this._vnCtx);
      this._clearCanvas(this._shotCanvas, this._shotCtx);
    }

    _clearCanvas(canvas, ctx) {
      if (!canvas || !ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    _syncCanvasSize(canvas) {
      if (!canvas) return { w: 0, h: 0, dpr: 1 };
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      return { w, h, dpr };
    }

    _buildEmitterState(ps, rng) {
      const delay = Math.max(0, evalCurve(ps.startDelay, 0, rng()));
      const burstSchedule = [];
      if (ps.emitEnabled !== false && Array.isArray(ps.bursts)) {
        for (const b of ps.bursts) {
          const cycles = Math.max(1, b.cycles || 1);
          const interval = Math.max(0.01, b.interval || 0.01);
          for (let c = 0; c < cycles; c++) {
            burstSchedule.push({
              time: delay + (b.time || 0) + c * interval,
              count: Math.max(1, b.count || 1),
              fired: false,
            });
          }
        }
      }
      const initRate = evalCurve(ps.rateOverTime, 0, 0.5);
      return {
        delay,
        elapsed: 0,
        rateAccum: initRate > 0 ? 1 : 0,
        emitIndex: 0,
        burstSchedule,
        particles: [],
        rng,
      };
    }

    _spawnParticle(ps, emState, emitTimeNorm, onSpawn = null, burstIdx = -1, burstCount = 1) {
      const r = emState.rng;
      const emitIdx = emState.emitIndex++;
      const life = Math.max(0.05, evalCurve(ps.startLifetime, emitTimeNorm, r()));
      const speed = evalCurve(ps.startSpeed, emitTimeNorm, r());
      const szX = Math.max(0.001, evalCurve(ps.startSize, emitTimeNorm, r()));
      const szY = ps.size3D && ps.startSizeY ? Math.max(0.001, evalCurve(ps.startSizeY, emitTimeNorm, r())) : szX;
      const rotZ = evalCurve(ps.startRotZ, emitTimeNorm, r());

      let px = 0, py = 0, pz = 0;
      let vx = 0, vy = 0, vz = 0;
      const sh = ps.shape;
      if (sh) {
        const rad = sh.radius || 0;
        const rt = sh.radiusThickness != null ? Math.max(0, Math.min(1, sh.radiusThickness)) : 1;
        const arcDeg = sh.arc ?? 360;
        const arcMode = sh.arcMode || 0;
        let arcFrac = r();
        if (arcMode === 3 && burstIdx >= 0 && burstCount > 0) {
          // BurstSpread: evenly distribute around arc (e.g. ADV_Hit1/3, ADV_Slash1, ADV_Explode1)
          arcFrac = burstIdx / burstCount;
        } else if (arcMode === 1) {
          // Loop: sequential around arc
          arcFrac = ((emitIdx % Math.max(1, burstCount)) / Math.max(1, burstCount) + emitTimeNorm) % 1;
        } else if (arcMode === 2) {
          // PingPong
          const rawP = ((emitIdx % Math.max(1, burstCount)) / Math.max(1, burstCount) + emitTimeNorm) * 2;
          const m = rawP % 2;
          arcFrac = m > 1 ? 2 - m : m;
        }
        const angRad = (arcFrac * arcDeg * Math.PI) / 180;
        const scX = sh.scale?.[0] ?? 1;
        const scY = sh.scale?.[1] ?? 1;
        const scZ = sh.scale?.[2] ?? 1;
        let lx = 0, ly = 0, lz = 0;
        let dvx = 0, dvy = 0, dvz = 0;
        const radialFactor2D = () => (rt <= 0 ? 1 : (1 - rt) + rt * Math.sqrt(r()));
        const radialFactor3D = () => (rt <= 0 ? 1 : (1 - rt) + rt * Math.cbrt(r()));

        if (sh.type === 0 || sh.type === 1 || sh.type === 2 || sh.type === 3) {
          // 0=Sphere, 1=SphereShell, 2=Hemisphere, 3=HemisphereShell
          const u = (sh.type === 2 || sh.type === 3) ? r() : (r() * 2 - 1);
          const sq = Math.sqrt(Math.max(0, 1 - u * u));
          const dx = sq * Math.cos(angRad);
          const dy = sq * Math.sin(angRad);
          const dz = u;
          const isShell = sh.type === 1 || sh.type === 3;
          const dist = rad * (isShell ? 1 : radialFactor3D());
          lx = dx * dist * scX;
          ly = dy * dist * scY;
          lz = dz * dist * scZ;
          dvx = dx * speed;
          dvy = dy * speed;
          dvz = dz * speed;
        } else if (sh.type === 10 || sh.type === 11 || sh.type === 17) {
          // 10=Circle, 11=CircleEdge, 17=Donut (in local XY plane)
          const dist = rad * (sh.type === 11 ? 1 : radialFactor2D());
          lx = Math.cos(angRad) * dist * scX;
          ly = Math.sin(angRad) * dist * scY;
          dvx = Math.cos(angRad) * speed;
          dvy = Math.sin(angRad) * speed;
        } else if (sh.type === 4 || sh.type === 7 || sh.type === 8 || sh.type === 9) {
          // 4=Cone, 7=ConeShell, 8=ConeVolume, 9=ConeVolumeShell (Unity fires along local +Z)
          const halfAng = ((sh.angle || 25) * Math.PI) / 180;
          const isShell = sh.type === 7 || sh.type === 9;
          const rf = isShell ? 1 : radialFactor2D();
          const rDist = rad * rf;
          const coneA = rf * halfAng;
          lx = Math.cos(angRad) * rDist * scX;
          ly = Math.sin(angRad) * rDist * scY;
          if (sh.type === 8 || sh.type === 9) lz = r() * (sh.length || 5) * scZ;
          const sinC = Math.sin(coneA);
          dvx = Math.cos(angRad) * sinC * speed;
          dvy = Math.sin(angRad) * sinC * speed;
          dvz = Math.cos(coneA) * speed;
        } else if (sh.type === 5 || sh.type === 15 || sh.type === 16) {
          // 5=Box, 15=BoxShell, 16=BoxEdge (Unity emits along local +Z, NOT random 360 XY!)
          lx = (r() - 0.5) * scX;
          ly = (r() - 0.5) * scY;
          lz = (r() - 0.5) * scZ;
          dvz = speed;
        } else if (sh.type === 12) {
          // 12=SingleSidedEdge (along local X, emits along local +Y)
          lx = (arcFrac * 2 - 1) * rad * scX;
          dvy = speed;
        } else {
          dvz = speed;
        }

        if (sh.randDir > 0 && speed !== 0) {
          const ru = r() * 2 - 1;
          const rphi = r() * Math.PI * 2;
          const rsq = Math.sqrt(Math.max(0, 1 - ru * ru));
          const k = Math.min(1, sh.randDir);
          const bx = (dvx / speed) * (1 - k) + rsq * Math.cos(rphi) * k;
          const by = (dvy / speed) * (1 - k) + rsq * Math.sin(rphi) * k;
          const bz = (dvz / speed) * (1 - k) + ru * k;
          const bl = Math.hypot(bx, by, bz) || 1;
          dvx = (bx / bl) * speed;
          dvy = (by / bl) * speed;
          dvz = (bz / bl) * speed;
        }
        if (sh.randPos > 0) {
          lx += (r() * 2 - 1) * sh.randPos;
          ly += (r() * 2 - 1) * sh.randPos;
          lz += (r() * 2 - 1) * sh.randPos;
        }

        const srx = sh.rot?.[0] || 0;
        const sry = sh.rot?.[1] || 0;
        const srz = sh.rot?.[2] || 0;
        if (srx || sry || srz) {
          [lx, ly, lz] = rotateEulerZXY(lx, ly, lz, srx, sry, srz);
          [dvx, dvy, dvz] = rotateEulerZXY(dvx, dvy, dvz, srx, sry, srz);
        }

        px = (sh.pos?.[0] || 0) + lx;
        py = (sh.pos?.[1] || 0) + ly;
        pz = (sh.pos?.[2] || 0) + lz;
        vx = dvx;
        vy = dvy;
        vz = dvz;
      } else if (speed !== 0) {
        // Unity disabled ShapeModule emits strictly along local +Z
        vz = speed;
      }

      let col = ps.startColor ? [...ps.startColor] : [1, 1, 1, 1];
      if (ps.startColorMin) {
        const k = r();
        col = [
          ps.startColorMin[0] + (col[0] - ps.startColorMin[0]) * k,
          ps.startColorMin[1] + (col[1] - ps.startColorMin[1]) * k,
          ps.startColorMin[2] + (col[2] - ps.startColorMin[2]) * k,
          ps.startColorMin[3] + (col[3] - ps.startColorMin[3]) * k,
        ];
      }

      const particle = {
        age: 0,
        life,
        x: px,
        y: py,
        z: pz,
        vx,
        vy,
        vz,
        lastDx: vx,
        lastDy: vy,
        lastDz: vz,
        szX,
        szY,
        rot: rotZ,
        col,
        seedSize: r(),
        seedVel: r(),
        seedRot: r(),
        seedUv: r(),
      };
      emState.particles.push(particle);
      if (typeof onSpawn === "function") onSpawn(particle);
      return particle;
    }

    _stepEmitter(ps, emState, dt, onSpawn = null) {
      const prevT = emState.elapsed;
      emState.elapsed += dt;
      const dur = Math.max(0.05, ps.duration || 1.0);
      const localT = emState.elapsed - emState.delay;
      const emitNorm = Math.max(0, Math.min(1, localT / dur));

      // Fire scheduled bursts
      for (const b of emState.burstSchedule) {
        if (!b.fired && emState.elapsed >= b.time) {
          b.fired = true;
          for (let i = 0; i < b.count; i++) {
            this._spawnParticle(ps, emState, emitNorm, onSpawn, i, b.count);
          }
        }
      }

      // Continuous emission while within duration (or looping).
      const emitWindow = ps.looping ? dur : Math.min(dur, 4.0);
      if (ps.emitEnabled !== false && localT >= 0 && (ps.looping || localT <= emitWindow)) {
        const rate = evalCurve(ps.rateOverTime, emitNorm, 0.5);
        if (rate > 0) {
          // Support high-rate Unity emitters (e.g. ADV_Blow rate=200/s) smoothly
          const cappedRate = Math.min(rate, 240);
          emState.rateAccum += cappedRate * dt;
          while (emState.rateAccum >= 1 && emState.particles.length < 320) {
            emState.rateAccum -= 1;
            this._spawnParticle(ps, emState, emitNorm, onSpawn);
          }
        }
      }

      // Loop bursts if looping
      if (ps.looping && prevT < dur && emState.elapsed >= dur) {
        emState.elapsed %= dur;
        for (const b of emState.burstSchedule) b.fired = false;
      }

      // Integrate living particles
      const alive = [];
      for (const p of emState.particles) {
        p.age += dt;
        if (p.age >= p.life) continue;
        const u = Math.max(0, Math.min(1, p.age / p.life));
        let dx = p.vx;
        let dy = p.vy;
        let dz = p.vz || 0;
        if (ps.velOverLife) {
          const sm = evalCurve(ps.velOverLife.speedMod, u, p.seedVel) || 1;
          dx = dx * sm + evalCurve(ps.velOverLife.x, u, p.seedVel);
          dy = dy * sm + evalCurve(ps.velOverLife.y, u, p.seedVel);
          dz = dz * sm + (ps.velOverLife.z ? evalCurve(ps.velOverLife.z, u, p.seedVel) : 0);
        }
        if (ps.limitVel) {
          const lim = Math.max(0, evalCurve(ps.limitVel.limit, u, p.seedVel));
          const damp = Math.max(0, Math.min(1, Number(ps.limitVel.dampen || 0)));
          const spd = Math.hypot(dx, dy, dz);
          if (spd > lim && spd > 1e-6) {
            const newSpd = spd - (spd - lim) * Math.min(1, damp * (dt * 60));
            const ratio = newSpd / spd;
            dx *= ratio; dy *= ratio; dz *= ratio;
            p.vx *= ratio; p.vy *= ratio; p.vz = (p.vz || 0) * ratio;
          }
        }
        p.x += dx * dt;
        p.y += dy * dt;
        p.z = (p.z || 0) + dz * dt;
        p.lastDx = dx;
        p.lastDy = dy;
        p.lastDz = dz;
        if (ps.rotOverLife) {
          // Unity RotationOverLifetime curve is angular velocity in deg/sec (converted in extractor)
          p.rot += evalCurve(ps.rotOverLife, u, p.seedRot) * dt;
        }
        alive.push(p);
      }
      emState.particles = alive;
    }

    triggerEmotions(chars) {
      this.activeEmotions = [];
      if (!Array.isArray(chars) || !chars.length) {
        if (!this.activeScreenVfx.length) this._clearCanvas(this._vnCanvas, this._vnCtx);
        return;
      }
      const spawnAll = () => {
        if (!this.emotionSpec?.emotions) return;
        for (const c of chars) {
          const emCode = Number(c.emotionType);
          const emoDef = this.emotionSpec.emotions[String(emCode)];
          if (!emoDef || !c.spineKey) continue;
          const rng = mulberry32((this._seedCounter++ * 2654435761) >>> 0);
          const emState = this._buildEmitterState(emoDef.ps, rng);
          // Immediately trigger t=0 burst on spawn frame so frame 0 renders immediately
          this._stepEmitter(emoDef.ps, emState, 0.001);
          this.activeEmotions.push({
            charSpec: c,
            emoDef,
            emState,
            elapsed: 0.001,
          });
        }
        if (this.activeEmotions.length) this._ensureLoop();
      };
      if (this.emotionSpec) spawnAll();
      else this._readyPromise.then(spawnAll);
    }

    triggerHiddenEmotion(hc) {
      this.activeHiddenEmotions = [];
      if (!hc || !hc.emotionType || !hc.spineKey) {
        this._clearCanvas(this._shotCanvas, this._shotCtx);
        return;
      }
      const spawnHc = () => {
        if (!this.emotionSpec?.emotions) return;
        const emoDef = this.emotionSpec.emotions[String(Number(hc.emotionType))];
        if (!emoDef) return;
        const rng = mulberry32((this._seedCounter++ * 2654435761) >>> 0);
        const emState = this._buildEmitterState(emoDef.ps, rng);
        this._stepEmitter(emoDef.ps, emState, 0.001);
        this.activeHiddenEmotions.push({
          charSpec: hc,
          emoDef,
          emState,
          elapsed: 0.001,
        });
        this._ensureLoop();
      };
      if (this.emotionSpec) spawnHc();
      else this._readyPromise.then(spawnHc);
    }

    getScreenVfxDurationMs(fxNames) {
      if (!Array.isArray(fxNames) || !fxNames.length || !this.screenVfxSpec?.effects) return 0;
      let maxMs = 0;
      for (const rawName of fxNames) {
        const name = String(rawName || "").trim();
        const def = this.screenVfxSpec.effects[name];
        if (!def || def.looping || name === "linesp") continue;
        const durSec = Number(def.duration || 0.6);
        if (durSec > 0) maxMs = Math.max(maxMs, Math.round(durSec * 1000));
      }
      return maxMs;
    }

    _spawnSubEmittersForParticle(fx, parentLayer, p) {
      const subIndices = parentLayer.subEmitters;
      if (!Array.isArray(subIndices) || !subIndices.length) return;
      const allLayers = fx.def?.layers || [];
      const pWx = parentLayer.worldPos?.[0] || 0;
      const pWy = parentLayer.worldPos?.[1] || 0;
      const wm = parentLayer.worldMat;
      let ox, oy;
      if (wm) {
        const pz = p.z || 0;
        ox = pWx + wm[0][0] * p.x + wm[0][1] * p.y + wm[0][2] * pz;
        oy = pWy + wm[1][0] * p.x + wm[1][1] * p.y + wm[1][2] * pz;
      } else {
        const pWsx = Math.abs(parentLayer.worldScale?.[0] || 1);
        const pWsy = Math.abs(parentLayer.worldScale?.[1] || 1);
        const pRot = ((parentLayer.worldRotDeg || 0) * Math.PI) / 180;
        const lx = p.x * pWsx;
        const ly = p.y * pWsy;
        ox = pWx + lx * Math.cos(pRot) - ly * Math.sin(pRot);
        oy = pWy + lx * Math.sin(pRot) + ly * Math.cos(pRot);
      }
      for (const idx of subIndices) {
        const childDef = allLayers[idx];
        if (!childDef?.ps) continue;
        if (fx.dynamicLayers.length >= 256) break;
        const spawnIdx = (fx._subSpawnSeq = (fx._subSpawnSeq || 0) + 1);
        const baseSeed = childDef.ps.fixedSeed != null ? (childDef.ps.fixedSeed >>> 0) : ((this._seedCounter++ * 1597334677) >>> 0);
        const layerSeed = (baseSeed ^ Math.imul(spawnIdx, 2654435761)) >>> 0;
        const rng = mulberry32(layerSeed);
        const emState = this._buildEmitterState(childDef.ps, rng);
        const onNested = Array.isArray(childDef.subEmitters) && childDef.subEmitters.length
          ? (cp) => this._spawnSubEmittersForParticle(fx, childDef, cp)
          : null;
        this._stepEmitter(childDef.ps, emState, 0.001, onNested);
        fx.dynamicLayers.push({
          layer: childDef,
          emState,
          offsetX: ox,
          offsetY: oy,
          isDynamic: true,
        });
      }
    }

    triggerScreenEffects(fxNames) {
      this.activeScreenVfx = [];
      if (!Array.isArray(fxNames) || !fxNames.length) return;
      const spawnFx = () => {
        if (!this.screenVfxSpec?.effects) return;
        for (const rawName of fxNames) {
          const name = String(rawName || "").trim();
          const def = this.screenVfxSpec.effects[name];
          if (!def) continue;
          const fx = {
            name,
            def,
            layers: [],
            dynamicLayers: [],
            elapsed: 0.001,
            seed: (this._seedCounter++ * 2246822519) >>> 0,
          };
          for (const layer of def.layers || []) {
            if (layer.isSubEmitter) continue;
            const layerSeed = layer.ps.fixedSeed != null ? (layer.ps.fixedSeed >>> 0) : ((this._seedCounter++ * 1597334677) >>> 0);
            const rng = mulberry32(layerSeed);
            const emState = this._buildEmitterState(layer.ps, rng);
            const onSpawn = Array.isArray(layer.subEmitters) && layer.subEmitters.length
              ? (p) => this._spawnSubEmittersForParticle(fx, layer, p)
              : null;
            this._stepEmitter(layer.ps, emState, 0.001, onSpawn);
            fx.layers.push({ layer, emState, offsetX: 0, offsetY: 0 });
          }
          this.activeScreenVfx.push(fx);
        }
        if (this.activeScreenVfx.length) this._ensureLoop();
      };
      if (this.screenVfxSpec) spawnFx();
      else this._readyPromise.then(spawnFx);
    }

    _drawTintedCell(ctx, img, sx, sy, sw, sh, dx, dy, dw, dh, rgba, additive, hdrGain = 1) {
      const [r, g, b, a] = rgba;
      if (a <= 0.004 || dw <= 0.0001 || dh <= 0.0001) return;
      const maxRgb = Math.max(r, g, b) * Math.max(1, Number(hdrGain || 1));
      const needsTint = r < 0.985 || g < 0.985 || b < 0.985;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, a));
      ctx.globalCompositeOperation = additive ? "lighter" : "source-over";
      const drawWithBloom = (src, srcX, srcY, srcW, srcH) => {
        ctx.drawImage(src, srcX, srcY, srcW, srcH, dx, dy, dw, dh);
        if (additive && maxRgb > 1.2) {
          // URP HDR bloom pass (ShaderGraph Color_* intensity 3.5..8.0): crisp core + luminous soft outer bloom
          const extra = Math.min(1, (maxRgb - 1.0) / 5.0);
          ctx.globalAlpha = Math.max(0, Math.min(0.85, a * (0.35 + 0.5 * extra)));
          ctx.drawImage(src, srcX, srcY, srcW, srcH, dx, dy, dw, dh);
          const padW = dw * (0.14 + 0.14 * extra);
          const padH = dh * (0.14 + 0.14 * extra);
          ctx.globalAlpha = Math.max(0, Math.min(0.42, a * (0.18 + 0.24 * extra)));
          ctx.drawImage(src, srcX, srcY, srcW, srcH, dx - padW, dy - padH, dw + padW * 2, dh + padH * 2);
        }
      };
      if (!needsTint) {
        drawWithBloom(img, sx, sy, sw, sh);
      } else {
        const tw = Math.min(256, Math.max(32, Math.round(sw)));
        const th = Math.min(256, Math.max(32, Math.round(sh)));
        if (this.tintCanvas.width !== tw || this.tintCanvas.height !== th) {
          this.tintCanvas.width = tw;
          this.tintCanvas.height = th;
        }
        const tctx = this.tintCtx;
        tctx.setTransform(1, 0, 0, 1, 0, 0);
        tctx.clearRect(0, 0, tw, th);
        tctx.globalCompositeOperation = "source-over";
        tctx.drawImage(img, sx, sy, sw, sh, 0, 0, tw, th);
        tctx.globalCompositeOperation = "multiply";
        tctx.fillStyle = `rgb(${Math.round(Math.min(1, r) * 255)},${Math.round(Math.min(1, g) * 255)},${Math.round(Math.min(1, b) * 255)})`;
        tctx.fillRect(0, 0, tw, th);
        tctx.globalCompositeOperation = "destination-in";
        tctx.drawImage(img, sx, sy, sw, sh, 0, 0, tw, th);
        drawWithBloom(this.tintCanvas, 0, 0, tw, th);
      }
      ctx.restore();
    }

    _renderEmotionInstance(ctx, stage, W, H, inst, isShot = false) {
      const spec = this.emotionSpec;
      const atlasImg = spec ? this.getImage(spec.atlas) : null;
      if (!atlasImg || !stage?.renderer?.camera) return;

      const cam = stage.renderer.camera;
      const viewW = cam.viewportWidth * cam.zoom;
      const viewH = cam.viewportHeight * cam.zoom;
      if (!viewW || !viewH) return;
      const pxPerX = W / viewW;
      const pxPerY = H / viewH;

      const c = inst.charSpec;
      const emoDef = inst.emoDef;
      const ps = emoDef.ps;

      // Resolve target Spine actor / skeleton
      let actor = null;
      let skel = null;
      if (isShot) {
        skel = stage.skeleton;
      } else {
        const actors = stage.multiActors || [];
        actor =
          actors.find((a) => a.spec.slot === c.slot) ||
          actors.find((a) => a.spec.spineKey === c.spineKey) ||
          null;
        skel = actor?.skeleton || stage.skeleton;
      }

      const U = (spec.spinePixelsPerUnit || 100) * (spec.positionScale || 5); // 500 Spine px / Unity particle unit
      let mA = 1, mB = 0, mC = 0, mD = 1;
      let ox = 0, oy = 0;

      if (!isShot && (c.isCockpit || actor?.spec?.isCockpit) && actor?.cockpitRect) {
        // Exact Unity Scenario prefab: Cockpit Overlay/Emotion anchored at top-left (0, 1) with scale = 100 (* Position.scale 5 = 500)
        const cr = actor.cockpitRect;
        if (cr.monScale <= 0.015 || cr.size < 2) return;
        const shk = actor._cockpitShake || { x: 0, y: 0 };
        const tlWx = cr.cx + shk.x - cr.size * 0.5;
        const tlWy = cr.cy + shk.y + cr.size * 0.5;
        ox = (0.5 + (tlWx - cam.position.x) / viewW) * W;
        oy = (0.5 - (tlWy - cam.position.y) / viewH) * H;
        const cScale = (spec.cockpitEmotionScale || 100) * (spec.positionScale || 5) * cr.monScale;
        mA = cScale * pxPerX;
        mB = 0;
        mC = 0;
        mD = -cScale * pxPerY;
      } else if (skel) {
        // Exact Unity BoneFollower: followXYPosition=1, followBoneRotation=1, followSkeletonFlip=1, followLocalScale=1
        const boneOrder =
          emoDef.bone === "emotion_lower"
            ? ["emotion_lower", "mouth", "face_locator", "10_face", "10_head", "head"]
            : [emoDef.bone, "emotion_top_left", "emotion_top_right", "10_head", "head"];
        let bone = null;
        let chosen = "";
        for (const bn of boneOrder) {
          const b = skel.findBone(bn);
          if (b && isFinite(b.worldX) && isFinite(b.worldY)) {
            bone = b;
            chosen = bn;
            break;
          }
        }
        if (!bone) return;
        let wx = bone.worldX;
        let wy = bone.worldY;
        const ba = isFinite(bone.a) ? bone.a : (skel.scaleX || 1);
        const bb = isFinite(bone.b) ? bone.b : 0;
        const bc = isFinite(bone.c) ? bone.c : 0;
        const bd = isFinite(bone.d) ? bone.d : (skel.scaleY || 1);
        // Only if a non-standard model lacks emotion_* bones completely, offset from head bone in skeleton space
        if (!chosen.startsWith("emotion_")) {
          const sx = Math.abs(skel.scaleX || 1);
          const sy = Math.abs(skel.scaleY || 1);
          if (emoDef.bone === "emotion_lower") {
            wy -= 55 * sy;
          } else {
            wx += (emoDef.bone === "emotion_top_right" ? 110 : -110) * sx;
            wy += 140 * sy;
          }
        }
        ox = (0.5 + (wx - cam.position.x) / viewW) * W;
        oy = (0.5 - (wy - cam.position.y) / viewH) * H;
        // Spine world -> Canvas 2D pixel affine matrix (Y-up -> Y-down)
        mA = ba * U * pxPerX;
        mC = -bc * U * pxPerY;
        mB = bb * U * pxPerX;
        mD = -bd * U * pxPerY;

        // Safe-frame clamp for tall/edge characters (e.g. Mao Taiga height=180cm, emotion_top_left Y=1465, or close-ups):
        // Keeps exact Unity BoneFollower coordinates whenever the full reaction fits inside the stage,
        // and only nudges inward by the exact overflow so tall/edge emotions never clip past the frame border.
        const scalePxX = Math.hypot(mA, mB) || (U * pxPerX);
        const scalePxY = Math.hypot(mC, mD) || (U * pxPerY);
        const baseSz = Number(ps.startSize?.val ?? ps.startSize?.max ?? 0.4);
        const lpxEst = emoDef.localPos?.[0] || 0;
        const lpyEst = emoDef.localPos?.[1] || 0;
        const pivXEst = ps.pivot?.[0] || 0;
        const pivYEst = ps.pivot?.[1] || 0;
        let upDrift = 0;
        if (ps.velOverLife?.y) {
          const vy0 = evalCurve(ps.velOverLife.y, 0, 0.5);
          const vyMid = evalCurve(ps.velOverLife.y, 0.35, 0.5);
          const avgUp = Math.max(0, (vy0 + vyMid) * 0.5);
          const lifeEst = Number(ps.startLifetime?.val ?? ps.startLifetime?.max ?? 0.8);
          upDrift = avgUp * Math.min(lifeEst, 0.75) * 0.65;
        }
        const glyphHalfX = Math.max(22 * (W / 1920), baseSz * 0.36 * scalePxX);
        const glyphHalfY = Math.max(22 * (H / 1080), baseSz * 0.36 * scalePxY);
        const topReachPx = Math.max(glyphHalfY, (lpyEst + pivYEst * baseSz + upDrift + baseSz * 0.36) * scalePxY);
        const sideReachPx = Math.max(glyphHalfX, (Math.abs(lpxEst) + Math.abs(pivXEst) * baseSz + baseSz * 0.36) * scalePxX);
        const marginTop = 0.025 * H;
        const marginSide = 0.025 * W;
        const minOy = topReachPx + marginTop;
        const maxOy = H - glyphHalfY - marginTop;
        if (minOy < maxOy) {
          if (oy < minOy) oy = minOy;
          else if (oy > maxOy) oy = maxOy;
        }
        if (isShot) {
          // ADV Shot wrapper spans the full 100% ADV width with the character anchored near the left edge (8%).
          // Keep exact Unity BoneFollower X (identical to normal standing Spine mode) so left-side reactions
          // (Sweat1/Sweat2/Surprise/Silence/etc.) stay on the left temple with natural outward direction instead
          // of being pushed rightward across the character's face.
          const shotMinOx = 12 * (W / 1920);
          const shotMaxOx = W - sideReachPx - marginSide;
          if (shotMinOx < shotMaxOx) {
            if (ox < shotMinOx) ox = shotMinOx;
            else if (ox > shotMaxOx) ox = shotMaxOx;
          }
        } else {
          const minOx = sideReachPx + marginSide;
          const maxOx = W - sideReachPx - marginSide;
          if (minOx < maxOx) {
            if (ox < minOx) ox = minOx;
            else if (ox > maxOx) ox = maxOx;
          }
        }
      } else {
        return;
      }

      const tilesX = ps.uv?.tilesX || spec.tilesX || 4;
      const tilesY = ps.uv?.tilesY || spec.tilesY || 4;
      const cellW = atlasImg.naturalWidth / tilesX;
      const cellH = atlasImg.naturalHeight / tilesY;
      const staticTile = ps.uv?.tile ?? Math.max(0, emoDef.id - 1);
      const col = staticTile % tilesX;
      const row = Math.floor(staticTile / tilesX);
      const srcX = col * cellW;
      const srcY = row * cellH;

      const pivX = ps.pivot?.[0] || 0;
      const pivY = ps.pivot?.[1] || 0;
      const lpx = emoDef.localPos?.[0] || 0;
      const lpy = emoDef.localPos?.[1] || 0;
      const lrot = ((emoDef.localRotDeg || 0) * Math.PI) / 180;
      // Tile 11 (Silence "..." speech bubble) has its tail pointing bottom-left in the atlas.
      // When anchored on the LEFT side of the speaker (emotion_top_left or Cockpit top-left),
      // mirror horizontally so the speech-bubble tail points bottom-right toward the speaker's head.
      const isLeftAnchor = Boolean(
        (!isShot && (c.isCockpit || actor?.spec?.isCockpit)) ||
        emoDef.bone === "emotion_top_left"
      );
      const flipX = emoDef.id === 12 && isLeftAnchor ? -1 : 1;

      ctx.save();
      ctx.setTransform(mA, mC, mB, mD, ox, oy);
      if (lpx || lpy) ctx.translate(lpx, lpy);
      if (lrot) ctx.rotate(lrot);

      for (const p of inst.emState.particles) {
        const u = Math.max(0, Math.min(1, p.age / p.life));
        const szMul = ps.sizeOverLife ? evalCurve(ps.sizeOverLife.x, u, p.seedSize) : 1;
        const sz = Math.max(0.001, p.szX * szMul);
        const [, , , gradA] = ps.colorOverLife ? evalGradient(ps.colorOverLife, u) : [1, 1, 1, 1];
        const alpha = Math.max(0, Math.min(1, (p.col?.[3] ?? 1) * gradA));
        if (alpha <= 0.004) continue;

        ctx.save();
        ctx.translate(p.x, p.y);
        if (p.rot) ctx.rotate((p.rot * Math.PI) / 180);
        // Apply exact Unity ParticleSystemRenderer.m_Pivot before flipping Y for right-side-up image draw
        ctx.translate(pivX * sz, pivY * sz);
        ctx.scale(flipX, -1);
        ctx.globalAlpha = alpha;
        // Draw FULL uncropped 256x256 cell so Unity localPosition + m_Pivot align to the exact pixel
        ctx.drawImage(atlasImg, srcX, srcY, cellW, cellH, -sz / 2, -sz / 2, sz, sz);
        ctx.restore();
      }
      ctx.restore();
    }

    _renderSpeedlines(ctx, W, H, fx) {
      // Exact EFMat_saturated_lineworkWi parameters from VE/linesp (_Speed=50, _CenterScale=[-0.11, 0.5])
      const sh = fx.def?.spriteShader || {};
      const speed = Number(sh.speed || 50);
      const cs = Array.isArray(sh.centerScale) ? sh.centerScale : [-0.11, 0.5];
      const t = fx.elapsed;
      const cx = W * 0.5;
      const cy = H * 0.5;
      const maxR = Math.hypot(cx, cy) * 1.18;
      const baseClearR = Math.min(W, H) * Math.max(0.28, Math.min(0.46, Number(cs[1] || 0.5) * 0.78));
      const count = 64;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      const frameStep = Math.floor(t * Math.max(18, Math.min(36, speed * 0.55)));
      const rng = mulberry32((fx.seed ^ (frameStep * 2654435761)) >>> 0);
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2 + (rng() - 0.5) * 0.065;
        const innerR = baseClearR + rng() * Math.min(W, H) * 0.24;
        const halfW = (0.0028 + rng() * 0.0095) * Math.min(W, H);
        const alpha = 0.42 + rng() * 0.50;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(angle);
        const grad = ctx.createLinearGradient(innerR, 0, maxR, 0);
        grad.addColorStop(0, "rgba(255,255,255,0)");
        grad.addColorStop(0.22, `rgba(255,255,255,${alpha.toFixed(3)})`);
        grad.addColorStop(1, `rgba(255,255,255,${Math.min(0.95, alpha * 1.05).toFixed(3)})`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(innerR, 0);
        ctx.lineTo(maxR, -halfW);
        ctx.lineTo(maxR, halfW);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    }

    _getPolarSlashSprite(img) {
      if (!img || !img.naturalWidth || !img.naturalHeight) return null;
      const cacheKey = img.src || "__slash";
      const cached = this.polarSlashCache.get(cacheKey);
      if (cached) return cached;

      // Rasterize straight sword-slash ribbon texture (e.g. EFTex_Slash2) onto a true 3D-style
      // PolyTiltedTube01 crescent ring (rInner=0.38 -> rOuter=0.98 across a crisp 210deg blade arc)
      // so ADV_Swing / ADV_Slash render as sharp curved anime sword arcs instead of blurry squares.
      const S = 512;
      const srcC = document.createElement("canvas");
      srcC.width = img.naturalWidth;
      srcC.height = img.naturalHeight;
      const sctx = srcC.getContext("2d");
      sctx.drawImage(img, 0, 0);
      const sw = srcC.width;
      const sh = srcC.height;
      const srcData = sctx.getImageData(0, 0, sw, sh).data;

      const outC = document.createElement("canvas");
      outC.width = S;
      outC.height = S;
      const octx = outC.getContext("2d");
      const outImg = octx.createImageData(S, S);
      const dst = outImg.data;

      const half = S * 0.5;
      const rInner = 0.36;
      const rOuter = 0.98;
      const arcSpan = Math.PI * 1.18; // ~212deg blade sweep
      const arcStart = -Math.PI * 0.65;

      for (let y = 0; y < S; y++) {
        const ny = (y + 0.5 - half) / half;
        for (let x = 0; x < S; x++) {
          const nx = (x + 0.5 - half) / half;
          const r = Math.hypot(nx, ny);
          if (r < rInner || r > rOuter) continue;
          let ang = Math.atan2(ny, nx) - arcStart;
          ang = ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
          if (ang > arcSpan) continue;

          // u along radial thickness (outer cutting edge -> inner trail), v along blade sweep angle
          const vArc = ang / arcSpan;
          // Taper outer & inner blade width smoothly toward tip (vArc=0) and tail (vArc=1)
          const tipTaper = Math.min(1, vArc / 0.14);
          const tailTaper = Math.pow(Math.max(0, 1 - Math.max(0, (vArc - 0.15) / 0.85)), 0.72);
          const localInner = rOuter - (rOuter - rInner) * Math.max(0.08, tipTaper * (0.25 + 0.75 * tailTaper));
          if (r < localInner) continue;
          const uRad = Math.max(0, Math.min(1, (rOuter - r) / Math.max(1e-4, rOuter - localInner)));

          // Sample source slash texture (EFTex_Slash2: sharp edge on left u~0.15, streaks fading right u~0.95)
          const sx = Math.min(sw - 1, Math.max(0, Math.round((0.12 + uRad * 0.82) * (sw - 1))));
          const sy = Math.min(sh - 1, Math.max(0, Math.round(vArc * (sh - 1))));
          const si = (sy * sw + sx) * 4;
          const lum = (srcData[si] * 0.3 + srcData[si + 1] * 0.59 + srcData[si + 2] * 0.11) / 255;
          const srcA = (srcData[si + 3] / 255) * lum;
          const edgeEnv = tipTaper * tailTaper * Math.sin(Math.min(1, uRad / 0.12) * Math.PI * 0.5);
          const outA = Math.max(0, Math.min(1, srcA * edgeEnv * 1.25));
          if (outA <= 0.004) continue;

          const di = (y * S + x) * 4;
          dst[di] = srcData[si];
          dst[di + 1] = srcData[si + 1];
          dst[di + 2] = srcData[si + 2];
          dst[di + 3] = Math.round(outA * 255);
        }
      }
      octx.putImageData(outImg, 0, 0);
      this.polarSlashCache.set(cacheKey, outC);
      return outC;
    }

    _resolveUvCell(ps, u, seedUv, tilesX, tilesY) {
      const totalCells = tilesX * tilesY;
      if (!ps.uv || totalCells <= 1) return 0;
      const fVal = evalCurve(ps.uv.frameOverTime, u, seedUv);
      const sfVal = ps.uv.startFrame ? evalCurve(ps.uv.startFrame, 0, seedUv) : 0;
      const cycles = ps.uv.cycles || 1;
      if (ps.uv.animType === 1) {
        const row = ps.uv.rowMode === 1
          ? Math.min(tilesY - 1, Math.floor(seedUv * tilesY))
          : ((ps.uv.rowIndex || 0) % tilesY);
        const sCol = sfVal > 0 ? Math.floor(sfVal * tilesX + 1e-6) : 0;
        const fCol = Math.floor(Math.max(0, fVal * cycles) * tilesX + 1e-6);
        const col = Math.min(tilesX - 1, Math.max(0, (sCol + fCol) % tilesX));
        return row * tilesX + col;
      }
      // Exact Unity TextureSheetAnimation integer tile offset:
      // startFrame picks base cell (e.g. bom4: 0.39531*64 -> 25) and frameOverTime adds offset
      // (0.92078*64 -> 58; (25+58)%64 = 19 crisp 4-point star spark, NOT tile 20 smoke blob).
      if (sfVal > 1e-6) {
        const sIdx = Math.floor(sfVal * totalCells + 1e-6);
        const fIdx = Math.floor(Math.max(0, fVal * cycles) * totalCells + 1e-6);
        return ((sIdx + fIdx) % totalCells + totalCells) % totalCells;
      }
      const raw = Math.max(0, fVal * cycles);
      const norm = raw >= 1.0 ? (raw - Math.floor(raw)) : raw;
      return Math.min(totalCells - 1, Math.max(0, Math.floor(norm * totalCells + 1e-6)));
    }

    _renderScreenVfxInstance(ctx, W, H, fx) {
      if (fx.name === "linesp") {
        this._renderSpeedlines(ctx, W, H, fx);
        return;
      }
      const sX = W / 1920;
      const sY = H / 1080;
      const cx = W * 0.5;
      const cy = H * 0.5;

      const allLayers = fx.dynamicLayers?.length ? [...fx.layers, ...fx.dynamicLayers] : fx.layers;
      for (const ls of allLayers) {
        const layer = ls.layer;
        const ps = layer.ps;
        const mat = layer.material || {};
        const img = this.getImage(mat.texture);
        if (!img) continue;

        const tilesX = ps.uv?.tilesX || 1;
        const tilesY = ps.uv?.tilesY || 1;
        const cellW = img.naturalWidth / tilesX;
        const cellH = img.naturalHeight / tilesY;

        const wx = ls.isDynamic ? (ls.offsetX || 0) : (layer.worldPos?.[0] || 0);
        const wy = ls.isDynamic ? (ls.offsetY || 0) : (layer.worldPos?.[1] || 0);
        const wm = layer.worldMat;
        const useLocalScale = ps.scalingMode === 1 && Array.isArray(layer.localScale);
        const wsx = useLocalScale ? Math.abs(layer.localScale[0] || 1) : Math.abs(layer.worldScale?.[0] || 1);
        const wsy = useLocalScale ? Math.abs(layer.localScale[1] || 1) : Math.abs(layer.worldScale?.[1] || 1);
        const pivX = ps.pivot?.[0] || 0;
        const pivY = ps.pivot?.[1] || 0;
        const isStretched = ps.renderMode === 1;
        const isMeshParticle = ps.renderMode === 4;
        const meshMeta = ps.mesh || null;
        // True Unity mesh diameter from m_LocalAABB.m_Extent (Quad=1.0, slash_001=0.20x0.12, PolyTiltedTube01=1.16)
        let meshMulX = 1.0;
        let meshMulY = 1.0;
        if (isMeshParticle && meshMeta && Array.isArray(meshMeta.ext)) {
          const ex = Math.max(0.02, Number(meshMeta.ext[0] || 0.5)) * 2;
          const ey = Math.max(0.02, Number(meshMeta.ext[1] || 0.5)) * 2;
          const ez = Math.max(0.02, Number(meshMeta.ext[2] || 0)) * 2;
          if (/slash/i.test(meshMeta.name || "")) {
            meshMulX = ex;
            meshMulY = Math.max(ey, ez);
          } else {
            meshMulX = ex;
            meshMulY = Math.max(ey, 0.15);
          }
        }
        const maxLayerDim = 2400;
        const tint = mat.tint || [1, 1, 1, 1];
        const isAdd = Boolean(mat.additive);
        const hdrGain = Number(mat.hdrGain || 1);
        // Unity URP HDR Bloom preserves small glowing combat sparks (e.g. General1 8x8 atlas with 6x HDR)
        const isHdrSparkAtlas = isAdd && hdrGain >= 2.5 && tilesX >= 4 && tilesY >= 4;
        const sparkBoost = isHdrSparkAtlas ? 3.2 : 1.0;

        // Compute screen-plane angle of emitter's local X axis for oriented 3D beams & meshes (ignores X-axis 90deg emitter flips)
        const axX = wm ? wm[0][0] : Math.cos(((layer.worldRotDeg || 0) * Math.PI) / 180) * wsx;
        const axY = wm ? wm[1][0] : Math.sin(((layer.worldRotDeg || 0) * Math.PI) / 180) * wsx;
        const hasScreenAxis = Math.hypot(axX, axY) > wsx * 0.25;
        const screenAxisAng = hasScreenAxis ? Math.atan2(axY, axX) : 0;

        ctx.save();
        // Unity 1920x1080 Center space (Y-up) -> Canvas pixels (Y-down)
        ctx.setTransform(sX, 0, 0, -sY, cx, cy);

        for (const p of ls.emState.particles) {
          const u = Math.max(0, Math.min(1, p.age / p.life));
          const sxMul = ps.sizeOverLife ? evalCurve(ps.sizeOverLife.x, u, p.seedSize) : 1;
          const syMul =
            ps.sizeOverLife?.separateAxes && ps.sizeOverLife.y
              ? evalCurve(ps.sizeOverLife.y, u, p.seedSize)
              : sxMul;

          // Project particle 3D position & 3D velocity through true Unity 3x3 world matrix
          const pz = p.z || 0;
          let spx, spy, svx, svy;
          if (wm) {
            spx = wx + wm[0][0] * p.x + wm[0][1] * p.y + wm[0][2] * pz;
            spy = wy + wm[1][0] * p.x + wm[1][1] * p.y + wm[1][2] * pz;
            const ldz = p.lastDz || 0;
            svx = wm[0][0] * p.lastDx + wm[0][1] * p.lastDy + wm[0][2] * ldz;
            svy = wm[1][0] * p.lastDx + wm[1][1] * p.lastDy + wm[1][2] * ldz;
          } else {
            const wrot = ((layer.worldRotDeg || 0) * Math.PI) / 180;
            const cR = Math.cos(wrot), sR = Math.sin(wrot);
            const lx = p.x * wsx, ly = p.y * wsy;
            spx = wx + lx * cR - ly * sR;
            spy = wy + lx * sR + ly * cR;
            svx = (p.lastDx * wsx) * cR - (p.lastDy * wsy) * sR;
            svy = (p.lastDx * wsx) * sR + (p.lastDy * wsy) * cR;
          }

          let drawW = Math.min(maxLayerDim, Math.max(1, p.szX * sxMul * wsx * meshMulX * sparkBoost));
          let drawH = Math.min(maxLayerDim, Math.max(1, p.szY * syMul * wsy * meshMulY * sparkBoost));

          const cellIdx = this._resolveUvCell(ps, u, p.seedUv, tilesX, tilesY);
          const tc = cellIdx % tilesX;
          const tr = Math.floor(cellIdx / tilesX);

          const [gr, gg, gb, ga] = ps.colorOverLife ? evalGradient(ps.colorOverLife, u) : [1, 1, 1, 1];
          const rgba = [
            (p.col?.[0] ?? 1) * gr * tint[0],
            (p.col?.[1] ?? 1) * gg * tint[1],
            (p.col?.[2] ?? 1) * gb * tint[2],
            (p.col?.[3] ?? 1) * ga * tint[3],
          ];
          if (rgba[3] <= 0.004) continue;

          ctx.save();
          ctx.translate(spx, spy);

          if (isStretched) {
            // Exact Unity Stretched Billboard: local +Y aligns with velocity, lengthScale multiplies width (size.x) along velocity
            const spd = Math.hypot(svx, svy);
            const ang = spd > 1e-3 ? (Math.atan2(svy, svx) - Math.PI * 0.5) : ((p.rot * Math.PI) / 180);
            ctx.rotate(ang);
            const velScl = Number(ps.velocityScale ?? 0);
            const lenScl = Number(ps.lengthScale ?? 1);
            const stretchedLen = ps.size3D
              ? Math.max(drawH, drawW * Math.max(1, lenScl) + spd * velScl)
              : Math.max(drawH, drawH * Math.max(1, lenScl) + spd * velScl);
            drawH = Math.min(maxLayerDim, stretchedLen);
            ctx.translate(pivX * drawW, pivY * drawH);
            // Wide horizontal spike atlases (e.g. General4 1x4 tile 3) run along U; rotate 90deg so the spike points along stretched Y
            if (cellW / Math.max(1, cellH) >= 2.0) {
              ctx.rotate(Math.PI * 0.5);
              ctx.scale(1, -1);
              this._drawTintedCell(
                ctx, img, tc * cellW, tr * cellH, cellW, cellH,
                -drawH / 2, -drawW / 2, drawH, drawW, rgba, isAdd, hdrGain
              );
            } else {
              ctx.scale(1, -1);
              this._drawTintedCell(
                ctx, img, tc * cellW, tr * cellH, cellW, cellH,
                -drawW / 2, -drawH / 2, drawW, drawH, rgba, isAdd, hdrGain
              );
            }
          } else if (isMeshParticle && meshMeta && /polytiltedtube/i.test(meshMeta.name || "")) {
            // Curved 3D ring-tube slash mesh (ADV_Swing / ADV_Slash): render polar-wrapped blade arc
            const slashImg = this._getPolarSlashSprite(img);
            if (slashImg) {
              let finalRot = ((p.rot || 0) * Math.PI) / 180;
              if (hasScreenAxis) finalRot += screenAxisAng;
              if (finalRot) ctx.rotate(finalRot);
              ctx.scale(1, -1);
              this._drawTintedCell(
                ctx, slashImg, 0, 0, slashImg.width, slashImg.height,
                -drawW / 2, -drawH / 2, drawW, drawH, rgba, isAdd, hdrGain
              );
            }
          } else {
            // Standard Billboard (rm=0) faces camera (no parent Transform Z rotation); Mesh (rm=4) inherits emitter axis
            let finalRot = ((p.rot || 0) * Math.PI) / 180;
            if (isMeshParticle && hasScreenAxis) {
              finalRot += screenAxisAng;
            }
            if (finalRot) ctx.rotate(finalRot);
            ctx.translate(pivX * drawW, pivY * drawH);
            ctx.scale(1, -1);
            this._drawTintedCell(
              ctx, img, tc * cellW, tr * cellH, cellW, cellH,
              -drawW / 2, -drawH / 2, drawW, drawH, rgba, isAdd, hdrGain
            );
          }
          ctx.restore();
        }
        ctx.restore();
      }
    }

    renderFrame(dt) {
      // 1. Step & render main VN stage canvas (Screen VFX + Standing/Cockpit Emotions)
      if (this._vnCanvas && this._vnCtx) {
        const { w, h } = this._syncCanvasSize(this._vnCanvas);
        const ctx = this._vnCtx;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, w, h);

        // Step & render Screen VFX
        if (this.activeScreenVfx.length) {
          const keepFx = [];
          for (const fx of this.activeScreenVfx) {
            fx.elapsed += dt;
            let anyAlive = Boolean(fx.def.looping) || fx.name === "linesp";
            for (const ls of fx.layers) {
              const onSpawn = Array.isArray(ls.layer.subEmitters) && ls.layer.subEmitters.length
                ? (p) => this._spawnSubEmittersForParticle(fx, ls.layer, p)
                : null;
              this._stepEmitter(ls.layer.ps, ls.emState, dt, onSpawn);
              const emitDur = Math.min(ls.layer.ps.duration || 1.0, 3.5);
              const stillEmitting = (ls.layer.ps.rateOverTime?.val || 0) > 0 && fx.elapsed < ls.emState.delay + emitDur;
              if (ls.emState.particles.length > 0 || stillEmitting || fx.elapsed < ls.emState.delay + 0.08) {
                anyAlive = true;
              }
            }
            if (fx.dynamicLayers?.length) {
              const keepDyn = [];
              for (const dls of fx.dynamicLayers) {
                const onNested = Array.isArray(dls.layer.subEmitters) && dls.layer.subEmitters.length
                  ? (cp) => this._spawnSubEmittersForParticle(fx, dls.layer, cp)
                  : null;
                this._stepEmitter(dls.layer.ps, dls.emState, dt, onNested);
                const hasPending = dls.emState.burstSchedule.some((b) => !b.fired);
                const dynEmitDur = Math.min(dls.layer.ps.duration || 1.0, 2.5);
                const dynRateAlive = (dls.layer.ps.rateOverTime?.val || 0) > 0 && dls.emState.elapsed < dls.emState.delay + dynEmitDur;
                if (dls.emState.particles.length > 0 || hasPending || dynRateAlive) {
                  anyAlive = true;
                  keepDyn.push(dls);
                }
              }
              fx.dynamicLayers = keepDyn;
            }
            this._renderScreenVfxInstance(ctx, w, h, fx);
            if (anyAlive && (fx.def.looping || fx.elapsed < (fx.def.duration || 1.5) + 2.0)) {
              keepFx.push(fx);
            }
          }
          this.activeScreenVfx = keepFx;
        }

        // Step & render Character/Cockpit Emotions
        if (this.activeEmotions.length) {
          const stage = this._stageProvider ? this._stageProvider() : null;
          const keepEmo = [];
          for (const inst of this.activeEmotions) {
            inst.elapsed += dt;
            this._stepEmitter(inst.emoDef.ps, inst.emState, dt);
            this._renderEmotionInstance(ctx, stage, w, h, inst, false);
            const hasPending = inst.emState.burstSchedule.some((b) => !b.fired);
            if (inst.emState.particles.length > 0 || hasPending) {
              keepEmo.push(inst);
            }
          }
          this.activeEmotions = keepEmo;
        }
      }

      // 2. Step & render HiddenCharacter (Shot) Emotion canvas
      if (this._shotCanvas && this._shotCtx) {
        if (this.activeHiddenEmotions.length) {
          const { w, h } = this._syncCanvasSize(this._shotCanvas);
          const ctx = this._shotCtx;
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, w, h);
          const shotStage = this._shotStageProvider ? this._shotStageProvider() : null;
          const keepHc = [];
          for (const inst of this.activeHiddenEmotions) {
            inst.elapsed += dt;
            this._stepEmitter(inst.emoDef.ps, inst.emState, dt);
            this._renderEmotionInstance(ctx, shotStage, w, h, inst, true);
            const hasPending = inst.emState.burstSchedule.some((b) => !b.fired);
            if (inst.emState.particles.length > 0 || hasPending) {
              keepHc.push(inst);
            }
          }
          this.activeHiddenEmotions = keepHc;
        } else {
          this._clearCanvas(this._shotCanvas, this._shotCtx);
        }
      }
    }

    /** Draw active VN stage VFX + Emotions directly onto a capture canvas at full resolution. */
    compositeOntoCapture(targetCtx, dstW, dstH) {
      if (this._vnCanvas && this._vnCanvas.width > 0 && (this.activeEmotions.length || this.activeScreenVfx.length)) {
        targetCtx.drawImage(this._vnCanvas, 0, 0, dstW, dstH);
      }
    }

    compositeShotEmotionOntoCapture(targetCtx, dx, dy, dw, dh) {
      if (this._shotCanvas && this._shotCanvas.width > 0 && this.activeHiddenEmotions.length) {
        targetCtx.drawImage(this._shotCanvas, dx, dy, dw, dh);
      }
    }
  }

  window.GGXVfxEngine = new UnityVfxEngine();
})();
