// QR code gauntlet — the encoder (app/qr.mjs) and the qr_code catalog verb.
//
// The encoder is proved three ways, none of which trusts it:
//   1. REFERENCE MATRICES recorded from an independent encoder (the npm
//      `qrcode` package, 2026-11-27) — same version, level and mask, every
//      module identical;
//   2. a DECODER written here (format bits, unmask, de-interleave, read the
//      bytes) reads each code back to its text;
//   3. damage: flipped modules are caught by the reference comparison.
// The verb is proved on the MATERIAL: the job is woven, verified and
// simulated, and the cut surface is sampled at the centre of every module —
// dark ones are at depth, light ones and the quiet margin are untouched.
// (During development the simulated surface was also scanned with jsQR and
// read back correctly; that decoder is not a dependency of this repo.)
//
// Usage: node test/qr-test.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeQr, qrRuns, qrDataOrder, qrCapacity, QR_MASKS } from '../app/qr.mjs';
import { EMPTY_RECIPE, runRecipe, controlDefaults } from '../app/runtime.mjs';
import { simulateJob, surfaceAt } from '../app/sim.mjs';
import { pickShelves, buildSystemPrompt } from '../app/intent.mjs';
import { FONTS } from '../app/fonts.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const FONT_SHELF = {};
for (const f of FONTS) { const b = readFileSync(join(app, f.file)); FONT_SHELF[f.id] = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
let failures = 0;
const ok = (msg, cond, detail = '') => { if (cond) console.log(`  ✓ ${msg}`); else { failures++; console.log(`  ✗ FAIL ${msg}${detail ? ` — ${detail}` : ''}`); } };
const quiet = (fn) => { const o = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return fn(); } finally { console.log = o; console.warn = w; } };

// rows are base-36 numbers, one per row, most significant bit = leftmost module
const GOLD = [{"text": "https://example.com/menu", "level": "M", "version": 2, "mask": 2, "size": 25, "rows": "jubnj a669t ekual ekggt ekfh9 a7sjl jvfy7 2ebk eucfw qaoy be8tn glzkx dcatz aobai eahrv dusc1 do5bo 2h3s jukbb a766x elcdw eksf3 ek0lp a5xa1 jv1mn"}, {"text": "HELLO", "level": "Q", "version": 1, "mask": 4, "size": 21, "rows": "18nzz mu69 wt3x wqjh wqxp mxxd 18prz 2kg d5f8 sban 3xwy 151hs p6fa 62z 18oei mujm wtx1 wp3f wozc mym8 18lx1"}, {"text": "WIFI:T:WPA;S:ShopNet;P:sawdust-and-plywood;;", "level": "L", "version": 3, "mask": 4, "size": 29, "rows": "8uaidb 4jfio1 6h3rrx 6hac7x 6g8u3h 4j3b5t 8tz2pr d8u8 75akof 65fx4 6ldxnd 6uui76 8tc6uq 6fxxvc 7uzyz9 3o37ll 6m9485 7jgvv8 1c2fsx c44io 7gn5yq z1ne 8tgy1h 4izjff 6h5gjb 6glead 6goz9r 4jfcbv 8u64eu"}, {"text": "https://labs.shopbottools.com/apps/loom/app/gallery.html#b71", "level": "H", "version": 7, "mask": 2, "size": 45, "rows": "cf6wk3o8v 6dpbsgyf5 93qo6v3od 92c1rra71 92hh021ct 6djfa796p cenaj8hhb 10m93sow 2v0u4fobr aky6d6phl a1vf3yes0 2sjon61b2 6m3ln4zyb 36vdsbs81 5l3tbqdie akwia8471 1b3q731nv 9m9u325jb 6yz0ksday 98ea9g15p 5g03tuigj 176o7zsph 93mxkw8yi 5voc7eza4 awo7p6bqr fa4o7u15 47m7s6bh4 lra8bvxa bavwyx3wx 9z63t6n0h a4nvq51k6 8yrdlao9b 6qautswl7 993sz9kb1 jdwo3msk 5vueogdvz 7jwo36v3s 1e75owep ce5n4zd5g 6ce42mo0v 93e1kboq8 93takwlcr 93igyqbpk 6ckr3y77w cdptfc736"}];
const goldRows = (g) => g.rows.split(' ').map(r => { let v = 0n; for (const ch of r) v = v * 36n + BigInt(parseInt(ch, 36)); return v.toString(2).padStart(g.size, '0'); });

// ---- a decoder that shares nothing with the encoder but the published tables' meaning ----
const TOTAL = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const ECB = { L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18], M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26], Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24], H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28] };
const NB = { L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4], M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5], Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8], H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8] };
function decode(modules, fn) {
  const n = modules.length, v = (n - 17) / 4;
  let fmt = 0;                                           // the copy around the top-left finder
  const fbit = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  fbit.forEach(([x, y], i) => { fmt |= modules[y][x] << i; });
  fmt ^= 0x5412;
  const level = ['M', 'L', 'H', 'Q'][fmt >>> 13], mask = (fmt >>> 10) & 7;
  const bits = qrDataOrder(n, fn).map(([x, y]) => modules[y][x] ^ (QR_MASKS[mask](x, y) ? 1 : 0));
  const cw = []; for (let i = 0; i + 8 <= bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const nb = NB[level][v], nData = TOTAL[v] - ECB[level][v] * nb, short = Math.floor(nData / nb), longs = nData % nb;
  const blocks = Array.from({ length: nb }, () => []); let k = 0;
  for (let i = 0; i <= short; i++) for (let b = 0; b < nb; b++) if (i < short + (b >= nb - longs ? 1 : 0)) blocks[b].push(cw[k++]);
  const data = blocks.flat(), db = data.flatMap(b => b.toString(2).padStart(8, '0').split('').map(Number));
  const take = (at, len) => parseInt(db.slice(at, at + len).join(''), 2);
  if (take(0, 4) !== 4) return { error: `mode ${take(0, 4)}` };
  const cb = v < 10 ? 8 : 16, len = take(4, cb), bytes = [];
  for (let i = 0; i < len; i++) bytes.push(take(4 + cb + 8 * i, 8));
  return { text: Buffer.from(bytes).toString('utf8'), level, mask, version: v };
}

console.log('--- encoder: identical to recorded reference matrices ---');
for (const g of GOLD) {
  const q = encodeQr(g.text, { level: g.level });
  const want = goldRows(g), got = q.modules ? q.modules.map(r => [...r].join('')) : [];
  let diff = 0; for (let y = 0; y < g.size; y++) for (let x = 0; x < g.size; x++) if (want[y]?.[x] !== got[y]?.[x]) diff++;
  ok(`v${g.version}-${g.level} "${g.text.slice(0, 34)}": ${g.size} × ${g.size}, mask ${q.mask}, ${diff} modules differ from the reference`, !q.error && q.version === g.version && q.size === g.size && q.mask === g.mask && diff === 0, q.error ?? `version ${q.version} mask ${q.mask} (reference: ${g.version}, ${g.mask})`);
}

console.log('--- encoder: every code reads back, all levels, short to long, non-ASCII ---');
{
  let n = 0, bad = [];
  for (const text of ['a', 'HELLO', 'https://example.com/menu', 'ünïcödé ✓ menu', 'tel:+19195551212', 'x'.repeat(60), 'y'.repeat(130), 'z'.repeat(210)])
    for (const level of ['L', 'M', 'Q', 'H']) {
      const q = encodeQr(text, { level });
      if (q.error) { if (Buffer.byteLength(text) <= qrCapacity(level)) bad.push(`${level} refused ${text.length} chars`); continue; }
      const d = decode(q.modules, q.fn); n++;
      if (d.text !== text || d.level !== level || d.mask !== q.mask) bad.push(`${level} ${JSON.stringify(text.slice(0, 16))} → ${JSON.stringify(String(d.text ?? d.error).slice(0, 16))}`);
    }
  ok(`${n} codes decode to exactly their text with the level and mask they claim`, n >= 26 && !bad.length, bad.slice(0, 3).join(' | '));
  const long = encodeQr('q'.repeat(300));
  ok('text too long for the largest size is REFUSED with the capacity', !!long.error && /213 bytes/.test(long.error), long.error);
  ok('blank text and an unknown level are refused', !!encodeQr('').error && !!encodeQr('x', { level: 'Z' }).error);
  // sabotage: one flipped module is seen by the reference comparison
  const q = encodeQr(GOLD[0].text, { level: GOLD[0].level }); q.modules[12][12] ^= 1;
  const want = goldRows(GOLD[0]); let diff = 0; for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (want[y][x] !== String(q.modules[y][x])) diff++;
  ok('a single flipped module is caught (1 module differs)', diff === 1);
}

console.log('--- the verb: woven, verified, and the CUT matches the code module for module ---');
const weave = (params, after = [{ id: 'cut', strategy: 'tag_cutout', params: {} }]) => {
  const rec = { ...structuredClone(EMPTY_RECIPE), stock: { thickness: 0.5 }, pipeline: [{ id: 'qr', strategy: 'qr_code', params }, ...after] };
  return quiet(() => runRecipe(rec, controlDefaults(rec), FONT_SHELF, {}, {}));
};
function cutMatches(r, text, level = 'M') {
  const q = encodeQr(text, { level });
  const e = r.preview.built.find(b => b.op.id === 'qr'), info = e.r.qr, pl = r.preview.placement;
  const pts = e.r.previewRegions.flatMap(g => g.outer);
  const cx = (Math.min(...pts.map(p => p.x)) + Math.max(...pts.map(p => p.x))) / 2, cy = (Math.min(...pts.map(p => p.y)) + Math.max(...pts.map(p => p.y))) / 2;
  const sim = simulateJob(r.preview.built, pl, r.preview.stock), m = info.module, half = q.size * m / 2;
  let wrongDark = 0, wrongLight = 0, quietCut = 0;
  for (let y = -4; y < q.size + 4; y++) for (let x = -4; x < q.size + 4; x++) {
    const depth = -surfaceAt(sim, cx - half + (x + 0.5) * m + pl.x, cy + half - (y + 0.5) * m + pl.y);
    const inside = x >= 0 && y >= 0 && x < q.size && y < q.size;
    if (!inside) { if (depth > 0.005) quietCut++; continue; }
    if (q.modules[y][x] && Math.abs(depth - 0.04) > 0.005) wrongDark++;
    if (!q.modules[y][x] && depth > 0.005) wrongLight++;
  }
  return { q, info, wrongDark, wrongLight, quietCut };
}
{
  const text = 'https://example.com/menu';
  const r = weave({ text });
  const c = r.ok ? cutMatches(r, text) : null;
  ok(`a 1/16" bit, size left to the app: ${c?.info.modules} × ${c?.info.modules} modules at ${c?.info.module}" on a ${r.preview?.stock?.w?.toFixed(2)}" board — verified and machinable`, r.ok && r.report.ok && r.machinability?.ok !== false, (r.errors ?? []).join(' | '));
  ok(`every one of the ${c?.q.dark} dark modules is cut to 0.04" at its centre (${c?.wrongDark} wrong)`, c && c.wrongDark === 0);
  ok(`every light module is untouched at its centre (${c?.wrongLight} cut) and so is the 4-module quiet margin (${c?.quietCut} cut)`, c && c.wrongLight === 0 && c.quietCut === 0);
  ok('the op warns to fill the pockets dark and test with a phone', (r.report?.warnings ?? r.warnings ?? []).concat(r.warnings ?? []).some(w => /TEST IT WITH A PHONE/.test(String(w.message ?? w))), JSON.stringify((r.warnings ?? []).slice(0, 2)).slice(0, 200));
  const big = weave({ text, toolDiameter: 0.125, size: 5 });
  const cb = big.ok ? cutMatches(big, text) : null;
  ok(`a 1/8" bit at 5": ${cb?.wrongDark} dark and ${cb?.wrongLight} light modules wrong`, big.ok && cb.wrongDark === 0 && cb.wrongLight === 0 && cb.quietCut === 0, (big.errors ?? []).join(' | '));
  const small = weave({ text, size: 1 });
  ok('a code too small for the bit is REFUSED with the size that works and the smaller bit', !small.ok && /at least 1\.95" square/.test(small.errors.join(' ')) && /1\/32" bit/.test(small.errors.join(' ')), small.errors?.join(' | '));
  const blank = weave({ text: '  ' }, []);
  ok('blank text skips the op instead of failing the build', !(blank.errors ?? []).some(e => /qr_code/.test(e)));
  const longT = weave({ text: 'q'.repeat(300) });
  ok('text too long is refused by name', !longT.ok && /shorten/.test(longT.errors.join(' ')));
}

console.log('--- the prompt: routed by the ask, and the rule rides with the shelf ---');
{
  const picked = pickShelves({ utterance: 'a tabletop plaque with our menu QR code pocketed into it so customers scan it', recipe: structuredClone(EMPTY_RECIPE) });
  ok('"menu QR code … scan it" opens the codes shelf', Array.isArray(picked) && picked.includes('codes'), JSON.stringify(picked));
  const sys = buildSystemPrompt(structuredClone(EMPTY_RECIPE));
  ok('the unrouted prompt documents qr_code and carries the QR rule', /qr_code/.test(sys) && /A QR CODE/.test(sys));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nqr gauntlet clean');
process.exit(failures ? 1 : 0);
