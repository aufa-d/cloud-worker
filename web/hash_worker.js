/**
 * Dedicated Web Worker for non-blocking MD5 hashing of Unity/Local delta files.
 * Uses hash-wasm (fast WASM) when available, with a pure-JS RFC 1321 MD5 fallback.
 */
let wasmCreateMD5 = null;
try {
  importScripts("https://cdn.jsdelivr.net/npm/hash-wasm@4.12.0/dist/md5.umd.min.js");
  if (self.hashwasm && typeof self.hashwasm.createMD5 === "function") {
    wasmCreateMD5 = self.hashwasm.createMD5;
  }
} catch (_) {
  wasmCreateMD5 = null;
}

// Pure-JS RFC 1321 MD5 fallback (works 100% offline / if CDN is blocked)
function md5BytesPure(bytes) {
  const len = bytes.length;
  const nBlocks = ((len + 8) >>> 6) + 1;
  const words = new Int32Array(nBlocks * 16);
  for (let i = 0; i < len; i++) {
    words[i >>> 2] |= bytes[i] << ((i & 3) * 8);
  }
  words[len >>> 2] |= 0x80 << ((len & 3) * 8);
  const bitLen = len * 8;
  words[nBlocks * 16 - 2] = bitLen & 0xffffffff;
  words[nBlocks * 16 - 1] = Math.floor(bitLen / 0x100000000);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Int32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
  }

  for (let i = 0; i < words.length; i += 16) {
    let A = a, B = b, C = c, D = d;
    for (let j = 0; j < 64; j++) {
      let F, g;
      if (j < 16) {
        F = (B & C) | (~B & D);
        g = j;
      } else if (j < 32) {
        F = (D & B) | (~D & C);
        g = (5 * j + 1) & 15;
      } else if (j < 48) {
        F = B ^ C ^ D;
        g = (3 * j + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * j) & 15;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + K[j] + words[i + g]) | 0;
      const rot = (sum << s[j]) | (sum >>> (32 - s[j]));
      B = (B + rot) | 0;
      A = tmp;
    }
    a = (a + A) | 0;
    b = (b + B) | 0;
    c = (c + C) | 0;
    d = (d + D) | 0;
  }

  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, a >>> 0, true);
  dv.setUint32(4, b >>> 0, true);
  dv.setUint32(8, c >>> 0, true);
  dv.setUint32(12, d >>> 0, true);
  let hex = "";
  for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, "0");
  return hex;
}

async function hashFile(file) {
  if (wasmCreateMD5) {
    try {
      const hasher = await wasmCreateMD5();
      hasher.init();
      const chunkSize = 4 * 1024 * 1024;
      for (let off = 0; off < file.size; off += chunkSize) {
        const buf = await file.slice(off, off + chunkSize).arrayBuffer();
        hasher.update(new Uint8Array(buf));
      }
      return hasher.digest("hex");
    } catch (_) {
      // Runtime WASM failure (e.g. CSP or OOM) -> seamlessly fall back to pure-JS MD5
      wasmCreateMD5 = null;
    }
  }
  const buf = await file.arrayBuffer();
  return md5BytesPure(new Uint8Array(buf));
}

self.onmessage = async (ev) => {
  const { id, file } = ev.data || {};
  try {
    const md5 = await hashFile(file);
    self.postMessage({ id, ok: true, md5 });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
