// makefun-png-squeeze-01: lossless PNG re-encoder, written from the PNG format itself.
// One program, Node 22, stdlib only. Reads /input/<id>/image.png (1280x720 RGBA stored
// PNG), writes the same image as the smallest lossless PNG it can: colour-type
// reduction (palette / grey / grey+alpha / RGB / RGBA), adaptive per-row PNG filters
// picked by minimum sum of absolute filtered bytes, zlib level 9. Deterministic:
// no clock, no randomness, no environment-driven variation.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zc } from 'node:zlib';

// ---------------------------------------------------------------- config
// Tunables, fixed at build time by benchmark (see bench notes in README).
// filterMode: 'msad' picks per row the filter with the smallest sum of absolute
// filtered bytes; 'entropy' picks per row the filter with the smallest estimated
// deflate cost from a byte-frequency cost table; 'paeth' | 'sub' | 'up' | 'avg'
// | 'none' fix one filter. trials: filter/strategy pairs tried per image, the
// smallest PNG wins (the shipped list is set by benchmark).
export const CONFIG: {
  filterMode: 'msad' | 'entropy' | 'paeth' | 'sub' | 'up' | 'avg' | 'none';
  paletteOrder: 'first' | 'freq';
  zlibLevel: number;
  zlibMemLevel: number;
  zlibStrategy: number;
  trials: { filterMode: 'msad' | 'entropy' | 'paeth' | 'sub' | 'up' | 'avg' | 'none'; strategy: number }[];
} = {
  filterMode: 'msad',
  paletteOrder: 'first',
  zlibLevel: 9,
  zlibMemLevel: 9,
  zlibStrategy: zc.Z_FILTERED,
  trials: [
    { filterMode: 'sub', strategy: zc.Z_DEFAULT_STRATEGY },
    { filterMode: 'paeth', strategy: zc.Z_DEFAULT_STRATEGY },
    { filterMode: 'paeth', strategy: zc.Z_FILTERED },
    { filterMode: 'msad', strategy: zc.Z_DEFAULT_STRATEGY },
    { filterMode: 'msad', strategy: zc.Z_FILTERED },
    { filterMode: 'entropy', strategy: zc.Z_DEFAULT_STRATEGY },
  ],
};

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
// Decodes 8-bit, non-interlaced PNGs of colour types 0, 2, 3, 4, 6 into RGBA.
export function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (pos + 8 <= bytes.length) {
    const len =
      ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type =
      String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width =
        ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height =
        ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth is not 8');
  if (interlace !== 0) throw new Error('interlaced');
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const rowBytes = width * bpp;
  const raw = new Uint8Array(idatLen);
  let off = 0;
  for (const c of idat) {
    raw.set(c, off);
    off += c.length;
  }
  const scan = inflateSync(raw);
  const rgba = new Uint8Array(width * height * 4);
  const prior = new Uint8Array(rowBytes);
  const cur = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const f = scan[y * (rowBytes + 1)];
    const src = scan.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    unfilter(f, src, prior, bpp, cur);
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, dst);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = cur[x * 3];
        rgba[dst + x * 4 + 1] = cur[x * 3 + 1];
        rgba[dst + x * 4 + 2] = cur[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        rgba[dst + x * 4] = palette![idx * 3];
        rgba[dst + x * 4 + 1] = palette![idx * 3 + 1];
        rgba[dst + x * 4 + 2] = palette![idx * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = cur[x * 2 + 1];
      }
    }
    prior.set(cur);
  }
  return { width, height, rgba };
}

function unfilter(f: number, src: Uint8Array, prior: Uint8Array, bpp: number, out: Uint8Array): void {
  const n = src.length;
  if (f === 0) {
    out.set(src);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (src[i] + a) & 0xff;
    }
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (src[i] + prior[i]) & 0xff;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (src[i] + ((a + prior[i]) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prior[i];
      const c = i >= bpp ? prior[i - bpp] : 0;
      const p = a + b - c;
      const pa = p - a < 0 ? a - p : p - a;
      const pb = p - b < 0 ? b - p : p - b;
      const pc = p - c < 0 ? c - p : p - c;
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      out[i] = (src[i] + pr) & 0xff;
    }
  }
}

// ---------------------------------------------------------------- analysis
// One pass over RGBA: distinct RGBA colours (first-occurrence order), grey flag,
// opaque flag. Also fills an index buffer while a palette is still possible.
export interface Analysis {
  distinct: number;
  grey: boolean;
  opaque: boolean;
  paletteRgb: Uint8Array; // 3 bytes per distinct colour, first-occurrence order
  paletteAlpha: Uint8Array; // 1 byte per distinct colour
  indexBuf: Uint8Array; // valid only when distinct <= 256
}

export function analyse(rgba: Uint8Array): Analysis {
  const px = rgba.length >> 2;
  const map = new Map<number, number>();
  const paletteRgb = new Uint8Array(256 * 3);
  const paletteAlpha = new Uint8Array(256);
  const counts = new Uint32Array(256);
  const indexBuf = new Uint8Array(px);
  let grey = true;
  let opaque = true;
  let distinct = 0;
  let paletteDead = false;
  for (let i = 0; i < px; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!paletteDead) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      let idx = map.get(key);
      if (idx === undefined) {
        if (distinct >= 256) {
          paletteDead = true;
        } else {
          idx = distinct;
          map.set(key, idx);
          paletteRgb[idx * 3] = r;
          paletteRgb[idx * 3 + 1] = g;
          paletteRgb[idx * 3 + 2] = b;
          paletteAlpha[idx] = a;
          distinct++;
        }
      }
      if (!paletteDead) {
        indexBuf[i] = idx!;
        counts[idx!]++;
      }
    }
  }
  if (!paletteDead && distinct <= 256 && CONFIG.paletteOrder === 'freq') {
    // Reorder palette by descending frequency; remap index bytes.
    const order = Array.from({ length: distinct }, (_, i) => i).sort((x, y) => counts[y] - counts[x]);
    const remap = new Uint8Array(256);
    const rgb2 = new Uint8Array(256 * 3);
    const al2 = new Uint8Array(256);
    for (let n = 0; n < distinct; n++) {
      const old = order[n];
      remap[old] = n;
      rgb2[n * 3] = paletteRgb[old * 3];
      rgb2[n * 3 + 1] = paletteRgb[old * 3 + 1];
      rgb2[n * 3 + 2] = paletteRgb[old * 3 + 2];
      al2[n] = paletteAlpha[old];
    }
    paletteRgb.set(rgb2.subarray(0, distinct * 3));
    paletteAlpha.set(al2.subarray(0, distinct));
    for (let i = 0; i < px; i++) indexBuf[i] = remap[indexBuf[i]];
  }
  return { distinct: paletteDead ? 257 : distinct, grey, opaque, paletteRgb, paletteAlpha, indexBuf };
}

// ---------------------------------------------------------------- filtering
// Filter one row with filter f into out (out length == row length). bpp is the
// filter's byte-per-pixel distance.
function filterRow(f: number, row: Uint8Array, prior: Uint8Array, bpp: number, out: Uint8Array): void {
  const n = row.length;
  if (f === 0) {
    out.set(row);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - a) & 0xff;
    }
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - prior[i]) & 0xff;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - ((a + prior[i]) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prior[i];
      const c = i >= bpp ? prior[i - bpp] : 0;
      const p = a + b - c;
      const pa = p - a < 0 ? a - p : p - a;
      const pb = p - b < 0 ? b - p : p - b;
      const pc = p - c < 0 ? c - p : p - c;
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      out[i] = (row[i] - pr) & 0xff;
    }
  }
}

// Sum of absolute values of the filtered bytes, read as signed bytes.
function sadScore(buf: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- PNG encode
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

export function encodePng(
  width: number,
  height: number,
  colourType: number,
  bpp: number,
  data: Uint8Array, // row-major, bpp bytes per pixel, no filter bytes
  paletteRgb: Uint8Array | null,
  paletteCount: number,
  paletteAlpha: Uint8Array | null,
): Uint8Array {
  const rowBytes = width * bpp;
  const filtered = new Uint8Array(height * (rowBytes + 1));
  const prior = new Uint8Array(rowBytes);
  const cands: Uint8Array[] = [];
  for (let k = 0; k < 5; k++) cands.push(new Uint8Array(rowBytes));
  // Byte-cost table for 'entropy' mode: -log2 frequency of filtered bytes,
  // estimated from a first pass filtered with Paeth (scaled by 1024).
  let costTable: Uint32Array | null = null;
  if (CONFIG.filterMode === 'entropy') {
    const freq = new Uint32Array(256);
    const tmp = new Uint8Array(rowBytes);
    const pr = new Uint8Array(rowBytes);
    for (let y = 0; y < height; y++) {
      const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
      filterRow(4, row, pr, bpp, tmp);
      for (let i = 0; i < rowBytes; i++) freq[tmp[i]]++;
      pr.set(row);
    }
    costTable = new Uint32Array(256);
    const total = height * rowBytes;
    for (let b = 0; b < 256; b++) {
      const p = (freq[b] + 1) / (total + 256);
      costTable[b] = Math.round(-Math.log2(p) * 1024);
    }
  }
  const fixedF =
    CONFIG.filterMode === 'paeth'
      ? 4
      : CONFIG.filterMode === 'sub'
        ? 1
        : CONFIG.filterMode === 'up'
          ? 2
          : CONFIG.filterMode === 'avg'
            ? 3
            : CONFIG.filterMode === 'none'
              ? 0
              : -1;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    let bestF = 0;
    if (fixedF >= 0) {
      bestF = fixedF;
      filterRow(bestF, row, prior, bpp, cands[bestF]);
    } else if (CONFIG.filterMode === 'entropy') {
      let bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(f, row, prior, bpp, cands[f]);
        let s = 0;
        const ct = costTable!;
        for (let i = 0; i < rowBytes; i++) s += ct[cands[f][i]];
        if (s < bestScore) {
          bestScore = s;
          bestF = f;
        }
      }
    } else {
      let bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(f, row, prior, bpp, cands[f]);
        const s = sadScore(cands[f]);
        if (s < bestScore) {
          bestScore = s;
          bestF = f;
        }
      }
    }
    const dst = y * (rowBytes + 1);
    filtered[dst] = bestF;
    filtered.set(cands[bestF], dst + 1);
    prior.set(row);
  }
  const compressed = deflateSync(filtered, {
    level: CONFIG.zlibLevel,
    memLevel: CONFIG.zlibMemLevel,
    strategy: CONFIG.zlibStrategy,
  });
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts: Uint8Array[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (colourType === 3 && paletteRgb) {
    parts.push(chunk('PLTE', paletteRgb.subarray(0, paletteCount * 3)));
    if (paletteAlpha) {
      let n = paletteCount;
      while (n > 0 && paletteAlpha[n - 1] === 255) n--;
      if (n > 0) parts.push(chunk('tRNS', paletteAlpha.subarray(0, n)));
    }
  }
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- per image
// Encodes once with the given filter mode / zlib strategy (used by the trials).
function encodeOnce(
  width: number,
  height: number,
  rgba: Uint8Array,
  filterMode: 'msad' | 'entropy' | 'paeth' | 'sub' | 'up' | 'avg' | 'none',
  strategy: number,
): Uint8Array {
  const savedFilter = CONFIG.filterMode;
  const savedStrategy = CONFIG.zlibStrategy;
  CONFIG.filterMode = filterMode;
  CONFIG.zlibStrategy = strategy;
  try {
    const a = analyse(rgba);
    const px = width * height;
    if (a.grey && a.opaque) {
      const data = new Uint8Array(px);
      for (let i = 0; i < px; i++) data[i] = rgba[i * 4];
      return encodePng(width, height, 0, 1, data, null, 0, null);
    }
    if (a.distinct <= 256) {
      return encodePng(width, height, 3, 1, a.indexBuf, a.paletteRgb, a.distinct, a.paletteAlpha);
    }
    if (a.grey) {
      const data = new Uint8Array(px * 2);
      for (let i = 0; i < px; i++) {
        data[i * 2] = rgba[i * 4];
        data[i * 2 + 1] = rgba[i * 4 + 3];
      }
      return encodePng(width, height, 4, 2, data, null, 0, null);
    }
    if (a.opaque) {
      const data = new Uint8Array(px * 3);
      for (let i = 0; i < px; i++) {
        data[i * 3] = rgba[i * 4];
        data[i * 3 + 1] = rgba[i * 4 + 1];
        data[i * 3 + 2] = rgba[i * 4 + 2];
      }
      return encodePng(width, height, 2, 3, data, null, 0, null);
    }
    return encodePng(width, height, 6, 4, rgba, null, 0, null);
  } finally {
    CONFIG.filterMode = savedFilter;
    CONFIG.zlibStrategy = savedStrategy;
  }
}

export function encodeImage(width: number, height: number, rgba: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const t of CONFIG.trials) {
    const out = encodeOnce(width, height, rgba, t.filterMode, t.strategy);
    if (best === null || out.length < best.length) best = out;
  }
  return best!;
}

// ---------------------------------------------------------------- main
// Runs only when this file is executed directly (node main.ts), not on import.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), encodeImage(image.width, image.height, image.rgba));
  }
}
