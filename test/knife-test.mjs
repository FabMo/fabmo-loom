// Gauntlet for the tangential knife and line grooves (strategies/knife.js,
// strategies/groove.js, the 'paths' target and blade checks in ir/verify.js).
// Both directions: clean output is accepted by verifyJob AND by a brute-force
// check written here; sabotaged output is rejected with measured numbers.
import assert from 'node:assert/strict';
import { generateKnifeCuts } from '../strategies/knife.js';
import { generateGrooves } from '../strategies/groove.js';
import { composeJob, postJobToSbp, postJobToGcode } from '../ir/job.js';
import { verifyJob } from '../ir/verify.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok ${name}`); };
const T = 0.16, WIDTH = 0.1, safeZ = 0.5;
const KNIFE = { name: 'tangential knife', kind: 'knife', diameter: 0.002, bladeWidth: WIDTH, maxTurnDeg: 120 };
const VEE = { name: '90° V-bit', kind: 'vee', angleDeg: 90, diameter: 0.002 };

const outline = { points: [{ x: 1, y: 1 }, { x: 7, y: 1 }, { x: 7, y: 5 }, { x: 4, y: 6.5 }, { x: 1, y: 5 }], depth: T, closed: true };
const score = { points: [{ x: 1, y: 3 }, { x: 7, y: 3 }], depth: 0.08 };
const slot = { points: [{ x: 3, y: 4 }, { x: 3.2, y: 4 }], depth: T };
const fold = { points: [{ x: 1, y: 5 }, { x: 7, y: 5 }], depth: 0.14 };

function jobOf(knife, groove, placement) {
  return {
    units: 'in', stock: { w: 9, h: 8, thickness: T }, safeZ, spindleSpeed: 12000,
    tools: { 1: VEE, 2: KNIFE },
    operations: [
      { name: 'grooves', tool: 1, feedRate: 120, plungeRate: 60, moves: groove.moves, target: groove.target, placement },
      { name: 'knife', tool: 2, feedRate: 300, plungeRate: 180, moves: knife.moves, target: knife.target, placement },
    ],
  };
}
const run = job => verifyJob(job, composeJob(job));

// brute force, independent of the verifier: walk the op's moves
function audit(moves, paths) {
  const segs = [];
  for (const p of paths) { const pts = p.closed ? [...p.points, p.points[0]] : p.points; for (let i = 1; i < pts.length; i++) segs.push([pts[i - 1], pts[i], p.depth]); }
  const dist = (x, y, [a, b]) => { const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy, k = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / L2)); return Math.hypot(x - a.x - dx * k, y - a.y - dy * k); };
  let pos = { x: 0, y: 0, z: 0, b: undefined }, worstOff = 0, worstDeep = 0, worstHeading = 0, turnTravel = 0, cut = 0;
  for (const m of moves) {
    const nx = { x: m.x ?? pos.x, y: m.y ?? pos.y, z: m.z ?? pos.z, b: m.b ?? pos.b };
    if (m.type === 'linear' && (pos.z < 0 || nx.z < 0)) {
      const L = Math.hypot(nx.x - pos.x, nx.y - pos.y);
      for (let k = 0; k <= 20; k++) {
        const s = k / 20, x = pos.x + s * (nx.x - pos.x), y = pos.y + s * (nx.y - pos.y), z = pos.z + s * (nx.z - pos.z);
        if (z >= 0) continue;
        let d = Infinity, allow = 0;
        for (const sg of segs) { const q = dist(x, y, sg); if (q < d - 1e-9 || (Math.abs(q - d) < 1e-9 && sg[2] > allow)) { d = q; allow = sg[2]; } }
        worstOff = Math.max(worstOff, d); worstDeep = Math.max(worstDeep, -z - allow);
      }
      if (L > 1e-9 && pos.b !== undefined) {
        let h = Math.atan2(nx.y - pos.y, nx.x - pos.x) * 180 / Math.PI - pos.b; h = ((h % 360) + 540) % 360 - 180;
        worstHeading = Math.max(worstHeading, Math.abs(h));
        if (nx.b !== pos.b) turnTravel = Math.max(turnTravel, L);
        cut += L;
      }
    }
    pos = nx;
  }
  return { worstOff, worstDeep, worstHeading, turnTravel, cut };
}

const knife = generateKnifeCuts([score, slot, outline], KNIFE, { safeZ });
const groove = generateGrooves([fold], { safeZ });

t('clean: verifier and brute force agree the knife is on its lines, to depth, blade along the cut', () => {
  const job = jobOf(knife, groove);
  const rep = run(job);
  assert.deepEqual(rep.errors, []);
  const a = audit(knife.moves, [score, slot, outline]);
  console.log(`   brute force: off-line ${a.worstOff.toExponential(1)}, over-depth ${a.worstDeep.toExponential(1)}, heading error at segment start ${a.worstHeading.toFixed(3)}°, longest turning move ${a.turnTravel.toFixed(3)} (blade ${WIDTH}), cut ${a.cut.toFixed(3)}`);
  assert.ok(a.worstOff < 1e-9 && a.worstDeep < 1e-9 && a.worstHeading < 1e-6 && a.turnTravel <= WIDTH + 1e-9);
  const st = rep.stats.targets.find(s => s.name === 'knife');
  console.log(`   verifier: ${st.samples} samples, ${st.stray} stray, ${st.depthViolations} deep, ${st.uncutLength} of ${st.declaredLength} uncut`);
  assert.equal(st.type, 'paths'); assert.equal(st.uncutLength, 0);
  assert.ok(Math.abs(st.declaredLength - (6 + 0.2 + 6 + 4 + 2 * Math.hypot(3, 1.5) + 4)) < 1e-3);
  assert.equal(knife.stats.lifts, 0);
});

t('the ShopBot post: knife header, B = −heading, footer, subroutine; no G-code is written', () => {
  const job = jobOf(knife, groove), composed = composeJob(job);
  const sbp = postJobToSbp(job, composed), L = sbp.split('\n');
  const at = s => L.findIndex(l => l.startsWith(s));
  assert.ok(at('&Tool = 1') > 0 && at('C6') > at('&Tool = 1'), 'V-bit mounted and spindle started');
  const k = at("C#,92");
  assert.ok(k > at('C6') && L[k - 2] === 'C7', 'spindle stopped before the knife comes down');
  for (const w of ['VO,1,&Knife_X_offset,&Knife_Y_offset', 'SF,0', 'SO,5,1', 'SO,6,1']) assert.ok(at(w) > k, w);
  assert.ok(L.includes('JB,-0.000') || L.includes('JB,0.000'));
  // the outline's first corner: +x then +y is a 90° CCW turn → B goes to −90
  assert.ok(L.includes('M5,7.000000,1.000000,-0.160000,,-90.000'), 'corner posts as M5 with B');
  assert.ok(L.includes('M2,6.900000,1.000000'), 'straight to one blade-width short of the corner');
  assert.ok(at('VO,0') > k && at('SO,6,0') > at('VO,0') && at('SO,5,0') > at('SO,6,0'));
  assert.ok(at('EMPTY_SPINDLE:') > at('END'));
  assert.ok(!sbp.includes('&Tool = 2'), 'the knife is not a spindle tool change');
  const g = postJobToGcode(job, composed);
  assert.ok(!/G1|G0/.test(g) && /tangential knife/.test(g));
});

t('a corner sharper than the turn limit is lifted over, and still verifies', () => {
  const spike = { points: [{ x: 1, y: 1 }, { x: 5, y: 1 }, { x: 1, y: 1.6 }], depth: T };
  const k = generateKnifeCuts([spike], KNIFE, { safeZ });
  assert.equal(k.stats.lifts, 1);
  const rep = run(jobOf(k, groove));
  assert.deepEqual(rep.errors, []);
  const a = audit(k.moves, [spike]);
  assert.ok(a.worstHeading < 1e-6);
});

t('a rotated placement turns the blade with the cut', () => {
  const rep = run(jobOf(knife, groove, { x: 8, y: 0.5, rotateDeg: 90 }));
  assert.deepEqual(rep.errors, []);
});

const sabotage = (name, re, mutate, tools) => t(`sabotage — ${name}`, () => {
  const k = structuredClone(knife), g = structuredClone(groove);
  mutate(k, g);
  const job = jobOf(k, g);
  if (tools) job.tools = { ...job.tools, ...tools };
  const rep = run(job);
  const hit = rep.errors.filter(e => re.test(e));
  console.log(`   ${hit[0] ?? '(no matching error) ' + JSON.stringify(rep.errors)}`);
  assert.ok(hit.length > 0);
});
const cutsOf = k => k.moves.map((m, i) => [m, i]).filter(([m]) => m.type === 'linear' && m.x !== undefined);

sabotage('a stray cut', /cuts off its declared lines: \d+\/\d+ samples/, k => { cutsOf(k)[4][0].x += 0.06; });
sabotage('a score cut through', /deeper than the line it is on allows: \d+ samples, deepest Z=-0.160/, k => { k.moves.find(m => m.type === 'linear' && m.z === -0.08).z = -T; });
sabotage('a groove cut too deep', /"grooves" cuts deeper/, (k, g) => { g.moves.find(m => m.z < 0).z = -0.155; });
sabotage('an outline left open', /leaves [\d.]+ of its [\d.]+ declared line length uncut/, k => { k.moves.splice(k.moves.length - 3, 2); });
sabotage('a fold line never grooved', /"grooves" leaves 6.000 of its 6.000/, (k, g) => { g.moves = [{ type: 'rapid', x: 1, y: 5 }, { type: 'linear', z: -0.14 }]; });
sabotage('the blade never turned at a corner', /not pointing along 7 cutting move\(s\).*worst [\d.]+° off/, k => { for (const m of k.moves) if (m.type === 'linear') delete m.b; });
sabotage('the blade turned in place in the material', /turns in place in the material 1 time/, k => { const i = k.moves.findIndex(m => m.type === 'linear' && m.b !== undefined); k.moves.splice(i, 1, { type: 'linear', x: k.moves[i].x, y: k.moves[i].y }, { type: 'linear', b: k.moves[i].b }); });
sabotage('a turn swung over more travel than the blade is wide', /turns over more than its own width/, k => { const i = k.moves.findIndex(m => m.type === 'linear' && m.b !== undefined); k.moves.splice(i - 1, 1); });
sabotage('a turn past the limit taken in the material', /turns more than 60° in the material/, () => {}, { 2: { ...KNIFE, maxTurnDeg: 60 } });
sabotage('no heading at all', /no blade heading set/, k => { for (const m of k.moves) delete m.b; });
sabotage('a knife with no declared blade width', /declares no bladeWidth/, () => {}, { 2: { ...KNIFE, bladeWidth: undefined } });
sabotage('an arc under a knife', /arc move\(s\) in the material with a knife/, k => { const [m] = cutsOf(k)[2]; m.type = 'arc'; m.i = 0; m.j = 0; m.cw = true; });

t('a placement that turns the cut but not the blade is caught', () => {
  const job = jobOf(knife, groove, { x: 8, y: 0.5, rotateDeg: 90 });
  const composed = composeJob(job);
  // undo the heading rotation only, as a broken placement would
  job.operations[1].moves = knife.moves.map(m => (m.b !== undefined ? { ...m, b: m.b - 90 } : m));
  const rep = verifyJob(job, composed);
  assert.ok(rep.errors.some(e => /not pointing along/.test(e)), JSON.stringify(rep.errors));
});

console.log(`\n${n} knife gauntlet checks passed`);
