// The gallery — a screenshot of what Loom built, above the prompt that
// asked for it. One card per verified nightly build, published with the
// app at app/gallery.html (data under app/gallery/, generated, gitignored).
//
// Two readers: Brian tracking what the nightly asks turn into, night over
// night, and a visitor wondering what the thing can do. So every picture
// is the REAL app: the recipe the probe ended with is loaded into the
// served page exactly as "Open recipe" would, the page weaves and verifies
// it, and the 3D preview is what gets photographed. A build the page does
// not pass is not shown — the gallery never vouches for more than the
// verifier did.
//
// Only SYNTHETIC asks go in. Funnel rows are real users' words (private,
// see .gitignore) and picture rows carry someone else's photo.
//
// Usage: node gallery.mjs [YYYY-MM-DD ...]     (default: today, UTC)
//        node gallery.mjs 2026-11-27-furniture a labelled extra run (runs/<that>-results.jsonl)
//        node gallery.mjs --days 14            the last 14 nights
//        node gallery.mjs --redo               re-shoot cards that exist (ONLY=<regex> limits it to matching ids)
//        node gallery.mjs --number             only number the cards and rewrite the index
//        GALLERY_URL=http://127.0.0.1:4000/c/brian.o/fabmo-loom/app/
//
// Needs the production server up (it serves the page) and puppeteer.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { loadEnv, syntheticGrids } from './corpus-lib.mjs';
import { isInfraRow } from './model-call.mjs';

const HERE = new URL('./', import.meta.url).pathname;
const RUNS = `${HERE}runs/`;
const APP = new URL('../../app/', import.meta.url).pathname;
const OUT = `${APP}gallery/`;
const URL_APP = process.env.GALLERY_URL || 'http://127.0.0.1:4000/c/brian.o/fabmo-loom/app/';
const KEEP = 400;                         // newest cards kept on the page

const args = process.argv.slice(2);
const redo = args.includes('--redo');
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;   // with --redo: re-shoot only the ids matching this
const daysAt = args.indexOf('--days');
const today = new Date().toISOString().slice(0, 10);
// a day, or a LABELLED extra run of that day: 2026-11-27-furniture reads runs/2026-11-27-furniture-results.jsonl
let days = args.filter(a => /^\d{4}-\d\d-\d\d(-[a-z0-9]+)?$/.test(a));
if (daysAt >= 0) {
  const n = Number(args[daysAt + 1]) || 7;
  days = Array.from({ length: n }, (_, i) => new Date(Date.now() - i * 86400e3).toISOString().slice(0, 10)).reverse();
}
if (!days.length) days = args.includes('--number') ? [] : [today];

for (const d of ['', 'img/', 'recipes/']) mkdirSync(OUT + d, { recursive: true });
const indexFile = `${OUT}index.json`;
const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : { cards: [], nights: {} };
const have = new Set(index.cards.map(c => c.key));
const version = readFileSync(`${APP}index.html`, 'utf8').match(/id="app-version">([^<]+)</)?.[1] ?? '';

const env = await loadEnv();
const quiet = (fn) => { const o = console.log, w = console.warn; console.log = () => {}; console.warn = () => {}; try { return fn(); } finally { console.log = o; console.warn = w; } };

// The recipe the probe ended with. New nights have it on disk (probe.mjs
// writes runs/<day>-recipes/<id>.json); older nights are rebuilt from the
// recorded actions — first look, then the second look's corrections unless
// the loop rolled them back.
function finalRecipe(day, row) {
  const saved = `${RUNS}${day}-recipes/${row.id}.json`;
  if (existsSync(saved)) return JSON.parse(readFileSync(saved, 'utf8'));
  let recipe = row.context ? structuredClone(row.context) : structuredClone(env.EMPTY_RECIPE);
  recipe = env.applyActions(recipe, { summary: '', actions: row.rawActions ?? [], declined: [] }).recipe;
  if ((row.revisedActions ?? []).length && !row.loop?.rolledBack)
    recipe = env.applyActions(recipe, { summary: '', actions: row.revisedActions, declined: [] }).recipe;
  return recipe;
}

// newest first; keep the page bounded and drop the files of what falls off
function saveIndex() {
  // every card has a NUMBER for life: short enough to say ("gallery 14"),
  // never reused, never renumbered. New cards take the next one, oldest first.
  index.nextNo ??= 1;
  for (const c of index.cards.filter(c => !c.no).sort((a, b) => (a.day + a.id).localeCompare(b.day + b.id))) c.no = index.nextNo++;
  index.cards.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.id.localeCompare(b.id)));
  index.updated = new Date().toISOString();
  writeFileSync(indexFile, JSON.stringify(index, (k, v) => (k === '_t' ? undefined : v)));
}

const slug = (s) => String(s).replace(/[^\w.-]+/g, '-').slice(0, 80);
const todo = [];
for (const day of days) {
  const f = `${RUNS}${day}-results.jsonl`;
  if (!existsSync(f)) { console.log(`[gallery] ${day}: no results file`); continue; }
  const rows = readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => !isInfraRow(r));
  const tally = { asked: rows.length, full: 0, part: 0, shown: 0 };
  for (const row of rows) {
    if (row.outcome === 'FULFILLED' && row.verified) tally.full++;
    else if (row.outcome === 'PARTIAL' && row.verified) tally.part++;
    else continue;
    if (row.photo || /^q_/.test(row.id) || row.awaitingDraw || !row.hasSbp || !row.prompt) continue;
    const key = `${day}-${slug(row.id)}`;
    if (have.has(key) && !(redo && (!ONLY || ONLY.test(row.id)))) { tally.shown++; continue; }
    if (ONLY && !ONLY.test(row.id)) continue;   // a targeted re-shoot does not retry everything else that never made the shelf
    let recipe;
    try { recipe = finalRecipe(day, row); } catch { continue; }
    if (!recipe.pipeline?.length) continue;      // the page's own verifier decides the rest
    todo.push({ key, day, row, recipe, tally });
  }
  index.nights[day] = { ...(index.nights[day] ?? {}), asked: tally.asked, full: tally.full, part: tally.part, version: index.nights[day]?.version ?? (day.startsWith(today) ? version : undefined), _t: tally };   // a backfilled night was built by an earlier version nobody recorded
}

if (todo.length) {
  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'] });
  try {
    for (const t of todo) {
      const page = await browser.newPage();
      try {
        await page.setViewport({ width: 1500, height: 1000 });
        await page.evaluateOnNewDocument((recipe) => {
          localStorage.clear();
          localStorage.setItem('loom:introSeen', '1');
          localStorage.setItem('loom:view', '3d');
          localStorage.setItem('loom:recipe', recipe);
        }, JSON.stringify(t.recipe));
        await page.goto(URL_APP, { waitUntil: 'networkidle2', timeout: 60000 });
        // the page's own verdict: wait for the weave, then for any assembly intro to settle
        await page.waitForFunction(() => {
          const b = document.getElementById('badge');
          return b && !b.classList.contains('wait') && !(window.loomWeave?.pending?.() > 0);
        }, { timeout: 180000 });
        await page.waitForFunction(() => !window.loomAssembly?.introPlaying?.(), { timeout: 30000 }).catch(() => {});
        await new Promise(r => setTimeout(r, 1200));
        const verdict = await page.evaluate(() => ({
          cls: document.getElementById('badge').className, text: document.getElementById('badge').textContent.trim(),
          numbers: document.getElementById('verdictText').textContent.trim(),
        }));
        if (!/\bok\b|pass/i.test(verdict.cls + ' ' + verdict.text)) { console.log(`[gallery] ${t.key}: page verdict "${verdict.text}" — not shown`); continue; }
        // frame the piece: same viewing direction the app chose, dollied in
        // until everything drawn fills the picture; the view's own buttons
        // and the assemble slider are hidden (they are controls, not output)
        const framed = await page.evaluate(() => {
          const v = window.loomView3d;
          if (!v?.scene) return false;
          for (const id of ['assembleWrap']) { const e = document.getElementById(id); if (e) e.style.visibility = 'hidden'; }
          for (const b of document.querySelectorAll('#previewWrap button')) b.style.visibility = 'hidden';
          const V = v.camera.position.constructor, pts = [];
          v.scene.updateMatrixWorld(true);
          v.scene.traverse((o) => {
            if (!o.isMesh || !o.visible || o.material?.type === 'ShadowMaterial' || o.material?.opacity < 0.3) return;
            let anc = o.parent; while (anc) { if (!anc.visible) return; anc = anc.parent; }
            if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
            const { min, max } = o.geometry.boundingBox;
            for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) pts.push(new V(x, y, z).applyMatrix4(o.matrixWorld));
          });
          if (!pts.length) return false;
          const c = new V(); for (const p of pts) c.add(p); c.multiplyScalar(1 / pts.length);
          const lo = pts[0].clone(), hi = pts[0].clone(); for (const p of pts) { lo.min(p); hi.max(p); }
          c.copy(lo).add(hi).multiplyScalar(0.5);
          const dir = v.camera.position.clone().sub(v.controls.target).normalize();
          const extent = (d) => {
            v.camera.position.copy(c).addScaledVector(dir, d); v.camera.lookAt(c); v.camera.updateMatrixWorld(true);
            let m = 0; for (const p of pts) { if (p.clone().applyMatrix4(v.camera.matrixWorldInverse).z > -v.camera.near) { m = 9; break; } const n = p.clone().project(v.camera); m = Math.max(m, Math.abs(n.x), Math.abs(n.y)); }   // a point behind the lens = far too close
            return m;
          };
          let near = 0.2, far = v.camera.far * 0.85;
          for (let i = 0; i < 40; i++) { const mid = (near + far) / 2; if (extent(mid) > 0.84) near = mid; else far = mid; }
          extent(far); v.controls.target.copy(c); v.controls.update(); v.render();
          return true;
        });
        await new Promise(r => setTimeout(r, 300));
        const el = await page.$(framed ? '#preview3d canvas' : '#preview3d');
        const box = await el?.boundingBox();
        if (!box || box.height < 100) { console.log(`[gallery] ${t.key}: no 3D preview — not shown`); continue; }
        await el.screenshot({ path: `${OUT}img/${t.key}.jpg`, type: 'jpeg', quality: 84 });
        writeFileSync(`${OUT}recipes/${t.key}.json`, JSON.stringify(t.recipe));
        const no = index.cards.find(c => c.key === t.key)?.no;
        index.cards = index.cards.filter(c => c.key !== t.key);
        index.cards.push({
          ...(no ? { no } : {}),
          key: t.key, day: t.day, id: t.row.id,
          prompt: t.row.prompt,
          summary: String(t.row.summary ?? '').slice(0, 700),
          outcome: t.row.outcome === 'FULFILLED' ? 'full' : 'part',
          declined: (t.row.declined ?? []).map(d => String(d.what ?? '').slice(0, 200)).filter(Boolean),
          numbers: verdict.numbers.slice(0, 160),
          version: index.nights[t.day].version,
        });
        t.tally.shown++;
        saveIndex();                               // the page fills in card by card, not at the end of the run
        console.log(`[gallery] ${t.key}: shot`);
      } catch (e) {
        console.log(`[gallery] ${t.key}: ${String(e?.message ?? e).slice(0, 140)} — not shown`);
      } finally { await page.close().catch(() => {}); }
    }
  } finally { await browser.close(); }
}

for (const c of index.cards.splice(KEEP)) for (const f of [`img/${c.key}.jpg`, `recipes/${c.key}.json`]) { try { unlinkSync(OUT + f); } catch {} }
const kept = new Set(index.cards.map(c => c.key));
for (const f of readdirSync(`${OUT}img/`)) if (!kept.has(f.replace(/\.jpg$/, ''))) { try { unlinkSync(`${OUT}img/${f}`); } catch {} }
saveIndex();
console.log(`[gallery] ${index.cards.length} cards across ${new Set(index.cards.map(c => c.day)).size} nights (${todo.length} tried this run) → app/gallery/`);
