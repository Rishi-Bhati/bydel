// Bydel admin: a small, self-contained QR code encoder (ISO/IEC 18004) for the two-factor setup screen.
// Byte mode, error correction level M, versions 1 to 10 (up to 213 bytes). No DOM and no dependencies, so
// the tests can import it directly. Rendering is left to the caller: qrPath() gives one SVG path.

// Per version (index = version): [data codewords per block, block count] groups and EC codewords per block.
const BLOCKS_M = [
  null,
  { ec: 10, groups: [[1, 16]] },
  { ec: 16, groups: [[1, 28]] },
  { ec: 26, groups: [[1, 44]] },
  { ec: 18, groups: [[2, 32]] },
  { ec: 24, groups: [[2, 43]] },
  { ec: 16, groups: [[4, 27]] },
  { ec: 18, groups: [[4, 31]] },
  { ec: 22, groups: [[2, 38], [2, 39]] },
  { ec: 22, groups: [[3, 36], [2, 37]] },
  { ec: 26, groups: [[4, 43], [1, 44]] },
];

const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

export const MAX_VERSION = 10;
const EC_LEVEL_BITS_M = 0b00;

// --- GF(256) and Reed-Solomon ------------------------------------------------

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** Generator polynomial of the given degree, highest power first (the leading 1 is left out). */
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly.slice(1);
}

/** Reed-Solomon error correction codewords for one block. */
export function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const rem = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i], factor);
  }
  return rem;
}

// --- Capacity and data codewords ---------------------------------------------

const dataCodewords = (v) => BLOCKS_M[v].groups.reduce((n, [count, size]) => n + count * size, 0);
const countBits = (v) => (v <= 9 ? 8 : 16);

/** Bytes that fit in byte mode at level M for a version. */
export function capacityBytes(v) {
  return Math.floor((dataCodewords(v) * 8 - 4 - countBits(v)) / 8);
}

function utf8(text) {
  return typeof text === "string" ? Array.from(new TextEncoder().encode(text)) : Array.from(text);
}

function buildCodewords(bytes, v) {
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(0b0100, 4);
  put(bytes.length, countBits(v));
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(v) * 8;
  put(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < dataCodewords(v); pad ^= 0xec ^ 0x11) out.push(pad);

  // Split into blocks, add EC to each, then interleave data and EC codewords column by column.
  const { ec, groups } = BLOCKS_M[v];
  const blocks = [];
  let k = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i++) {
      const data = out.slice(k, k + size);
      k += size;
      blocks.push({ data, ec: rsRemainder(data, ec) });
    }
  }
  const result = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) result.push(b.data[i]);
  for (let i = 0; i < ec; i++) for (const b of blocks) result.push(b.ec[i]);
  return result;
}

// --- Matrix ------------------------------------------------------------------

function bch(value, poly, degree) {
  let v = value << degree;
  const top = 31 - Math.clz32(poly);
  while (31 - Math.clz32(v) >= top) v ^= poly << (31 - Math.clz32(v) - top);
  return (value << degree) | v;
}

/** The 15 format bits for level M and a mask, already XOR-ed with the fixed pattern. */
export function formatBits(mask) {
  return bch((EC_LEVEL_BITS_M << 3) | mask, 0x537, 10) ^ 0x5412;
}

/** The 18 version bits (versions 7 and up). */
export function versionBits(v) {
  return bch(v, 0x1f25, 12);
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];
export const maskFn = (mask) => MASKS[mask];

function baseMatrix(v) {
  const size = v * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, dark) => { m[r][c] = dark; fn[r][c] = true; };

  // Finder patterns with their separators.
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const ring = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        set(r, c, ring !== 2 && ring !== 4);
      }
    }
  }
  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Alignment patterns, except where they would overlap a finder.
  const pos = ALIGN[v];
  for (const r of pos) {
    for (const c of pos) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  // Format areas (filled per mask later) and the dark module.
  for (let i = 0; i < 9; i++) { fn[8][i] = true; fn[i][8] = true; }
  for (let i = 0; i < 8; i++) { fn[8][size - 1 - i] = true; fn[size - 1 - i][8] = true; }
  set(size - 8, 8, true);
  // Version information.
  if (v >= 7) {
    const bits = versionBits(v);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  return { size, m, fn };
}

function placeData(size, m, fn, codewords) {
  let bit = 0;
  const total = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (const c of [right, right - 1]) {
        if (fn[r][c]) continue;
        m[r][c] = bit < total ? ((codewords[bit >>> 3] >>> (7 - (bit & 7))) & 1) === 1 : false;
        bit++;
      }
    }
    upward = !upward;
  }
}

function drawFormat(size, m, mask) {
  const bits = formatBits(mask);
  const bitAt = (i) => ((bits >>> i) & 1) === 1;
  // Around the top-left finder: bits 0-7 down column 8 (skipping the timing row), 8-14 along row 8.
  for (let i = 0; i <= 5; i++) m[i][8] = bitAt(i);
  m[7][8] = bitAt(6);
  m[8][8] = bitAt(7);
  m[8][7] = bitAt(8);
  for (let i = 9; i < 15; i++) m[8][14 - i] = bitAt(i);
  // The copy: bits 0-7 along row 8 from the right edge, 8-14 up column 8 from the bottom.
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bitAt(i);
  for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bitAt(i);
  m[size - 8][8] = true;
}

/** Penalty score (ISO 18004 section 7.8.3) used to pick the mask. */
export function penalty(m) {
  const size = m.length;
  let score = 0;
  const lines = [];
  for (let i = 0; i < size; i++) {
    lines.push(m[i]);
    lines.push(m.map((row) => row[i]));
  }
  for (const line of lines) {
    // N1: runs of five or more of one colour.
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    // N3: 1:1:3:1:1 finder-like pattern with four light modules on either side (outside counts as light).
    const at = (i) => (i < 0 || i >= size ? false : line[i]);
    for (let i = -4; i < size; i++) {
      const core = at(i) && !at(i + 1) && at(i + 2) && at(i + 3) && at(i + 4) && !at(i + 5) && at(i + 6);
      if (!core) continue;
      const before = !at(i - 1) && !at(i - 2) && !at(i - 3) && !at(i - 4);
      const after = !at(i + 7) && !at(i + 8) && !at(i + 9) && !at(i + 10);
      if (before || after) score += 40;
    }
  }
  // N2: 2x2 blocks of one colour.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  // N4: how far the dark share is from 50%, in 5% steps.
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const total = size * size;
  score += 10 * Math.floor(Math.abs(dark * 100 - total * 50) / (total * 5));
  return score;
}

/**
 * Encode text (UTF-8) or bytes as a QR code at level M. Picks the smallest version that fits and the mask
 * with the lowest penalty unless one is given. Returns { version, size, mask, modules } where modules[r][c]
 * is true for a dark module. Throws when the input is longer than version 10 holds.
 */
export function encodeQr(input, { mask = null, minVersion = 1 } = {}) {
  const bytes = utf8(input);
  let version = 0;
  for (let v = Math.max(1, minVersion); v <= MAX_VERSION; v++) {
    if (bytes.length <= capacityBytes(v)) { version = v; break; }
  }
  if (!version) throw new Error(`qr_too_long: ${bytes.length} bytes; at most ${capacityBytes(MAX_VERSION)}`);
  const codewords = buildCodewords(bytes, version);
  const { size, m, fn } = baseMatrix(version);
  placeData(size, m, fn, codewords);

  const apply = (mk) => {
    const out = m.map((row) => row.slice());
    const f = MASKS[mk];
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fn[r][c] && f(r, c)) out[r][c] = !out[r][c];
    drawFormat(size, out, mk);
    return out;
  };

  let best = null;
  const candidates = mask === null ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask];
  for (const mk of candidates) {
    const modules = apply(mk);
    const score = mask === null ? penalty(modules) : 0;
    if (!best || score < best.score) best = { mask: mk, modules, score };
  }
  return { version, size, mask: best.mask, modules: best.modules };
}

/** One SVG path (unit squares, horizontal runs merged) for the dark modules, offset by the quiet zone. */
export function qrPath(qr, quiet = 4) {
  let d = "";
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (!qr.modules[r][c]) { c++; continue; }
      const start = c;
      while (c < qr.size && qr.modules[r][c]) c++;
      d += `M${start + quiet} ${r + quiet}h${c - start}v1h${start - c}z`;
    }
  }
  return d;
}
