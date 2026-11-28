// png-squeeze-01, attempt 2: recompress each screenshot into the smallest
// lossless PNG.
//
// The first stage is the attempt-1 pipeline, kept whole so its answer is
// always in the pool: decode the stored RGBA PNG, study the image (opaque,
// grey, at most 256 colours), screen every lossless form that can hold it
// exactly (palette under two orderings, grey, grey with a tRNS key, grey and
// alpha, RGB, RGB with a tRNS key, RGBA), filter each form's rows several
// ways, screen with zlib at level 6 and finish the best datas at level 9.
//
// The second stage spends the time the first stage leaves on an
// optimal-parsing deflate of the most promising datas: a hash-chain match
// cache, a greedy parse to seed the symbol statistics, then repeated
// shortest-path parses under a fractional-bit cost model, emitted as one
// zlib stream with length-limited Huffman codes (package-merge) and the
// best of several block splittings. The candidates are the winning data,
// the same form's unfiltered-rows data when its screen size is close (the
// optimal parse often prefers rows zlib ranks poorly), and, for a palette
// winner, the other ordering's unfiltered data. The smallest file wins.
//
// Everything is decided by the image bytes alone, never by the clock, so
// two runs of the program write byte-identical answers.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG writing pieces: CRC-32, chunk assembly, the IHDR body.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** A whole PNG file from [type, data] chunks, each with its length and CRC. */
function pngFile(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// Reading the instance: the input is a stored colour type 6 PNG. Inflate its
// IDAT and undo the row filters to get the RGBA pixels.
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodeInput(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  let at = SIGNATURE.length;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (colourType !== 6) throw new Error(`input colour type ${colourType}, expected 6`);
  const bpp = 4;
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: height * (stride + 1) + 1,
  });
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= bpp ? rgba[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= bpp ? rgba[o + i - bpp] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? rgba[o + i - bpp] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= bpp ? rgba[p + i - bpp] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// What the image holds: opaque? grey? its colours when there are at most 256.
// ---------------------------------------------------------------------------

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
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      r: key >>> 24,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      key,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The single fully transparent value an image may key through tRNS instead
 * of an alpha channel: every pixel is opaque or exactly that value at alpha
 * 0, and no opaque pixel holds the same value. Returns the packed RGB (or
 * the grey level when `grey`), or -1 when there is no such key.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6), from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ct === 4) out[s + 1] = rgba[d + 3];
    else if (ct === 2) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/**
 * A palette form for an image of at most 256 colours: the entries ordered
 * with the transparent ones first (so the tRNS chunk stays short), then by
 * `order` ('count': most used first; 'luminance': darkest first).
 */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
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
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every lossless form that can hold this image, as {colourType, bpp, samples, plte, trns}. */
function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    if (!info.grey) return forms;
  }
  const key = info.opaque ? -1 : transparentKey(rgba, info.grey);
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = info.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Row filters. filterRow writes one filtered row (no filter byte) into out.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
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

/** A filtered row's cost under the minimum-sum heuristic: its bytes read as signed, absolute, summed. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The fewest-distinct-pairs heuristic's cost: distinct neighbouring byte pairs in the row. */
function pairsCost(row, seen, stamp) {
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

/**
 * The raw scanline data of an image under one filter choice: a fixed type
 * for every row, 'minsum' or 'pairs' (each row the filter its heuristic
 * scores least, the lower type on a tie), or 'brute' (each row the filter
 * whose trial, deflated after the 32 KiB written before it, comes out
 * smallest).
 */
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsCost(trials[t].subarray(1), seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(
          trials[t],
          before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Optimal-parsing deflate, in the manner of zopfli: LZ77 matches are found
// once with hash chains, a greedy parse seeds a Huffman cost model, and a
// shortest-path dynamic program over literal and match costs is refined over
// a few iterations. The chosen parse is emitted as dynamic or fixed Huffman
// blocks, split a few ways, and the smallest stream wins.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Deflate code tables.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
for (let l = 3; l <= 258; l++) {
  let c = 0;
  while (c < 28 && LEN_BASE[c + 1] <= l) c++;
  LEN_CODE[l] = c;
}
const DIST_CODE = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let c = 0;
  while (c < 29 && DIST_BASE[c + 1] <= d) c++;
  DIST_CODE[d] = c;
}
// The largest length in each length-code bucket (a bucket's lengths all cost
// the same), used as dynamic-programming candidates.
const BUCKET_TOPS = [10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 258];

// ---------------------------------------------------------------------------
// Length-limited Huffman code lengths by package-merge (Moffat and Katajainen's
// boundary form): given symbol frequencies, returns lengths of at most maxLen
// minimising the weighted total, with Kraft sum exactly 1 when at least two
// symbols are used.
// ---------------------------------------------------------------------------

function limitedLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const leaves = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) leaves.push({ w: freq[i], members: [i] });
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0].members[0]] = 1;
    return lengths;
  }
  leaves.sort((a, b) => a.w - b.w || a.members[0] - b.members[0]);
  let current = leaves;
  for (let round = 0; round < maxLen - 1; round++) {
    const packages = [];
    for (let i = 0; i + 1 < current.length; i += 2) {
      const a = current[i];
      const b = current[i + 1];
      const members = a.members.slice();
      for (const m of b.members) members.push(m);
      packages.push({ w: a.w + b.w, members });
    }
    const merged = [];
    let p = 0;
    let l = 0;
    while (p < packages.length || l < leaves.length) {
      if (l >= leaves.length || (p < packages.length && packages[p].w <= leaves[l].w)) merged.push(packages[p++]);
      else merged.push(leaves[l++]);
    }
    current = merged;
  }
  const take = 2 * leaves.length - 2;
  for (let i = 0; i < take && i < current.length; i++) {
    for (const s of current[i].members) lengths[s]++;
  }
  return lengths;
}

// ---------------------------------------------------------------------------
// Match finding: one incremental pass builds, for every position, the list of
// (maxLen, dist) segments: segment k says a match of any length up to maxLen_k
// (and beyond the previous segment's maxLen) exists at distance dist_k.
// ---------------------------------------------------------------------------

function buildMatchCache(s, tries, goodLen) {
  const n = s.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const segStart = new Uint32Array(n + 1);
  const longest = new Uint16Array(n);
  // Segments live in preallocated typed arrays (grown by doubling), never in
  // plain arrays: a set of several million boxed numbers would blow the
  // memory budget.
  let segCap = Math.max(1024, n);
  let segLens = new Uint16Array(segCap);
  let segDists = new Uint16Array(segCap);
  let segCount = 0;
  const pushSegment = (len, dist) => {
    if (segCount === segCap) {
      segCap *= 2;
      const nl = new Uint16Array(segCap);
      nl.set(segLens);
      segLens = nl;
      const nd = new Uint16Array(segCap);
      nd.set(segDists);
      segDists = nd;
    }
    segLens[segCount] = len;
    segDists[segCount] = dist;
    segCount++;
  };
  // A 32-bit view speeds up match extension; pad a private copy.
  const buf = new Uint8Array(n + 4);
  buf.set(s);
  const words = new Uint32Array(buf.buffer, 0, (n + 4) >> 2);
  const matchLenAt = (i, j, maxLen) => {
    let l = 0;
    if (((i - j) & 3) === 0) {
      // Align to a word boundary, then compare a word at a time.
      while (l < maxLen && ((j + l) & 3) !== 0) {
        if (s[j + l] !== s[i + l]) return l;
        l++;
      }
      while (l + 4 <= maxLen && words[(j + l) >> 2] === words[(i + l) >> 2]) l += 4;
    }
    while (l < maxLen && s[j + l] === s[i + l]) l++;
    return l;
  };
  for (let i = 0; i < n; i++) {
    segStart[i] = segCount;
    if (i + 2 < n) {
      const h = (((s[i] * 0x9e3779b1) ^ (s[i + 1] * 0x85ebca6b) ^ (s[i + 2] * 0xc2b2ae35)) >>> 17) & 32767;
      let j = head[h];
      let best = 0;
      let examined = 0;
      const maxLen = Math.min(258, n - i);
      while (j !== -1 && examined < tries) {
        const d = i - j;
        if (d > 32768) break;
        examined++;
        // A candidate can only improve on `best` if it matches at offset best.
        if (best === 0 || (best < maxLen && s[j + best] === s[i + best])) {
          const l = matchLenAt(i, j, maxLen);
          if (l > best) {
            best = l;
            pushSegment(l, d);
            if (best >= maxLen) break;
            if (best >= goodLen && examined >= 4) break;
          }
        }
        j = prev[j];
      }
      longest[i] = best;
      prev[i] = head[h];
      head[h] = i;
    }
  }
  segStart[n] = segCount;
  return { segStart, segLens: segLens.subarray(0, segCount), segDists: segDists.subarray(0, segCount), longest };
}

// ---------------------------------------------------------------------------
// Cost model and the dynamic program.
// ---------------------------------------------------------------------------

function costsFromFreq(litFreq, distFreq) {
  const litLen = limitedLengths(litFreq, 15);
  const distLen = limitedLengths(distFreq, 15);
  const litCost = new Float64Array(286);
  for (let i = 0; i < 286; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 20;
  const distCost = new Float64Array(30);
  for (let i = 0; i < 30; i++) distCost[i] = distLen[i] > 0 ? distLen[i] : 18;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[257 + LEN_CODE[l]] + LEN_EXTRA[LEN_CODE[l]];
  const distFull = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distFull[d] = distCost[DIST_CODE[d]] + DIST_EXTRA[DIST_CODE[d]];
  return { litCost, lenCost, distFull };
}

function countSymbols(lz, litFreq, distFreq) {
  litFreq.fill(0);
  distFreq.fill(0);
  for (let k = 0; k < lz.count; k++) {
    const l = lz.lens[k];
    if (l === 0) litFreq[lz.lits[k]]++;
    else {
      litFreq[257 + LEN_CODE[l]]++;
      distFreq[DIST_CODE[lz.dists[k]]]++;
    }
  }
  litFreq[256]++;
}

function greedyParse(s, cache) {
  const n = s.length;
  const lits = new Uint8Array(n);
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  let count = 0;
  let i = 0;
  while (i < n) {
    const best = cache.longest[i];
    if (best >= 3) {
      const a = cache.segStart[i];
      const b = cache.segStart[i + 1];
      lens[count] = best;
      dists[count] = cache.segDists[b - 1];
      count++;
      i += best;
    } else {
      lits[count] = s[i];
      lens[count] = 0;
      count++;
      i++;
    }
  }
  return { lits: lits.subarray(0, count), lens: lens.subarray(0, count), dists: dists.subarray(0, count), count };
}

function optimalParse(s, cache, costs) {
  const n = s.length;
  const INF = Infinity;
  const total = new Float64Array(n + 1).fill(INF);
  const prevAt = new Int32Array(n + 1);
  const stepLen = new Uint16Array(n + 1);
  const stepDist = new Uint16Array(n + 1);
  total[0] = 0;
  const { litCost, lenCost, distFull } = costs;
  const { segStart, segLens, segDists, longest } = cache;
  const BT = BUCKET_TOPS;
  for (let i = 0; i < n; i++) {
    const ci = total[i];
    // Literal step.
    const cl = ci + litCost[s[i]];
    if (cl < total[i + 1]) {
      total[i + 1] = cl;
      prevAt[i + 1] = i;
      stepLen[i + 1] = 0;
    }
    const best = longest[i];
    if (best < 3) continue;
    // Candidate lengths, merged in ascending order from three sorted
    // streams: every short length, the segment tops above 16, and the
    // length-code bucket tops between 16 and the longest. The longest is
    // the last segment top, so it is covered. A segment pointer walks in
    // step with the ascending lengths to give each length its distance.
    const a = segStart[i];
    const b = segStart[i + 1];
    let small = 3;
    const smallEnd = Math.min(best, 16);
    let bi = a;
    while (bi < b && segLens[bi] <= 16) bi++;
    let ti = 0;
    while (ti < BT.length && BT[ti] <= 16) ti++;
    let segPtr = a;
    let lastL = 0;
    for (;;) {
      let l = Infinity;
      if (small <= smallEnd) l = small;
      if (bi < b && segLens[bi] < l) l = segLens[bi];
      if (ti < BT.length && BT[ti] < best && BT[ti] < l) l = BT[ti];
      if (l === Infinity) break;
      if (small === l) small++;
      while (bi < b && segLens[bi] === l) bi++;
      while (ti < BT.length && BT[ti] === l) ti++;
      if (l === lastL) continue;
      lastL = l;
      while (segLens[segPtr] < l) segPtr++;
      const d = segDists[segPtr];
      const cand = ci + lenCost[l] + distFull[d];
      if (cand < total[i + l]) {
        total[i + l] = cand;
        prevAt[i + l] = i;
        stepLen[i + l] = l;
        stepDist[i + l] = d;
      }
    }
  }
  // Walk the chosen steps back from the end.
  const lits = new Uint8Array(n);
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  let count = 0;
  let at = n;
  while (at > 0) {
    const p = prevAt[at];
    const l = stepLen[at];
    lens[count] = l;
    if (l === 0) lits[count] = s[p];
    else dists[count] = stepDist[at];
    count++;
    at = p;
  }
  // Reverse into order.
  const L = {
    lits: new Uint8Array(count),
    lens: new Uint16Array(count),
    dists: new Uint16Array(count),
    count,
  };
  for (let k = 0; k < count; k++) {
    L.lits[k] = lits[count - 1 - k];
    L.lens[k] = lens[count - 1 - k];
    L.dists[k] = dists[count - 1 - k];
  }
  return L;
}

// ---------------------------------------------------------------------------
// Emission: canonical codes, a bit writer, dynamic and fixed blocks.
// ---------------------------------------------------------------------------

function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  }
  return codes;
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

class BitWriter {
  constructor() {
    this.out = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc += value * 2 ** this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.out.push(this.acc & 255);
      this.acc = Math.floor(this.acc / 256);
      this.nbits -= 8;
    }
  }
  code(codeValue, len) {
    this.bits(revBits(codeValue, len), len);
  }
  finish() {
    if (this.nbits > 0) this.out.push(this.acc & 255);
    return Uint8Array.from(this.out);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LIT = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 288; i++) a[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return a;
})();
const FIXED_DIST = new Uint8Array(32).fill(5);

/** The run-length encoding of a code-length sequence, as [symbol, extraValue] pairs. */
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 3) {
        if (r <= 10) {
          out.push([17, r - 3]);
          r = 0;
        } else {
          let c = Math.min(138, r);
          if (r - c > 0 && r - c < 3) c -= 3 - (r - c);
          out.push([18, c - 11]);
          r -= c;
        }
      }
      while (r > 0) {
        out.push([0, 0]);
        r--;
      }
    } else {
      out.push([v, 0]);
      let r = run - 1;
      while (r >= 3) {
        let c = Math.min(6, r);
        if (r - c > 0 && r - c < 3) c -= 3 - (r - c);
        out.push([16, c - 3]);
        r -= c;
      }
      while (r > 0) {
        out.push([v, 0]);
        r--;
      }
    }
    i += run;
  }
  return out;
}

/** Exact bit size of one block (symbols lz[from..to)) under the better of dynamic or fixed coding, plus how to write it. */
function planBlock(lz, from, to) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let k = from; k < to; k++) {
    const l = lz.lens[k];
    if (l === 0) litFreq[lz.lits[k]]++;
    else {
      litFreq[257 + LEN_CODE[l]]++;
      distFreq[DIST_CODE[lz.dists[k]]]++;
    }
  }
  litFreq[256]++;
  // Fixed coding size.
  let fixedBits = 3;
  for (let i = 0; i < 286; i++) if (litFreq[i] > 0) fixedBits += litFreq[i] * FIXED_LIT[i];
  for (let k = from; k < to; k++) {
    const l = lz.lens[k];
    if (l > 0) fixedBits += LEN_EXTRA[LEN_CODE[l]] + 5 + DIST_EXTRA[DIST_CODE[lz.dists[k]]];
  }
  // Dynamic coding size.
  const litLen = limitedLengths(litFreq, 15);
  const distLen = limitedLengths(distFreq, 15);
  // A distance table with a single used code, or none, needs a second 1-bit
  // code for inflate to accept it; account for that here and when writing.
  const usedDist = [];
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) usedDist.push(i);
  let distPad = -1;
  if (usedDist.length === 1) {
    distPad = usedDist[0] === 0 ? 1 : 0;
    distLen[distPad] = 1;
  } else if (usedDist.length === 0) {
    distLen[0] = 1;
    distLen[1] = 1;
    distPad = 1;
  }
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [...litLen.subarray(0, hlit), ...distLen.subarray(0, hdist)];
  const rle = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  const clLen = limitedLengths(clFreq, 7);
  const usedCl = [];
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) usedCl.push(i);
  if (usedCl.length === 1) {
    // Give an unused code-length symbol a 1-bit code too, so the table is complete.
    const only = usedCl[0];
    clLen[only] = 1;
    for (const cand of CL_ORDER) {
      if (cand !== only) {
        clLen[cand] = 1;
        break;
      }
    }
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [sym, extra] of rle) {
    dynBits += clLen[sym];
    if (sym === 16) dynBits += 2;
    else if (sym === 17) dynBits += 3;
    else if (sym === 18) dynBits += 7;
    void extra;
  }
  for (let i = 0; i < 286; i++) if (litFreq[i] > 0) dynBits += litFreq[i] * litLen[i];
  for (let k = from; k < to; k++) {
    const l = lz.lens[k];
    if (l > 0) dynBits += LEN_EXTRA[LEN_CODE[l]] + distLen[DIST_CODE[lz.dists[k]]] + DIST_EXTRA[DIST_CODE[lz.dists[k]]];
  }
  if (dynBits <= fixedBits) {
    return { bits: dynBits, kind: 'dynamic', litLen, distLen, hlit, hdist, clLen, hclen, rle };
  }
  return { bits: fixedBits, kind: 'fixed' };
}

function writeBlock(w, lz, from, to, plan, isFinal) {
  w.bits(isFinal ? 1 : 0, 1);
  if (plan.kind === 'fixed') {
    w.bits(1, 2);
    const litCodes = canonicalCodes(FIXED_LIT);
    const distCodes = canonicalCodes(FIXED_DIST);
    writeSymbols(w, lz, from, to, litCodes, FIXED_LIT, distCodes, FIXED_DIST);
    w.code(litCodes[256], FIXED_LIT[256]);
    return;
  }
  w.bits(2, 2);
  w.bits(plan.hlit - 257, 5);
  w.bits(plan.hdist - 1, 5);
  w.bits(plan.hclen - 4, 4);
  const clCodes = canonicalCodes(plan.clLen);
  for (let i = 0; i < plan.hclen; i++) w.bits(plan.clLen[CL_ORDER[i]], 3);
  for (const [sym, extra] of plan.rle) {
    w.code(clCodes[sym], plan.clLen[sym]);
    if (sym === 16) w.bits(extra, 2);
    else if (sym === 17) w.bits(extra, 3);
    else if (sym === 18) w.bits(extra, 7);
  }
  const litCodes = canonicalCodes(plan.litLen);
  const distCodes = canonicalCodes(plan.distLen);
  writeSymbols(w, lz, from, to, litCodes, plan.litLen, distCodes, plan.distLen);
  w.code(litCodes[256], plan.litLen[256]);
}

function writeSymbols(w, lz, from, to, litCodes, litLen, distCodes, distLen) {
  for (let k = from; k < to; k++) {
    const l = lz.lens[k];
    if (l === 0) {
      w.code(litCodes[lz.lits[k]], litLen[lz.lits[k]]);
    } else {
      const lc = LEN_CODE[l];
      w.code(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.bits(l - LEN_BASE[lc], LEN_EXTRA[lc]);
      const d = lz.dists[k];
      const dc = DIST_CODE[d];
      w.code(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.bits(d - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
}

/** Emit the parse as a zlib stream, trying a few block splits; returns the smallest bytes. */
function emitStream(lz, dataLen) {
  // Symbol boundaries in input-byte terms, for splitting.
  const starts = new Int32Array(lz.count + 1);
  for (let k = 0; k < lz.count; k++) starts[k + 1] = starts[k] + (lz.lens[k] === 0 ? 1 : lz.lens[k]);
  const variants = [[lz.count]];
  for (const step of [262144, 131072, 65536, 32768]) {
    const cuts = [];
    let next = step;
    for (let k = 1; k < lz.count; k++) {
      if (starts[k] >= next) {
        cuts.push(k);
        next += step;
      }
    }
    cuts.push(lz.count);
    variants.push(cuts);
  }
  let best = null;
  for (const cuts of variants) {
    const w = new BitWriter();
    // The 2-byte zlib header: CMF 0x78, FLG chosen so (CMF*256+FLG) % 31 == 0, no preset dictionary.
    w.out.push(0x78, 0x9c);
    let from = 0;
    let totalBits = 16;
    const plans = [];
    for (const to of cuts) {
      const plan = planBlock(lz, from, to);
      plans.push([from, to, plan]);
      totalBits += plan.bits;
      from = to;
    }
    // Adler-32 is appended after the final byte; account for it in the size.
    const totalBytes = Math.ceil(totalBits / 8) + 4;
    if (best !== null && totalBytes >= best.length) continue;
    plans.forEach(([f, t, plan], idx) => writeBlock(w, lz, f, t, plan, idx === plans.length - 1));
    const body = w.finish();
    // Adler-32 of the data is the caller's job only via the data itself; it
    // is computed in opDeflate where the data lives. Here we just return the
    // deflate body and let opDeflate append the checksum.
    if (best === null || body.length + 4 < best.length) best = body;
  }
  return best;
}

// ---------------------------------------------------------------------------
// The entry point: an optimal-parsing zlib stream for `data`.
// effort: { tries, goodLen, iterations } scaled by the caller to the size.
// ---------------------------------------------------------------------------

function opDeflate(data, effort) {
  const { tries, goodLen, iterations } = effort;
  const cache = buildMatchCache(data, tries, goodLen);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let lz = greedyParse(data, cache);
  countSymbols(lz, litFreq, distFreq);
  for (let it = 0; it < iterations; it++) {
    const costs = costsFromFreq(litFreq, distFreq);
    lz = optimalParse(data, cache, costs);
    countSymbols(lz, litFreq, distFreq);
  }
  const body = emitStream(lz, data.length);
  // Adler-32.
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    if (a >= 65521) a -= 65521;
    b += a;
    if (b >= 65521 * 16) b %= 65521;
  }
  b %= 65521;
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  out[body.length] = (b >>> 8) & 255;
  out[body.length + 1] = b & 255;
  out[body.length + 2] = (a >>> 8) & 255;
  out[body.length + 3] = a & 255;
  return out;
}

// ---------------------------------------------------------------------------
// The squeeze. Stage one is the attempt-1 pipeline: screen each form's
// filter choices with zlib at level 6, deflate the best choice's data at
// level 9 under a few settings (and the runner-up's at level 9 as well) and
// keep the smallest file. Stage two runs the optimal parse over the winning
// data and its close unfiltered rivals, and keeps the smallest file of all.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8 };
const PLAIN_OPTS = { level: 9, memLevel: 8 };
const FINAL_OPTS = [
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

/** Optimal-parse effort for a data of this length, fixed by size alone. */
function effortFor(length) {
  return length <= 1300000
    ? { tries: 448, goodLen: 80, iterations: 4 }
    : { tries: 384, goodLen: 64, iterations: 4 };
}

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  let best = null; // {form, stream, bytes}
  let winnerData = null;
  let winnerScreen = Infinity;
  const summaries = [];
  for (const form of formsOf(rgba, info)) {
    const overhead = 57 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const choices = form.colourType === 3 ? [0, 'minsum', 'brute'] : [0, 4, 'minsum', 'pairs', 'brute'];
    let first = null; // {data, size, choice} screened smallest
    let second = null; // {data, size, choice} screened runner-up
    let data0 = null;
    let size0 = Infinity;
    for (const choice of choices) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const size = deflateSync(data, SCREEN_OPTS).length;
      if (choice === 0) {
        data0 = data;
        size0 = size;
      }
      if (first === null || size < first.size) {
        second = first;
        first = { data, size, choice };
      } else if (second === null || size < second.size) {
        second = { data, size, choice };
      }
    }
    summaries.push({ form, overhead, first, second, data0, size0 });
    const contenders = [{ data: first.data, optsList: FINAL_OPTS, screen: first.size }];
    if (second !== null) contenders.push({ data: second.data, optsList: [PLAIN_OPTS], screen: second.size });
    for (const { data, optsList, screen } of contenders) {
      for (const opts of optsList) {
        const stream = deflateSync(data, opts);
        if (best === null || stream.length + overhead < best.bytes) {
          best = { form, stream: new Uint8Array(stream), bytes: stream.length + overhead };
          winnerData = data;
          winnerScreen = screen;
        }
      }
    }
  }
  // Stage two: the optimal parse over a few datas of the winning form (and,
  // for a palette winner, the other ordering's unfiltered data).
  const winSummary = summaries.find((s) => s.form === best.form);
  const candidates = [{ form: best.form, data: winnerData, overhead: winSummary.overhead }];
  if (winnerData !== winSummary.data0 && winSummary.size0 <= 1.25 * winnerScreen) {
    candidates.push({ form: best.form, data: winSummary.data0, overhead: winSummary.overhead });
  }
  if (best.form.colourType === 3) {
    for (const s of summaries) {
      if (s === winSummary || s.form.colourType !== 3) continue;
      if (s.size0 <= 1.25 * winSummary.first.size) {
        candidates.push({ form: s.form, data: s.data0, overhead: s.overhead });
      }
    }
  }
  const seenData = new Set();
  for (const { form, data, overhead } of candidates) {
    if (data === null || seenData.has(data)) continue;
    seenData.add(data);
    let stream;
    try {
      stream = opDeflate(data, effortFor(data.length));
    } catch {
      continue;
    }
    if (stream.length + overhead < best.bytes) {
      best = { form, stream, bytes: stream.length + overhead };
    }
  }
  const { form, stream } = best;
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks);
}

// ---------------------------------------------------------------------------
// The run: every instance in the input directory, answered in the output.
// An instance the squeeze cannot handle is answered with its input bytes,
// which are themselves an exact PNG of the same image.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const input = readFileSync(join(I, id, 'image.png'));
  mkdirSync(join(O, id), { recursive: true });
  let out;
  try {
    const { width, height, rgba } = decodeInput(new Uint8Array(input));
    out = squeeze(rgba, width, height);
  } catch {
    out = input;
  }
  writeFileSync(join(O, id, 'image.png'), out);
}
