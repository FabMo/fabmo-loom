// Bought-parts gauntlet (app/hardware.mjs): holes sized by the hardware
// library, the rolling assembly (a pull toy on dowel axles), the axle cut
// list in the ingredients, the fit coupon and the shop's fit correction.
// Every job goes through the real action path, the verifier and the
// machinability gate; hole sizes are then MEASURED on the simulated cut.
//
// Usage: node test/hardware-test.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMPTY_RECIPE, runRecipe, controlDefaults, ingredientLines, AXLE_GAP } from '../app/runtime.mjs';
import { applyActions, buildObservation, observationText, buildSystemPrompt } from '../app/intent.mjs';
import { holeFor, shopLength, HARDWARE } from '../app/hardware.mjs';
import { simulateJob, surfaceAt } from '../app/sim.mjs';
import { FONTS } from '../app/fonts.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const FONT_SHELF = {};
for (const f of FONTS) { const b = readFileSync(join(app, f.file)); FONT_SHELF[f.id] = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
let failures = 0;
const ok = (msg, cond, detail = '') => { if (cond) console.log(`  ✓ ${msg}`); else { failures++; console.log(`  ✗ FAIL ${msg}${detail ? ` — ${detail}` : ''}`); } };
const quiet = (fn) => { const o = console.log; console.log = () => {}; try { return fn(); } finally { console.log = o; } };
const weave = (rec, shop = {}) => quiet(() => runRecipe(rec, controlDefaults(rec), FONT_SHELF, {}, shop));
const build = (actions, base = structuredClone(EMPTY_RECIPE)) => {
  const out = applyActions(base, { actions, summary: '' });
  return { rec: out.recipe, out, r: weave(out.recipe) };
};
const brief = (r) => JSON.stringify({ ok: r.ok, errors: r.errors?.slice(0, 3), warnings: r.warnings?.slice(0, 4) }).slice(0, 900);
// measured diameter of a through hole on the simulated cut, along +x and +y from its centre
function measureHole(r, c) {
  const sim = simulateJob(r.preview.built, r.preview.placement, r.preview.stock);
  const T = r.preview.stock.thickness;
  const span = (dx, dy) => {
    let lo = 0, hi = 0;
    for (let s = 0; s < 1; s += 0.001) { if (-surfaceAt(sim, c.x + r.preview.placement.x + dx * s, c.y + r.preview.placement.y + dy * s) >= T - 0.01) hi = s; else break; }
    for (let s = 0; s < 1; s += 0.001) { if (-surfaceAt(sim, c.x + r.preview.placement.x - dx * s, c.y + r.preview.placement.y - dy * s) >= T - 0.01) lo = s; else break; }
    return lo + hi;
  };
  return (span(1, 0) + span(0, 1)) / 2;
}
// the same hole measured off the MOTION: the farthest the bit's centre gets from the hole centre while below the surface, plus its radius
function motionHole(r, c) {
  let best = 0;
  for (const e of r.preview.built) {
    const tr = (e.r.tool?.diameter ?? 0) / 2;
    let x = null, y = null, z = 1;
    for (const m of e.r.moves ?? []) {
      if (m.x != null) x = m.x; if (m.y != null) y = m.y; if (m.z != null) z = m.z;
      if (x == null || y == null || z >= 0 || m.type === 'rapid') continue;
      const d = Math.hypot(x - c.x, y - c.y);
      if (d < 0.3) best = Math.max(best, 2 * (d + tr));
    }
  }
  return best;
}
const hwHoles = (r) => r.preview.built.flatMap(e => e.r.hardwareHoles ?? []);

const wheel = (id, x = 0) => ({ kind: 'add_operation', operation: { id, strategy: 'part', params: { outline: 'circle', diameter: 2.5, features: [{ shape: 'circle', x, y: 0, fits: 'dowel-1/4', fit: 'snug', depth: 'through' }] } } });
const body = (id, extra = {}) => ({ kind: 'add_operation', operation: { id, strategy: 'part', params: { outline: 'rectangle', width: 7, height: 2.5, cornerRadius: 0.6,
  features: [{ shape: 'circle', at: '-2.25 -0.7; 2.25 -0.7', fits: 'dowel-1/4', fit: 'spin', depth: 'through' }, { shape: 'circle', x: 3.1, y: 0.4, fits: 'cord-1/8', depth: 'through' }], ...extra } } });
const TOY = [
  { kind: 'set_thickness', thickness: 0.75 },
  body('body'), wheel('w1'), wheel('w2'), wheel('w3'), wheel('w4'),
  { kind: 'set_assembly', assembly: { kind: 'rolling' } },
];

console.log('--- the library: one dowel, three holes ---');
{
  const spin = holeFor('dowel-1/4', 'spin'), slip = holeFor('dowel-1/4', 'slip'), snug = holeFor('dowel-1/4', 'snug');
  ok(`spin ${spin.diameter} > slip ${slip.diameter} > snug ${snug.diameter} = the dowel`, spin.diameter > slip.diameter && slip.diameter > snug.diameter && snug.diameter === 0.25);
  ok('spin is the toy-maker\'s 9/32" for a 1/4" axle', Math.abs(spin.diameter - 9 / 32) < 1e-4, String(spin.diameter));
  ok('an unknown part is refused by name', /no bought part "bearing-608"/.test(holeFor('bearing-608', 'snug').error ?? ''));
  ok('an unknown fit is refused', /unknown fit/.test(holeFor('dowel-1/4', 'tight').error ?? ''));
  ok('a correction is clamped to a fit correction', holeFor('dowel-1/4', 'snug', { 'dowel-1/4': 0.5 }).diameter === 0.28);
  ok('lengths round UP to a sixteenth', shopLength(2.376) === '2 7/16"' && shopLength(3) === '3"' && shopLength(2.5) === '2 1/2"', `${shopLength(2.376)} ${shopLength(3)} ${shopLength(2.5)}`);
}

console.log('--- a pull toy: body + four wheels on two bought axles ---');
{
  const { rec, out, r } = build(TOY);
  ok('every action applied', out.skipped.length === 0, JSON.stringify(out.skipped));
  ok('weaves, verifies and passes machinability', r.ok, brief(r));
  ok('five separate pieces', r.pieces === 5, String(r.pieces));
  const a = r.preview.assemblies.find(x => x.kind === 'rolling');
  ok('a rolling assembly is published', !!a);
  if (a) {
    ok('2 axles, 4 wheels, 1 body layer', a.axles.length === 2 && a.wheels === 4 && a.bodyLayers === 1, JSON.stringify([a.axles.length, a.wheels, a.bodyLayers]));
    const want = 0.75 * 3 + 2 * AXLE_GAP;
    ok(`axle cut length covers wheel + gap + body + gap + wheel (${want}" → ${a.axleLength}")`, a.axleLength >= want && a.axleLength - want < 1 / 16 + 1e-9);
    ok('the body spins on the axle, the wheels hold it', a.axles.every(x => x.bodyFit === 'spin' && x.wheelFits.every(f => f === 'snug')));
    // body bottom is 1.25 below centre, axle 0.7 below centre → body hangs 0.55 below the axle; wheel radius 1.25
    ok(`floor clearance measured: ${a.axles[0].clearance}" (1.25 wheel − 0.55 hang)`, Math.abs(a.axles[0].clearance - 0.70) < 0.01);
    ok('no rolling: warnings on a sound toy', !r.warnings.some(w => /^rolling:/.test(w)), r.warnings.filter(w => /^rolling:/.test(w)).join(' | '));
    // poses: the toy stands on y = 0, wheels outside the body, dowels are ghosts
    const cut = a.panels.filter(p => p.active), bought = a.panels.filter(p => !p.active);
    ok('5 cut panels + 2 bought axles (ghosted, not in the board)', cut.length === 5 && bought.length === 2 && bought.every(p => p.bought));
    const lowest = Math.min(...cut.flatMap(p => p.rings[0].map(q => p.world.origin[1] + q.y)));
    ok(`the wheels stand on the floor (lowest point y = ${lowest.toFixed(4)})`, Math.abs(lowest) < 1e-6);
    const zs = cut.map(p => p.world.origin[2]).sort((x, y) => x - y);
    const bodyZ = cut.find(p => p.id === 'body').world.origin[2];
    ok('wheels sit a gap outside the body on both sides', Math.abs(bodyZ - zs[0] - (0.75 + AXLE_GAP)) < 1e-6 && Math.abs(zs[4] - bodyZ - (0.75 + AXLE_GAP)) < 1e-6, JSON.stringify(zs));
    // each wheel's hole centre lands on an axle
    const axleXY = bought.map(p => [p.world.origin[0], p.world.origin[1]]);
    const wheelsOn = cut.filter(p => p.id !== 'body').every(p => { const h = p.rings[1]; const cx = h.reduce((s, q) => s + q.x, 0) / h.length + p.world.origin[0], cy = h.reduce((s, q) => s + q.y, 0) / h.length + p.world.origin[1]; return axleXY.some(([x, y]) => Math.hypot(x - cx, y - cy) < 1e-3); });
    ok('every wheel\'s hole is on an axle', wheelsOn);
  }
  const lines = ingredientLines(r.ingredients);
  ok('ingredients: one dowel stick with the axle cut list', lines.some(l => /^1 × 1\/4" hardwood dowel, 36" stick \(cut 2 axles 2 3\/8" long/.test(l)), lines.join(' | '));
  ok('ingredients: the choking-hazard line travels with the axles', lines.some(l => /choking hazard/.test(l)));
  ok('ingredients: the pull string', lines.some(l => /1\/8" cotton cord/.test(l)), lines.join(' | '));
  // the holes, measured on the simulated cut
  const hs = hwHoles(r);
  const spinH = hs.find(h => h.fit === 'spin' && h.part === 'dowel-1/4'), snugH = hs.find(h => h.fit === 'snug');
  const mSpin = measureHole(r, spinH), mSnug = measureHole(r, snugH);
  ok(`SIMULATED body hole measures ${mSpin.toFixed(3)}" (spin 0.281")`, Math.abs(mSpin - 0.2813) < 0.012);
  ok(`SIMULATED wheel hole measures ${mSnug.toFixed(3)}" (snug 0.250")`, Math.abs(mSnug - 0.25) < 0.012);
  ok('the dowel itself (0.250") passes the body hole and not a smaller one', mSpin > 0.25 + 0.015);
  const obs = observationText(buildObservation(out, r, rec));
  ok('the model reads the rolling line with the app\'s cut length', /a rolling toy .* on 4 wheels and 2 bought axles/.test(obs) && obs.includes(`cuts each axle ${a?.axleLength}" long`), obs.slice(0, 600));
  ok('…and the hardware under INGREDIENTS', /INGREDIENTS[\s\S]*hardwood dowel/.test(obs));
}

console.log('--- what the app refuses to call a rolling toy ---');
{
  // wheels too small: 1" wheels, the body hangs 0.55 below the axle
  const small = (id) => ({ kind: 'add_operation', operation: { id, strategy: 'part', params: { outline: 'circle', diameter: 1, features: [{ shape: 'circle', x: 0, y: 0, fits: 'dowel-1/4', fit: 'snug', depth: 'through' }] } } });
  let { r } = build([TOY[0], body('body'), small('w1'), small('w2'), small('w3'), small('w4'), TOY[6]]);
  ok('1" wheels under this body: "the body drags", with the numbers', r.warnings.some(w => /rolling: the body drags .* reach 0\.50" below the axle but the body hangs 0\.55"/.test(w)), r.warnings.filter(w => /rolling/.test(w)).join(' | ') || brief(r));
  // everything snug: nothing turns
  const stuck = structuredClone(TOY); stuck[1].operation.params.features[0].fit = 'snug';
  ({ r } = build(stuck));
  ok('body holes snug too: "nothing can turn"', r.warnings.some(w => /rolling: on axle 1 nothing can turn/.test(w)), r.warnings.filter(w => /rolling/.test(w)).join(' | '));
  // loose wheels
  const loose = structuredClone(TOY); for (const i of [2, 3, 4, 5]) loose[i].operation.params.features[0].fit = 'spin';
  ({ r } = build(loose));
  ok('wheels spin too: "sliding off the end"', r.warnings.some(w => /rolling: on axle 1 the wheel holes are a spin fit/.test(w)), r.warnings.filter(w => /rolling/.test(w)).join(' | '));
  // three wheels
  ({ r } = build([...TOY.slice(0, 5), TOY[6]]));
  ok('three wheels: the short axle is named', r.warnings.some(w => /rolling: axle 2 has 1 wheel/.test(w)), r.warnings.filter(w => /rolling/.test(w)).join(' | '));
  // no dowel holes at all
  ({ r } = build([TOY[0], { kind: 'add_operation', operation: { id: 'd', strategy: 'disc_cutout', params: { diameter: 3 } } }, TOY[6]]));
  ok('nothing bored for a dowel: no assembly, and the reason', !r.preview.assemblies.some(a => a.kind === 'rolling') && r.warnings.some(w => /rolling: a rolling toy needs a body piece and wheel pieces/.test(w)));
  // the body is still to be drawn: four wheels alone are not paired onto each other
  ({ r } = build([TOY[0], wheel('w1'), wheel('w2'), wheel('w3'), wheel('w4'), TOY[6]]));
  ok('wheels with no body yet: one plain reason, no assembly', !r.preview.assemblies.some(a => a.kind === 'rolling') && r.warnings.filter(w => /^rolling:/.test(w)).length === 1 && r.warnings.some(w => /rolling: there is no body yet/.test(w)), r.warnings.filter(w => /rolling/.test(w)).join(' | '));
  // a one-axle cart: the body has a single spin hole
  ({ r } = build([TOY[0], { kind: 'add_operation', operation: { id: 'cart', strategy: 'part', params: { outline: 'rectangle', width: 5, height: 2, features: [{ shape: 'circle', x: 0, y: -0.5, fits: 'dowel-1/4', fit: 'spin', depth: 'through' }] } } }, wheel('w1'), wheel('w2'), TOY[6]]));
  ok('a one-axle cart: the spin piece is the body', r.preview.assemblies.find(a => a.kind === 'rolling')?.axles.length === 1 && !r.warnings.some(w => /^rolling:/.test(w)), r.warnings.filter(w => /rolling/.test(w)).join(' | '));
  ok('a set_assembly kind the app does not know is skipped', build([{ kind: 'set_assembly', assembly: { kind: 'flying' } }]).out.skipped.length === 1);
}

console.log('--- a waddle: off-centre wheel holes ---');
{
  const { r } = build([TOY[0], body('body'), wheel('w1', 0.2), wheel('w2', 0.2), wheel('w3', 0.2), wheel('w4', 0.2), TOY[6]]);
  const a = r.preview.assemblies.find(x => x.kind === 'rolling');
  ok('verifies', r.ok, brief(r));
  ok(`the app measures the waddle (${a?.axles[0].waddle}" for a 0.2" offset)`, a && Math.abs(a.axles[0].waddle - 0.4) < 0.01);
  ok('clearance is judged at the SHORT side of the wheel', a && Math.abs(a.axles[0].clearance - 0.5) < 0.01, String(a?.axles[0].clearance));
}

console.log('--- a laminated body: two layers glue up on the axles ---');
{
  const { r } = build([{ kind: 'set_thickness', thickness: 0.5 }, body('b1'), body('b2'), wheel('w1'), wheel('w2'), wheel('w3'), wheel('w4'), TOY[6]]);
  const a = r.preview.assemblies.find(x => x.kind === 'rolling');
  ok('verifies', r.ok, brief(r));
  ok('2 body layers, and the axle grows with them', a?.bodyLayers === 2 && a.axleLength >= 4 * 0.5 + 2 * AXLE_GAP, JSON.stringify([a?.bodyLayers, a?.axleLength]));
}

console.log('--- bore_hole fits: rings on a peg (the stack) ---');
{
  const ring = (i, d) => [
    { kind: 'add_operation', operation: { id: `h${i}`, strategy: 'bore_hole', params: { position: 'center', fits: 'dowel-1/2', fit: 'slip', diameter: 3 } } },
    { kind: 'add_operation', operation: { id: `r${i}`, strategy: 'disc_cutout', params: { diameter: d } } },
  ];
  const { r } = build([{ kind: 'set_thickness', thickness: 0.5 }, ...ring(1, 4), ...ring(2, 3.2), ...ring(3, 2.4), { kind: 'set_assembly', assembly: { kind: 'stack' } }]);
  ok('verifies', r.ok, brief(r));
  const h = hwHoles(r)[0];
  ok(`the hole is the library's slip size (${(h.r * 2).toFixed(3)}"), whatever diameter the author typed`, Math.abs(h.r * 2 - 0.51) < 1e-6);
  const m = measureHole(r, h);
  ok(`SIMULATED: ${m.toFixed(3)}"`, Math.abs(m - 0.51) < 0.012);
  const lines = ingredientLines(r.ingredients);
  ok('ingredients: the peg, as long as the stack is tall', lines.some(l => /1\/2" hardwood dowel.*peg through the whole stack is 1 1\/2" long/.test(l)), lines.join(' | '));
  const bad = build([{ kind: 'add_operation', operation: { id: 'h', strategy: 'bore_hole', params: { position: 'center', fits: 'dowel-1/4', fit: 'snug', toolDiameter: 0.375 } } }]).r;
  ok('a bit bigger than the hole is refused with the size', !bad.ok && bad.errors.some(e => /smaller than the 3\/8" bit/.test(e)), brief(bad));
}

console.log('--- the fit coupon, and the correction it finds ---');
{
  const { rec, out, r } = build([{ kind: 'set_thickness', thickness: 0.5 }, { kind: 'add_operation', operation: { id: 'strip', strategy: 'fit_coupon', params: { fits: 'dowel-1/4' } } }]);
  ok('weaves, verifies and passes machinability', r.ok, brief(r));
  const c = r.preview.coupons?.[0];
  ok('five holes, 0.005" apart, hole 3 the current snug size', c?.holes.length === 5 && c.holes[2].diameter === 0.25 && Math.abs(c.holes[4].diameter - c.holes[3].diameter - 0.005) < 1e-9, JSON.stringify(c?.holes));
  // measure each through hole on the simulated cut: strictly increasing
  const throughs = r.preview.built.filter(e => e.r.target?.depth >= 0.5 - 1e-6 && e.r.target?.type === 'region').flatMap(e => e.r.target.rings).map(ring => ({ x: ring.reduce((s, q) => s + q.x, 0) / ring.length, y: ring.reduce((s, q) => s + q.y, 0) / ring.length })).sort((a, b) => a.x - b.x);
  const sizes = throughs.map(q => measureHole(r, q));
  ok(`SIMULATED holes left to right: ${sizes.map(s => s.toFixed(3)).join(', ')} (the grid is 0.004")`, sizes.length === 5 && sizes.every((s, i) => Math.abs(s - c.holes[i].diameter) < 0.012));
  const swept = throughs.map(q => motionHole(r, q));
  ok(`MOTION sweeps exactly ${swept.map(s => s.toFixed(4)).join(', ')}`, swept.every((s, i) => Math.abs(s - c.holes[i].diameter) < 5e-4));
  const obs = observationText(buildObservation(out, r, rec));
  ok('the model is told which hole is which size', /fit coupon for the 1\/4" hardwood dowel: hole 1 = 0\.24", .*hole 5 = 0\.26"/.test(obs), obs.slice(0, 500));
  ok('a cord needs no coupon', !build([{ kind: 'add_operation', operation: { id: 's', strategy: 'fit_coupon', params: { fits: 'cord-1/8' } } }]).r.ok);

  // "hole 4 fit": every hole for that dowel grows by one step
  const fixed = build([...TOY, { kind: 'set_hardware_fit', hardware: { part: 'dowel-1/4', adjust: 0.005 } }]);
  ok('set_hardware_fit applies and is recorded in the recipe', fixed.out.skipped.length === 0 && fixed.rec.hardwareFit?.['dowel-1/4'] === 0.005, JSON.stringify(fixed.out.skipped));
  ok('still verifies', fixed.r.ok, brief(fixed.r));
  const snugH = hwHoles(fixed.r).find(h => h.fit === 'snug'), spinH = hwHoles(fixed.r).find(h => h.fit === 'spin' && h.part === 'dowel-1/4');
  ok(`snug is now ${(snugH.r * 2).toFixed(4)}", spin ${(spinH.r * 2).toFixed(4)}"`, Math.abs(snugH.r * 2 - 0.255) < 1e-6 && Math.abs(spinH.r * 2 - 0.2863) < 1e-3);
  ok(`SIMULATED wheel hole: ${measureHole(fixed.r, snugH).toFixed(3)}"`, Math.abs(measureHole(fixed.r, snugH) - 0.255) < 0.012);
  ok('the cord hole is untouched', Math.abs(hwHoles(fixed.r).find(h => h.part === 'cord-1/8').r * 2 - 0.1875) < 1e-6);
  ok('a "correction" of 1/8" is refused as the wrong part', build([{ kind: 'set_hardware_fit', hardware: { part: 'dowel-1/4', adjust: 0.125 } }]).out.skipped.some(s => /different size of part/.test(s)));
  ok('adjust 0 clears it', !('hardwareFit' in applyActions(fixed.rec, { actions: [{ kind: 'set_hardware_fit', hardware: { part: 'dowel-1/4', adjust: 0 } }], summary: '' }).recipe));
  // the shop's own correction (settings), under the recipe's
  const shopR = weave(build(TOY).rec, { hardwareFit: { 'dowel-1/4': -0.004 } });
  ok('a shop-level correction applies when the recipe has none', Math.abs(hwHoles(shopR).find(h => h.fit === 'snug').r * 2 - 0.246) < 1e-6);
}

console.log('--- the prompt ---');
{
  const p = buildSystemPrompt(structuredClone(EMPTY_RECIPE));
  ok('every library part is in the rule', Object.keys(HARDWARE).every(id => p.includes(`"${id}"`)));
  ok('the catalog documents fits on bore_hole and the coupon', /fits:/.test(p) && p.includes('fit_coupon'));
}

console.log(failures ? `\n${failures} FAILED` : '\nall hardware checks passed');
process.exit(failures ? 1 : 0);
