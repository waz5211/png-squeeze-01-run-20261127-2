// png-squeeze-01-run-20261127-2: lossless PNG optimizer for screenshots.
// Written from scratch for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.
//
// Pipeline per image:
//   1. Decode the stored RGBA PNG (colour type 6, 8-bit, non-interlaced).
//   2. Try every lossless form (palette by count / by luminance when <= 256 colours; grey / RGB /
//      grey+alpha / RGBA otherwise, with a tRNS key when the image has a single fully transparent value).
//   3. For each form, try every filter choice (one fixed filter for all rows, per-row minimum signed
//      sum, per-row fewest distinct byte pairs, per-row brute-force zlib cost) and weigh each by a
//      zlib level 6 run; keep the smallest.
//   4. Deflate the winner with a from-scratch optimal-parsing encoder (hash-chain longest matches,
//      dynamic-programming parse under a Huffman cost model, refined once with dynamic costs,
//      length-limited dynamic Huffman codes, the stream split into 512 KiB blocks so each block
//      gets its own Huffman table), and also with zlib level 9; keep the smaller stream.
//   5. Write a minimal PNG holding only IHDR, PLTE, tRNS, IDAT, IEND.
//
// Deterministic: no clock, no randomness, no environment reads other than the harness's input/output
// directories; every search limit is a fixed count, never a time budget.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) and Adler-32 (zlib) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode (input: colour type 6, 8-bit, non-interlaced) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC mismatch`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error('unexpected IHDR');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated size');
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= bpp ? rgba[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= bpp ? rgba[o + i - bpp] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[o + i - bpp] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= bpp ? rgba[p + i - bpp] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error(`bad filter type ${ft}`);
    }
  }
  return { width, height, rgba };
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (((r << 24) >>> 0) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      word,
      count,
    }));
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (((rgba[d] << 24) >>> 0) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Filter every row by all five filters: filt[t] holds the whole image filtered by t (filter byte per row).
function filterAll(samples, width, height, bpp) {
  const stride = width * bpp;
  const filt = [];
  for (let t = 0; t < 5; t++) filt.push(new Uint8Array(height * (stride + 1)));
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) {
      const at = y * (stride + 1);
      filt[t][at] = t;
      filterRow(t, cur, prev, bpp, row);
      filt[t].set(row, at + 1);
    }
  }
  return filt;
}

// Per-row choice by a cost function over the five filtered rows; returns the assembled raw stream.
function chooseRaw(filt, width, height, bpp, costFn) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  for (let y = 0; y < height; y++) {
    let best = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      const c = costFn(filt[t], y * rowLen, rowLen);
      if (c < bestCost) {
        bestCost = c;
        best = t;
      }
    }
    raw.set(filt[best].subarray(y * rowLen, (y + 1) * rowLen), y * rowLen);
  }
  return raw;
}

const minsumCost = (filt, at, rowLen) => signedSum(filt.subarray(at + 1, at + rowLen));

function pairsCostFactory() {
  const seen = new Uint32Array(65536);
  let stamp = 0;
  return (filt, at, rowLen) => {
    let n = 0;
    stamp++;
    const row = filt.subarray(at + 1, at + rowLen);
    for (let i = 1; i < row.length; i++) {
      const pair = (row[i - 1] << 8) | row[i];
      if (seen[pair] !== stamp) {
        seen[pair] = stamp;
        n++;
      }
    }
    return n;
  };
}

// Per-row brute force: compress each filter's row with zlib level 4 after the previous 32 KiB of chosen raw.
function bruteRaw(filt, width, height, bpp) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  const BRUTE_CONTEXT = 32768;
  for (let y = 0; y < height; y++) {
    const at = y * rowLen;
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      const trial = filt[t].subarray(at, at + rowLen);
      const cost = deflateSync(trial, {
        level: 4,
        memLevel: 9,
        dictionary: before.length === 0 ? undefined : before,
      }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(filt[type].subarray(at, at + rowLen), at);
  }
  return raw;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ===========================================================================
// DEFLATE: from-scratch optimal-parsing encoder.
// The stream is split into 512 KiB blocks; each block gets its own dynamic Huffman table.
// Per block: hash-chain longest matches, a dynamic-programming parse under fixed-Huffman costs,
// then a second parse under the dynamic costs the first parse implies; the parse whose tokens
// cost fewer bits under its own Huffman table is emitted.
// ===========================================================================
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Uint8Array(259);
const DIST_CODE = new Uint16Array(32769);
{
  let c = 0;
  for (let len = 3; len <= 258; len++) {
    while (c < 28 && len >= LEN_BASE[c + 1]) c++;
    LEN_CODE[len] = c;
  }
  let d = 0;
  for (let dist = 1; dist <= 32768; dist++) {
    while (d < 29 && dist >= DIST_BASE[d + 1]) d++;
    DIST_CODE[dist] = d;
  }
}
// Lengths a match may take in the optimal parse: fine steps for short matches, coarse for long ones;
// the match's own full length is also tried.
const CAND_LENS = [3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32, 48, 64, 96, 128, 192, 258];
const CHAIN_LIMIT = 256;
const SHORT_DIST = 2048;
const WINDOW = 32768;
const BLOCK_SIZE = 524288;

// Length-limited Huffman code lengths for an alphabet of `freq` counts (max length `maxLen`).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // Two-queue Huffman tree: leaves in sorted order, internal nodes in creation order.
  const parent = new Int32Array(2 * n).fill(-1);
  const weight = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) weight[i] = freq[i];
  const internal = [];
  let q1 = 0;
  let q2 = 0;
  let next = n;
  const takeSmallest = () => {
    const a = q1 < syms.length ? syms[q1] : -1;
    const b = q2 < internal.length ? internal[q2] : -1;
    if (b === -1 || (a !== -1 && weight[a] <= weight[b])) {
      q1++;
      return a;
    }
    q2++;
    return b;
  };
  for (let k = 0; k < syms.length - 1; k++) {
    const x = takeSmallest();
    const y = takeSmallest();
    const node = next++;
    weight[node] = weight[x] + weight[y];
    parent[x] = node;
    parent[y] = node;
    internal.push(node);
  }
  let maxL = 0;
  for (const s of syms) {
    let d = 0;
    let p = s;
    while (parent[p] !== -1) {
      d++;
      p = parent[p];
    }
    lengths[s] = d;
    if (d > maxL) maxL = d;
  }
  if (maxL > maxLen) {
    // Redistribute: repeatedly merge two codes at the longest length into one a step shorter,
    // and split one code at the shortest length into two a step longer. Kraft sum and code count
    // are preserved; the overflow shrinks by two each round, so this terminates.
    const cnt = new Int32Array(maxL + 2);
    for (const s of syms) cnt[lengths[s]]++;
    for (;;) {
      let m = maxL;
      while (m > maxLen && cnt[m] === 0) m--;
      if (m <= maxLen) break;
      cnt[m] -= 2;
      cnt[m - 1] += 1;
      let l = 1;
      while (cnt[l] === 0) l++;
      cnt[l] -= 1;
      cnt[l + 1] += 2;
      maxL = 0;
      for (let k = cnt.length - 1; k > maxLen; k--) {
        if (cnt[k] > 0) {
          maxL = k;
          break;
        }
      }
    }
    // Reassign: least frequent symbols get the longest lengths.
    let idx = 0;
    for (let l = maxLen; l >= 1; l--) {
      for (let k = 0; k < cnt[l]; k++) lengths[syms[idx++]] = l;
    }
  }
  return lengths;
}

// Canonical Huffman codes for `lengths` (symbol order breaks ties), plus bit-reversed codes for output.
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxL = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxL) maxL = lengths[i];
  const blCount = new Uint32Array(maxL + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxL + 1);
  let code = 0;
  for (let l = 1; l <= maxL; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    const c = nextCode[l]++;
    codes[i] = c;
    let r = 0;
    for (let k = 0; k < l; k++) r = (r << 1) | ((c >> k) & 1);
    rev[i] = r;
  }
  return { codes, rev, maxL };
}

// Cost tables from a code-length table: litCost[256], lenCost[3..258], distCost[1..32768].
// A symbol with no code costs 15 bits, so the parse never treats an unused code as free.
function bitCosts(lengths) {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = lengths[b] || 15;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const c = LEN_CODE[len];
    lenCost[len] = (lengths[257 + c] || 15) + LEN_EXTRA[c];
  }
  return { litCost, lenCost };
}
function distCosts(distLengths) {
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = DIST_CODE[d];
    distCost[d] = (distLengths[c] || 15) + DIST_EXTRA[c];
  }
  return distCost;
}

// Fixed-Huffman cost tables (the first parse's cost model).
const FIXED_LITLEN = new Uint8Array(288);
const FIXED_DIST = new Uint8Array(30);
{
  for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
  for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
  for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
  for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;
  FIXED_DIST.fill(5);
}

// Find, for every position, the longest match (and the longest within SHORT_DIST) by hash chains.
// The search stops early once a good match is found, as in zlib's longest-match search.
function findMatches(data) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Int32Array(n);
  const mLen2 = new Uint16Array(n);
  const mDist2 = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  let prevLen = 0;
  for (let i = 0; i + 3 <= n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
    let limit = CHAIN_LIMIT;
    if (prevLen >= 32) limit = CHAIN_LIMIT >> 2;
    let bestLen = 2;
    let bestDist = 0;
    let bestLen2 = 2;
    let bestDist2 = 0;
    let cand = head[h];
    let chain = 0;
    const winLimit = i > WINDOW ? i - WINDOW : 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= winLimit && chain++ < limit) {
      const dist = i - cand;
      if (data[cand + bestLen] === data[i + bestLen] && data[cand + bestLen - 1] === data[i + bestLen - 1]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = dist;
        }
        if (dist <= SHORT_DIST && l > bestLen2) {
          bestLen2 = l;
          bestDist2 = dist;
        }
        if (l >= maxLen) break;
        if (bestLen >= 32 && chain >= 32) break;
      }
      cand = prev[cand];
    }
    mLen[i] = bestLen;
    mDist[i] = bestDist;
    mLen2[i] = bestLen2;
    mDist2[i] = bestDist2;
    prev[i] = head[h];
    head[h] = i;
    prevLen = bestLen;
  }
  return { mLen, mDist, mLen2, mDist2 };
}

// Optimal parse under the given cost tables; returns the token stream and symbol frequencies.
// Tokens: toks[i] >= 0 is a literal byte; toks[i] < 0 is a match of length -toks[i], distance toksDist[i].
function optimalParse(data, matches, litCost, lenCost, distCost) {
  const n = data.length;
  const { mLen, mDist, mLen2, mDist2 } = matches;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Int32Array(n);
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 0;
    let bd = 0;
    for (let c = 0; c < 2; c++) {
      const ml = c === 0 ? mLen[i] : mLen2[i];
      const md = c === 0 ? mDist[i] : mDist2[i];
      if (ml < 3 || md === 0) continue;
      const dc = distCost[md];
      let last = 0;
      for (let k = 0; k < CAND_LENS.length; k++) {
        const L = CAND_LENS[k];
        if (L > ml) break;
        last = L;
        const cc = lenCost[L] + dc + cost[i + L];
        if (cc < best) {
          best = cc;
          bl = L;
          bd = md;
        }
      }
      if (ml !== last) {
        const cc = lenCost[ml] + dc + cost[i + ml];
        if (cc < best) {
          best = cc;
          bl = ml;
          bd = md;
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  const toks = new Int32Array(n);
  const toksDist = new Int32Array(n);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let nt = 0;
  let i = 0;
  while (i < n) {
    const l = choiceLen[i];
    if (l === 0) {
      toks[nt] = data[i];
      toksDist[nt] = 0;
      litFreq[data[i]]++;
      nt++;
      i++;
    } else {
      toks[nt] = -l;
      toksDist[nt] = choiceDist[i];
      litFreq[257 + LEN_CODE[l]]++;
      distFreq[DIST_CODE[choiceDist[i]]]++;
      nt++;
      i += l;
    }
  }
  litFreq[256]++; // end of block
  return { toks: toks.subarray(0, nt), toksDist: toksDist.subarray(0, nt), litFreq, distFreq };
}

// Exact bit cost of a token stream under the given code lengths (excluding the block header).
function measureTokens(toks, toksDist, litLengths, distLengths) {
  let bits = 0;
  for (let t = 0; t < toks.length; t++) {
    const v = toks[t];
    if (v >= 0) {
      bits += litLengths[v];
    } else {
      const len = -v;
      const lc = LEN_CODE[len];
      bits += litLengths[257 + lc] + LEN_EXTRA[lc];
      const d = toksDist[t];
      const dc = DIST_CODE[d];
      bits += distLengths[dc] + DIST_EXTRA[dc];
    }
  }
  return bits + litLengths[256];
}

// RLE-encode a code-length sequence the way a dynamic block's header does.
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    if (v === 0) {
      let run = 1;
      while (i + run < lengths.length && lengths[i + run] === 0) run++;
      let rest = run;
      while (rest >= 11) {
        const take = Math.min(rest, 138);
        out.push([18, 7, take - 11]);
        rest -= take;
      }
      if (rest >= 3) {
        out.push([17, 3, rest - 3]);
        rest = 0;
      }
      while (rest > 0) {
        out.push([0, 0, 0]);
        rest--;
      }
      i += run;
    } else {
      out.push([v, 0, 0]);
      let run = 1;
      while (i + run < lengths.length && lengths[i + run] === v) run++;
      let rep = run - 1;
      while (rep >= 3) {
        const take = Math.min(rep, 6);
        out.push([16, 2, take - 3]);
        rep -= take;
      }
      while (rep > 0) {
        out.push([v, 0, 0]);
        rep--;
      }
      i += run;
    }
  }
  return out;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// A bit writer over a preallocated buffer (deflate packs bits LSB-first).
function makeWriter(size) {
  return { out: new Uint8Array(size), pos: 0, bitBuf: 0, bitCnt: 0 };
}
function writeBits(w, value, len) {
  w.bitBuf |= value << w.bitCnt;
  w.bitCnt += len;
  while (w.bitCnt >= 8) {
    w.out[w.pos++] = w.bitBuf & 0xff;
    w.bitBuf >>>= 8;
    w.bitCnt -= 8;
  }
}
function flushBits(w) {
  if (w.bitCnt > 0) {
    w.out[w.pos++] = w.bitBuf & 0xff;
    w.bitBuf = 0;
    w.bitCnt = 0;
  }
}

// Emit one dynamic-Huffman block for a token stream into the shared writer.
function emitBlock(w, toks, toksDist, litFreq, distFreq, isFinal) {
  const litLengths = new Uint8Array(286);
  litLengths.set(huffmanLengths(litFreq, 15).subarray(0, 286));
  let distLengths = huffmanLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) {
    distLengths = new Uint8Array(30);
    distLengths[0] = 1;
    distLengths[1] = 1;
  } else {
    let used = 0;
    let only = -1;
    for (let i = 0; i < 30; i++) {
      if (distLengths[i] > 0) {
        used++;
        only = i;
      }
    }
    if (used === 1) distLengths[only === 0 ? 1 : 0] = 1;
  }
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);
  const seq = new Uint8Array(316);
  seq.set(litLengths, 0);
  seq.set(distLengths, 286);
  const rle = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  {
    let used = 0;
    let only = -1;
    for (let i = 0; i < 19; i++) {
      if (clLengths[i] > 0) {
        used++;
        only = i;
      }
    }
    if (used === 1) clLengths[only === 0 ? 1 : 0] = 1;
    if (used === 0) {
      clLengths[0] = 1;
      clLengths[1] = 1;
    }
  }
  const cl = canonicalCodes(clLengths);

  writeBits(w, isFinal ? 1 : 0, 1); // BFINAL
  writeBits(w, 2, 2); // BTYPE dynamic
  writeBits(w, 286 - 257, 5); // HLIT
  writeBits(w, 30 - 1, 5); // HDIST
  writeBits(w, 19 - 4, 4); // HCLEN
  for (let i = 0; i < 19; i++) writeBits(w, clLengths[CL_ORDER[i]], 3);
  for (const [s, extraBits, extraVal] of rle) {
    writeBits(w, cl.rev[s], clLengths[s]);
    if (extraBits > 0) writeBits(w, extraVal, extraBits);
  }
  for (let t = 0; t < toks.length; t++) {
    const v = toks[t];
    if (v >= 0) {
      writeBits(w, lit.rev[v], litLengths[v]);
    } else {
      const len = -v;
      const lc = LEN_CODE[len];
      writeBits(w, lit.rev[257 + lc], litLengths[257 + lc]);
      if (LEN_EXTRA[lc] > 0) writeBits(w, len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const d = toksDist[t];
      const dc = DIST_CODE[d];
      writeBits(w, dist.rev[dc], distLengths[dc]);
      if (DIST_EXTRA[dc] > 0) writeBits(w, d - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  writeBits(w, lit.rev[256], litLengths[256]); // end of block
}

// Parse one block twice (fixed costs, then dynamic costs) and return the cheaper token stream.
function parseBlock(data) {
  const matches = findMatches(data);
  const fixed = bitCosts(FIXED_LITLEN);
  const fixedDist = distCosts(FIXED_DIST);
  const p1 = optimalParse(data, matches, fixed.litCost, fixed.lenCost, fixedDist);
  const dynLit = huffmanLengths(p1.litFreq, 15);
  const dynDist = huffmanLengths(p1.distFreq, 15);
  const costs2 = bitCosts(dynLit);
  const distCosts2 = distCosts(dynDist);
  const p2 = optimalParse(data, matches, costs2.litCost, costs2.lenCost, distCosts2);
  const lit1 = new Uint8Array(286);
  lit1.set(huffmanLengths(p1.litFreq, 15).subarray(0, 286));
  const dist1 = huffmanLengths(p1.distFreq, 15);
  // Each parse is measured under the Huffman table its own tokens imply (the table it is emitted with).
  const lit2 = new Uint8Array(286);
  lit2.set(huffmanLengths(p2.litFreq, 15).subarray(0, 286));
  const dist2 = huffmanLengths(p2.distFreq, 15);
  const b1 = measureTokens(p1.toks, p1.toksDist, lit1, dist1);
  const b2 = measureTokens(p2.toks, p2.toksDist, lit2, dist2);
  return b1 <= b2 ? p1 : p2;
}

// The optimal-parsing deflate of `data` as a zlib stream, in BLOCK_SIZE blocks.
function deflateOptimal(data) {
  const w = makeWriter(2 + data.length * 2 + 65536);
  w.out[w.pos++] = 0x78;
  w.out[w.pos++] = 0x9c;
  const nBlocks = Math.max(1, Math.ceil(data.length / BLOCK_SIZE));
  for (let b = 0; b < nBlocks; b++) {
    const blk = data.subarray(b * BLOCK_SIZE, Math.min(data.length, (b + 1) * BLOCK_SIZE));
    const parsed = parseBlock(blk);
    emitBlock(w, parsed.toks, parsed.toksDist, parsed.litFreq, parsed.distFreq, b === nBlocks - 1);
  }
  flushBits(w);
  const adler = adler32(data);
  w.out[w.pos++] = (adler >>> 24) & 0xff;
  w.out[w.pos++] = (adler >>> 16) & 0xff;
  w.out[w.pos++] = (adler >>> 8) & 0xff;
  w.out[w.pos++] = adler & 0xff;
  return w.out.subarray(0, w.pos);
}

// ---------- Per-image pipeline ----------
function processImage(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  const pairsCost = pairsCostFactory();
  for (const form of forms) {
    const filt = filterAll(form.samples, width, height, form.bpp);
    const chunks = chunkBytes(form);
    const consider = (raw) => {
      const z = deflateSync(raw, { level: 6, memLevel: 8 });
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, raw, bytes };
    };
    for (let t = 0; t < 5; t++) consider(filt[t]);
    consider(chooseRaw(filt, width, height, form.bpp, minsumCost));
    consider(chooseRaw(filt, width, height, form.bpp, pairsCost));
    consider(bruteRaw(filt, width, height, form.bpp));
  }
  const mine = deflateOptimal(best.raw);
  const z9 = deflateSync(best.raw, { level: 9, memLevel: 9 });
  const idat = mine.length <= z9.length ? mine : new Uint8Array(z9);
  return pngOfForm(width, height, best.form, idat);
}

for (const id of readdirSync(INPUT).sort()) {
  const dir = join(INPUT, id);
  if (!statSync(dir).isDirectory()) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(dir, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), processImage(image.rgba, image.width, image.height));
}
