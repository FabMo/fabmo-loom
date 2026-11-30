// QR code generator — text in, a square grid of dark/light modules out.
//
// Pure and DOM-free (browser, Node and the guest-job worker alike), no
// dependencies. Byte mode only (UTF-8, which is what a link is), versions
// 1–10 (up to 271 bytes at level L, 213 at M — a URL, a wifi string, a
// phone number), all four error-correction levels, all eight masks scored
// by the standard's penalty rules.
//
// Why it lives in Loom: "pocket our menu QR code into a plaque" was
// declined for months (ledger class qr-codes) because the model cannot
// draw a code that scans. It still cannot — it supplies the TEXT, and this
// module, deterministically, makes the grid. test/qr-test.mjs proves the
// grids against recorded reference matrices and by reading them back with
// its own decoder.

const TOTAL = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];           // codewords per version
const EC_PER_BLOCK = {                                                        // per version, index 1..10
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};
const BLOCKS = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};
const ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const EC_FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };
export const QR_MAX_VERSION = 10;
export const QR_LEVELS = ['L', 'M', 'Q', 'H'];

const dataCodewords = (v, level) => TOTAL[v] - EC_PER_BLOCK[level][v] * BLOCKS[level][v];
const countBits = (v) => (v < 10 ? 8 : 16);
/** How many bytes of text fit at a level (the biggest version). */
export const qrCapacity = (level = 'M') => Math.floor((dataCodewords(QR_MAX_VERSION, level) * 8 - 4 - countBits(QR_MAX_VERSION)) / 8);

// ---- GF(256), Reed–Solomon ----
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
{ let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11D; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
function rsGenerator(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= mul(g[j], EXP[i]); }
    g = next;
  }
  return g;                // leading coefficient first, degree n
}
function rsRemainder(data, n) {
  const g = rsGenerator(n), rem = new Array(n).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift(); rem.push(0);
    for (let i = 0; i < n; i++) rem[i] ^= mul(g[i + 1], f);
  }
  return rem;
}

const utf8 = (s) => (typeof TextEncoder !== 'undefined' ? [...new TextEncoder().encode(s)] : [...Buffer.from(s, 'utf8')]);

// ---- the function patterns: what is NOT data, for a version ----
function skeleton(v) {
  const n = 17 + 4 * v;
  const dark = Array.from({ length: n }, () => new Uint8Array(n));
  const fn = Array.from({ length: n }, () => new Uint8Array(n));
  const set = (x, y, d) => { if (x >= 0 && y >= 0 && x < n && y < n) { dark[y][x] = d ? 1 : 0; fn[y][x] = 1; } };
  for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]])
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, d !== 2 && d !== 4); }
  const al = ALIGN[v];
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  // reserve the format (and version) areas; real bits are written per mask
  for (let i = 0; i < 9; i++) { if (!fn[8][i]) set(i, 8, 0); if (!fn[i][8]) set(8, i, 0); }
  for (let i = 0; i < 8; i++) { set(n - 1 - i, 8, 0); set(8, n - 1 - i, 0); }
  set(8, n - 8, 1);                                  // the always-dark module
  if (v >= 7) {
    let rem = v; for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const bits = (v << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = n - 11 + (i % 3), b = Math.floor(i / 3), d = (bits >>> i) & 1; set(a, b, d); set(b, a, d); }
  }
  return { n, dark, fn, set };
}
function writeFormat(sk, level, mask) {
  const { n, set } = sk;
  const data = (EC_FORMAT_BITS[level] << 3) | mask;
  let rem = data; for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => (bits >>> i) & 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i));
  set(8, n - 8, 1);
}
export const QR_MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
];
/** The data-module walk for an n×n code: [x, y] in bit order (shared with the test's decoder). */
export function qrDataOrder(n, fn) {
  const out = [];
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, up = ((right + 1) & 2) === 0, y = up ? n - 1 - vert : vert;
      if (!fn[y][x]) out.push([x, y]);
    }
  }
  return out;
}
function penalty(m, n) {
  let p = 0;
  const line = (get) => {
    for (let a = 0; a < n; a++) {
      let run = 1;
      for (let b = 1; b <= n; b++) {
        if (b < n && get(a, b) === get(a, b - 1)) run++;
        else { if (run >= 5) p += run - 2; run = 1; }
      }
      // finder-like 1:1:3:1:1 with four light on one side
      for (let b = 0; b + 11 <= n; b++) {
        let s = 0; for (let k = 0; k < 11; k++) s = (s << 1) | get(a, b + k);
        if (s === 0b10111010000 || s === 0b00001011101) p += 40;
      }
    }
  };
  line((y, x) => m[y][x]); line((x, y) => m[y][x]);
  for (let y = 0; y + 1 < n; y++) for (let x = 0; x + 1 < n; x++) { const c = m[y][x]; if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3; }
  let darkN = 0; for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) darkN += m[y][x];
  p += (Math.ceil(Math.abs(darkN * 20 - n * n * 10) / (n * n)) - 1) * 10;
  return p;
}

/**
 * Encode text as a QR code.
 * @param {string} text
 * @param {{level?: 'L'|'M'|'Q'|'H', minVersion?: number, mask?: number}} opts
 * @returns {{size, version, level, mask, modules: Uint8Array[], dark, bytes} | {error}}
 *   modules[y][x] = 1 for a DARK module; row 0 is the TOP of the code.
 */
export function encodeQr(text, { level = 'M', minVersion = 1, mask = -1 } = {}) {
  level = String(level || 'M').toUpperCase();
  if (!QR_LEVELS.includes(level)) return { error: `QR error-correction level "${level}" is not one of L, M, Q, H` };
  const bytes = utf8(String(text ?? ''));
  if (!bytes.length) return { error: 'a QR code needs some text to encode' };
  let v = Math.max(1, Math.min(QR_MAX_VERSION, Math.round(minVersion) || 1));
  while (v <= QR_MAX_VERSION && 4 + countBits(v) + 8 * bytes.length > dataCodewords(v, level) * 8) v++;
  if (v > QR_MAX_VERSION) return { error: `${bytes.length} bytes is more than a QR code this size holds at level ${level} (${qrCapacity(level)} bytes) — shorten the link or lower the error correction` };

  // the bit stream: mode, count, bytes, terminator, pad
  const cap = dataCodewords(v, level) * 8, bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4); push(bytes.length, countBits(v)); for (const b of bytes) push(b, 8);
  push(0, Math.min(4, cap - bits.length));
  push(0, (8 - bits.length % 8) % 8);
  for (let pad = 0xEC; bits.length < cap; pad ^= 0xEC ^ 0x11) push(pad, 8);
  const data = []; for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k]; data.push(b); }

  // blocks, error correction, interleave
  const nb = BLOCKS[level][v], ec = EC_PER_BLOCK[level][v], short = Math.floor(data.length / nb), longs = data.length % nb;
  const blocks = []; let at = 0;
  for (let b = 0; b < nb; b++) { const len = short + (b >= nb - longs ? 1 : 0); const d = data.slice(at, at + len); at += len; blocks.push({ d, e: rsRemainder(d, ec) }); }
  const out = [];
  for (let i = 0; i <= short; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ec; i++) for (const b of blocks) out.push(b.e[i]);

  const build = (mk) => {
    const sk = skeleton(v), order = qrDataOrder(sk.n, sk.fn);
    order.forEach(([x, y], i) => {
      const bit = i < out.length * 8 ? (out[i >>> 3] >>> (7 - (i & 7))) & 1 : 0;
      sk.dark[y][x] = bit ^ (QR_MASKS[mk](x, y) ? 1 : 0);
    });
    writeFormat(sk, level, mk);
    return sk;
  };
  let best = null, bestMask = mask, bestP = Infinity;
  if (mask >= 0 && mask < 8) best = build(mask);
  else for (let mk = 0; mk < 8; mk++) { const sk = build(mk), p = penalty(sk.dark, sk.n); if (p < bestP) { bestP = p; best = sk; bestMask = mk; } }
  let dark = 0; for (const row of best.dark) for (const c of row) dark += c;
  return { size: best.n, version: v, level, mask: bestMask, modules: best.dark, fn: best.fn, dark, bytes: bytes.length };
}

/**
 * The dark modules as rectangles, one per horizontal run, in a frame
 * centred on the origin with y UP (row 0 of the code is the top).
 * @returns {{x0, y0, x1, y1}[]}
 */
export function qrRuns(qr, module) {
  const n = qr.size, half = (n * module) / 2, runs = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!qr.modules[y][x]) continue;
      let e = x; while (e + 1 < n && qr.modules[y][e + 1]) e++;
      runs.push({ x0: x * module - half, x1: (e + 1) * module - half, y1: half - y * module, y0: half - (y + 1) * module });
      x = e;
    }
  }
  return runs;
}
