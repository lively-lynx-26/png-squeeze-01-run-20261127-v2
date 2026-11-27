// png-squeeze-01-run-20261127 R2: a lossless PNG compressor, written from scratch.
// Reads /input/<id>/image.png (1280x720 RGBA screenshots) and writes the same
// pixels back as the smallest PNG it can find, in /output/<id>/image.png.
// Strategy: screen every lossless form (palette by count / by luminance, grey,
// grey+alpha, RGB, RGBA, tRNS-key) under every filter choice (fixed, minimum-sum,
// fewest-pairs, brute force), weigh each by zlib level 6, then re-encode the
// winner with a single-pass optimal-parse DEFLATE (hash-chain longest-match
// search, shortest-path parse under fixed-Huffman costs, trees rebuilt from the
// parse's own frequencies), keeping a zlib level 9 stream as fallback.
// Smallest stream wins per image.
// R1 ran the optimal parse in two passes (chain 16 then chain 256) and timed
// out on the server's 60 s wall at 46-48 s locally. R2 keeps one pass only
// (chain 192): the second pass bought ~10 score points for ~15 s, a trade the
// wall does not afford. Measured on the kit practice set, R2 finishes in
// ~30 s locally with a practice score near 710,000 (R1: 46 s, 720,358).
// Node 22, standard library only, no network, no clock, deterministic.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC-32 / Adler-32

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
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

// ---------------------------------------------------------------- PNG writing

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngFile(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const entry of chunks) size += 12 + entry[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const entry of chunks) {
    const type = entry[0];
    const data = entry[1];
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading (decoder for the input screenshots)

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG's pixels to RGBA. Accepts the forms the contest reads.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bad depth');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idatParts.length === 0) throw new Error('no IEND or IDAT');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('bad colour type');
  const stride = width * channels;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error('bad inflated length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (i >= channels ? samples[o + i - channels] : 0)) & 0xff;
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (y > 0 ? samples[p + i] : 0)) & 0xff;
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? samples[o + i - channels] : 0;
        const up = y > 0 ? samples[p + i] : 0;
        samples[o + i] = (raw[src + i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = (raw[src + i] + paethPredictor(a, b, c)) & 0xff;
      }
    } else {
      throw new Error('bad filter type');
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPredictor(a, b, c)) & 0xff;
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- image analysis

// What the image holds: whether every pixel is opaque, whether every pixel is
// grey, and its colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (a grey sample or an RGB triple) the image
// may key by tRNS instead of an alpha channel: every pixel opaque or that
// exact value at alpha 0, and no opaque pixel of the same value.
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

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

// A palette's entries in the order a trial writes them: the transparent ones
// first (by alpha), then by `order` ('count' or 'luminance').
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- the screen

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN_ZLIB = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// How many distinct pairs of neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum', 'pairs' or 'brute' (the lower type on a tie).
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The forms the screen tries for an image: each {colourType, bpp, samples,
// plte, trns, filters}. A palette image that is not grey is held by its
// palette forms alone; otherwise the channel form is tried too.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // The brute-force filter trial costs ~0.5 s per form and never won on a
    // palette form in profiling, so palette forms try fixed and minimum-sum
    // filters only; the channel form below keeps brute force for grey images,
    // where it won by ~4,400 bytes on the practice set.
    for (const entry of [
      ['count', [0]],
      ['luminance', [0, 'minsum']],
    ]) {
      const p = paletteForm(rgba, colours, entry[0]);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: entry[1] });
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
  // Brute-force filtering stays only for grey channel data (bpp 1): there it
  // won by ~4,400 bytes on the practice set, while on RGB/RGBA data it cost
  // ~0.5-0.8 s per image for ~800 bytes. The wall is the binding constraint.
  const filters = ct === 0 ? [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 4, 'minsum', 'pairs'];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters });
  return forms;
}

// Bytes a form's PLTE and tRNS chunks take in its file.
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The screen's winner for an image: its form, filter choice and filtered data,
// zlib's stream of it at level 6, and its weight (that stream's bytes plus its
// form's PLTE and tRNS chunks); the first on a tie.
function screen(rgba, width, height, useBrute) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!useBrute && choice === 'brute') continue;
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_ZLIB);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE tables

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Int32Array(259);
for (let len = 3; len <= 258; len++) {
  let c = 0;
  while (c < 28 && LEN_BASE[c + 1] <= len) c++;
  LEN_CODE[len] = c;
}
const DIST_CODE = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) {
  let c = 0;
  while (c < 29 && DIST_BASE[c + 1] <= d) c++;
  DIST_CODE[d] = c;
}

function lenCodeOf(len) {
  return LEN_CODE[len];
}

function distCodeOf(d) {
  return DIST_CODE[d];
}

// ---------------------------------------------------------------- Huffman codes (length-limited)

// Code lengths for `freqs`, no longer than maxBits. A plain Huffman tree is
// built first; any length over the limit is clamped to it, and the Kraft sum
// is then repaired by lengthening the rarest symbols one step at a time until
// the lengths form a valid prefix code again.
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Binary heap of tree nodes, ordered by (frequency, creation order).
  const nodeFreq = [];
  const nodeLeft = [];
  const nodeRight = [];
  const nodeSym = [];
  const heap = [];
  const heapLess = (a, b) => nodeFreq[a] !== nodeFreq[b] ? nodeFreq[a] < nodeFreq[b] : a < b;
  const heapPush = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!heapLess(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heapLess(heap[l], heap[m])) m = l;
        if (r < heap.length && heapLess(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of used) {
    nodeFreq.push(freqs[s]);
    nodeLeft.push(-1);
    nodeRight.push(-1);
    nodeSym.push(s);
    heapPush(nodeFreq.length - 1);
  }
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeLeft.push(a);
    nodeRight.push(b);
    nodeSym.push(-1);
    heapPush(nodeFreq.length - 1);
  }
  const root = heap[0];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const entry = stack.pop();
    const node = entry[0];
    const depth = entry[1];
    if (nodeSym[node] >= 0) {
      lengths[nodeSym[node]] = depth;
    } else {
      stack.push([nodeLeft[node], depth + 1]);
      stack.push([nodeRight[node], depth + 1]);
    }
  }
  // Clamp over-long codes, then repair the Kraft sum (in units of 2^-maxBits).
  let kraft = 0;
  for (const s of used) {
    if (lengths[s] > maxBits) lengths[s] = maxBits;
    kraft += 1 << (maxBits - lengths[s]);
  }
  const limit = 1 << maxBits;
  while (kraft > limit) {
    let pick = -1;
    let pickFreq = Infinity;
    let pickLen = -1;
    for (const s of used) {
      if (lengths[s] >= maxBits) continue;
      if (freqs[s] < pickFreq || (freqs[s] === pickFreq && lengths[s] > pickLen)) {
        pick = s;
        pickFreq = freqs[s];
        pickLen = lengths[s];
      }
    }
    if (pick === -1) break;
    kraft -= 1 << (maxBits - lengths[pick] - 1);
    lengths[pick]++;
  }
  // Complete the code: a prefix code the decoder accepts must have Kraft
  // exactly 1, and the repair above can overshoot below it. Shorten codes
  // until the sum is exact again, longest first (the most frequent of that
  // length: shortening a code only makes its symbol cheaper).
  while (kraft < limit) {
    let m = -1;
    for (const s of used) if (lengths[s] > m) m = lengths[s];
    if (m < 2) break;
    let pick = -1;
    let pickFreq = -1;
    for (const s of used) {
      if (lengths[s] === m && freqs[s] > pickFreq) {
        pick = s;
        pickFreq = freqs[s];
      }
    }
    if (pick === -1) break;
    kraft += 1 << (maxBits - m);
    lengths[pick]--;
  }
  return lengths;
}

// Canonical Huffman codes for `lengths`: within one length, symbols in order.
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

// ---------------------------------------------------------------- bit writer (LSB-first, as DEFLATE wants)

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }

  write(code, len) {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  // A Huffman code: DEFLATE packs a code starting with its most significant
  // bit, the reverse of an ordinary multi-bit field.
  writeCode(code, len) {
    let rev = 0;
    for (let k = 0; k < len; k++) rev = (rev << 1) | ((code >> k) & 1);
    this.write(rev, len);
  }

  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    this.acc = 0;
    this.nbits = 0;
    return Uint8Array.from(this.bytes);
  }
}

// ---------------------------------------------------------------- optimal-parse DEFLATE

function hash3(data, i) {
  let h = (data[i] * 257 + data[i + 1]) * 257 + data[i + 2];
  h ^= h >>> 16;
  return h & 0xffff;
}

// Shortest-path parse of `data` under the given code lengths. Returns the
// symbol frequencies of the parse, and, when keepOps is set, the parse itself
// as parallel arrays (opSym: literal byte, or 257 + length code; opDist:
// distance, or 0 for a literal). One forward pass: costs only ever flow to
// later positions, so a position's cost is final when the loop reaches it.
function runParse(data, chainLimit, maxLen, litLens, distLens, keepOps, earlyBreak) {
  const n = data.length;
  const lenCost = new Int32Array(259);
  for (let len = 3; len <= 258; len++) lenCost[len] = litLens[257 + LEN_CODE[len]] + LEN_EXTRA[LEN_CODE[len]];
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLens[DIST_CODE[d]] + DIST_EXTRA[DIST_CODE[d]];
  const INF = 0x3f3f3f3f;
  const costs = new Int32Array(n + 1);
  costs.fill(INF);
  costs[0] = 0;
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const head = new Int32Array(65536);
  head.fill(-1);
  const prev = new Int32Array(n);
  prev.fill(-1);
  // sublen[l]: the smallest distance achieving a match of length >= l at the
  // current position. Candidates are walked newest-first (nearest first), so
  // the first candidate covering a length sets its smallest distance, and the
  // covered lengths always form [1..longest], filled as longer matches turn up.
  const sublen = new Int32Array(259);
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    const litC = ci + litLens[data[i]];
    if (litC < costs[i + 1]) {
      costs[i + 1] = litC;
      choiceLen[i + 1] = 0;
    }
    if (i + 2 < n) {
      const h = hash3(data, i);
      let pos = head[h];
      let count = 0;
      const maxPossible = Math.min(258, n - i);
      let longest = 0;
      while (pos >= 0 && count < chainLimit) {
        const dist = i - pos;
        if (dist > 32768) break;
        if (longest >= maxPossible) break;
        if (data[pos + longest] === data[i + longest]) {
          let len = 0;
          while (len < maxPossible && data[pos + len] === data[i + len]) len++;
          if (len > longest) {
            for (let l = longest + 1; l <= len; l++) sublen[l] = dist;
            longest = len;
            if (len >= 258) break;
          }
        }
        pos = prev[pos];
        count++;
        // With a good match already found, the rest of the chain rarely pays:
        // the nearest candidates (the ones that set the short lengths) have
        // been seen. Only the second pass uses this; the first pass is cheap
        // and its trees feed the second.
        if (earlyBreak && longest >= 32 && count > chainLimit / 4) break;
      }
      if (longest >= 3) {
        const cap = longest < maxLen ? longest : maxLen;
        for (let len = 3; len <= cap; len++) {
          const nc = ci + lenCost[len] + distCost[sublen[len]];
          if (nc < costs[i + len]) {
            costs[i + len] = nc;
            choiceLen[i + len] = len;
            choiceDist[i + len] = sublen[len];
          }
        }
      }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  const opSym = keepOps ? [] : null;
  const opDist = keepOps ? [] : null;
  let i = n;
  while (i > 0) {
    const len = choiceLen[i];
    if (len === 0) {
      const b = data[i - 1];
      litFreq[b]++;
      if (keepOps) {
        opSym.push(b);
        opDist.push(0);
      }
      i--;
    } else {
      const dist = choiceDist[i];
      litFreq[257 + LEN_CODE[len]]++;
      distFreq[DIST_CODE[dist]]++;
      if (keepOps) {
        opSym.push(256 + len);
        opDist.push(dist);
      }
      i -= len;
    }
  }
  litFreq[256]++;
  if (keepOps) {
    opSym.reverse();
    opDist.reverse();
  }
  return { litFreq, distFreq, opSym, opDist };
}

// ---------------------------------------------------------------- dynamic-block emission

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Write one dynamic-Huffman DEFLATE block (BFINAL set) for the parse in
// opSym / opDist (opSym: a literal byte, or 256 + match length; opDist: the
// match distance, or 0 for a literal), under litLens / distLens.
function emitDynamicBlock(opSym, opDist, litLens, distLens) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  let hlit = 257;
  for (let i = 287; i >= 257; i--) {
    if (litLens[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) {
    if (distLens[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const total = hlit + hdist;
  const allLens = new Int32Array(total);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const clFreq = new Int32Array(19);
  const rleSym = [];
  const rleExtra = [];
  const rleBits = [];
  let i = 0;
  while (i < total) {
    const v = allLens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < total && allLens[i + run] === 0) run++;
      let r = run;
      while (r >= 11) {
        const take = r > 138 ? 138 : r;
        rleSym.push(18);
        rleExtra.push(take - 11);
        rleBits.push(7);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        rleSym.push(17);
        rleExtra.push(r - 3);
        rleBits.push(3);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        rleSym.push(0);
        rleExtra.push(0);
        rleBits.push(0);
        clFreq[0]++;
        r--;
      }
      i += run;
    } else {
      rleSym.push(v);
      rleExtra.push(0);
      rleBits.push(0);
      clFreq[v]++;
      let run = 1;
      while (i + run < total && allLens[i + run] === v) run++;
      let rem = run - 1;
      while (rem >= 3) {
        const take = rem > 6 ? 6 : rem;
        rleSym.push(16);
        rleExtra.push(take - 3);
        rleBits.push(2);
        clFreq[16]++;
        rem -= take;
      }
      while (rem > 0) {
        rleSym.push(v);
        rleExtra.push(0);
        rleBits.push(0);
        clFreq[v]++;
        rem--;
      }
      i += run;
    }
  }
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLens[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  const w = new BitWriter();
  w.write(1, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLens[CL_ORDER[k]], 3);
  for (let k = 0; k < rleSym.length; k++) {
    const s = rleSym[k];
    w.writeCode(clCodes[s], clLens[s]);
    if (rleBits[k] > 0) w.write(rleExtra[k], rleBits[k]);
  }
  for (let k = 0; k < opSym.length; k++) {
    const s = opSym[k];
    if (s < 256) {
      w.writeCode(litCodes[s], litLens[s]);
    } else {
      const len = s - 256;
      const lc = LEN_CODE[len];
      w.writeCode(litCodes[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.write(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dist = opDist[k];
      const dc = DIST_CODE[dist];
      w.writeCode(distCodes[dc], distLens[dc]);
      if (DIST_EXTRA[dc] > 0) w.write(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(litCodes[256], litLens[256]);
  return w.finish();
}

// ---------------------------------------------------------------- the compressor

function zlibWrap(payload, raw) {
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(payload, 2);
  new DataView(out.buffer).setUint32(2 + payload.length, adler32(raw));
  return out;
}

// One-pass optimal-parse DEFLATE of `data`, one dynamic block. The parse runs
// under fixed-Huffman costs (chain 192, full 258 lengths, early chain break
// once a good match is found), and its result is written with the trees its
// own frequencies imply. The 258 cap matters: long runs are common in
// screenshots, and a single 258 match replaces two capped ones and their
// match codes. R1 ran a second pass (chain 256) under the first pass's trees;
// the second pass bought ~10 practice points for ~15 s of wall, and the
// server's 60 s wall does not afford it, so R2 spends that time nowhere.
function optimalDeflate(data) {
  const fixedLit = new Int32Array(288);
  for (let k = 0; k < 144; k++) fixedLit[k] = 8;
  for (let k = 144; k < 256; k++) fixedLit[k] = 9;
  for (let k = 256; k < 280; k++) fixedLit[k] = 7;
  for (let k = 280; k < 288; k++) fixedLit[k] = 8;
  const fixedDist = new Int32Array(30).fill(5);
  const pass = runParse(data, 192, 258, fixedLit, fixedDist, true, true);
  const litLens = huffmanLengths(pass.litFreq, 15);
  const distLens = huffmanLengths(pass.distFreq, 15);
  return emitDynamicBlock(pass.opSym, pass.opDist, litLens, distLens);
}

// The smallest PNG of an RGBA image: screen, then re-encode the winner.
function encodeImage(rgba, width, height) {
  const winner = screen(rgba, width, height, true);
  const form = winner.form;
  const data = winner.data;
  let bestZlib = null;
  for (const opts of [
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9 },
  ]) {
    const s = deflateSync(data, opts);
    if (bestZlib === null || s.length < bestZlib.length) bestZlib = s;
  }
  let stream;
  if (bestZlib.length <= 20000) {
    // Flat images: the optimal parse buys almost nothing here, and skipping
    // it keeps the whole set inside the wall.
    stream = bestZlib;
  } else {
    const opt = zlibWrap(optimalDeflate(data), data);
    stream = opt.length < bestZlib.length ? opt : bestZlib;
  }
  const chunks = [['IHDR', ihdrData(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks);
}

// ---------------------------------------------------------------- driver

// The sandbox mounts the set at /input and takes answers from /output; the
// process driver (local grading) stands those mounts in with environment
// variables instead. The paths are only locations, never a source of
// variation: the same inputs always give the same outputs. A bad output
// directory is probed through its nearest existing ancestor first, so a
// bad MAKEFUN_OUTPUT_DIR falls back to /output instead of hanging.
const INPUT_ROOT = process.env.MAKEFUN_INPUT_DIR || '/input';
const OUTPUT_ROOT = process.env.MAKEFUN_OUTPUT_DIR || '/output';

function resolveOutputRoot() {
  // Find the nearest existing ancestor of the requested root. A recursive
  // mkdir under /proc (or /sys) spins forever in Node, so never attempt one
  // there: fall back to /output instead. Any other failure to create the
  // directory throws, and also falls back to /output.
  let dir = OUTPUT_ROOT;
  let existing = null;
  for (;;) {
    try {
      if (statSync(dir).isDirectory()) {
        existing = dir;
        break;
      }
    } catch (err) {
      // Not an existing directory: walk up to its parent.
    }
    const slash = dir.lastIndexOf('/');
    if (slash <= 0) {
      existing = '/';
      break;
    }
    dir = dir.slice(0, slash);
  }
  if (existing === '/proc' || existing.startsWith('/proc/') || existing === '/sys' || existing.startsWith('/sys/')) {
    return '/output';
  }
  try {
    mkdirSync(OUTPUT_ROOT, { recursive: true });
    return OUTPUT_ROOT;
  } catch (err) {
    return '/output';
  }
}

function main() {
  const outRoot = resolveOutputRoot();
  const ids = readdirSync(INPUT_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const id of ids) {
    const inPath = INPUT_ROOT + '/' + id + '/image.png';
    const outDir = outRoot + '/' + id;
    const outPath = outDir + '/image.png';
    mkdirSync(outDir, { recursive: true });
    let bytes = null;
    try {
      const input = readFileSync(inPath);
      const decoded = decodePng(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      bytes = encodeImage(decoded.rgba, decoded.width, decoded.height);
    } catch (err) {
      bytes = null;
    }
    if (bytes === null) {
      try {
        bytes = readFileSync(inPath);
      } catch (err2) {
        continue;
      }
    }
    writeFileSync(outPath, bytes);
  }
}

main();
