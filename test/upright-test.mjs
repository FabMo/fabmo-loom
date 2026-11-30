// "Which way up" — the observation must tell the model, in measured
// numbers, when most of a piece stands ABOVE its text. A set_shape path is
// y-DOWN while text and posY are y-up; a stake authored "below" the name
// with negative y stands above it and still verifies (gallery #12,
// 2026-11-26). Both directions: the point-up marker is reported with the
// stake above, the corrected one with the stake below, a plain centred tag
// not at all.
import { loadEnv } from '../tools/synth-probe/corpus-lib.mjs';
const env = await loadEnv();
const quiet = (fn) => { const o = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return fn(); } finally { console.log = o; console.warn = w; } };
let bad = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) bad++; };

const marker = (sign) => ({
  ...structuredClone(env.EMPTY_RECIPE), name: 'stake marker', stock: { thickness: 0.5 },
  shapes: [
    { id: 'head', around: { margin: '0.25', cornerRadius: '0.3' } },
    { id: 'stake', path: `M -0.375 ${sign * 0.375} L 0.375 ${sign * 0.375} L 0.375 ${sign * 7.6} L 0 ${sign * 9.1} L -0.375 ${sign * 7.6} Z` },
    { id: 'marker', union: ['head', 'stake'] },
  ],
  pipeline: [
    { id: 'engrave', strategy: 'vcarve_text', params: { text: 'ZUCCHINI', font: 'condensed', letterHeight: 0.75, includedAngle: 60 } },
    { id: 'cutout', strategy: 'shape_cutout', params: { shape: 'marker', toolDiameter: 0.25, tabs: true } },
  ],
});
const look = async (recipe) => {
  const res = await quiet(() => env.runRecipe(recipe, env.controlDefaults(recipe), env.fonts, {}));
  const obs = env.buildObservation({ applied: [], skipped: [] }, res, recipe);
  return { res, obs, text: env.observationText(obs) };
};

const up = await look(marker(-1));       // negative y in a path = HIGHER on the piece
check(up.res.report?.ok === true, `point-up marker still verifies (the verifier cannot know) — ok=${up.res.report?.ok}`);
const u = up.obs.upright?.[0];
check(!!u && u.above > 8 && u.below < 1, `reported: ${u?.holder} reaches ${u?.above}" above / ${u?.below}" below the text`);
check(/WHICH WAY UP/.test(up.text) && /y-DOWN/.test(up.text), 'the model reads a WHICH WAY UP line naming the y-down path');

const down = await look(marker(1));
const d = down.obs.upright?.[0];
check(!!d && d.below > 8 && d.above < 1, `corrected marker measures the other way: ${d?.above}" above / ${d?.below}" below`);

const tag = structuredClone(env.EMPTY_RECIPE);
tag.pipeline = [{ id: 't', strategy: 'vcarve_text', params: { text: 'HELLO', letterHeight: 1 } }, { id: 'c', strategy: 'tag_cutout', params: {} }];
const plain = await look(tag);
check(plain.res.report?.ok === true && !(plain.obs.upright?.length) && !/WHICH WAY UP/.test(plain.text), 'a centred tag gets no line');

console.log(bad ? `\n${bad} upright check(s) FAILED` : '\nall upright checks pass');
process.exit(bad ? 1 : 0);
