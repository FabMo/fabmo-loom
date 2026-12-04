// The Loom runtime: render any recipe into one verified Job.
//
// A recipe is a DOCUMENT, not code:
//   {
//     name: 'Name tags',
//     stock: { w, h, thickness },
//     margin: 0.375,                      // content clearance from stock edge
//     controls: [ { id, type:'text'|'number', label, default, min?, max?, step? } ],
//     pipeline: [ { id, strategy, params } ],   // strategy ∈ CATALOG
//   }
// Param values are literals or control bindings: { ctrl: 'controlId' }.
//
// runRecipe resolves bindings, runs each catalog strategy in order (each
// sees the union bbox of what came before), centers the whole group on
// stock, assigns tools, composes ONE Job, verifies it, and posts only on
// a verified OK. Prompts and sliders go through the identical path — the
// LLM can propose a recipe state, but it cannot make an unverified file
// exist.

import { CATALOG, roundedRectRing } from './catalog.mjs';
import { expandTemplate, pathToRegions, pathToCurve, offsetRegions, booleanRegions, fitRegionsSnug } from './shape.mjs';
import { svgAssetToRegions } from './svg.mjs';
import { GLYPHS, glyphById } from './glyphs.mjs';
import { composeJob, postJobToSbp, postJobToGcode } from '../ir/job.js';
import { verifyJob } from '../ir/verify.js';
import { checkMachinability } from '../ir/machinability.js';
import { recommendFeeds, DEFAULT_MACHINE, MATERIALS } from '../ir/tools.js';
import { HARDWARE, fitAdjusts, shopLength, roundUp16, sticksFor } from './hardware.mjs';

export const EMPTY_RECIPE = {
  version: 2,                  // recipe grammar version (migrations key on this)
  name: 'Untitled',
  stock: { thickness: 0.5 },   // W×H are DERIVED: stock auto-sizes to the content
  margin: 0.375,
  controls: [],
  // named intermediate values: ordered [{ id, expr }], each expr an
  // arithmetic expression over controls and EARLIER derived ids. One
  // definition, referenced as {id} anywhere expressions are allowed —
  // the antidote to re-deriving "r - t/2" in five places.
  derived: [],
  // named geometry: ordered [{ id, path, open? }], authored in the SHARED
  // frame (inches, y flips, no recentering); ops reference by id
  shapes: [],
  pipeline: [],
  // uploaded images/graphics, embedded so recipes stay self-contained:
  // { id, name, kind: 'image'|'svg', data (dataURL or svg text), width?, height? }
  // SVG assets are consumed via the shapes section ({ id, asset: {of,
  // width?, height?} }); raster images await the image strategies.
  assets: [],
  // terrain FETCH SPECS — references, not data: { id, query, bbox?:
  // {south, west, north, east}, zoom?, meta? }. The model authors the
  // query; the app resolves it in the BROWSER (geocode → public DEM
  // tiles) and pins the resolved bbox/zoom/meta back into the entry so
  // the document names an exact region from then on. The elevation grid
  // itself never enters the recipe — it is re-fetched (and cached) on
  // the user's own connection and handed to runRecipe as `terrains`.
  terrains: [],
};

// old saved recipes load forever: fill in the fields their era lacked
export function migrateRecipe(recipe) {
  recipe.version ??= 2;
  recipe.derived ??= [];
  recipe.shapes ??= [];
  recipe.assets ??= [];
  recipe.terrains ??= [];
  return recipe;
}

const ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Artwork shapes (assets, glyphs) lower centered on the origin; optional
// posX/posY translate the placed piece so multi-element layouts (a sign's
// glyph above its text) don't stack everything at the same spot.
function placeArtwork(regions, spec, shapeId, num) {
  const off = { posX: 0, posY: 0 };
  for (const k of ['posX', 'posY']) {
    if (spec[k] === undefined || spec[k] === null || spec[k] === '') continue;
    const d = num(spec[k], k, shapeId);
    if (d.error) return d;
    off[k] = d.value;
  }
  if (!off.posX && !off.posY) return { regions };
  const mv = (ring) => ring.map(q => ({ x: q.x + off.posX, y: q.y + off.posY }));
  return { regions: regions.map(r => ({ outer: mv(r.outer), holes: r.holes.map(mv) })) };
}

// "h - t/2"-style expression evaluation against the controls + derived
// namespace (extras lose to a user's own ids). Guest strategies get this
// as ctx.evalNumber; the UI rebuilds the same closure for handoff hooks.
export function makeEvalNumber(vars) {
  return (v, extras = {}) => {
    if (typeof v === 'number') return { value: v };
    const src = String(v).trim().replace(/^\{([^{}]*)\}$/, '$1');
    const ex = expandTemplate(`{${src}}`, { ...extras, ...vars });
    if (ex.error) return { error: ex.error };
    return { value: parseFloat(ex.value) };
  };
}

// controls + derived, evaluated in order → the namespace every
// {expression} sees. Returns { vars } or { error }.
export function buildVars(recipe, controlValues) {
  const vars = { ...controlValues };
  for (const d of recipe.derived ?? []) {
    if (!ID_RE.test(d.id ?? '')) return { error: `derived value has a bad id "${d.id}"` };
    if (d.id in controlValues) return { error: `derived "${d.id}" clashes with a control of the same name` };
    const ex = expandTemplate(`{${d.expr}}`, vars);
    if (ex.error) return { error: `derived "${d.id}": ${ex.error}` };
    vars[d.id] = parseFloat(ex.value);
  }
  return { vars };
}

// Lower the shapes section once per weave: template-expand with the
// full namespace, then parse (path shapes) or derive (algebra shapes:
// inset/outset/band/union/difference/intersect/fit over EARLIER shapes —
// document order is definition order). Shapes always live in the SHARED
// frame (inches, y-flip, no recentering) — that is what makes an op
// referencing "arch" and a curve derived alongside it align by
// construction. Each lowered shape carries `root`: the base path shape
// its derivation chain started from (itself for path shapes) — the
// lineage that lets a rabbet band and the cutout that consumes the same
// base shape be recognized as related. Returns { shapes, warnings } or
// { error }.
//
// `fit` and `around` derivations self-size around CONTENT, which does
// not exist until the pipeline runs — so with { defer: true } such an
// entry (and anything derived from it) is left out of `shapes` and
// listed in `pending`; runRecipe resolves each via resolve(id, ctx) at
// the first op that references it, when content-so-far is exactly what
// it must wrap. Without defer (the intent layer's dry-run), fit
// resolves as the base at scale 1 and around as a unit rounded rect:
// structure and expressions are what validation checks.
export function buildShapes(recipe, vars, { defer = false } = {}) {
  const shapes = {};
  const warnings = [];
  const num = (v, what, id) => {
    if (typeof v === 'number') return { value: v };
    // a control binding {ctrl:"id"} — the SAME form op params and glyph.of
    // accept, and the one the prompt asks for ("bind margin to a control").
    // Resolve it against the live control values; without this the object
    // stringified to "[object Object]" and hit the arithmetic parser.
    if (v && typeof v === 'object' && 'ctrl' in v) {
      const raw = vars[v.ctrl];
      if (raw === undefined) return { error: `shape "${id}" ${what}: bound to missing control "${v.ctrl}"` };
      const n = typeof raw === 'number' ? raw : parseFloat(raw);
      if (!Number.isFinite(n)) return { error: `shape "${id}" ${what}: control "${v.ctrl}" is not a number` };
      return { value: n };
    }
    // any other object can't be a scalar — say so plainly instead of feeding
    // "[object Object]" to the expression parser
    if (v && typeof v === 'object') {
      return { error: `shape "${id}" ${what}: expected a number, a control binding {ctrl:"…"}, or an {arithmetic} string` };
    }
    // "0.2", "rw", "r - t/2", and "{rw}" all work — the model writes
    // braces out of path habit, so strip an outer pair if present
    const src = String(v).trim().replace(/^\{([^{}]*)\}$/, '$1');
    const ex = expandTemplate(`{${src}}`, vars);
    if (ex.error) return { error: `shape "${id}" ${what}: ${ex.error}` };
    return { value: parseFloat(ex.value) };
  };
  const baseOf = (ref, id, what) => {
    const b = shapes[ref];
    if (!b) return { error: `shape "${id}": ${what} references "${ref}", which is not defined ABOVE it` };
    // a shape waiting on the user's drawing has no geometry yet; anything
    // derived from it waits too, so the derivation is authored normally
    // and the whole chain lights up the moment the outline is drawn
    if (b.kind === 'undrawn') return { undrawn: b };
    if (b.kind !== 'region') return { error: `shape "${id}": ${what} needs a closed shape, but "${ref}" is an open curve` };
    return { base: b };
  };
  // per-entry lowering; success mutates shapes/warnings, failure returns
  // { error }. ctx (content machined so far) is consulted only by fit.
  const lowerEntry = (s, ctx) => {
    // an UNDRAWN base propagates down the whole derivation chain: a fit or
    // inset over a shape the user has not sketched yet is itself undrawn,
    // not an error. The ops referencing it skip; drawing lights them up.
    const undrawnRef = (refsOf(s) ?? []).find(r => shapes[r]?.kind === 'undrawn');
    if (undrawnRef) {
      shapes[s.id] = { kind: 'undrawn', drawName: shapes[undrawnRef].drawName, root: s.id };
      return;
    }
    if (s.path !== undefined) {
      const ex = expandTemplate(s.path ?? '', vars);
      if (ex.error) return { error: `shape "${s.id}": ${ex.error}` };
      if (s.open) {
        const c = pathToCurve(ex.value);
        if (c.error) return { error: `shape "${s.id}": ${c.error}` };
        shapes[s.id] = { kind: 'curve', polylines: c.polylines, root: s.id };
      } else {
        const r = pathToRegions(ex.value, {});   // anchored true-size
        if (r.error) return { error: `shape "${s.id}": ${r.error}` };
        shapes[s.id] = { kind: 'region', regions: r.regions, root: s.id };
      }
    } else if (s.asset || s.draw) {
      // an UPLOADED SVG file as a shape: the filled artwork, welded and
      // sized, becomes ordinary region geometry — cutouts, pockets, and
      // along-derivations neither know nor care it came from a file.
      // `draw` is the SAME lowering against artwork the user sketches in
      // the app instead of uploading — the only difference is what a
      // missing one means (see below).
      const spec = s.asset ?? s.draw;
      const asset = (recipe.assets ?? []).find(a => a.id === spec.of || a.name === spec.of);
      if (!asset) {
        // a DRAWN shape that has not been drawn yet is the normal opening
        // state of a sketch recipe, not an authoring mistake: hold the id
        // with no geometry so the rest of the recipe (typed text, cutouts,
        // controls) still previews, and skip only the ops that need it.
        if (s.draw) {
          shapes[s.id] = { kind: 'undrawn', drawName: spec.of, root: s.id };
          return;
        }
        const names = (recipe.assets ?? []).map(a => `"${a.name}"`).join(', ');
        return { error: `shape "${s.id}": no uploaded file "${spec.of}" — uploads: ${names || 'none'}` };
      }
      if (asset.kind !== 'svg') {
        return { error: `shape "${s.id}": "${asset.name}" is a raster image — only SVG uploads lower to shapes (image carving is not in the catalog yet)` };
      }
      const size = {};
      for (const k of ['width', 'height', 'maxWidth', 'maxHeight']) {
        if (spec[k] === undefined || spec[k] === null || spec[k] === '') continue;
        const d = num(spec[k], k, s.id);
        if (d.error) return d;
        size[k] = d.value;
      }
      const r = svgAssetToRegions(asset.data, size);
      if (r.error) return { error: `shape "${s.id}": ${r.error}` };
      warnings.push(...r.warnings.map(w => `shape "${s.id}" (${asset.name}): ${w}`));
      const placed = placeArtwork(r.regions, spec, s.id, num);
      if (placed.error) return placed;
      shapes[s.id] = { kind: 'region', regions: placed.regions, root: s.id };
    } else if (s.glyph) {
      // a BUILT-IN signage glyph (app/glyphs.mjs, the AIGA/DOT symbol
      // set): identical lowering to an uploaded SVG, no upload required.
      // Library entries are pre-curated region-native files — clean by
      // construction, so no warnings ride along.
      const spec = s.glyph;
      // `of` is a literal glyph id OR a {ctrl:"id"} binding to a choice
      // control (option values = glyph ids) — that's the glyph DROPDOWN:
      // picking re-lowers the shape and the whole sign updates live.
      let glyphId = spec.of;
      if (glyphId && typeof glyphId === 'object' && 'ctrl' in glyphId) {
        if (!(glyphId.ctrl in vars)) {
          return { error: `shape "${s.id}": glyph bound to missing control "${glyphId.ctrl}"` };
        }
        glyphId = vars[glyphId.ctrl];
      }
      const g = glyphById(glyphId);
      if (!g) {
        return { error: `shape "${s.id}": no built-in glyph "${glyphId}" — the library: ${GLYPHS.map(x => x.id).join(', ')}` };
      }
      const size = {};
      for (const k of ['width', 'height', 'maxWidth', 'maxHeight']) {
        if (spec[k] === undefined || spec[k] === null || spec[k] === '') continue;
        const d = num(spec[k], k, s.id);
        if (d.error) return d;
        size[k] = d.value;
      }
      if (!Object.keys(size).length) size.width = 3;
      const r = svgAssetToRegions(g.svg, size);
      if (r.error) return { error: `shape "${s.id}": ${r.error}` };
      const placed = placeArtwork(r.regions, spec, s.id, num);
      if (placed.error) return placed;
      shapes[s.id] = { kind: 'region', regions: placed.regions, root: s.id };
    } else if (s.inset || s.outset) {
      const spec = s.inset ?? s.outset;
      const b = baseOf(spec.of, s.id, s.inset ? 'inset' : 'outset');
      if (b.error) return b;
      const d = num(spec.by, 'by', s.id);
      if (d.error) return d;
      const regions = offsetRegions(b.base.regions, s.inset ? -d.value : d.value);
      if (!regions.length) return { error: `shape "${s.id}": ${s.inset ? 'inset' : 'outset'} by ${d.value} leaves nothing of "${spec.of}"` };
      shapes[s.id] = { kind: 'region', regions, root: b.base.root };
    } else if (s.band) {
      const b = baseOf(s.band.of, s.id, 'band');
      if (b.error) return b;
      const w = num(s.band.width, 'width', s.id);
      if (w.error) return w;
      const ov = num(s.band.overrun ?? 0, 'overrun', s.id);
      if (ov.error) return ov;
      const outer = offsetRegions(b.base.regions, ov.value);
      const inner = offsetRegions(b.base.regions, -w.value);
      const diff = inner.length ? booleanRegions('difference', [outer, inner]) : { regions: outer };
      if (diff.error || !diff.regions.length) return { error: `shape "${s.id}": band of "${s.band.of}" is empty` };
      shapes[s.id] = { kind: 'region', regions: diff.regions, root: b.base.root };
    } else if (s.union || s.difference || s.intersect) {
      const op = s.union ? 'union' : s.difference ? 'difference' : 'intersect';
      const refs = s[op];
      if (!Array.isArray(refs) || refs.length < 2) return { error: `shape "${s.id}": ${op} needs a list of at least two shape ids` };
      const sets = [];
      for (const ref of refs) {
        const b = baseOf(ref, s.id, op);
        if (b.error) return b;
        sets.push(b.base.regions);
      }
      const out = booleanRegions(op, sets);
      if (out.error) return { error: `shape "${s.id}": ${out.error}` };
      if (!out.regions.length) return { error: `shape "${s.id}": ${op} of ${refs.join(', ')} is empty` };
      // boolean results have mixed ancestry; the first operand's root
      // stands in (difference keeps the body it carves from)
      shapes[s.id] = { kind: 'region', regions: out.regions, root: shapes[refs[0]].root };
    } else if (s.fit) {
      // self-sizing: scale the base uniformly about the ORIGIN until all
      // content clears its edge by margin — the tag_cutout ergonomic for
      // any outline. The base's absolute size is irrelevant; its CENTER
      // matters (content centers at the origin).
      const b = baseOf(s.fit.of, s.id, 'fit');
      if (b.error) return b;
      const m = num(s.fit.margin ?? 0, 'margin', s.id);
      if (m.error) return m;
      if (!(m.value >= 0)) return { error: `shape "${s.id}": fit margin must be a number ≥ 0` };
      if (!ctx) {
        // validation dry-run: content does not exist yet — the base at
        // scale 1 stands in; references and expressions are what's checked
        shapes[s.id] = { kind: 'region', regions: b.base.regions, root: b.base.root, fitted: true };
        return;
      }
      const pts = contentPoints(ctx);
      if (!pts.length) {
        return { error: `shape "${s.id}": fit has nothing to wrap yet — the operations it must contain (engraving, pockets, holes) go BEFORE the operation that references it` };
      }
      const f = fitRegionsSnug(b.base.regions, m.value, pts);
      if (f.error) return { error: `shape "${s.id}": fit of "${s.fit.of}" ${f.error}` };
      shapes[s.id] = { kind: 'region', regions: f.regions, root: b.base.root, fitted: true, scale: f.scale };
    } else if (s.around) {
      // fit's sibling for when there is NO base outline to scale: a snug
      // rounded RECTANGLE around the content machined so far (bbox +
      // margin — the tag_cutout geometry as a derivable shape). Union it
      // with another outline and the rectangle vanishes whenever that
      // outline already contains the content; when it doesn't (fixed-size
      // text overflowing a small drawn shape), the text carries its own
      // tag into the cutout instead of failing the fit check.
      const m = num(s.around.margin ?? 0.125, 'margin', s.id);
      if (m.error) return m;
      if (!(m.value >= 0)) return { error: `shape "${s.id}": around margin must be a number ≥ 0` };
      const cr = num(s.around.cornerRadius ?? 0.4, 'cornerRadius', s.id);
      if (cr.error) return cr;
      if (!(cr.value >= 0)) return { error: `shape "${s.id}": around cornerRadius must be a number ≥ 0` };
      if (!ctx) {
        // validation dry-run: content does not exist yet — a unit rounded
        // rect stands in; expressions and references are what's checked
        shapes[s.id] = { kind: 'region', regions: [{ outer: roundedRectRing(-1, -0.5, 1, 0.5, 0.2), holes: [] }], root: s.id, fitted: true };
        return;
      }
      const pts = contentPoints(ctx);
      if (!pts.length) {
        return { error: `shape "${s.id}": around has nothing to wrap yet — the operations it must contain (engraving, pockets, holes) go BEFORE the operation that references it` };
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const q of pts) {
        if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
        if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
      }
      const ring = roundedRectRing(minX - m.value, minY - m.value, maxX + m.value, maxY + m.value, cr.value);
      shapes[s.id] = { kind: 'region', regions: [{ outer: ring, holes: [] }], root: s.id, fitted: true };
    } else if (s.pattern) {
      // REPEAT one authored cell into a grid or a ring. This is the
      // primitive that keeps checkerboards, honeycombs, and hour-mark
      // rings from being authored copy-by-copy (dozens of hand-written
      // cells is how a model response overruns its budget mid-build).
      // Works over closed shapes (regions weld into one multi-piece
      // shape) and open curves (polylines concatenate — hole rows for
      // bore_hole's along).
      const spec = s.pattern;
      const b = shapes[spec.of];
      if (!b) return { error: `shape "${s.id}": pattern references "${spec.of}", which is not defined ABOVE it` };
      const nums = {};
      for (const [k, dflt] of [['cols', 1], ['rows', 1], ['dx', 0], ['dy', 0], ['staggerX', 0], ['count', 0], ['radius', 0], ['startDeg', 90]]) {
        const d = num(spec[k] ?? dflt, k, s.id);
        if (d.error) return d;
        nums[k] = d.value;
      }
      const radial = spec.count !== undefined || spec.radius !== undefined;
      const placements = [];   // { x, y, rotDeg }
      if (radial) {
        const count = Math.round(nums.count);
        if (!(count >= 1)) return { error: `shape "${s.id}": pattern needs count ≥ 1 (got ${nums.count})` };
        if (count > 512) return { error: `shape "${s.id}": pattern of ${count} copies is too many (max 512)` };
        if (!(nums.radius >= 0)) return { error: `shape "${s.id}": pattern radius must be ≥ 0` };
        for (let i = 0; i < count; i++) {
          const ang = nums.startDeg + (i * 360) / count;
          const th = (ang * Math.PI) / 180;
          placements.push({
            x: nums.radius * Math.cos(th), y: nums.radius * Math.sin(th),
            // spin: the copy's authored "up" turns to face outward — a copy
            // sitting at the top (90°) keeps its authored orientation
            rotDeg: spec.spin ? ang - 90 : 0,
          });
        }
      } else {
        const cols = Math.round(nums.cols), rows = Math.round(nums.rows);
        if (!(cols >= 1 && rows >= 1)) return { error: `shape "${s.id}": pattern needs cols ≥ 1 and rows ≥ 1` };
        if (cols * rows > 512) return { error: `shape "${s.id}": pattern of ${cols * rows} copies is too many (max 512)` };
        if (cols * rows === 1) return { error: `shape "${s.id}": a 1×1 pattern is just "${spec.of}" — reference it directly, or give cols/rows (grid) or count/radius (ring)` };
        if (cols > 1 && !(nums.dx > 0)) return { error: `shape "${s.id}": a ${cols}-column pattern needs dx > 0 (center-to-center spacing)` };
        if (rows > 1 && !(nums.dy > 0)) return { error: `shape "${s.id}": a ${rows}-row pattern needs dy > 0 (center-to-center spacing)` };
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            placements.push({
              x: (c - (cols - 1) / 2) * nums.dx + (r % 2 ? nums.staggerX : 0),
              y: (r - (rows - 1) / 2) * nums.dy,
              rotDeg: 0,
            });
          }
        }
      }
      const xf = (pts, p) => {
        const th = (p.rotDeg * Math.PI) / 180, c = Math.cos(th), si = Math.sin(th);
        return pts.map(q => ({ x: q.x * c - q.y * si + p.x, y: q.x * si + q.y * c + p.y }));
      };
      if (b.kind === 'curve') {
        const polylines = placements.flatMap(p =>
          b.polylines.map(pl => ({ ...pl, points: xf(pl.points, p) })));
        shapes[s.id] = { kind: 'curve', polylines, root: s.id };
      } else if (b.kind === 'region') {
        const sets = placements.map(p => b.regions.map(rg => ({
          outer: xf(rg.outer, p),
          holes: (rg.holes ?? []).map(h => xf(h, p)),
        })));
        const out = sets.length === 1 ? { regions: sets[0] } : booleanRegions('union', sets);
        if (out.error) return { error: `shape "${s.id}": ${out.error}` };
        if (!out.regions.length) return { error: `shape "${s.id}": pattern of "${spec.of}" is empty` };
        // a pattern is a NEW body, not the cell's lineage — a rabbet on
        // one square should never pair with the whole checkerboard
        shapes[s.id] = { kind: 'region', regions: out.regions, root: s.id };
      } else {
        return { error: `shape "${s.id}": pattern needs a shape or curve, but "${spec.of}" has no geometry` };
      }
    } else {
      return { error: `shape "${s.id}" needs a path, an asset, a drawing, or a derivation (inset/outset/band/union/difference/intersect/fit/around/pattern)` };
    }
  };

  const refsOf = (s) =>
    s.inset ? [s.inset.of]
    : s.outset ? [s.outset.of]
    : s.band ? [s.band.of]
    : s.fit ? [s.fit.of]
    : s.pattern ? [s.pattern.of]
    : (s.union ?? s.difference ?? s.intersect ?? []);

  const pending = new Map();   // id → entry, waiting for content
  for (const s of recipe.shapes ?? []) {
    if (!ID_RE.test(s.id ?? '')) return { error: `shape has a bad id "${s.id}"` };
    const refs = refsOf(s);
    if (defer && (s.fit !== undefined || s.around !== undefined || (Array.isArray(refs) && refs.some(r => pending.has(r))))) {
      pending.set(s.id, s);
      continue;
    }
    const e = lowerEntry(s, null);
    if (e?.error) return e;
  }

  // resolve one pending shape (and its pending dependencies, which are
  // earlier in document order) against the content machined so far
  const resolve = (id, ctx) => {
    const s = pending.get(id);
    if (!s) return null;
    const refs = refsOf(s);
    if (Array.isArray(refs)) {
      for (const r of refs) {
        const e = resolve(r, ctx);
        if (e) return e;
      }
    }
    const e = lowerEntry(s, ctx);
    if (e?.error) return e;
    pending.delete(id);
    return null;
  };

  return { shapes, warnings, pending, resolve };
}

// ---- ingredients: what the shop needs on hand ---------------------------
//
// An op may return `ingredients`: [{ kind: 'sheet', thickness, w, h, count,
// note?, utilization? } | { kind: 'hardware', item, qty, note? }]. The
// runtime unions them across the pipeline (same sheet → counts add, same
// hardware item → quantities add) into result.ingredients, which the UI
// lists and the model reads on its second look — so "I only have 3/4" is
// an ordinary refinement turn against a list the app computed, never one
// the model narrated. Sheets are in inches; thickness is the stock class.
function addIngredient(list, ing, opId) {
  if (!ing || typeof ing !== 'object') return;
  if (ing.kind === 'sheet') {
    const th = +ing.thickness, w = ing.w != null ? +ing.w : null, h = ing.h != null ? +ing.h : null;
    if (!(th > 0)) return;
    const count = Math.max(1, Math.round(+ing.count || 1));
    const same = list.find(i => i.kind === 'sheet' && Math.abs(i.thickness - th) < 1e-6
      && ((i.w == null && w == null) || (i.w != null && w != null && Math.abs(i.w - w) < 0.01 && Math.abs(i.h - h) < 0.01)));
    if (same) {
      same.count += count;
      if (ing.note && !same.note.includes(ing.note)) same.note += `; ${ing.note}`;
      if (ing.utilization != null) same.utilization = same.utilization == null ? ing.utilization : (same.utilization + ing.utilization) / 2;
    } else {
      list.push({ kind: 'sheet', thickness: th, w, h, count, note: String(ing.note ?? ''), ...(ing.utilization != null ? { utilization: +ing.utilization } : {}), from: opId });
    }
  } else if (ing.kind === 'hardware') {
    const item = String(ing.item ?? '').trim();
    if (!item) return;
    const qty = Math.max(1, Math.round(+ing.qty || 1));
    const same = list.find(i => i.kind === 'hardware' && i.item === item);
    if (same) { same.qty += qty; if (ing.note && !same.note.includes(ing.note)) same.note += `; ${ing.note}`; }
    else list.push({ kind: 'hardware', item, qty, note: String(ing.note ?? ''), from: opId });
  }
}

/** One line per ingredient, shop language — shared by the panel and the model's observation. */
export function ingredientLines(ingredients) {
  const thick = t => {
    const fr = [[0.125, '1/8"'], [0.25, '1/4"'], [0.375, '3/8"'], [0.5, '1/2"'], [0.625, '5/8"'], [0.75, '3/4"'], [1, '1"']].find(([v]) => Math.abs(v - t) < 0.02);
    return fr ? fr[1] : `${+t.toFixed(3)}"`;
  };
  return (ingredients ?? []).map(i => {
    if (i.kind === 'sheet') {
      const size = i.w != null ? ` ${+i.w.toFixed(1)} × ${+i.h.toFixed(1)}` : '';
      const util = i.utilization != null ? `, ${Math.round(i.utilization * 100)}% used` : '';
      return `${i.count} sheet${i.count > 1 ? 's' : ''} ${thick(i.thickness)}${size}${i.note ? ` (${i.note}${util})` : util ? ` (${util.slice(2)})` : ''}`;
    }
    return `${i.qty} × ${i.item}${i.note ? ` (${i.note})` : ''}`;
  });
}

// ---- frames: native verbs mounted inside guest geometry -------------
//
// An op may PUBLISH frames (`r.frames`: [{ id, cx, cy, rot, w, h }] —
// e.g. the furniture guest publishes each placed panel body), and any
// LATER op may carry `frame: "<id>"` at the op level. A framed op runs
// in a clean panel-local context (content centers on the panel face,
// place/posX/posY compose panel-locally), then its whole result —
// moves, target rings, previews — is rotated by `rot` and translated to
// (cx, cy), so everything downstream (compose, verify, sim) sees
// ordinary working-frame ops and the export gate is unchanged. A carve
// that strays off its panel overlaps the panel's own cuts and is
// REFUSED by the same footprint machinery that guards everything else.

function frameTransformers(frame) {
  const th = ((frame.rot ?? 0) * Math.PI) / 180;
  const cos = Math.cos(th), sin = Math.sin(th);
  const pt = (q) => ({
    ...q,
    x: +(frame.cx + q.x * cos - q.y * sin).toFixed(6),
    y: +(frame.cy + q.x * sin + q.y * cos).toFixed(6),
  });
  const ring = (rr) => rr.map(pt);
  const region = (rg) => ({ ...rg, outer: ring(rg.outer), holes: (rg.holes ?? []).map(ring) });
  const moves = (arr) => {
    let last = { x: 0, y: 0 };   // ops open with a rapid XY, so this never leaks
    return arr.map((m) => {
      // a knife's blade heading (`b`) turns with the frame
      const turned = m.b !== undefined ? { b: m.b + (frame.rot ?? 0) } : null;
      if (m.x === undefined && m.y === undefined) return { ...m, ...turned };
      const x = m.x ?? last.x, y = m.y ?? last.y;
      last = { x, y };
      const out = { ...m, ...pt({ x, y }), ...turned };
      if (m.i !== undefined || m.j !== undefined) {
        // arc centers are relative vectors: rotate, don't translate;
        // rotation is proper so `cw` is preserved
        const i = m.i ?? 0, j = m.j ?? 0;
        out.i = +(i * cos - j * sin).toFixed(6);
        out.j = +(i * sin + j * cos).toFixed(6);
      }
      return out;
    });
  };
  return { pt, ring, region, moves };
}

// transform one strategy result into its frame, in place. Returns
// { error } for result shapes that can't ride a frame yet.
function applyFrame(r, frame, opId) {
  const t = frameTransformers(frame);
  for (const sub of (r.ops ?? [r])) {
    if (sub.target?.type === 'heightmap') {
      // a pure translation (piece layout: rot 0) carries a heightmap by
      // shifting its origin and mask — the verifier handles translated
      // heightmaps itself and refuses only rotated ones. A rotated frame
      // (a guest panel) still cannot mount one.
      if (frame.rot) {
        return { error: `"${opId}" machines a 3D surface — surface targets can't mount into a frame yet (texture on a panel is a future move); engraving and outline text work today` };
      }
      const hm = sub.target.heightmap;
      sub.target = {
        ...sub.target,
        heightmap: { ...hm, originX: hm.originX + frame.cx, originY: hm.originY + frame.cy },
        mask: sub.target.mask ? t.region(sub.target.mask) : sub.target.mask,
      };
    }
    if (sub.moves) sub.moves = t.moves(sub.moves);
    if (sub.target?.rings) sub.target = { ...sub.target, rings: sub.target.rings.map(t.ring) };
    if (sub.target?.type === 'paths') sub.target = { ...sub.target, paths: sub.target.paths.map(q => ({ ...q, points: q.points.map(t.pt) })) };
    if (sub.previewRing) sub.previewRing = t.ring(sub.previewRing);
    if (sub.previewRegions) sub.previewRegions = sub.previewRegions.map(t.region);
    if (sub.previewHoles) sub.previewHoles = sub.previewHoles.map(t.pt);
    if (sub.hardwareHoles) sub.hardwareHoles = sub.hardwareHoles.map(t.pt);
    if (sub.previewTabs) sub.previewTabs = sub.previewTabs.map(t.pt);
    if (sub.previewVee) {
      sub.previewVee = {
        ...sub.previewVee,
        branches: sub.previewVee.branches.map((b) => b.map(t.pt)),
        regions: sub.previewVee.regions.map(t.region),
      };
    }
  }
  if (r.bbox) {
    const corners = [
      { x: r.bbox.minX, y: r.bbox.minY }, { x: r.bbox.maxX, y: r.bbox.minY },
      { x: r.bbox.minX, y: r.bbox.maxY }, { x: r.bbox.maxX, y: r.bbox.maxY },
    ].map(t.pt);
    r.bbox = {
      minX: Math.min(...corners.map((q) => q.x)), minY: Math.min(...corners.map((q) => q.y)),
      maxX: Math.max(...corners.map((q) => q.x)), maxY: Math.max(...corners.map((q) => q.y)),
    };
  }
  return null;
}

// is every point of `inner` inside `outer`, at least `clearance` from its
// edge? Brute force on the flattened rings (nesting decisions only — the
// verifier re-proves the kerfs independently)
function ringInsideRing(inner, outer, clearance) {
  const n = outer.length;
  const inside = (q) => {
    let ok = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = outer[i], b = outer[j];
      if ((a.y > q.y) !== (b.y > q.y) && q.x < ((b.x - a.x) * (q.y - a.y)) / (b.y - a.y) + a.x) ok = !ok;
    }
    return ok;
  };
  const dist = (q) => {
    let best = Infinity;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = outer[i], b = outer[j];
      const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / L)) : 0;
      best = Math.min(best, Math.hypot(q.x - (a.x + t * dx), q.y - (a.y + t * dy)));
    }
    return best;
  };
  for (const q of inner) if (!inside(q) || dist(q) < clearance) return false;
  return true;
}

// every cut point the pipeline has produced so far — what a fit-derived
// shape must wrap. True outlines when strategies recorded them, bbox
// perimeter as the fallback (same preference order as the cutout's own
// fit check, which independently confirms the result).
function contentPoints(ctx) {
  if (ctx.contentRings?.length) return ctx.contentRings.flat();
  const b = ctx.contentBBox;
  if (!b) return [];
  const pts = [];
  const step = 0.05;
  for (let x = b.minX; x <= b.maxX + 1e-9; x += step) { pts.push({ x, y: b.minY }, { x, y: b.maxY }); }
  for (let y = b.minY; y <= b.maxY + 1e-9; y += step) { pts.push({ x: b.minX, y }, { x: b.maxX, y }); }
  return pts;
}

export function controlDefaults(recipe) {
  const values = {};
  for (const c of recipe.controls) values[c.id] = c.default;
  return values;
}

function resolveParams(entry, op, controlValues, vars, errors, warnings) {
  const { params, id: opId } = op;
  const out = {};
  // params not in the entry's spec never reach run() — say so instead of
  // silently dropping them (an authored "enabled", a param renamed since
  // the recipe was saved)
  for (const key of Object.keys(params ?? {})) {
    if (!(key in entry.params)) {
      warnings.push(`op "${opId}": "${op.strategy}" has no param "${key}" — it was ignored`);
    }
  }
  for (const [key, spec] of Object.entries(entry.params)) {
    let v = params?.[key];
    if (v && typeof v === 'object' && 'ctrl' in v) {
      if (!(v.ctrl in controlValues)) { errors.push(`op "${opId}": param ${key} bound to missing control "${v.ctrl}"`); continue; }
      v = controlValues[v.ctrl];
    }
    if (v === undefined || v === null || v === '') v = spec.default;
    if (v === undefined) { errors.push(`op "${opId}": required param ${key} missing`); continue; }
    // template params (spec.template) may hold {expressions} over the
    // controls + derived namespace — how a shape's internal geometry
    // binds to sliders. Opt-in per param spec for STRINGS: ordinary
    // string params (engraved text!) keep literal braces. NUMBER params
    // all take expressions — a number has no literal-brace reading, and
    // any of them could already be bound to a control, so arithmetic
    // over controls grants nothing new (min/max clamps still apply
    // after evaluation). The model writes cornerRadius: "{slotW/2}" as
    // readily as width: "{slotW}"; a per-param opt-in only made the
    // first a weave error.
    if ((spec.template || spec.type === 'number') && typeof v === 'string' && v.includes('{')) {
      const ex = expandTemplate(v, vars);
      if (ex.error) { errors.push(`op "${opId}": param ${key}: ${ex.error}`); continue; }
      v = ex.value;
    }
    if (spec.type === 'boolean') {
      v = v === true || v === 'true' || v === 'yes';
    }
    // string params take what the model sent as text: a number ("text": 24
    // for a numbered drawer front) or a boolean is stringified, anything
    // structured is an error instead of a crash deep in a strategy
    if (spec.type === 'string' && v !== undefined && v !== null && typeof v !== 'string') {
      if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
      else { errors.push(`op "${opId}": param ${key} must be text, not ${Array.isArray(v) ? 'a list' : 'an object'}`); continue; }
    }
    if (spec.type === 'number') {
      // number params also take BARE expressions — models write
      // posX: "length/2 - inset" as readily as "{length/2 - inset}", and
      // shape specs already accept the braceless form. Number() (not
      // parseFloat) so "2 + length" doesn't silently truncate to 2 (and
      // "1.5/25.4" to 1.5). A string that is neither a number nor valid
      // arithmetic fails HERE with the parser's reason (unknown name,
      // stray unit…) — never a silent leading-digits guess.
      if (typeof v === 'string' && v.trim() && Number.isNaN(Number(v))) {
        const ex = expandTemplate(`{${v}}`, vars);
        if (ex.error) { errors.push(`op "${opId}": param ${key}: ${ex.error}`); continue; }
        v = ex.value;
      }
      if (v && typeof v === 'object') {
        errors.push(`op "${opId}": param ${key} must be a number, a control binding {ctrl:"…"}, or an {arithmetic} string — not ${Array.isArray(v) ? 'a list' : 'an object'}`); continue;
      }
      v = typeof v === 'number' ? v : parseFloat(v);
      if (isNaN(v)) { errors.push(`op "${opId}": param ${key} is not a number`); continue; }
      if (spec.min !== undefined) v = Math.max(spec.min, v);
      if (spec.max !== undefined) v = Math.min(spec.max, v);
    }
    out[key] = v;
  }
  return out;
}


// Which machinability checks REFUSE a job and which only warn. All four
// start as warnings: the corpus sweep (tools/synth-probe/
// machinability-sweep.mjs) counts what each would refuse, and a check is
// promoted to 'error' only once that count has been looked at.
export const MACHINABILITY_LEVELS = { reach: 'warn', passDepth: 'warn', retention: 'warn', web: 'warn' };

/**
 * @param {Object} fonts  font id → ArrayBuffer (the loaded font shelf,
 *                        see fonts.mjs); strategies look up by param
 * @param {Object} shop   the user's declared physical limits (app-level
 *                        settings, NOT part of the recipe document):
 *                        { machineW, machineH, materialW, materialH } in
 *                        inches, 0/absent = no limit. Strategies that lay
 *                        parts out consult ctx.shop to nest within them;
 *                        the runtime warns when the finished board can't
 *                        fit regardless. Optionally also { toolLibrary,
 *                        material }: toolLibrary is the shared shopbot:tools
 *                        drawer (ir/tools.js shape) — matched specs post
 *                        REAL &Tool numbers; material (a MATERIALS key,
 *                        ''/absent = off) additionally derives feeds/rpm
 *                        by chipload for the matched bits.
 * @returns {{ ok, errors, warnings, report?, job?, sbp?, gcode?, preview }}
 */
// ---- stacked assembly: a SET whose pieces glue up into one object ----
// recipe.assembly {kind:'stack', align:'holes'|'center'}: every closed
// piece becomes an assembly panel — its closing cutout's outline, with its
// bores and any nested cutout as holes — lying where it is cut (sheet) and
// stacked in pipeline order along the vertical (world, Y-up), one stock
// thickness per layer, aligned on each piece's first bore hole (the dowel)
// or on its outline's center. app/assembly3d.mjs then draws the stack
// rising out of the board exactly as it draws furniture (a stacked-slice
// stool, a laminated contour model, rings on a peg — 2026-10-19).
const circleRing = (x, y, r, n = 36) => Array.from({ length: n }, (_, i) => ({ x: x + r * Math.cos((2 * Math.PI * i) / n), y: y + r * Math.sin((2 * Math.PI * i) / n) }));
function buildStackAssembly(scopes, built, thickness, spec, warnings) {
  const align = spec?.align === 'center' ? 'center' : 'holes';
  const layers = [];
  scopes.forEach((s, si) => {
    if (!s.closed || s.absorbed) return;
    const mine = built.filter(e => e.piece === si);
    const cutouts = mine.filter(e => e.r.previewRing?.length >= 3 && !e.r.rib);
    if (!cutouts.length) return;
    const outer = cutouts[cutouts.length - 1];           // the closing cutout; earlier ones nested → holes
    const ring = outer.r.previewRing;
    const holes = cutouts.slice(0, -1).map(e => e.r.previewRing);
    const bores = mine.flatMap(e => e.r.previewHoles ?? []).filter(h => h?.r > 0);
    for (const h of bores) holes.push(circleRing(h.x, h.y, h.r));
    let ax, ay;
    if (align === 'holes' && bores.length) { ax = bores[0].x; ay = bores[0].y; }
    else {
      if (align === 'holes') warnings.push(`stack: piece ${layers.length + 1} ("${outer.op.id}") has no hole to line up on — stacked on its outline's center`);
      const xs = ring.map(q => q.x), ys = ring.map(q => q.y);
      ax = (Math.min(...xs) + Math.max(...xs)) / 2; ay = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    layers.push({ id: outer.op.id, ring, holes, ax, ay });
  });
  if (!layers.length) return null;
  // world frame: the stack's footprint in X ∈ [0, W], Z ∈ [0, D] (the box
  // contract the view centers on the stock); a ring point (a, b) of layer k
  // lands at (a − ax + offX, k·t, ay − b + offZ)
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const L of layers) for (const q of L.ring) {
    const X = q.x - L.ax, Z = L.ay - q.y;
    minX = Math.min(minX, X); maxX = Math.max(maxX, X); minZ = Math.min(minZ, Z); maxZ = Math.max(maxZ, Z);
  }
  const offX = -minX, offZ = -minZ;
  const panels = layers.map((L, k) => ({
    id: L.id, thickness,
    rings: [L.ring, ...L.holes],
    sheet: { x: 0, y: 0, rot: 0 },                        // rings are already in the working frame
    world: { origin: [offX - L.ax, k * thickness, L.ay + offZ], u: [1, 0, 0], v: [0, 0, -1] },
    setup: 1, active: true,
  }));
  return { kind: 'stack', align, layers: panels.length, height: panels.length * thickness, box: [maxX - minX, panels.length * thickness, maxZ - minZ], panels };
}

// ---- rolling assembly: a body on wheels, on BOUGHT dowel axles ----------
// recipe.assembly {kind:'rolling'}: the pull toy. The pieces are authored
// as a SIDE VIEW (x along the toy, y up): the body carries one hole per
// axle, each wheel one hole, all sized by the hardware library (bore_hole /
// part `fits`). A piece with two or more dowel holes is a BODY layer
// (several glue up into a thicker body, lined up on their axle holes);
// a piece with one is a WHEEL, and wheels pair onto the axles in pipeline
// order, left axle first. The app then works out what the model must never
// narrate: how long to cut each axle, whether anything can turn, and
// whether the body clears the floor. The dowels are drawn as ghosts — they
// are in the design, not in the board.
export const AXLE_GAP = 1 / 16;        // a washer's worth between wheel and body
export const GROUND_CLEARANCE = 0.125; // less than this and the body drags

function closedPieces(scopes, built) {
  const out = [];
  scopes.forEach((s, si) => {
    if (!s.closed || s.absorbed) return;
    const mine = built.filter(e => e.piece === si);
    const cutouts = mine.filter(e => e.r.previewRing?.length >= 3 && !e.r.rib);
    if (!cutouts.length) return;
    const outer = cutouts[cutouts.length - 1];
    const hw = mine.flatMap(e => e.r.hardwareHoles ?? []);
    const round = mine.flatMap(e => e.r.previewHoles ?? []).filter(h => h?.r > 0);
    for (const h of hw) if (!round.some(b => Math.hypot(b.x - h.x, b.y - h.y) < 1e-4)) round.push(h);
    out.push({ id: outer.op.id, ring: outer.r.previewRing, nested: cutouts.slice(0, -1).map(e => e.r.previewRing), round, hw });
  });
  return out;
}

function buildRollingAssembly(scopes, built, thickness, warnings) {
  const t = thickness;
  const isDowel = (h) => HARDWARE[h.part]?.kind === 'dowel';
  const byXY = (a, b) => (a.x - b.x) || (a.y - b.y);
  const pieces = closedPieces(scopes, built)
    .map(p => ({ ...p, dowels: p.hw.filter(isDowel).sort(byXY) }))
    .filter(p => p.dowels.length);
  if (pieces.length < 2) {
    warnings.push('rolling: a rolling toy needs a body piece and wheel pieces, each with a hole made for the axle dowel (bore_hole with fits) — nothing to assemble yet');
    return null;
  }
  // the body: any piece carrying two or more axle holes. A one-axle toy
  // (a wheelbarrow, a two-wheeled cart) has none, and is told apart by its
  // fit — the first piece, when its hole is the only kind the wheels do
  // not have. Otherwise there is no body yet (still to be drawn, or
  // failed): say so instead of promoting a wheel.
  let body = pieces.filter(p => p.dowels.length >= 2);
  if (!body.length && pieces.slice(1).every(p => p.dowels[0].fit !== pieces[0].dowels[0].fit)) body = [pieces[0]];
  if (!body.length) {
    warnings.push('rolling: there is no body yet — the body is the piece that carries the axle holes (one per axle); the wheels are cut and waiting for it');
    return null;
  }
  const wheels = pieces.filter(p => !body.includes(p));
  const B0 = body[0];
  const axles = B0.dowels.map(h => ({ dx: h.x - B0.dowels[0].x, dy: h.y - B0.dowels[0].y, part: h.part, bodyFit: h.fit, wheels: [] }));
  for (const L of body.slice(1)) {
    const off = axles.filter(a => !L.dowels.some(h => Math.hypot(h.x - L.dowels[0].x - a.dx, h.y - L.dowels[0].y - a.dy) < 0.02)).length;
    if (off) warnings.push(`rolling: body layer "${L.id}" does not carry ${off === axles.length ? 'the' : `${off} of the`} axle holes where "${B0.id}" has them — the layers will not line up on the axles`);
  }
  wheels.forEach((w, k) => {
    const a = axles[Math.floor(k / 2)];
    if (!a) { warnings.push(`rolling: wheel "${w.id}" has no axle left to go on (${axles.length} axle${axles.length > 1 ? 's' : ''} take ${axles.length * 2} wheels)`); return; }
    const h = w.dowels[0];
    const d = w.ring.map(q => Math.hypot(q.x - h.x, q.y - h.y));
    if (h.part !== a.part) warnings.push(`rolling: wheel "${w.id}" is bored for the ${HARDWARE[h.part].name} but its axle hole in the body is for the ${HARDWARE[a.part].name}`);
    a.wheels.push({ piece: w, hole: h, far: Math.max(...d), near: Math.min(...d) });
  });
  // body frame: x, y relative to the first body layer's first axle hole
  const rel = (L) => (q) => ({ x: q.x - L.dowels[0].x, y: q.y - L.dowels[0].y });
  const bodyPts = body.flatMap(L => L.ring.map(rel(L)));
  const bodyMinY = Math.min(...bodyPts.map(q => q.y));
  const n = body.length;
  const length = n * t + 2 * t + 2 * AXLE_GAP;
  const cut = roundUp16(length);
  const report = [];
  for (const [i, a] of axles.entries()) {
    const which = axles.length > 1 ? `axle ${i + 1}` : 'the axle';
    if (a.wheels.length < 2) warnings.push(`rolling: ${which} has ${a.wheels.length} wheel${a.wheels.length === 1 ? '' : 's'} — each axle takes two (one each side of the body)`);
    const wf = a.wheels.map(w => w.hole.fit);
    const wheelsHold = wf.length > 0 && wf.every(f => f === 'snug');
    if (a.bodyFit === 'spin' && !wheelsHold && wf.length) warnings.push(`rolling: on ${which} the wheel holes are a ${wf.find(f => f !== 'snug')} fit — nothing stops a loose wheel sliding off the end. Make the wheel holes fit "snug" (glued to the axle) and let the axle spin in the body`);
    else if (a.bodyFit !== 'spin' && wheelsHold) warnings.push(`rolling: on ${which} nothing can turn — the wheels are snug on the axle and the axle is ${a.bodyFit} in the body. Make the BODY holes fit "spin"`);
    else if (a.bodyFit !== 'spin' && wf.length) warnings.push(`rolling: on ${which} the axle is fixed in the body and the wheels turn loose on it — nothing stops them sliding off the ends. Make the body holes fit "spin" and the wheel holes "snug"`);
    const near = a.wheels.length ? Math.min(...a.wheels.map(w => w.near)) : 0;
    const far = a.wheels.length ? Math.max(...a.wheels.map(w => w.far)) : 0;
    const clearance = a.wheels.length ? bodyMinY - (a.dy - near) : null;
    if (clearance != null && clearance < GROUND_CLEARANCE - 1e-6) {
      warnings.push(`rolling: the body drags — on ${which} the wheels reach ${near.toFixed(2)}" below the axle but the body hangs ${(a.dy - bodyMinY).toFixed(2)}" below it (${clearance <= 0 ? 'the wheels never touch the floor' : `only ${clearance.toFixed(2)}" of clearance`}). Use bigger wheels or put the axle holes lower on the body`);
    }
    report.push({ part: a.part, name: HARDWARE[a.part].name, length: cut, bodyFit: a.bodyFit, wheelFits: wf, wheels: a.wheels.length, clearance: clearance == null ? null : +clearance.toFixed(3), waddle: +(far - near).toFixed(3) });
  }
  // world frame (Y up, the toy standing on y = 0, x along it, z across):
  // wheel | gap | body layers | gap | wheel, the dowel centered through all
  const placed = [];
  const zOff = (cut - length) / 2;
  body.forEach((L, k) => placed.push({ id: L.id, rings: [L.ring, ...L.nested, ...L.round.map(h => circleRing(h.x, h.y, h.r))], sx: -L.dowels[0].x, sy: -L.dowels[0].y, z: zOff + t + AXLE_GAP + k * t, pts: L.ring.map(rel(L)) }));
  for (const a of axles) a.wheels.forEach((w, side) => {
    const sx = a.dx - w.hole.x, sy = a.dy - w.hole.y;
    placed.push({ id: w.piece.id, rings: [w.piece.ring, ...w.piece.nested, ...w.piece.round.map(h => circleRing(h.x, h.y, h.r))], sx, sy, z: zOff + (side ? t + 2 * AXLE_GAP + n * t : 0), pts: w.piece.ring.map(q => ({ x: q.x + sx, y: q.y + sy })) });
  });
  const all = placed.flatMap(p => p.pts);
  const minX = Math.min(...all.map(q => q.x)), maxX = Math.max(...all.map(q => q.x));
  const minY = Math.min(...all.map(q => q.y)), maxY = Math.max(...all.map(q => q.y));
  const panels = placed.map(p => ({
    id: p.id, thickness: t, rings: p.rings,
    sheet: { x: 0, y: 0, rot: 0 },
    world: { origin: [p.sx - minX, p.sy - minY, p.z], u: [1, 0, 0], v: [0, 1, 0] },
    setup: 1, active: true,
  }));
  axles.forEach((a, i) => panels.push({
    id: `axle-${i + 1}`, thickness: cut, bought: true,
    rings: [circleRing(0, 0, HARDWARE[a.part].diameter / 2, 24)],
    sheet: { x: 0, y: 0, rot: 0 },
    world: { origin: [a.dx - minX, a.dy - minY, 0], u: [1, 0, 0], v: [0, 1, 0] },
    setup: 1, active: false,
  }));
  return { kind: 'rolling', bodyLayers: n, wheels: wheels.length, axles: report, axleLength: cut, box: [maxX - minX, maxY - minY, cut], panels };
}

// ---- bought parts → the ingredients list --------------------------------
// Every hole made for a bought part (`hardwareHoles` on a built op) puts
// that part on the list, with what the app can work out about it: a rolling
// assembly's axles get a count and a cut length, a stack's peg its height.
function hardwareIngredients(built, assemblies) {
  const holes = built.flatMap(e => e.r.hardwareHoles ?? []);
  const rolling = assemblies.find(a => a.kind === 'rolling');
  const stack = assemblies.find(a => a.kind === 'stack');
  const out = [];
  for (const part of [...new Set(holes.map(h => h.part))]) {
    const def = HARDWARE[part];
    if (!def) continue;
    const mine = holes.filter(h => h.part === part);
    if (def.kind === 'cord') {
      out.push({ kind: 'hardware', item: def.name, qty: 1, note: `the pull string — about ${def.length}", knotted behind its hole` });
      continue;
    }
    const axles = (rolling?.axles ?? []).filter(a => a.part === part);
    let qty = 1, note;
    if (axles.length) {
      qty = sticksFor(def, axles.map(a => a.length));
      note = `cut ${axles.length} axle${axles.length > 1 ? 's' : ''} ${shopLength(axles[0].length)} long; glue the wheels on and check they will not pull off — a loose wheel is a choking hazard for a child under 3`;
    } else if (stack) {
      note = `a peg through the whole stack is ${shopLength(stack.height)} long, plus whatever a base or handle needs`;
    } else {
      const fits = [...new Set(mine.map(h => h.fit))].join(' / ');
      note = `${mine.length} hole${mine.length > 1 ? 's' : ''} cut for it (${fits} fit) — cut it to the length the design needs`;
    }
    out.push({ kind: 'hardware', item: `${def.name}, ${def.stick}" stick`, qty, note });
  }
  return out;
}

export function runRecipe(recipe, controlValues, fonts, terrains = {}, shop = {}, placeAt = null) {
  const errors = [];
  const stock = recipe.stock;
  if (!recipe.pipeline.length) {
    return { ok: false, errors: ['the recipe has no operations yet — ask for something'], warnings: [], preview: { empty: true } };
  }

  // ---- namespace: controls + derived values, evaluated in order ----
  const bv = buildVars(recipe, controlValues);
  if (bv.error) {
    return { ok: false, errors: [bv.error], warnings: [], preview: { empty: true } };
  }
  const vars = bv.vars;

  const bs = buildShapes(recipe, vars, { defer: true });
  if (bs.error) {
    return { ok: false, errors: [bs.error], warnings: [], preview: { empty: true } };
  }
  // construction geometry for the preview (drawn even when an op fails,
  // so a fit conflict shows WHERE instead of a blank canvas), plus
  // authoring sanity warnings. fit-derived shapes are added as they
  // resolve mid-pipeline, so the array is filled by addOutline.
  const shapeOutlines = [];
  const shapesWarnings = bs.warnings;
  const outlined = new Set();
  const addOutline = (id, sh) => {
    outlined.add(id);
    if (sh.kind === 'undrawn') return;   // no geometry to preview yet
    const rings = sh.kind === 'region'
      ? sh.regions.flatMap(r => [r.outer, ...r.holes])
      : sh.polylines.map(p => p.points);
    shapeOutlines.push({ id, rings, open: sh.kind === 'curve' });
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const ring of rings) for (const q of ring) {
      if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
      if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
    }
    const span = Math.max(maxX - minX, maxY - minY);
    const off = Math.hypot((minX + maxX) / 2, (minY + maxY) / 2);
    // shapes are authored in INCHES around the origin; both mistakes
    // below come from pasting an SVG-viewbox path unscaled. A viewbox
    // path sits ~0.7 spans off-origin; deliberate small offsets pass.
    if (off > Math.max(2, span * 0.5)) {
      shapesWarnings.push(`shape "${id}" is centered ${off.toFixed(1)}" from the origin — prior content centers AT the origin; author shapes around it`);
    }
  };
  for (const [id, sh] of Object.entries(bs.shapes)) addOutline(id, sh);

  const ctx = {
    fonts,
    vars,
    // resolved elevation grids keyed by terrain id ({ grid: {elev, cols,
    // rows}, meta }); terrainSpecs = the recipe's declared references, so
    // an entry can tell "unknown id" from "declared but not fetched yet"
    terrains,
    terrainSpecs: recipe.terrains ?? [],
    shapes: bs.shapes,
    stock: { thickness: stock.thickness },   // W×H not known until content runs
    shop: shop ?? {},
    hardwareFit: fitAdjusts(recipe, shop),   // bought-part fit corrections (app/hardware.mjs)
    safeZ: 0.5,
    rpm: 14000,
    contentBBox: null,
    evalNumber: makeEvalNumber(vars),
  };

  // ---- run each strategy in local coords, growing the content bbox ----
  const built = [];
  let opPieces = 0;   // pieces freed by verbs that free several (rib_lattice)
  const strategyWarnings = [];
  // assembled-view data: an entry (guest furniture) may return `assembly`
  // alongside its ops — flat panels with sheet placements and world poses.
  // Collected op-level and handed to the preview; app/assembly3d.mjs
  // renders it as the parts rising out of the machined board.
  const assemblies = [];
  // setups manifests: an entry whose layout needs several sheets/fixturings
  // returns `setups: { count, current, groups }` — the UI's sheet picker
  // flips the entry's `setup` param through them, one exported file each
  const setups = [];
  // kit manifests: a verb that cuts a KIT OF LOOSE PARTS (linker_logs) has
  // no assembly to preview; it reports what the kit holds instead, for the
  // UI and for the model's second look
  const kits = [];
  // fit coupons cut by this job (fit_coupon): which hole is which size
  const coupons = [];
  // published frames (id → {cx, cy, rot, w, h, ctx}) — see applyFrame above
  const frames = {};
  // framed content's PANEL-LOCAL footprint (pocket / V-carve regions
  // before the frame transform), so the assembled view can draw it as a
  // recess on the posed panel instead of leaving it behind on the board
  const framedMarks = [];
  // the INGREDIENTS LIST — what the shop must have on hand to cut this
  // (see mergeIngredients below): ops contribute sheets and hardware
  const ingredients = [];
  // ---- PIECE SCOPES: a cutout frees a piece and ENDS it ----
  // The ops after a cutout belong to the NEXT piece. Each piece runs in
  // its own content context — content-fit checks, self-sizing and
  // centering defaults read only their own piece — authored about the
  // origin like the first, and layoutPieces() moves any later piece that
  // lands on an earlier one off to the side once the pipeline has run.
  // The first scope IS ctx, untouched: a one-piece recipe behaves exactly
  // as before. A cutout right after a cutout is tried against the closed
  // piece first — enclosing it is nesting (a ring from a disc), not a
  // second piece. Framed ops ride with the piece that published the frame.
  const newScopeCtx = () => ({
    ...ctx, contentBBox: null, contentRings: [], contentOwners: [], priorCutouts: [], opBoxes: [], edgeOps: new Set(), cutoutsAhead: 0,
  });
  const scopes = [{ ctx, closed: false, shapeIds: new Set() }];
  let scope = scopes[0];
  const scopeOfOp = new Map();   // op id → scope index
  // ---- PIECE LAYOUT, incremental: a piece is placed the moment its
  // cutout closes it. Every piece is authored about the origin, so a later
  // piece usually lands ON the first: such a piece slides into a row to
  // the right of everything placed so far (wrapping to a row above when
  // the shop's width is declared); a piece authored clear of the others
  // stays exactly where it was put. The whole piece moves — moves,
  // declared targets, previews, its content record, the shapes it
  // referenced — by one translation (frameTransformers, rot 0), so a
  // later cutout's nesting test sees pieces where they really are and
  // the verifier's footprint-overlap gate, unchanged, still proves that
  // no two kerfs touch.
  const gap = Number.isFinite(recipe.pieceGap) && recipe.pieceGap > 0 ? recipe.pieceGap : 0.5;
  const limits = [shop?.machineW, shop?.materialW].filter(v => v > 0);
  const limitW = limits.length ? Math.min(...limits) - 2 * (recipe.margin ?? 0.375) : Infinity;
  const unionBox = (a, b) => (!b ? a : !a
    ? { ...b }
    : { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) });
  const touches = (a, b) => a.minX < b.maxX + gap && b.minX < a.maxX + gap && a.minY < b.maxY + gap && b.minY < a.maxY + gap;
  const shiftBox = (b, dx, dy) => ({ minX: b.minX + dx, minY: b.minY + dy, maxX: b.maxX + dx, maxY: b.maxY + dy });
  const livePlaced = () => scopes.filter(s => s.placed && !s.absorbed);
  const extent = () => livePlaced().reduce((a, s) => unionBox(a, s.ctx.contentBBox), null);
  const shiftedShapes = new Set();
  // The first row keeps the authored centerline (pieces sit about the
  // origin like the first one). A WRAPPED row has a floor — the top of
  // everything below it plus the gap — and every piece in it stands ON that
  // floor, never centered on a row line: pieces in a set vary in height
  // (a stacked-slice stool's ellipses shrink to a waist and grow again),
  // and a taller piece centered on the row's line reaches down into the
  // row below (21-slice stool, 2026-10-19: slices 11 and 20 overlapped).
  let row = null;   // the overflow row: { minX, maxX, cy | floorY, wrapped }
  const placeScope = (s) => {
    const b = s.ctx.contentBBox;
    if (!b || s.absorbed || s.placed) return;
    s.placed = true;
    const others = livePlaced().filter(o => o !== s);
    if (!others.length || !others.some(o => touches(o.ctx.contentBBox, b))) return;
    const ext = extent();
    const w = b.maxX - b.minX;
    const first = others[0].ctx.contentBBox;
    if (!row) row = { minX: ext.minX, maxX: ext.maxX, cy: (first.minY + first.maxY) / 2, wrapped: false };
    if (!row.wrapped) row.maxX = Math.max(row.maxX, ext.maxX);
    if (row.maxX > row.minX && row.maxX - row.minX + gap + w > limitW) {
      row = { minX: ext.minX, maxX: ext.minX - gap, floorY: ext.maxY + gap, wrapped: true };
    }
    const dx = row.maxX + gap - b.minX;
    const dy = row.wrapped ? row.floorY - b.minY : row.cy - (b.minY + b.maxY) / 2;
    row.maxX = b.maxX + dx;
    const idx = scopes.indexOf(s);
    for (const e of built) {
      if (e.piece !== idx) continue;
      const fe = applyFrame(e.r, { cx: dx, cy: dy, rot: 0 }, e.op.id);
      if (fe) errors.push(`piece ${idx + 1} (op "${e.op.id}"): ${fe.error}`);
      const prev = e.r.pieceShift ?? { dx: 0, dy: 0 };
      e.r.pieceShift = { dx: prev.dx + dx, dy: prev.dy + dy };
    }
    // an assembly this piece published (rib_lattice, furniture) lies where
    // the piece now lies: its sheet poses are additive, the rings stay
    for (const a of assemblies) {
      if (scopeOfOp.get(a.opId) !== idx) continue;
      for (const pn of a.panels ?? []) pn.sheet = { ...(pn.sheet ?? {}), x: (pn.sheet?.x ?? 0) + dx, y: (pn.sheet?.y ?? 0) + dy };
    }
    const mv = (q) => ({ ...q, x: q.x + dx, y: q.y + dy });
    s.ctx.contentBBox = shiftBox(b, dx, dy);
    s.ctx.contentRings = (s.ctx.contentRings ?? []).map(ring => ring.map(mv));
    s.ctx.opBoxes = (s.ctx.opBoxes ?? []).map(ob => ({ ...ob, bbox: shiftBox(ob.bbox, dx, dy) }));
    for (const so of shapeOutlines) {
      if (!s.shapeIds.has(so.id) || shiftedShapes.has(so.id)) continue;
      shiftedShapes.add(so.id);
      so.rings = so.rings.map(ring => ring.map(mv));
    }
  };
  for (const op of recipe.pipeline) {
    const entry = CATALOG[op.strategy];
    if (!entry) { errors.push(`unknown strategy "${op.strategy}"`); continue; }
    const p = resolveParams(entry, op, controlValues, vars, errors, strategyWarnings);
    if (errors.length) break;
    // which piece this op belongs to: any op after a closed piece opens
    // the next one. (A cutout that then encloses earlier pieces whole
    // ABSORBS them — nesting — see below.)
    if (!op.frame && scope.closed) {
      scope = { ctx: newScopeCtx(), closed: false, shapeIds: new Set() };
      scopes.push(scope);
    }
    const sctx = op.frame ? ctx : scope.ctx;
    // fit-derived shapes lower HERE, at first reference: the content
    // machined so far (in THIS piece) is exactly what they must wrap. This
    // must run BEFORE the undrawn gate below — a fit over a not-yet-drawn
    // shape only reveals itself as undrawn once resolved (it sat in
    // `pending`, not in `shapes`, so the gate cannot see it earlier).
    for (const v of Object.values(p)) {
      if (typeof v !== 'string' || !bs.pending.has(v)) continue;
      const e = bs.resolve(v, sctx);
      if (e) { errors.push(`op "${op.id}": ${e.error}`); break; }
    }
    if (errors.length) break;
    // an op whose shape is still waiting on the user's drawing SKIPS, the
    // way a blank optional caption does — the rest of the recipe previews
    // and this op joins in as soon as the outline is sketched
    const undrawn = Object.values(p)
      .map(v => (typeof v === 'string' ? bs.shapes[v] : null))
      .find(sh => sh?.kind === 'undrawn');
    if (undrawn) {
      strategyWarnings.push(`op "${op.id}": waiting on the drawing "${undrawn.drawName}" — sketch it with the Draw “${undrawn.drawName}” button at the top of the panel`);
      continue;
    }
    // framed ops run in the frame's own persistent context: content
    // centers on the panel face, and a second framed op on the SAME
    // panel sees the first as content-so-far (place:"below" stacks
    // panel-locally, exactly like it does on a sign)
    let frame = null;
    if (op.frame) {
      frame = frames[op.frame];
      if (!frame) {
        const have = Object.keys(frames);
        errors.push(`op "${op.id}": no frame "${op.frame}" — ${have.length
          ? `published frames: ${have.join(', ')}`
          : 'the operation that publishes frames (the furniture build) must come BEFORE this one'}`);
        break;
      }
      frame.ctx ??= { ...ctx, contentBBox: null, contentRings: [], contentOwners: [], priorCutouts: [], opBoxes: [], edgeOps: new Set() };
    }
    // who is running: content outlines are attributed to their op, so a
    // refused cutout can name the op that pokes out of it
    const cutoutsAhead = recipe.pipeline.slice(recipe.pipeline.indexOf(op) + 1)
      .filter(o => !o.frame && CATALOG[o.strategy]?.wrapsContent).length;
    const arm = (c) => {
      c.opId = op.id;
      // cutouts still to come after this op: a cutout that is not the last
      // one and cannot enclose the content is a slot, and its refusal says
      // that instead of "enlarge the outline"
      c.cutoutsAhead = cutoutsAhead;
    };
    arm(frame ? frame.ctx : scope.ctx);
    let r = entry.run(p, frame ? frame.ctx : scope.ctx);
    // NESTING: a cutout that encloses earlier finished pieces WHOLE —
    // their content and their outlines — absorbs them into this piece
    // (a ring from a disc; a plate around through-slots cut before it;
    // a tag around the drop-outs it frees). The cutout is re-run against
    // the merged content and only a clean run merges — its own fit check
    // decides. Anything else stays a separate piece, kept clear by the
    // layout below. Returns the merged run's result, or null.
    const tryAbsorb = (victims) => {
      if (!victims.length) return null;
      // the victims' own outlines must sit INSIDE this one with a kerf of
      // clearance — a bbox match is not nesting when the outlines coincide
      // (two identical half-circles each with a label: the fit check
      // passes on the labels alone, and the two kerfs would cut the same
      // path). Cutout rings are the built entries' previewRing.
      const all = [...victims, scope];
      const m = {
        ...scope.ctx,
        contentBBox: all.reduce((a, s) => {
          const b = s.ctx.contentBBox;
          return !b ? a : !a ? { ...b } : { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };
        }, null),
        contentRings: all.flatMap(s => s.ctx.contentRings ?? []),
        contentOwners: all.flatMap(s => s.ctx.contentOwners ?? []),
        priorCutouts: all.flatMap(s => s.ctx.priorCutouts ?? []),
        opBoxes: all.flatMap(s => s.ctx.opBoxes ?? []),
        edgeOps: new Set(all.flatMap(s => [...(s.ctx.edgeOps ?? [])])),
      };
      arm(m);
      const r2 = entry.run(p, m);
      if (r2.error || r2.skip) return null;
      const outer = (r2.ops ?? [r2]).map(s => s.previewRing).filter(Boolean).pop();
      if (!outer) return null;
      const newTool = (r2.ops ?? [r2]).find(s => s.previewRing)?.tool?.diameter ?? 0.25;
      for (const v of victims) {
        for (const e of built) {
          if (!v.ctx.priorCutouts?.includes(e.op.id) || !e.r.previewRing) continue;
          const clearance = (newTool + (e.r.tool?.diameter ?? 0.25)) / 2 + 0.02;
          if (!ringInsideRing(e.r.previewRing, outer, clearance)) return null;
        }
      }
      const si = scopes.indexOf(scope);
      for (const v of victims) {
        v.absorbed = true;
        const vi = scopes.indexOf(v);
        for (const e of built) if (e.piece === vi) e.piece = si;
        for (const [k, val] of scopeOfOp) if (val === vi) scopeOfOp.set(k, si);
        for (const id of v.shapeIds) scope.shapeIds.add(id);
      }
      Object.assign(scope.ctx, { contentBBox: m.contentBBox, contentRings: m.contentRings, contentOwners: m.contentOwners, priorCutouts: m.priorCutouts, opBoxes: m.opBoxes, edgeOps: m.edgeOps });
      return r2;
    };
    const closedPieces = () => scopes.filter(s => s !== scope && s.closed && !s.absorbed && s.ctx.contentBBox);
    if (!frame && entry.wrapsContent && r.error && !scope.ctx.contentBBox) {
      // a cutout with nothing of its own (a self-sizing tag straight after
      // the slots it should surround): before refusing, see whether it is
      // the outline AROUND the earlier pieces
      const r2 = tryAbsorb(closedPieces());
      if (r2) r = r2;
    }
    // a strategy may SKIP itself (blank text on an optional caption):
    // the op contributes nothing, the rest of the pipeline still builds
    if (r.skip) { strategyWarnings.push(`op "${op.id}": ${r.skip}`); continue; }
    if (r.error) { errors.push(`op "${op.id}": ${r.error}`); break; }
    if (!frame && entry.wrapsContent && r.bbox) {
      // the bbox test nominates the pieces this outline encloses whole
      const rb = r.bbox;
      const inside = (a) => a.minX >= rb.minX - 1e-6 && a.minY >= rb.minY - 1e-6 && a.maxX <= rb.maxX + 1e-6 && a.maxY <= rb.maxY + 1e-6;
      const r2 = tryAbsorb(closedPieces().filter(s => inside(s.ctx.contentBBox)));
      if (r2) r = r2;
    }
    if (frame) {
      // panel-local extent accumulates BEFORE the transform (that is what
      // the next framed op on this panel must compose against)
      const lb = r.bbox;
      if (lb) {
        frame.ctx.contentBBox = frame.ctx.contentBBox
          ? {
              minX: Math.min(frame.ctx.contentBBox.minX, lb.minX), minY: Math.min(frame.ctx.contentBBox.minY, lb.minY),
              maxX: Math.max(frame.ctx.contentBBox.maxX, lb.maxX), maxY: Math.max(frame.ctx.contentBBox.maxY, lb.maxY),
            }
          : { ...lb };
        if (lb.maxX - lb.minX > frame.w + 1e-6 || lb.maxY - lb.minY > frame.h + 1e-6) {
          // REFUSED, not warned: thin engraving strokes crossing the
          // panel's own kerf only graze it (under the verifier's sliver
          // tolerance), so the footprint gate alone let a 9" carve on a
          // 6" model seat through (field report 2026-10-19)
          errors.push(`op "${op.id}": the content (${(lb.maxX - lb.minX).toFixed(1)}" × ${(lb.maxY - lb.minY).toFixed(1)}") overflows the "${op.frame}" panel (${frame.w}" × ${frame.h}") — it would cross the panel's own cuts; make it smaller (letterHeight) or mount it on a bigger panel`);
          break;
        }
      }
      const localRegions = [];
      for (const sub of (r.ops ?? [r])) {
        for (const rg of sub.previewRegions ?? []) if (rg?.outer?.length >= 3) localRegions.push({ outer: rg.outer.map(q => ({ x: q.x, y: q.y })) });
        for (const rg of sub.previewVee?.regions ?? []) if (rg?.outer?.length >= 3) localRegions.push({ outer: rg.outer.map(q => ({ x: q.x, y: q.y })) });
      }
      if (localRegions.length) framedMarks.push({ frameId: op.frame, regions: localRegions, depth: Number.isFinite(p.depth) && p.depth > 0 ? p.depth : 0.05 });
      const fe = applyFrame(r, frame, op.id);
      if (fe) { errors.push(`op "${op.id}": ${fe.error}`); break; }
    }
    if (r.assembly) assemblies.push({ opId: op.id, ...r.assembly });
    if (r.setups) setups.push({ opId: op.id, ...r.setups });
    if (r.kit) kits.push({ opId: op.id, ...r.kit });
    if (r.coupon) coupons.push({ opId: op.id, ...r.coupon });
    for (const f of r.frames ?? []) frames[f.id] = { ...f, publisher: op.id };
    for (const ing of r.ingredients ?? []) addIngredient(ingredients, ing, op.id);
    // a catalog verb may lower to SEVERAL machine operations (e.g. a bulk
    // pocket + a smaller-bit rest pass = two tools); each sub-op carries
    // its own tool, moves, and declared target
    // Framed content machines BEFORE its publisher: spliced in ahead of
    // the publisher's first sub-op, though it sits later in the pipeline.
    // Two reasons. The panel is untouched stock under the V-bit, not a
    // tabbed island (a carve posted after the release profiles cut a
    // part held by four 0.08" tabs — field report 2026-10-19). And it is
    // one mount per tool: V-bit, then the endmill for everything else,
    // instead of endmill → V-bit → endmill. Pipeline order is kept among
    // framed ops (each lands after the previous insertion).
    let at = built.length;
    if (frame?.publisher) {
      const i = built.findIndex(e => e.op.id === frame.publisher);
      if (i >= 0) at = i;
    }
    // the piece this op belongs to (framed content: its publisher's)
    const pieceIdx = frame ? (scopeOfOp.get(frame.publisher) ?? 0) : scopes.indexOf(scope);
    if (!frame) scopeOfOp.set(op.id, pieceIdx);
    for (const sub of (r.ops ?? [r])) {
      built.splice(at++, 0, { op, r: sub, piece: pieceIdx });
      for (const w of sub.warnings ?? []) strategyWarnings.push(`op "${op.id}": ${w}`);
    }
    const pctx = scopes[pieceIdx].ctx;
    // a cutout closes the piece: the ops after it are the next one
    if (entry.wrapsContent && !frame) {
      (pctx.priorCutouts ??= []).push(op.id);
      scope.closed = true;
    }
    // a verb that frees SEVERAL pieces itself (rib_lattice): it closes the
    // piece like a cutout, but the count is its own, not the scope's
    if (entry.freesPieces && !frame) {
      scope.closed = true;
      scope.multi = true;
      opPieces += Math.max(0, Math.round(+r.pieces || 0));
    }
    // shapes this piece references move with it when it is laid out
    if (!frame) for (const v of Object.values(p)) if (typeof v === 'string' && bs.shapes[v]) scope.shapeIds.add(v);
    // per-op extents: a pinned tag that no longer contains the content
    // names the op that sticks out
    if (r.bbox) (pctx.opBoxes ??= []).push({ id: op.id, bbox: r.bbox });
    pctx.contentBBox = pctx.contentBBox
      ? {
          minX: Math.min(pctx.contentBBox.minX, r.bbox.minX), minY: Math.min(pctx.contentBBox.minY, r.bbox.minY),
          maxX: Math.max(pctx.contentBBox.maxX, r.bbox.maxX), maxY: Math.max(pctx.contentBBox.maxY, r.bbox.maxY),
        }
      : { ...r.bbox };
    if (!frame && scope.closed) placeScope(scope);
  }
  // shapes resolved mid-pipeline (fit chains) join the construction
  // preview — on failure too, so a bad fit still shows where it landed
  for (const [id, sh] of Object.entries(bs.shapes)) {
    if (!outlined.has(id)) addOutline(id, sh);
  }

  // a trailing open piece (content after the last cutout, or the piece a
  // failure interrupted) is placed too, so the preview never piles it on
  // the first piece
  placeScope(scope);
  const pieces = scopes.filter(s => s.closed && !s.absorbed && !s.multi).length + opPieces;
  const allBBox = extent();
  if (recipe.assembly?.kind === 'stack' && !errors.length) {
    const asm = buildStackAssembly(scopes, built, stock.thickness, recipe.assembly, strategyWarnings);
    if (asm) assemblies.push({ opId: 'assembly', ...asm });
  }
  if (recipe.assembly?.kind === 'rolling' && !errors.length) {
    const asm = buildRollingAssembly(scopes, built, stock.thickness, strategyWarnings);
    if (asm) assemblies.push({ opId: 'assembly', ...asm });
  }
  for (const ing of hardwareIngredients(built, assemblies)) addIngredient(ingredients, ing, 'hardware');
  // engraving mounted on a guest panel rides the panel into its assembled
  // pose: a framed op's local regions become blind pockets on that panel.
  // Frame-local (0,0) is the panel body's center; the panel's rings live
  // in its op frame with the origin at the body's bottom-left corner.
  if (framedMarks.length) {
    for (const a of assemblies) {
      if (!Array.isArray(a.panels)) continue;
      a.panels = a.panels.map((panel) => {
        const marks = framedMarks.filter(m => m.frameId === panel.id);
        const fr = frames[panel.id];
        if (!marks.length || !fr) return panel;
        const shift = (q) => ({ x: +(q.x + fr.w / 2).toFixed(6), y: +(q.y + fr.h / 2).toFixed(6) });
        const extra = marks.flatMap(m => m.regions.map(rg => ({ ring: rg.outer.map(shift), depth: Math.min(m.depth, panel.thickness ?? m.depth), framed: true })));
        return { ...panel, pockets: [...(panel.pockets ?? []), ...extra] };
      });
    }
  }

  if (errors.length || !built.length) {
    // degrade gracefully: the JOB is refused, but the user still gets a
    // picture. Preview whatever built before the failure plus the
    // construction shapes — a fit conflict then shows WHERE.
    // diagnostic extent = built content UNION the shapes section, so a
    // misplaced shape and the content it missed are both in frame
    let bb = allBBox ? { ...allBBox } : null;
    if (shapeOutlines.length) {
      bb ??= { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
      for (const so of shapeOutlines) for (const ring of so.rings) for (const q of ring) {
        bb.minX = Math.min(bb.minX, q.x); bb.maxX = Math.max(bb.maxX, q.x);
        bb.minY = Math.min(bb.minY, q.y); bb.maxY = Math.max(bb.maxY, q.y);
      }
    }
    if (!bb) {
      return { ok: false, errors: errors.length ? errors : ['nothing to machine'], warnings: [...shapesWarnings, ...strategyWarnings], pieces, preview: { empty: true } };
    }
    const margin = recipe.margin ?? 0.375;
    const failStock = {
      w: Math.max(1, bb.maxX - bb.minX + 2 * margin),
      h: Math.max(1, bb.maxY - bb.minY + 2 * margin),
      thickness: stock.thickness,
    };
    const failPlace = {
      x: (failStock.w - (bb.maxX - bb.minX)) / 2 - bb.minX,
      y: (failStock.h - (bb.maxY - bb.minY)) / 2 - bb.minY,
    };
    return {
      ok: false,
      errors: errors.length ? errors : ['nothing to machine'],
      warnings: [...shapesWarnings, ...strategyWarnings],
      pieces,
      preview: { built, placement: failPlace, stock: failStock, shapeOutlines, failed: true },
    };
  }

  // ---- stock auto-sizes to the content: minimum board, quarter-inch
  // rounded, margins included. "Doesn't fit" cannot happen; the user is
  // told the minimum stock they must fixture instead.
  const b = allBBox;
  const w = b.maxX - b.minX, h = b.maxY - b.minY;
  const margin = recipe.margin ?? 0.375;
  const roundQ = (x) => Math.ceil((x - 1e-9) / 0.25) * 0.25;
  // Board sizing + placement, in priority order:
  //   placeAt — SHEET-POSITIONED export (the ledger): the SHEET is the stock
  //             and the design sits at its nested (x,y) so the cut lands in a
  //             free spot, not overlapping earlier cuts. Content is margin-inset
  //             from the reserved footprint's corner.
  //   pinned  — a fixed blank (recipe.stock.width/height); centered within it.
  //   else    — auto-size to the content (the minimum board to fixture).
  const pinned = stock.width > 0 && stock.height > 0;
  let autoStock, placement;
  if (placeAt) {
    autoStock = { w: placeAt.sheetW, h: placeAt.sheetH, thickness: stock.thickness, placed: true };
    placement = { x: placeAt.x + margin - b.minX, y: placeAt.y + margin - b.minY };
  } else if (pinned) {
    autoStock = { w: stock.width, h: stock.height, thickness: stock.thickness, pinned: true };
    placement = { x: (autoStock.w - w) / 2 - b.minX, y: (autoStock.h - h) / 2 - b.minY };
    const needW = w + 2 * margin, needH = h + 2 * margin;
    if (needW > autoStock.w + 0.01 || needH > autoStock.h + 0.01) {
      shapesWarnings.push(`the design needs ${roundQ(needW)}" × ${roundQ(needH)}" but your blank is ${autoStock.w}" × ${autoStock.h}" — shrink the design or use a bigger blank`);
    }
  } else {
    autoStock = { w: roundQ(w + 2 * margin), h: roundQ(h + 2 * margin), thickness: stock.thickness };
    placement = { x: (autoStock.w - w) / 2 - b.minX, y: (autoStock.h - h) / 2 - b.minY };
  }

  // ---- tool table: one entry per distinct tool spec, in first-use order ----
  // With a tool rack declared (shop.toolLibrary — the shared shopbot:tools
  // drawer), a spec that matches a rack bit posts that bit's REAL &Tool
  // number, and a declared shop material derives its feeds/rpm by chipload
  // (ir/tools.js — the same engine the step app runs). Specs the rack lacks
  // get synthetic numbers that dodge EVERY rack number — a rack number means
  // a DIFFERENT bit answers that slot — plus a warning naming the missing
  // bit. No rack at all = plain first-use numbering, exactly as before.
  // A vee matches by included angle (catalog vee specs model the point tip,
  // so their diameters are nominal); flat/ball match by diameter.
  const rackAll = shop?.toolLibrary?.tools ?? [];
  const rackFree = rackAll.filter(t => t.available !== false);
  const matchRack = (spec) => rackFree.find(t =>
    t.kind === (spec.kind ?? 'flat') &&
    (t.kind === 'vee'
      ? Math.abs((t.angleDeg ?? 0) - (spec.angleDeg ?? 0)) <= 1
      : Math.abs(t.diameter - spec.diameter) <= 0.002));
  const taken = new Set(rackAll.map(t => t.number));
  const tools = {};
  const toolNumber = new Map();   // spec key → posted tool number
  const toolFeeds = new Map();    // spec key → chipload-derived feeds
  const toolRationale = [];       // per posted tool: how it was matched + fed
  let synth = 0;
  for (const { r } of built) {
    const key = `${r.tool.name}|${r.tool.diameter}`;
    if (toolNumber.has(key)) continue;
    // a rack bit already claimed by an earlier spec falls through to a
    // synthetic number: two specs sharing one table entry would let one
    // spec's geometry stand in for the other's in the verifier's model
    // a tangential knife is not a rack bit: it hangs beside the spindle and
    // is switched, not mounted, so it never claims or misses a rack number
    const isKnife = r.tool.kind === 'knife';
    const hit = isKnife ? null : matchRack(r.tool);
    let n, fromRack = false;
    if (hit && !(hit.number in tools)) {
      n = hit.number;
      fromRack = true;
      if (shop.material) {
        const rec = recommendFeeds(hit, shop.material, shop.toolLibrary?.machine ?? DEFAULT_MACHINE);
        if (rec) toolFeeds.set(key, rec);
      }
    } else {
      do { synth++; } while (taken.has(synth));
      n = synth;
      if (rackAll.length && !isKnife) {
        shapesWarnings.push(`no ${r.tool.name} in the tool rack — posted as tool ${n}; load that bit (and add it in Machine & tools) before running`);
      }
    }
    taken.add(n);
    toolNumber.set(key, n);
    // kind/angleDeg ride along: the verifier's heightmap check models
    // the cutter (ball/vee/flat) from the tool table entry
    const t = { name: r.tool.name, diameter: r.tool.diameter };
    if (r.tool.kind) t.kind = r.tool.kind;
    if (r.tool.angleDeg) t.angleDeg = r.tool.angleDeg;
    // the verifier checks a knife's steering against these
    if (isKnife) { t.bladeWidth = r.tool.bladeWidth; if (r.tool.maxTurnDeg) t.maxTurnDeg = r.tool.maxTurnDeg; }
    // a rack bit's declared cutting length is its reach for the
    // machinability gate (absent: 4× diameter)
    if (fromRack && hit.maxDepth > 0) t.maxDepth = hit.maxDepth;
    const rec = toolFeeds.get(key);
    if (rec) t.rpm = rec.rpm;   // per-tool TR/S at the toolchange
    tools[n] = t;
    toolRationale.push({
      number: n, name: r.tool.name, diameter: r.tool.diameter,
      kind: r.tool.kind ?? 'flat',
      ...(r.tool.angleDeg ? { angleDeg: r.tool.angleDeg } : {}),
      rackMatch: fromRack,                       // posted under its real &Tool number
      synthetic: !fromRack && rackAll.length > 0, // rack declared but this bit isn't in it
      feeds: rec ?? null,                        // chipload derivation incl. binding
    });
  }

  const job = {
    units: 'in',
    stock: autoStock,
    safeZ: ctx.safeZ,
    spindleSpeed: ctx.rpm,
    tools,
    operations: built.map(({ op, r }) => ({
      name: `${op.id}${r.subName ? ` ${r.subName}` : ''} (${op.strategy})`,
      tool: toolNumber.get(`${r.tool.name}|${r.tool.diameter}`),
      // chipload feeds (shop material + rack match) override the strategy's
      // stock numbers; depth-per-pass stays the strategy's own — it is
      // already baked into the motion
      feedRate: toolFeeds.get(`${r.tool.name}|${r.tool.diameter}`)?.feedRate ?? r.feedRate,
      plungeRate: toolFeeds.get(`${r.tool.name}|${r.tool.diameter}`)?.plungeRate ?? r.plungeRate,
      placement,
      moves: r.moves,
      target: r.target,
      allowOverlap: !!r.allowOverlap,
    })),
  };

  // scoped overlap allowances: an edge treatment derived from shape X
  // may overlap ONLY the ops that cut X free — the verifier still flags
  // it against anything unrelated (the blanket allowOverlap flag is the
  // legacy fallback for edge treatments with no shape lineage)
  built.forEach(({ r: a }, i) => {
    if (!a.edgeScopeRoot) return;
    const names = built
      .map(({ r: b }, j) => (j !== i && b.cutsRoot === a.edgeScopeRoot ? job.operations[j].name : null))
      .filter(Boolean);
    if (names.length) job.operations[i].allowOverlapWith = names;
    else job.operations[i].allowOverlap = true;   // no cutout consumes it (yet) — fall back
  });

  // a shop-scale sanity check: a shape pasted from a 100-unit SVG
  // viewbox comes out 100 INCHES wide, verifies honestly, and previews
  // as a giant blank-looking board — say so. The viewbox lesson only
  // applies when there ARE authored shapes; big furniture is just big.
  if (autoStock.w > 60 || autoStock.h > 60) {
    const hint = recipe.shapes?.length
      ? ' — shapes are authored in INCHES; a path pasted from an SVG viewbox unscaled comes out viewbox-units wide'
      : '';
    shapesWarnings.push(`this part needs a ${autoStock.w}" × ${autoStock.h}" board${hint}`);
  }

  // declared shop limits: the board can be turned to mount it, so either
  // orientation counts. Nesting strategies already pack within ctx.shop;
  // a board that STILL overruns means a single part is bigger than the
  // limit, which no layout can fix — say so instead of exporting a file
  // the user physically cannot run.
  const fitsIn = (W, H) =>
    (autoStock.w <= W + 0.01 && autoStock.h <= H + 0.01) ||
    (autoStock.w <= H + 0.01 && autoStock.h <= W + 0.01);
  if (shop?.machineW > 0 && shop?.machineH > 0 && !fitsIn(shop.machineW, shop.machineH)) {
    shapesWarnings.push(`this cut needs a ${autoStock.w}" × ${autoStock.h}" board but the machine's cutting area is ${shop.machineW}" × ${shop.machineH}" — re-nesting cannot fix a part bigger than the machine; scale the design down or split it into smaller parts`);
  }
  if (shop?.materialW > 0 && shop?.materialH > 0 && !fitsIn(shop.materialW, shop.materialH)) {
    shapesWarnings.push(`this cut needs a ${autoStock.w}" × ${autoStock.h}" board — bigger than the declared ${shop.materialW}" × ${shop.materialH}" material sheets`);
  }

  const composed = composeJob(job);
  // coverage residual is meaningless for line engraving (see engraver notes);
  // gouge/depth/intrusion stay hard errors.
  const report = verifyJob(job, composed, { coverageWarnPct: 100 });
  // the second gate: is the cut physically sound (ir/machinability.js) —
  // bit reach, material met per pass, loose pieces, thin walls. Measured
  // from the placed motion, reported beside the verifier's verdict, never
  // folded into it. MACHINABILITY_LEVELS says which checks refuse a job and
  // which only warn.
  let machinability;
  try {
    machinability = checkMachinability(job, { holdDown: shop?.holdDown, levels: MACHINABILITY_LEVELS });
  } catch (e) {
    // the gate must never take a weave down with it; say so instead
    machinability = { ok: true, errors: [], warnings: [`machinability not checked: ${String(e?.message ?? e).slice(0, 160)}`], ops: [], pieces: [], webs: [], failed: true };
  }

  // ---- why-these-choices: the decision record, accumulated instead of
  // discarded. Every entry is the deterministic evidence behind a choice
  // the job actually posted — strategy why-strings (auto-tool knee, rest
  // passes), the coverage curve, chipload feed derivations with their
  // binding constraint, and how each tool got its posted number. The UI
  // renders this verbatim; nothing here is a model's guess.
  const rationale = {
    material: shop.material ?? null,
    materialLabel: MATERIALS[shop.material]?.label ?? null,
    machine: shop.toolLibrary?.machine ?? null,
    tools: toolRationale,
    ops: built.map(({ op, r }, i) => {
      const key = `${r.tool.name}|${r.tool.diameter}`;
      return {
        name: job.operations[i].name,
        tool: toolNumber.get(key),
        toolName: r.tool.name,
        why: r.why ?? [],
        ...(r.toolCurve ? { toolCurve: r.toolCurve } : {}),
        feedSource: toolFeeds.has(key) ? 'chipload' : 'strategy',
        feedRate: job.operations[i].feedRate,
        plungeRate: job.operations[i].plungeRate,
      };
    }),
  };

  // a job that declared no sheet of its own is cut from the one board
  // the stock auto-sized (or the pinned blank / placed sheet)
  if (!ingredients.some(i => i.kind === 'sheet') && autoStock) {
    addIngredient(ingredients, { kind: 'sheet', thickness: autoStock.thickness, w: autoStock.w, h: autoStock.h, count: 1,
      note: autoStock.pinned ? 'the pinned blank' : autoStock.placed ? 'the current board' : 'minimum board, auto-sized to the content' });
  }

  const result = {
    ok: report.ok && machinability.ok,
    errors: [...report.errors, ...machinability.errors],
    warnings: [...shapesWarnings, ...strategyWarnings, ...report.warnings, ...machinability.warnings],
    report, machinability, job, composed, rationale, ingredients,
    // separate pieces this one run frees (nested cutouts count once)
    pieces,
    preview: { built, placement, stock: autoStock, shapeOutlines, assemblies, setups, kits, coupons },
  };
  if (result.ok) {
    result.sbp = postJobToSbp(job, composed, { title: `Loom — ${recipe.name}` });
    result.gcode = postJobToGcode(job, composed, { title: `Loom — ${recipe.name}` });
  }
  return result;
}
