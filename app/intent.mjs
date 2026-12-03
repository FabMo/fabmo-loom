// The intent layer of the Loom app — the ONLY place an LLM touches the
// pipeline, and it never emits code or motion: it emits recipe-CRUD
// actions, validated here against the catalog, applied to a recipe
// DOCUMENT, and then run through the same generate→verify gate as a
// slider drag. Open intake, narrow fulfillment: anything the catalog
// can't express must arrive on the `declined` channel (that's the gap
// report that grows the catalog).
//
// DOM-free and side-effect-free: usable from tests, the browser app, or
// a future server proxy.

import { snapshotWeave } from './snapshot.mjs';
import { CATALOG, catalogDoc } from './catalog.mjs';
import { expandTemplate } from './shape.mjs';
import { buildVars, buildShapes, ingredientLines } from './runtime.mjs';
import { GLYPHS } from './glyphs.mjs';
import { exemplarBlock } from './exemplars.mjs';
import { HARDWARE, FIT_ADJUST_LIMIT, clampAdjust, hardwareDoc } from './hardware.mjs';

// ---------------------------------------------------------------- schema

export const ACTION_TOOL = {
  name: 'apply_recipe_actions',
  description: 'Apply edits to the Loom recipe document, and/or decline out-of-scope requests.',
  input_schema: {
    type: 'object',
    properties: {
      observed: {
        type: 'array',
        description: 'ONLY when a picture is attached and this call builds from it: 4–10 short notes naming the CONCRETE features seen in the picture that the geometry below follows — pose, proportions, which parts are visible, where each marking / window / opening / detail sits and roughly how big. Write these FIRST; the actions must follow them, and the second look checks the cut against them.',
        items: { type: 'string' },
      },
      summary: { type: 'string', description: 'One sentence, user-facing, of what was done (and what was declined).' },
      claims: {
        type: 'object',
        description: 'What this job PHYSICALLY delivers — the app checks every field against the recipe and refuses what it cannot substantiate (the verifier cannot see these). Fill it on every call that builds.',
        properties: {
          faces: { type: 'string', enum: ['top', 'both'], description: '"top" = one face, one setup — every Loom job. "both" claims the back face is machined too: there is no flip or second setup in the catalog, so it is refused — decline back-face work instead.' },
          pieces: { type: 'integer', description: 'how many separate finished pieces ONE run of this job frees from the board — each needs its own cutout op, and a cutout ends its piece (the ops after it are the next piece; furniture_design counts its panels, rib_lattice its ribs). 0 = engraving only, nothing cut free. A run never yields more than its cutouts: "24 numbered fronts" from ONE text control is 1 piece per run, re-run with the control; six different ornaments, each with its own cutout, are 6.' },
          parts: {
            type: 'array', description: 'each distinct KIND of piece by name with the cutout op that frees it — a "plug"/"insert"/"mating part" named here without such an op is refused',
            items: { type: 'object', properties: { name: { type: 'string' }, opId: { type: 'string' } }, required: ['name', 'opId'] },
          },
          dataSource: { type: 'string', enum: ['none', 'land-elevation', 'user-file'], description: 'terrain_relief carves public LAND elevation tiles. Underwater depth / bathymetry / lake-bottom data does NOT exist here — never promise it; decline it.' },
          mating: { type: 'boolean', description: 'true claims two pieces are made to FIT each other (an inlay plug in its pocket, a hand-authored tenon in a mortise). Only the furniture verbs (furniture_design, furniture_assembly) produce mating parts; any other mating claim is refused.' },
        },
      },
      actions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['set_name', 'set_thickness', 'add_control', 'set_control', 'remove_control', 'set_derived', 'remove_derived', 'set_shape', 'remove_shape', 'set_terrain', 'remove_terrain', 'set_assembly', 'remove_assembly', 'set_hardware_fit', 'add_operation', 'set_operation', 'remove_operation'] },
            name: { type: 'string', description: 'set_name: the new recipe/app name' },
            thickness: { type: 'number', description: 'set_thickness: the stock material thickness, inches (through-cuts use it)' },
            control: {
              type: 'object', description: 'add_control / set_control',
              properties: {
                id: { type: 'string' }, type: { type: 'string', enum: ['text', 'number', 'choice'] },
                label: { type: 'string' }, default: {},
                min: { type: 'number' }, max: { type: 'number' }, step: { type: 'number' },
                options: {
                  type: 'array', description: 'choice controls only: the selectable values',
                  items: {
                    type: 'object',
                    properties: { value: { type: 'string' }, label: { type: 'string' } },
                    required: ['value'],
                  },
                },
              },
            },
            operation: {
              type: 'object', description: 'add_operation / set_operation',
              properties: {
                id: { type: 'string' },
                strategy: { type: 'string' },
                params: { type: 'object', description: 'literal values, or {"ctrl":"controlId"} bindings' },
                after: { type: 'string', description: 'optional op id to insert after (add_operation)' },
                frame: { type: 'string', description: 'mount this operation INSIDE a frame published by an EARLIER operation (a furniture panel id like "seat"): the content is authored panel-local — it centers on that panel\'s face, place/posX/posY compose within the panel — and rides the panel wherever it nests, at any rotation. Omit for ordinary shared-frame operations.' },
              },
            },
            assembly: {
              type: 'object', description: 'set_assembly: how the SEPARATE PIECES of this job go together once cut, for the assembled 3D preview (the pieces rise out of the board and stack up). kind "stack": the pieces stack in PIPELINE ORDER, bottom piece first, one stock thickness per layer — glued-up/laminated slices (a stacked-slice stool, a contour-layer topographic model), rings on a peg. align "holes" (default): each piece\'s FIRST bore hole lines up on the stack axis (the dowel); "center": the outlines are centered on each other (no holes needed). kind "rolling": a body on wheels on bought dowel axles (a pull toy) — see the BOUGHT PARTS rule; the app pairs the wheels onto the axle holes, works out the axle cut length and checks that it rolls. Pieces freed by cutouts only — furniture_design previews its own assembly.',
              properties: {
                kind: { type: 'string', enum: ['stack', 'rolling'] },
                align: { type: 'string', enum: ['holes', 'center'] },
              },
            },
            hardware: {
              type: 'object', description: 'set_hardware_fit: this shop\'s FIT CORRECTION for one bought part, after the user tried their real dowel in a fit coupon (or measured it). adjust is inches added to EVERY hole cut for that part: (the coupon hole that fit − the coupon\'s current hole) × the coupon step — hole 4 of a coupon whose current hole is 3 at 0.005" steps is +0.005; hole 2 is −0.005. A measured dowel: its measured diameter minus the nominal one.',
              properties: {
                part: { type: 'string', description: 'hardware-library id, e.g. "dowel-1/4"' },
                adjust: { type: 'number', description: 'inches, −0.03 … +0.03; 0 clears the correction' },
              },
            },
            terrain: {
              type: 'object', description: 'set_terrain: a real-world terrain reference, resolved and fetched by the app in the user\'s browser (never by you). Give a place-name query (geocoded on first weave) OR an explicit lat/lng box for precise regions. Referenced by terrain_relief\'s terrain param.',
              properties: {
                id: { type: 'string', description: 'the name (letters/digits/_)' },
                query: { type: 'string', description: 'place-name search, e.g. "Grand Canyon" — the app geocodes it and pins the resolved box into the recipe' },
                south: { type: 'number', description: 'explicit region instead of query: south latitude, degrees' },
                west: { type: 'number', description: 'explicit region: west longitude, degrees' },
                north: { type: 'number', description: 'explicit region: north latitude, degrees' },
                east: { type: 'number', description: 'explicit region: east longitude, degrees' },
              },
              required: ['id'],
            },
            derived: {
              type: 'object', description: 'set_derived: a named intermediate value, usable as {id} in any expression',
              properties: {
                id: { type: 'string', description: 'the name (letters/digits/_, not a control id)' },
                expr: { type: 'string', description: 'arithmetic over controls and EARLIER derived ids, e.g. "r - t/2" (+ - * / parens, floor ceil round abs sqrt min max)' },
              },
              required: ['id', 'expr'],
            },
            shape: {
              type: 'object', description: 'set_shape: named geometry in the SHARED frame (inches, {arithmetic} allowed), referenced by ops via shape/along params. Give a path, an asset, a drawing (draw — the user sketches it in the app), a glyph, OR exactly one derivation over EARLIER shapes: inset/outset (offset), band (edge band: outset by overrun minus inset by width — whole-rim rabbets, frames), union/difference/intersect, fit (self-sizing around content), around (self-sizing rounded rect around content — no base shape), pattern (repeat one cell into a grid or a ring).',
              properties: {
                id: { type: 'string', description: 'the name (letters/digits/_)' },
                path: { type: 'string', description: 'SVG path "d" string; coordinates are INCHES centered on the origin (rescale viewbox paths yourself — a 0..100 box would be a 100-inch part). y points DOWN, exactly as in an SVG file: a point with NEGATIVE y is ABOVE the origin and reads as the TOP of the piece. This is the OPPOSITE of posX/posY, "at" and feature positions, which are y-UP — so a stake, handle, leg or tail that must hang BELOW text or another feature needs POSITIVE y in the path, and anything that must match an op placed with posY: p sits at path y = -p; {arithmetic} of controls/derived allowed' },
                open: { type: 'boolean', description: 'path only: true = an open CURVE (for hole patterns along it), false/absent = a closed outline' },
                asset: {
                  type: 'object', description: 'derive the shape from an UPLOADED SVG asset: its filled artwork, welded and centered on the origin (strokes/text/images inside the file are skipped)',
                  properties: {
                    of: { type: 'string', description: 'the asset name exactly as listed under UPLOADED ASSETS' },
                    width: { type: 'string', description: 'target width in INCHES — a number or {arithmetic} of controls (bind a size control so the user can scale it); omit width AND height to use the file\'s own declared physical size' },
                    height: { type: 'string', description: 'target height, inches; width alone keeps aspect, both stretch' },
                    posX: { type: 'string', description: 'shift the placed artwork right (+) / left (−), inches or {arithmetic}; default centered on the origin' },
                    posY: { type: 'string', description: 'shift the placed artwork up (+) / down (−), inches or {arithmetic}' },
                  },
                  required: ['of'],
                },
                draw: {
                  type: 'object', description: 'the shape the USER SKETCHES in the app (a Draw “<name>” button appears at the top of the panel for it; mouse or tablet stylus): identical to asset once drawn, but it may be authored BEFORE any drawing exists. Use this whenever the outline is hand-drawn, traced, or has to differ per person/per part. Ops referencing it simply skip until the drawing is made, so author the whole recipe in one pass; redrawing it re-weaves everything that references it.',
                  properties: {
                    of: { type: 'string', description: 'the name the drawing will be saved under — pick a short descriptive one ("outline", "tag"); the app pre-fills it in the draw dialog, so it does NOT need to already exist' },
                    width: { type: 'string', description: 'target width in INCHES — a number or {arithmetic} of controls; omit width AND height to keep the drawing at the size it was sketched' },
                    height: { type: 'string', description: 'target height, inches; width alone keeps aspect, both stretch' },
                    posX: { type: 'string', description: 'shift the placed drawing right (+) / left (−), inches or {arithmetic}; default centered on the origin' },
                    posY: { type: 'string', description: 'shift the placed drawing up (+) / down (−), inches or {arithmetic}' },
                  },
                  required: ['of'],
                },
                glyph: {
                  type: 'object', description: 'derive the shape from a BUILT-IN signage glyph (see GLYPH LIBRARY) — standard symbols, no upload needed',
                  properties: {
                    of: {
                      anyOf: [
                        { type: 'string' },
                        { type: 'object', properties: { ctrl: { type: 'string' } }, required: ['ctrl'], additionalProperties: false },
                      ],
                      description: 'the glyph id (see GLYPH LIBRARY), OR {"ctrl":"id"} bound to a "choice" control whose option VALUES are glyph ids — that gives the user a glyph DROPDOWN that re-lowers the sign live when switched',
                    },
                    width: { type: 'string', description: 'target width in INCHES — a number or {arithmetic} of controls (bind a size control so the user can scale it); default 3' },
                    height: { type: 'string', description: 'target height, inches; width alone keeps the glyph\'s aspect' },
                    posX: { type: 'string', description: 'shift the placed glyph right (+) / left (−), inches or {arithmetic}; default centered on the origin' },
                    posY: { type: 'string', description: 'shift the placed glyph up (+) / down (−), inches or {arithmetic} — a sign\'s glyph usually sits ABOVE its text' },
                  },
                  required: ['of'],
                },
                inset: { type: 'object', properties: { of: { type: 'string' }, by: { type: 'string', description: 'inches or {arithmetic}' } }, required: ['of', 'by'] },
                outset: { type: 'object', properties: { of: { type: 'string' }, by: { type: 'string' } }, required: ['of', 'by'] },
                band: { type: 'object', description: 'edge band hugging a shape\'s whole outline', properties: { of: { type: 'string' }, width: { type: 'string', description: 'band width into the shape, inches or {arithmetic}' }, overrun: { type: 'string', description: 'overhang past the edge, inches (default 0; use ~0.05 for edge treatments)' } }, required: ['of', 'width'] },
                union: { type: 'array', items: { type: 'string' }, description: 'shape ids to merge' },
                difference: { type: 'array', items: { type: 'string' }, description: 'first shape minus the rest' },
                intersect: { type: 'array', items: { type: 'string' } },
                fit: {
                  type: 'object', description: 'derive a SELF-SIZING outline: the base shape scaled uniformly about the origin until everything machined BEFORE the first op that references this shape clears its edge by margin. THE way to put content inside a shaped outline (a name in a heart) — never guess the shape\'s absolute size',
                  properties: {
                    of: { type: 'string', description: 'the base shape id — authored at any convenient size but CENTERED ON THE ORIGIN (only its center matters; fit supplies the size)' },
                    margin: { type: 'string', description: 'clearance between content and the shape edge, inches or {arithmetic} — bind it to a control, like tag_cutout\'s buffer' },
                  },
                  required: ['of'],
                },
                pattern: {
                  type: 'object', description: 'REPEAT an earlier shape into a grid or a ring — ONE authored cell becomes a whole checkerboard, honeycomb, or ring of marks. NEVER author repeated cells one by one (dozens of hand-written copies overrun your response budget and the build dies half-written): author one cell centered on the origin, pattern it, and pocket/cut/bore-along the PATTERN shape. Grid mode: cols × rows copies spaced dx/dy center-to-center, staggerX shifts every other row (checkerboard = one square, 4 cols × 8 rows, dx twice the square, staggerX one square; honeycomb = staggered hexes). Ring mode: count copies on a circle of radius (hour marks, bolt-pattern decorations). Patterning an open curve concatenates the copies (rows of hole-lines for bore_hole along).',
                  properties: {
                    of: { type: 'string', description: 'the base shape id (one cell), authored CENTERED ON THE ORIGIN' },
                    cols: { type: 'string', description: 'grid: columns, a number or {arithmetic} (default 1)' },
                    rows: { type: 'string', description: 'grid: rows, a number or {arithmetic} (default 1)' },
                    dx: { type: 'string', description: 'grid: column spacing center-to-center, inches or {arithmetic} (required when cols > 1)' },
                    dy: { type: 'string', description: 'grid: row spacing center-to-center, inches or {arithmetic} (required when rows > 1)' },
                    staggerX: { type: 'string', description: 'grid: shift EVERY OTHER row right by this much, inches or {arithmetic} — checkerboards and honeycombs (default 0)' },
                    count: { type: 'string', description: 'ring: number of copies, evenly spaced around the circle (giving count/radius selects ring mode)' },
                    radius: { type: 'string', description: 'ring: circle radius to the copy centers, inches or {arithmetic}' },
                    startDeg: { type: 'string', description: 'ring: angle of the first copy in degrees (default 90 = top; counter-clockwise)' },
                    spin: { type: 'boolean', description: 'ring: rotate each copy so its authored "up" faces outward from the center (default false = copies keep their orientation)' },
                  },
                  required: ['of'],
                },
              },
              required: ['id'],
            },
            id: { type: 'string', description: 'remove_control / remove_derived / remove_operation / set_*: the target id' },
          },
          required: ['kind'],
        },
      },
      declined: {
        type: 'array',
        description: 'Requests (or parts of requests) the catalog cannot fulfill.',
        items: {
          type: 'object',
          properties: {
            what: { type: 'string', description: 'the specific thing asked for' },
            why: { type: 'string', description: 'which capability is missing' },
          },
          required: ['what', 'why'],
        },
      },
      stance: {
        type: 'object',
        description: 'The DESIGN STANCE this build takes (every call that builds something new): the idiom you chose for the piece, why it suits THIS ask, and the two concrete decisions that followed from it. A stance is a hypothesis about the user, stated so they can argue with it — it rides into the recipe and the why-these-choices panel.',
        properties: {
          idiom: { type: 'string', description: 'the design idiom, named in your own words (a style, a tradition, a maker\'s sensibility, a mood) — chosen for this ask, not from any fixed list' },
          why: { type: 'string', description: 'one clause: why this idiom suits this ask' },
          decisions: { type: 'array', items: { type: 'string' }, description: 'exactly two concrete design decisions the idiom produced (a proportion, an overhang or inset, a foot or corner treatment, exposed vs hidden joinery, a handle, an edge, a texture, text placement) — each a short phrase naming the control or feature it became' },
        },
        required: ['idiom', 'why', 'decisions'],
      },
      suggest: {
        type: 'array',
        description: 'Two or three suggested NEXT prompts — shown as clickable chips under this turn. Each is the FULL sentence the user would type, aimed at THIS recipe after these actions, and doable with the listed strategies (never suggest what you would have to decline). Use ___ where the user supplies their own value ("carve ___ in the seat"). MANDATORY: if any action added a feature the user did not ask for (a design move — e.g. a grab handle), one suggestion must offer to change or remove that feature, so the move is visible as a choice. After a decline, suggest the concrete path forward you named in the summary (draw it, upload the SVG).',
        items: { type: 'string' },
      },
    },
    required: ['summary', 'actions', 'declined'],
  },
};

// ------------------------------------------------------- grounding prompt

// The design-stance rule (exported so tools/synth-probe/stance-ab.mjs can
// A/B the prompt with and without it). Deliberately names NO idioms: a
// list of examples anchored the model on its first two entries in the
// 2026-10-05 A/B (11 of 20 builds "Scandinavian"); the model knows far
// more idioms than any list, and the point is a genuine choice per ask.
export const STANCE_RULE = `- DESIGN STANCE (every build): before authoring, COMMIT to a design idiom for this piece — choose it for THIS ask (the object, who uses it, where it lives) from everything you know about how makers have approached such things, and name it in your own words; never default to the proportions of the worked examples in the catalog docs, and do not reach for the same idiom every time. Let TWO concrete decisions follow from it (overall proportion, overhang or inset, foot or corner treatment, exposed vs hidden joinery, a handle or cutout, an edge or texture, text placement) and build them. Fill the stance field (idiom, why, the two decisions), name the two decisions in the summary so the user can push back on them, and make one suggest chip offer the same piece in a different idiom.`;

// The recipe as shown to the model: asset payloads (base64 images, svg
// text) are replaced by a byte count — they would drown the prompt and the
// model has no use for the bytes (it references assets by name/id only).
export function promptRecipeView(recipe) {
  if (!recipe.assets?.length) return recipe;
  return {
    ...recipe,
    assets: recipe.assets.map(a => ({ ...a, data: `<${a.data?.length ?? 0} chars omitted>` })),
  };
}

// When the user attached a picture (a photo, rendering or sketch of what
// they want): the model's eyes, with the division of labour spelled out —
// the picture decides WHAT and in what proportion, the text decides the
// numbers. Same stance as the furniture app's Weave box.
// The phone page has no sketch dialog: a `draw` shape authored there is a
// size slider with nothing behind it and a job that verifies without the
// drawing (2026-10-24: a sign's melon illustration became a dangling
// "Melon drawing width" control). Say so, and the likeness is a decline.
const NO_DRAW_RULE = `- THIS CLIENT CANNOT DRAW: the user is on the phone page, which has no sketch dialog — NEVER author a shape with "draw" here (there would be no Draw button, only a dead slider and a job that silently omits it). A hand-drawn likeness, illustration or logo is a decline on this client; say in its "why" that the full Loom app on a computer can take a sketch of it (or an SVG), and build the rest.`;

// A likeness FROM A PHOTO is not the freehand likeness the rule above
// refuses: with the subject in view the model can name what makes it
// recognizable and draw from those notes (2026-10-24: a grazing cow from a
// USDA photo, notes-first, verified first try on 2 of 2 Opus samples —
// the big shoulder patch where the photo has it; the text-only "bull"
// decline that wrote the rule stands, since nothing is in view there).
const PHOTO_LIKENESS_RULE = `- A LIKENESS FROM THE PICTURE: when the subject the user wants IS IN THE ATTACHED PICTURE (an animal, a vehicle, a building, a person's silhouette, a plant), the likeness rule's "never freehand" does NOT apply — you can see it. Work in two steps in ONE call: first fill "observed" with the concrete features that make THIS subject recognizable (its pose; the line of its back, neck, roof, hull; which legs, wheels, windows, doors are visible and where; the tail, ears, chimney, mast; where each marking or opening sits and roughly how big), THEN author the geometry from those notes, not from a generic idea of the subject. The outline is ONE closed set_shape path in inches centered on the origin (25–60 smooth segments, C/Q béziers and lines; no feature or gap narrower than the bit can cut — merge near and far legs into sturdy masses; nothing dangling thin), cut with shape_cutout; markings, spots, windows, doors and siding are pocket_shape ops on their own set_shape paths placed where the picture has them, at least 0.5" across, 0.3" inside the outline, never overlapping each other — a marking INSIDE another marking (an eye in a dark patch, a pane in a window) is a HOLE in the outer one: set_shape difference {of: outer, minus: inner}, pocket the difference, not both. The observation of your build includes a PICTURE OF THE CUT rendered by the app from the real geometry: on the second look, compare it with the photo as a stranger would — is the pose right, the proportions, the big marking in the right place — and fix the outline or a marking that reads wrong, saying what you changed. Say in the summary that the likeness was drawn from the photo's features and name the three strongest.`;

// Brian, 2026-11-14: "the photo-to-cutout things are mostly going to be for
// fun ... We're not looking for an anatomically correct dog -- we're just
// turning a moment into a piece of wood which is already a funny concept
// anyway." The likeness rule above was written to beat the blob; this one
// sets its spirit for the user's own snapshot: character over accuracy, and
// no apologising for low fidelity (q_832250e1's summary spent a paragraph
// on "where it falls short"). The cut limits and the verifier are untouched.
const PLAY_RULE = `- THE SPIRIT OF A PHOTO CUTOUT: a likeness cut from the user's own snapshot is for FUN — a moment turned into a piece of wood, which is already a funny idea, so lean into it. Aim for CHARACTER, not anatomy: play up what makes this one itself (the topknot, the flop of an ear, the tilt of the head, the lifted paw, the nose in the leaves), simplify everything else boldly, and keep the pose and mood of the moment even where a textbook side view would be more correct. Nobody is checking it against a breed standard. On the second look, fix what makes the piece lifeless, unreadable or uncuttable — not what merely makes it inexact; do not sand a lively drawing back toward a generic one. In the summary, do not apologise for low fidelity or list where it falls short of the photo: say what you played up, in a line with some warmth, and what the user can ask you to change. This loosens the DRAWING only: the bit-size, spacing and one-piece limits stand exactly as written, and a picture of a thing to BUILD (furniture, a sign, a plan) keeps the accuracy the FROM A PICTURE rule asks for.`;

// The user's own photo is a moment, not a specimen. Field turn q_832250e1
// (2026-11-14, a poodle standing in fallen leaves): the model noticed the
// leaves and built a bare silhouette. Brian: "it might have been fun and
// whimsical to have some leaves in the carving" — Loom is a way of
// expressing yourself, not a clipart catalog. So ONE thing from the scene
// rides along, authored in the model's own hand and built so it also makes
// the piece sturdier (ground joined under the feet). Only for a picture the
// USER attached: a fetched reference photo's background is somebody else's
// scene and stays out (see the subject reference notes).
const SETTING_RULE = `- A TOUCH OF THE SETTING (a likeness from the user's OWN picture): their photo is a moment, not a specimen — the dog was standing in fallen leaves, the cat on a windowsill, the tractor in tall grass, the boat on a ripple of water. When the picture shows something like that under, around or beside the subject, write it as one of your "observed" notes and bring ONE such thing into the piece, drawn as simply and as much in your own hand as the subject itself. Build it so it helps the cut: GROUND under the subject is part of the SAME closed outline, joined along the feet, wheels or hull (a low drift of leaves with a few points breaking its top edge, tufts of grass, a sill, a wave) — it gives thin legs a base and lets the piece stand; small things lying ON that ground (two or three leaves, a ball, a bowl) are pocket_shape accents on their own paths under the same size and spacing limits as markings, or bumps in the outline. Never a loose scrap that would be cut free on its own, never the whole backdrop, and never a person, lettering, a sign, a logo or a brand that happens to be in the frame. Keep it secondary: the subject must still read first at arm's length. Skip it when the scene is bare (a studio shot, a plain floor), when the picture is a thing to BUILD (furniture, a sign, a plan) rather than a subject to portray, or when the user asked for just the outline. Name the touch in the summary as your own addition from the photo, and make one suggest chip offer the piece without it.`;

const PICTURE_RULE = `- FROM A PICTURE: the user attached an image of what they want. Read it like a shop designer handed a photo and a tape-measure note. The PICTURE decides kind, structure and proportion (a 5-bay cube unit two rows high; a plaque with a name over a symbol; a bench with a stretcher). The TEXT decides the numbers — perspective makes pixel measurement worthless, so never derive a dimension from the picture when the user stated one; use it for RATIOS scaled to the stated size, and when nothing is stated choose real-world sizes and SAY in the summary that they are guesses. Reinterpret into this catalog, don't transcribe: a dowelled or face-framed cabinet becomes a furniture_design in tenoned panels; add what the picture hides but the piece needs (a back, a stretcher) and name the addition in the summary. A recognizable likeness, a logo or lettering style in the picture still cannot be traced from it (the likeness rule above holds — offer draw or an SVG upload); turned legs, carved or profiled moulding, upholstery and hardware go to declined, but a SILHOUETTE is not freeform: a shaped side (a chair or bench side with its wing, arm and legs, a bracket, a scrolled apron) is a panel "outline" of a dozen points and arcs traced from the picture's side view, and rounded corners, coved feet, arched aprons and toe kicks, scalloped shelf fronts, cloud-lift rails and ROUND or OVAL tops are corner cuts with "arc", edge "profiles" and a panel "shape" — but a FLAT band, face frame or plinth where the picture shows moulding or a base is furniture_assembly's trim / face_frame / plinth (build it and say so). LETTERING IN THE PICTURE (a sign, plaque, menu board, label, house number): transcribe it line by line in reading order and keep the SAME LINE BREAKS — one text op per written line with the same words on it, never merging two lines into one or splitting one in two; keep the relative letter sizes (a headline twice the body stays twice) and the sign's ORIENTATION — a sign taller than wide must weave into a board taller than wide, so size the letters (the longest line sets the width) and the gaps so the text block has the picture's proportion; the observation reports the board's proportion against the picture's, and a mismatch on a single sign is yours to fix on the second look. Finish the summary with one line starting "Assumed:" listing every number or part you guessed, specific enough to check with a tape measure.`;

// ------------------------------------------------------- prompt routing
//
// Most asks need a fraction of the strategy documentation: a sign never
// reads the furniture compiler's 40,000 characters, a bracket never reads
// the plank kit's 14,000. The catalog is split into a CORE every request
// gets (text, shapes, holes, pockets, cutouts, the flat part) and SHELVES
// that ride only when the ask points at them — picked from the words of
// the ask, the strategies already in the recipe and the worked examples
// chosen for it, with no model call. A shelf left out is still LISTED by
// name with what it makes, and the model can pull it mid-turn with
// read_docs, so a wrong pick costs one round trip, not the build.
// OFF unless the caller asks (runIntentLoop `route`).
const RIB_RULES = `- A RIB / WAFFLE / EGG-CRATE FORM (flat ribs standing in two directions, slotted into each other — a "sliced" stool, lamp body, vase, plinth, sculpture base) is ONE rib_lattice op, never hand-authored cutouts: describe the form as profile stations of width × depth against height, pick ribsX/ribsY, bind height and the counts to controls. It frees every rib itself (claims.pieces = ribsX + ribsY) and previews its own assembly (no set_assembly). Its waist limit is in its doc: when it refuses, use fewer ribs or soften the waist and say so.
- A SLICED / RIBBED CHAIR, ARMCHAIR, LOUNGE CHAIR, BENCH or SOFA SECTION — and ANY ask for a cushioned, upholstered, padded or "comfortable" chair in wood (a wingback, a club chair, a reading chair) — is ONE rib_chair op, never hand-authored side panels or a furniture_design: give the SIDE SILHOUETTE as outline points (y up from the floor, z from the back, like profile_chair, arcs for the wing sweep and rolled arm), flag the seat, the back's front and the arm tops with "slats":true, bind width / ribs / slatSpacing to controls (claims.pieces = ribs + slats, read the count from the observation). It frees every rib and slat itself and previews its own assembly (no set_assembly, no cutouts). Dropped-slat warnings name where the silhouette is too thin — thicken the material behind that surface and say so.`;
const HARDWARE_RULE = `- BOUGHT PARTS (the hardware library): a design may lean on a few STOCK parts from any hardware store, and that is NOT a decline — an axle, a peg, a pin, a handle rail is a DOWEL; a pull string is CORD. The one rule: a bought part is only ever CUT TO LENGTH, never shaped — everything else is still cut from the sheet. The library is exactly:
${hardwareDoc()}
A hole that takes one is bore_hole with fits + fit, or a part circle feature {x, y, fits, fit, depth:"through"}: the app sizes the hole, lists the part under INGREDIENTS and works out how long to cut it. Never type a dowel hole's diameter yourself, never state a cut length the observation did not give you, and never promise hardware the library lacks (bearings, screws, magnets, metal rod, hinges — decline that item by name).
A ROLLING TOY (pull toy, car, truck, train car, anything on wheels) is set_assembly {kind:"rolling"} plus pieces authored as a SIDE VIEW — x along the toy, y UP — in this order: (1) the BODY: a part whose outline is the side profile, with one circle feature per axle {fits:"dowel-1/4", fit:"spin", depth:"through"} placed LOW (a toy 6" long or more wants 3/8" axles). One 3/4" layer stands; from thinner stock author the SAME body two or three times in a row — identical layers glue up on the axles. (2) the WHEELS, two per axle, left axle's pair first: each a part {outline:"circle", diameter, features:[{shape:"circle", x:0, y:0, fits:<the same dowel>, fit:"snug", depth:"through"}]}. The axle spins in the body and the wheels are glued to it — the other way round they slide off. A wheel must reach at least 1/4" below the body: wheel radius > (axle hole's height above the body's lowest edge) + 0.25. A wheel hole moved off-centre (x: 0.15) makes the toy WADDLE as it rolls — a good offer for an animal. A pull-string hole is a feature {fits:"cord-1/8", depth:"through"} at the nose — never a plain diameter, or the cord is missing from the ingredients and you would be narrating hardware the app did not list. The app pairs wheels to axles, cuts the axles to length and reports any "rolling:" problem (it drags, nothing turns) — fix those on the second look. The RECOGNIZABLE rule still governs the body's outline. For anything a small child will handle, the summary says in one short sentence: glue the wheels, round the edges, use a child-safe finish.
FIT: store dowels are rarely their nominal size. When a design glues anything to a dowel and CURRENT RECIPE has no hardwareFit for it, one suggest chip offers the test strip ("Cut a test strip for my 1/4\" dowel first") — that is a fit_coupon op as its own piece, and it may ride along in the same job as the first piece when the user asks. When the user says which coupon hole fit (or gives a measured diameter), answer with set_hardware_fit; every hole for that part re-sizes itself.`;
const KIT_RULE = `- LINKER LOGS / PLAY PLANKS / a plywood LOG-CABIN, FORT or CONSTRUCTION-PLANK BUILDING SET (flat planks notched on both long edges that cross-lap into each other — Bill Young's Linker Logs) is ONE linker_logs op, never hand-authored cutouts and never a furniture verb: leave its planks list at the default for a standard set (50 planks on one 4×8 of 1/2" plywood), set_thickness to the plywood the user names (the notch width follows it), leave toolDiameter and reliefDiameter at 0 so the bit is sized to the planks (name the bit the observation reports — the user has to load it; set a diameter only when the user names their bit), bind sets to a control, and bind setup too when the observation reports more than one sheet. Its ANGLE CONNECTORS (connectors [{angle, count}] — notched ring segments that hold two planks at 15°, 30°, 45° or any angle up to about 70°) are part of the same op: add them when the user asks for connectors, angled or round walls, or a pitched roof (Bill's connector sheet is 12 each at 15, 30 and 45), and tell the user their angle labels are scored with a V-bit before the cut — a tool change — unless you set labelToolDiameter to the cutting bit or labels false. It frees every piece itself (claims.pieces = the piece count in the observation's kit line, planks plus connectors) and is a KIT OF LOOSE PARTS with no assembled view. A STRUCTURE that is stacked rectangular boxes — a tower, a skyscraper's massing with its setbacks, a stepped pyramid, a fort or keep, a hall or temple with several spires, twin towers on a podium — is the SAME op with tiers [{w, d, courses}] (footprints in grid cells, bottom to top; several tiers may stand on the same one with "on", a clear cell apart; see its doc): it cuts exactly the planks that structure needs and shows it assembled, so claims.pieces is the count in the observation's tower line. This is massing from numbers, not a freehand outline, so the likeness rule does not block it: for a NAMED building, take the tier proportions from the picture when one is attached or from dimensions the user states; with neither they are YOUR ESTIMATE — say so in the summary. Its SKYLINE is a tier's "top": give the tier(s) nothing stands on top {shape, height, count?} — "spire", "dome", "ogee", "crown" (terraced arches: the Chrysler Building's), "crenellation" or "steps" — picked from that vocabulary and sized by number (height above the plank, from the picture's proportion or the user's words), never traced; name the top you chose in the summary. Everything else a building wears — windows, columns, statues, arches in the walls, a needle finer than a spire, anything round or sloped in the massing itself — is still declined by name: the stepped block form and its top are what is built. Report the height and footprint the observation gives, never ones you intended. A structure that is not stacked rectangles (a round tower, a dome, a pitched roof, a bridge, a particular castle plan) is still a loose kit plus that structure under declined.`;
const TERRAIN_SECTION = `\n\nTERRAIN (real-world elevation carving): set_terrain {id, query:"<place name>"} stores a REFERENCE — the app geocodes it and downloads public elevation tiles IN THE USER'S BROWSER on the next weave (you never fetch or invent elevation data), then pins the resolved lat/lng box and metadata into the recipe. Reference it from terrain_relief's terrain param. Once resolved, the terrain entry in CURRENT RECIPE carries meta (center lat/lng, elevation range, place name) — when the user wants coordinates CARVED on the piece, prefer those resolved numbers over memory; on the first turn (before any weave) your best-knowledge coordinates are fine and can be corrected after resolution. The classic terrain plaque, in full — NOTE: no coordinates anywhere (never posX/posY plaque text onto a terrain; you cannot know rendered text widths — the plaque param places the pad): add_control {id:"place", type:"text", default:"Grand Canyon"}; set_terrain {id:"land", query:"Grand Canyon"}; vcarve_text text:{ctrl:"place"} letterHeight 0.5 (default position); vcarve_text "36.06°N 112.14°W" letterHeight 0.3 place:"below" (stacks under the name); terrain_relief terrain:"land" width 10 plaque:"sw" (the terrain rectangle positions itself so the text's flat pad sits in the lower-left corner); tag_cutout buffer 0.4 LAST. For a precise region ("the stretch of coast from X to Y") give set_terrain an explicit south/west/north/east box instead of a query.`;
const QR_RULE = `- A QR CODE (a scannable code for a menu, a website, wifi, a payment or review link) is ONE qr_code op: you give the TEXT the code carries and the app generates and pockets the real module grid — never draw a code from squares, never decline it as "a hand-drawn code would not scan", and never leave an empty well "to glue a printed code into" unless the user asks for that. The text must be the USER'S: when they gave the link, use it exactly. When they did not (or said it is in a photo, on their phone, "our menu code") you cannot read a code out of a picture and must not invent their link: add a text control (label "Link the code opens") with an obvious placeholder default like "https://example.com/your-menu", bind qr_code's text to it, and say plainly in the summary that the code shown is a PLACEHOLDER — they must type their own link before cutting. Size: leave size at 0 (the smallest the bit cuts cleanly) unless they named one; a caption ("SCAN FOR MENU") goes below it with place:"below" like any stacked sign, and the cutout comes last. Pass on the op's warning: fill the pockets dark and test with a phone.`;
export const SHELVES = {
  codes: {
    has: (k) => k === 'qr_code',
    rules: QR_RULE,
    blurb: 'QR CODES — a real, scannable code generated from a link or text and pocketed into the surface: a menu plaque, a wifi sign, a product tag, a review or payment link',
    words: /\b(qr|q\.r\.|qrcode|scan\w*|scannable|barcode|wifi|wi-fi|url|link|website|web ?site|menu code)\b/i,
  },
  furniture: {
    has: (k) => /^furniture_/.test(k),
    blurb: 'FLAT-PANEL FURNITURE and BOXES from panels with real joinery (tenons, dadoes, box joints): cabinets, bookcases, shelves, nightstands, dressers, desks, tables, benches, stools, chairs from a side profile, crates, totes and toolboxes, with drawers, doors, face frames and plinths; also a small A-frame house',
    words: /\b(furniture|nightstand|bookshel\w*|bookcase|shel(f|ves|ving)|cabinet\w*|cupboard|drawers?|dresser|chest|bench\w*|desk|tables?|stools?|chairs?|rocker|cubb\w+|wardrobe|closet|racks?|hutch|sideboard|credenza|vanity|crates?|toolbox|totes?|box(es)?|carcass|plinth|stands?|house|cabin|a-?frame|birdhouse|dollhouse|planter|bed|doors?|caddy|organi[sz]er|bins?|step|joinery|tenons?|dado\w*|pedestal|console|locker|trunk|hamper|feeder|kennel|shed|enclosures?|case|housing|flat-?pack\w*|knock-?down|holders?|risers?|lectern|panels|walls?|legs|frames?|tabbed|lid|display|assembl\w*|towers?|cornhole|ramp|tilted|sloped?|lean\w*|angled|easel|3d|free-?standing|standing|upright|fold\w*|hinged?|compartments?|dividers?|brackets?|slots? together|slot-together|interlocking)\b/i,
  },
  kits: {
    has: (k) => k === 'linker_logs',
    rules: KIT_RULE,
    blurb: 'LINKER LOGS — a notched-plank building set (log-cabin / fort / construction planks, with angle connectors), and STACKED-BLOCK STRUCTURES built from those planks: a tower, a skyscraper\'s massing, a stepped pyramid, a fort or keep, with a spire, dome or crenellated top',
    words: /\b(linker|lincoln|logs?|log-?cabin|planks?|fort\w*|towers?|skyscraper|pyramid|castle|keep|temple|spires?|cathedral|building|buildings|skyline|construction|kit|playset|ziggurat|pagoda|lighthouse|monument|landmark|architecture|architectural|massing)\b/i,
  },
  ribs: {
    has: (k) => k === 'rib_chair' || k === 'rib_lattice',
    rules: RIB_RULES,
    blurb: 'RIB / WAFFLE / EGG-CRATE forms (flat ribs slotted together in two directions: a sliced stool, lamp body, vase, plinth, sculptural solid) and SLICED / RIBBED SEATING (a chair, armchair, lounge, bench or sofa section built from parallel profile ribs — the answer to any cushioned, upholstered or "comfortable" chair)',
    words: /\b(ribs?|ribbed|waffle|egg-?crate|sliced?|slices|lattice|interlock\w*|lounge\w*|armchair|sofa|couch|upholster\w*|cushion\w*|padded|comfortable|comfy|chairs?|stools?|bench\w*|seat\w*|lamp\w*|vase|sculpt\w*|plinth|pedestal|organic|contoured?|curvy|3d|solid|form)\b/i,
  },
  terrain: {
    has: (k) => k === 'terrain_relief',
    section: TERRAIN_SECTION,
    blurb: 'TERRAIN RELIEF — carve the real elevation of a named place (a mountain, a canyon, a coastline, a lake\'s surroundings) from public elevation data, as a plaque or map',
    words: /\b(terrain|topo\w*|relief|elevation|mountains?|mount|mt|lakes?|bathymetr\w*|contours?|maps?|island|canyon|valley|coast\w*|rivers?|volcano|peaks?|range|ridge|park|landscape|hills?|glacier|bay|fjord|crater|summit|geograph\w*|trail)\b/i,
  },
  texture: {
    has: (k) => k === 'texture_text' || k === 'texture_field',
    blurb: 'CARVED TEXTURES — a surface pattern (waves, ripples, flutes, scales, dimples and more) carved inside letters or filling a shape, a panel or the background around other content',
    words: /\b(textur\w*|patterns?|patterned|flut\w*|waves?|wavy|rippl\w*|knurl\w*|dimpl\w*|stippl\w*|hammered|scal(e|es|ed|loped)|weave|woven|basket\w*|carved|carving|background|rough\w*|tactile|grippy|bumpy|bumps|surface|ribbed|fancy|decorat\w*|ornate|rustic|bark|stone|brick|hatch\w*|quilted)\b/i,
  },
};
// shelves that exist on THIS deployment (the furniture shelf is all guests)
const shelfNames = () => Object.keys(SHELVES).filter(n => Object.keys(CATALOG).some(k => SHELVES[n].has(k)));
const shelfOf = (strategy) => Object.keys(SHELVES).find(n => SHELVES[n].has(String(strategy ?? ''))) ?? null;

// Which shelves an ask needs — no model call. Returns an array (possibly
// empty: the core alone), or null for "send everything": a picture decides
// the kind of thing, so a picture turn is never routed.
export function pickShelves({ utterance = '', recipe = null, image = null, exemplars = null } = {}) {
  if (image) return null;
  const names = shelfNames();
  const picked = new Set();
  const text = String(utterance ?? '');
  for (const n of names) if (SHELVES[n].words.test(text)) picked.add(n);
  // what is already built stays documented: a refinement turn edits it
  for (const op of recipe?.pipeline ?? []) { const n = shelfOf(op.strategy); if (n) picked.add(n); }
  if ((recipe?.terrains ?? recipe?.terrain ?? []).length) picked.add('terrain');
  // the worked examples chosen for this ask are a second opinion on its kind
  for (const ex of exemplars ?? []) for (const a of actionList(ex)) { const n = shelfOf(a?.operation?.strategy ?? a?.strategy); if (n) picked.add(n); }
  const out = names.filter(n => picked.has(n));
  return out.length === names.length ? null : out;
}

// the full documentation of one shelf, as read_docs returns it
export function shelfDoc(name) {
  const sh = SHELVES[name];
  if (!sh) return '';
  return [`STRATEGIES (${name}):\n${catalogDoc(sh.has)}`, sh.section ? sh.section.trim() : '', sh.rules ? `RULES for these:\n${sh.rules}` : ''].filter(Boolean).join('\n\n');
}
const otherStrategies = (hidden) => `\n\nOTHER STRATEGIES (real and available on this machine; their documentation is NOT loaded on this turn — call read_docs with the shelf name BEFORE you build anything one of them covers, and never decline, or improvise a substitute from the strategies above, for something on this list):\n${hidden.map(n => `- shelf "${n}" (${Object.keys(CATALOG).filter(k => SHELVES[n].has(k)).join(', ')}): ${SHELVES[n].blurb}`).join('\n')}`;
export const READ_DOCS_TOOL = {
  name: 'read_docs',
  description: 'Fetch the full documentation (params, rules, worked examples) of one shelf of strategies listed under OTHER STRATEGIES. Call it before building with a strategy whose documentation is not shown. It changes nothing; afterwards call apply_recipe_actions.',
  input_schema: { type: 'object', properties: { shelf: { type: 'string', description: 'the shelf name exactly as listed under OTHER STRATEGIES' } }, required: ['shelf'] },
};
export const MAX_READS = 3;         // read_docs calls per user turn

export function buildSystemPrompt(recipe, shop = {}, { hasImage = false, canDraw = true, reference = null, measure = false, ladder = false, subjects = false, shelves = null } = {}) {
  // shelves: null = every strategy documented (the prompt as it always was);
  // an array = prompt routing — only those shelves are documented in full,
  // the rest are listed by name with read_docs to fetch them
  const hidden = Array.isArray(shelves) ? shelfNames().filter(n => !shelves.includes(n)) : [];
  const routed = hidden.length > 0;
  const on = (name) => !hidden.includes(name);
  // reference: 'offer' — find_reference rides on this request; 'attached' —
  // the app already fetched one (the rule then points at its notes)
  // 'subject' — the attached reference is a photograph for a LIKENESS
  // (opt-in `subjects`): the photo-likeness rule rides with it
  const referenceRule = reference === 'offer' ? `\n${REFERENCE_RULE}${subjects ? `\n${SUBJECT_RULE}` : ''}`
    : reference === 'attached' ? `\n${REFERENCE_ATTACHED_RULE}`
    : reference === 'subject' ? `\n${SUBJECT_ATTACHED_RULE}\n${PHOTO_LIKENESS_RULE}` : '';
  // the user's declared physical limits (app settings, not the recipe) —
  // grounding the model in what the shop can actually cut turns "make it
  // fit my machine" from a guess into arithmetic
  const shopBits = [];
  if (shop?.machineW > 0 && shop?.machineH > 0) shopBits.push(`the machine's cutting area is ${shop.machineW}" × ${shop.machineH}"`);
  if (shop?.materialW > 0 && shop?.materialH > 0) shopBits.push(`material comes as ${shop.materialW}" × ${shop.materialH}" sheets`);
  const shopRule = shopBits.length
    ? `\n- THE USER'S SHOP (from their settings — physical facts, not preferences): ${shopBits.join('; ')}. Strategies that lay parts out honor these limits automatically on every weave, splitting a layout into several setups when it needs them. A SINGLE part bigger than the machine or the sheet cannot be cut by any layout — offer a smaller design or a scale model (a strategy with a model/scale param) instead of pretending it fits.`
    : '';
  // a pinned blank (recipe.stock.width/height) is a HARD footprint for THIS
  // design — the board is that exact piece, not grown to the content
  const st = recipe.stock;
  const blankRule = (st.width > 0 && st.height > 0)
    ? `The user has PINNED A BLANK — a real piece ${st.width}" × ${st.height}" × ${st.thickness}". The WHOLE design (content + margins) MUST fit inside ${st.width}" × ${st.height}", and every cut depth must stay within the ${st.thickness}" thickness. Design to this exact piece; you cannot enlarge the board, so a part that overruns it is a fail — make it smaller or fewer/tighter elements.`
    : `Stock WIDTH and HEIGHT are AUTO-SIZED from the content (plus margins) and shown to the user as the minimum board they need — you cannot and need not set them.`;
  const assetSection = recipe.assets?.length
    ? `\n\nUPLOADED ASSETS (embedded in the recipe document; reference by NAME, never by content — the bytes are not shown to you):\n${recipe.assets.map(a => `- "${a.name}" (${a.kind}${a.width ? `, ${a.width}×${a.height}px` : ''})`).join('\n')}
An SVG asset IS usable as a shape: set_shape with asset {of: "<name>", width: <inches or {arithmetic}>} lowers the file's FILLED artwork to a closed outline in the shared frame (strokes, text, and embedded images inside the file are skipped with warnings). Reference that shape id from shape_cutout (cut the logo out), pocket_shape (recess it), or bore_hole's along (holes around its outline). Bind width to a size control when the user might rescale it. A raster IMAGE (png/jpeg photo) is NOT usable: if the user asks to carve/engrave/trace one, DECLINE that part — what: the image use, why: "raster image carving is not in the catalog yet; the upload is stored for when it arrives" — and still apply the rest of the request.`
    : '';
  const glyphSection = `\n\nGLYPH LIBRARY (built-in signage symbols, the AIGA/DOT set — no upload needed; set_shape with glyph {of: "<id>", width: <inches or {arithmetic}>} lowers one to a closed outline exactly like an SVG asset, then pocket_shape recesses it or shape_cutout cuts it out):\n${GLYPHS.map(g => `- "${g.id}" — ${g.blurb}`).join('\n')}
GLYPH DROPDOWN: to let the user SWITCH the symbol, first add a "choice" control whose option VALUES are glyph ids (label them nicely) and bind glyph.of to it: add_control {id:"symbol", type:"choice", default:"men", options:[{value:"men",label:"Men"},{value:"women",label:"Women"},{value:"restroom",label:"All-gender"},{value:"accessible",label:"Accessible"}]} then set_shape {id:"fig", glyph:{of:{ctrl:"symbol"}, width:2}}. Offer the glyphs relevant to the sign. Create the control BEFORE the set_shape.
SIGN LAYOUT — pipeline order is MACHINING order, NOT position: every text/glyph/braille element defaults to the SAME spot (centered on the content so far) and they OVERLAP unless you stack them. To stack a sign vertically, set place:"below" on each element after the top one — it drops that element a gap beneath everything machined so far, with NO coordinates to compute. Top-to-bottom = pipeline order. Pick the SPECIFIC glyph: a men's room sign is glyph "men" + text "Men"; women's is "women"; only an all-gender/family restroom uses "restroom". SIGN TEXT IS EDITABLE: bind the visible text AND the braille to text controls so the user can retype them — and when the braille says the same thing as the visible sign text, bind BOTH to the SAME control (ADA wants them identical, and one edit then updates both). A men's sign, in full: add_control {id:"label", type:"text", default:"Men"}; set_shape fig = glyph {of:"men", width:2}; pocket_shape shape:"fig" (the glyph, on top); vcarve_text text:{ctrl:"label"} place:"below" (drops under the glyph); braille_text text:{ctrl:"label"} place:"below" (same control — braille tracks the text); tag_cutout last (the plaque). Only reach for posX/posY when the user wants a specific off-center position.`;
  return `You edit a "recipe" — the declarative document behind a small CNC app. The user speaks; you emit recipe actions via the apply_recipe_actions tool. You NEVER write code, G-code, or toolpaths: strategies below do the machining and an independent verifier gates every export.

${routed ? 'AVAILABLE STRATEGIES (documented in full below — MORE exist, see OTHER STRATEGIES):' : 'AVAILABLE STRATEGIES (the complete list — nothing else exists):'}
${catalogDoc(routed ? (k) => !hidden.some(n => SHELVES[n].has(k)) : null)}${routed ? otherStrategies(hidden) : ''}${assetSection}${glyphSection}${on('terrain') ? TERRAIN_SECTION : ''}

RULES:
- Only these strategies and their listed params. A request needing anything else (raster images/photos, other fonts, STL models, rotated text, ROUNDED-over edges — chamfer cuts a flat 45° face, not a roundover...) goes on the declined channel with what+why. Partial fulfillment is good: apply what you can, decline the rest.
- Quantities a user would tweak (their text, letter height, tag buffer...) should be BOUND to controls ({"ctrl":"id"}), creating the control if needed with a sensible label/default/min/max. One control may feed several ops. A param that picks from a fixed set (the font) binds to a "choice" control whose options are the allowed values (use the ids as values and friendlier labels).
- Params marked bindable are the usual candidates; other params are usually literals. EVERY number param accepts a plain number, a {"ctrl":"id"} binding, or an arithmetic string over control/derived ids — "{slotW/2}" or bare "slotW/2" (a slot's cornerRadius, a ring's diameter, a hole count). Arithmetic is + - * / ( ) plus floor() ceil() round() abs() sqrt() min(a,b) max(a,b); use floor/round where a whole number is wanted (count: "floor((w - 2)/spacing) + 1"). The param's own min/max still clamp the result.
- Operation order is machining order: engraving, pockets, dishes, and holes first, any cutout (tag_cutout, disc_cutout, shape_cutout) LAST — the cutout frees the part. A hole positioned "above"/"corners" etc. must come BEFORE the cutout so the tag wraps around it.
- A FLAT PART WITH HOLES, SLOTS, POCKETS OR COUNTERBORES (a jig, fence, plate, bracket, base, tray, panel, enclosure face, game board) is ONE part op: give its outline and list its features, each a shape at a depth, and the app plans the machining — nesting, bores versus pockets, bit sizes, order, tabs. Prefer it over hand-sequencing pocket_shape / bore_hole / a cutout whenever the piece is mostly such features: a counterbore is two circles at one center (shallow wide, through narrow), a T-slot or keyhole is two overlapping slots at different depths, an edge notch is a through feature that crosses the outline — none of which you could author as separate ops without overlap errors. Still use the op-level strategies for what a part does not hold: text and V-carving (place those ops BEFORE the part), textures, dishes, terrain, chamfered rims, holes spaced along a curve, and anything fitted around content (tag_cutout, fit).
- SEVERAL SEPARATE PIECES IN ONE JOB (a set of ornaments, stacking rings, puzzle pieces, lift-out letters beside their tray) is NOT a decline: a cutout frees a piece and ENDS it, so write the pieces one after another — each piece's content ops, then its own cutout — all authored about the origin exactly as if each were alone (a stacking ring = bore_hole then disc_cutout; the next ring = bore_hole then disc_cutout again). The app lays the pieces out side by side and verifies the whole board; claims.pieces counts them. Do NOT pin pieces apart with posX/posY to avoid each other, and do not fall back to "one piece per run, pick it with a control" unless the user asks for that. When the pieces GLUE UP INTO ONE OBJECT — stacked or laminated slices (a sliced stool, a vase, a contour-layer topo model), rings that go on a peg — also set_assembly {kind:"stack"}: the assembled preview then shows the pieces rising from the board and stacking up in pipeline order, one stock thickness per layer, lined up on each piece's first hole (align "center" when there are no holes). Author the BOTTOM piece first, and give every slice its dowel hole.${on('ribs') ? `\n${RIB_RULES}` : ''}${on('kits') ? `\n${KIT_RULE}` : ''}${on('codes') ? `\n${QR_RULE}` : ''}
${HARDWARE_RULE}
- A GEOMETRIC or SYMBOLIC outline the catalog does not name (ellipse, star, heart, arch, hexagon, shield, arrow, cloud, chevron, crescent, gear, cross, simple leaf…) is NOT a decline: check the GLYPH LIBRARY first — a standard signage symbol (restroom figures, wheelchair access, stairs, first aid…) comes from there, never hand-drawn. Otherwise AUTHOR it yourself as an SVG path via shape_cutout (or pocket_shape with shape "custom") — the path authoring rules are in shape_cutout's doc. (But NOT a recognizable likeness — see the next rule.)
- A RECOGNIZABLE, REPRESENTATIONAL subject is the ONE kind of outline you must NEVER freehand: a specific animal (a bull, an eagle), a person or face, a vehicle, a building, a brand/team LOGO, the map of a real place. You author outlines from a handful of geometric primitives, and a likeness needs visual detail you cannot see — so a hand-drawn one is a blob that passes every toolpath check yet looks nothing like the subject, which is WORSE than nothing (a naive user just sees a bad drawing and gets frustrated). DECLINE that part — what: the drawing (e.g. "a bull outline"); why: "I build shapes from geometry (circles, stars, hearts, arches), so I can't reliably freehand a recognizable bull — it would come out as a blob." Then in the SUMMARY, give the real paths forward AND head off the wrong one: the user can DRAW it themselves (set_shape draw — see the DRAWN SHAPES rule; best when they have the picture in their head, not in a file) or UPLOAD the artwork as an SVG or image (set_shape asset) — either becomes a shape, and a name inside it or a cutout of it then composes normally — while MORE DESCRIPTION WILL NOT HELP, because you don't turn words into pictures; the outline has to come from their hand or a file. Never author a substitute blob to seem helpful: if the likeness is the whole point (a cutout OF the bull), decline the AUTHORED shape and offer the drawn one. The line: if recognizing it would take more than a few arcs/béziers, or leans on detail you can't see, don't author it — a drawn or uploaded outline beats a bad one you invented.
- DRAWN SHAPES — a HAND-DRAWN, sketched, traced, or tablet/stylus outline is NOT a decline: set_shape draw {of:"<name>", width:…} is an outline the USER sketches in the app (authoring it puts a Draw “<name>” button at the top of the panel; mouse or tablet pen), and it is an ordinary shape from then on — shape_cutout of it, pocket_shape it, bore_hole along it, fit content inside it. Size it with width (uniform), or with maxWidth + maxHeight to scale the sketch down evenly until it just fits that box (aspect kept — the right sizing when the part must stay within a window, like a 3.5×2.5 badge). Author it EVEN THOUGH NOTHING IS DRAWN YET: the ops referencing it skip with a "waiting on the drawing" note while the rest of the recipe (typed text, controls, other cutouts) previews normally, and the moment the user draws, everything referencing it weaves. So build the WHOLE app in one pass and say in the summary which name to draw. Redrawing under the same name re-weaves every op that uses it — that is the PER-PERSON / per-part shape input (each nametag its own drawn outline, same typed-name machinery). Prefer draw over declining whenever the outline lives in the user's hand rather than in a file; prefer an SVG asset when they already have the file; prefer a glyph or an authored path when it's a standard symbol or plain geometry.
- A shape whose OWN dimensions must be adjustable ("an arch with adjustable thickness and radius") is also NOT a decline: write {arithmetic} of number-control ids inside the path with width/height 0 — the arch example is in shape_cutout's doc. Such dimensions (band thickness, radius…) are recipe controls; set_thickness is ONLY for the stock material.
- Name intermediate values ONCE with set_derived (e.g. m = "r - t/2", innerR = "r - t") and write {m}, {innerR} everywhere — do this whenever an expression would repeat across params or operations. Derived values may reference controls and earlier derived ids; they are recomputed on every slider move.
- Define geometry ONCE with set_shape and reference it by id: closed outlines feed shape_cutout's shape param / pocket_shape's shape param; open curves (open: true) feed bore_hole's along param. Shapes live in the SHARED frame and re-lower on every slider move. CRITICAL: shape coordinates are INCHES, CENTERED ON THE ORIGIN (where prior content like engraved text centers). NEVER paste an SVG-viewbox path unscaled — a heart in a 0..100 box becomes a 100-INCH part 50 inches off-center. A 3" heart spans roughly -1.5..1.5 around the origin; rescale and re-center the coordinates yourself (or use {arithmetic} of a size control) before authoring the path. The parametric arch app in full: derived inner="r-t", mid="r-t/2"; shape arch = "M {-r} 0 A {r} {r} 0 0 1 {r} 0 L {inner} 0 A {inner} {inner} 0 0 0 {-inner} 0 Z"; shape centerline (open) = "M {-mid} 0 A {mid} {mid} 0 0 1 {mid} 0"; ops: bore_hole along "centerline" count 5, then shape_cutout shape "arch".
- Shapes can also be DERIVED from earlier shapes instead of authored: inset/outset {of, by} (offset), band {of, width, overrun} (a band hugging the whole outline — frames, whole-rim rabbets and ledges: pocket the band with edgeTreatment true before the cutout of the same base shape), union/difference/intersect [ids], fit {of, margin} (self-sizing, below), around {margin, cornerRadius} (self-sizing rounded rect, below), pattern {of, …} (repeat one cell — below). Derivations are computed geometry — prefer them over re-authoring offset outlines by hand.
- A REPEATED layout — a checkerboard, a honeycomb, rows of identical cells, a ring of marks — is NOT a decline, and must NEVER be authored cell-by-cell: author ONE cell as a shape centered on the origin, derive set_shape pattern from it, and pocket/cut the pattern shape. (Hand-writing dozens of copies overruns your response budget and the build dies half-written — one cell + one pattern is always the move.) Chess board in full: control "sq" (square size, default 2); shape "cell" = path "M {-sq/2} {-sq/2} L {sq/2} {-sq/2} L {sq/2} {sq/2} L {-sq/2} {sq/2} Z"; shape "darks" = pattern {of:"cell", cols:"4", rows:"8", dx:"2*sq", dy:"sq", staggerX:"sq"}; ops: pocket_shape shape "darks", then tag_cutout LAST (buffer 0 hugs the board). Clock hour marks: one tick shape, pattern {of:"tick", count:"12", radius:"4.5", spin:true}, pocket it before the disc_cutout — and size the radius so the patterned content FITS the disc. Overlapping copies weld into one outline, so patterns make grilles and lattices too. A pattern of plain HOLES still wants bore_hole (along a shape, or at centers) — pattern is for shaped cells.
- Content INSIDE a shaped outline ("engrave a name and cut it out as a heart") is a FIT, not a guess: author the base outline at any convenient size CENTERED ON THE ORIGIN, then set_shape tag = fit {of: base, margin: m} and cut/pocket THAT. fit scales the base uniformly (about the origin) until everything machined before the referencing op clears its edge by margin — so a longer name simply makes a bigger heart, exactly like tag_cutout's buffer. Bind margin to a control; put the content operations FIRST in the pipeline. Never size such a shape with a fixed width — a width the user's text has outgrown is a fit conflict.
- around {margin, cornerRadius} is fit's sibling for when NO base outline should scale: a snug rounded RECTANGLE around everything machined before the referencing op (tag_cutout's geometry as a derivable shape you can compose). Its signature use is FIXED-SIZE content over a FIXED-SIZE outline: when a shape must keep its size (a drawn sketch held to a card window with maxWidth/maxHeight) and the text must keep ITS size too, neither may scale — so cut union [sketch, aroundRect] instead. Whenever the sketch already contains the text the rectangle is swallowed and invisible; when it doesn't (a long name over a skinny sketch), the text carries its own rounded tab into the cutout and the job still verifies, instead of failing the fit check or growing something the user pinned.
- Give every authored shape the controls a user would naturally grab, and pick the shape's OWN parameters over generic stretch: an arch gets radius and band thickness, a rounded shape gets its corner radius, a star gets inner/outer radius. Organic outlines (hearts, shields, leaves) distort badly under independent width/height — give them ONE uniform size control, or better, fit + a margin control when content sits inside. Independent width/height stretch is right only for boxy shapes (plaques, frames, rectangles).
- A RABBET / ledge / stepped edge along a cutout's edge is also NOT a decline: whole-rim = a band-derived shape pocketed with edgeTreatment true; a PARTIAL edge (one side only) = a pocket_shape "custom" band you author hugging that edge — the recipe is in pocket_shape's doc.
- Content ON A PART of a larger build ("carve EMMA in the bench seat") is NOT a decline when an operation publishes FRAMES (furniture_design publishes each panel id): put the content op AFTER the publisher with "frame": "<panel id>" on the OPERATION (not in params). Framed content authors panel-local — it centers on the panel face; place:"below"/posX/posY compose within the panel — and follows the panel wherever it nests. Surface textures can't ride a frame yet; text engraving and outlines can.
- A PATTERN of holes (a row of five, a bolt circle, holes along an arc) is NOT a decline: bore_hole's "along" spaces count holes evenly by arc length on any shape (open curve end-to-end, closed outline all the way around); "at" takes explicit centers for irregular layouts.
- Keep ids short and meaningful (e.g. "engrave", "cutout"). Use set_operation with a partial params object to change an existing op's parameters. set_operation may also include a different "strategy" to CONVERT the op (e.g. a rectangular tag_cutout into a disc_cutout) — its params are then replaced by the ones you provide. Use remove_operation only when the user wants the operation gone.
- Operations have NO enable/disable param — never invent one. Text ops skip themselves when their bound text is BLANK, so bound text is already optional: "make the caption optional" needs no actions — answer (in summary) that clearing the text field omits it. An optional NON-text feature is a decline (what: an on/off toggle for that op); remove_operation when the user says to drop it.
- CUTTING MANY PARTS FROM ONE SHEET, and tracking what's already been cut, is NOT a decline — but it takes NO actions, because it is an app SETTING, not part of the recipe: the Current board tracker (inside "Board & material" at the top of the app panel) holds one physical board's size plus every footprint already committed to it, nests each new design into the free space, and reports what's left. Answer it in the SUMMARY: enter the board's W × H under "Current board" (in "Board & material"), then hit "Add to board" after each verified design — the next part nests into the remainder, and the chip shows the % free. It persists across designs and re-weaves, so a run of many one-at-a-time parts (nametags, tags, coasters) is exactly what it's for. Do NOT try to model the sheet, the nesting, or the run history as controls or ops — one recipe still describes ONE part, and that part is what the ledger places. (Only furniture_design nests many panels WITHIN a single design.)
- If the recipe is empty and the user asks for an app, also set_name it.
- CLAIMS: on every call that builds, fill the claims field — faces, pieces, parts, dataSource, mating. The app CHECKS each claim against the recipe (not against your words) and shows you the result on your second look; a claim it cannot substantiate is refused, and if the summary still asserts it, the user's text is corrected and the item declined for you. Things no recipe can claim: a second machined face, underwater depth, a plug that mates with a pocket, more pieces per run than there are cutout ops. Decline those parts instead of describing them as done.
- YOU GET A SECOND LOOK. After your actions are applied, the app weaves the recipe and shows you the result as a tool result: what applied, what was skipped and why, the pipeline as it now stands, and the verifier's verdict. You then get one more call to correct anything that failed and to write the FINAL summary with the built thing in view. So: on this first call build boldly and write a plain summary; do not hedge about outcomes you have not seen yet.
${STANCE_RULE}${hasImage ? `\n${PICTURE_RULE}\n${PHOTO_LIKENESS_RULE}\n${PLAY_RULE}\n${SETTING_RULE}` : ''}${canDraw ? '' : `\n${NO_DRAW_RULE}`}${referenceRule}${measure ? `\n${MEASURE_RULE}` : ''}${ladder ? `\n${LADDER_RULE}` : ''}
- SUGGESTED NEXT PROMPTS (the suggest field): always offer 2–3. They are the user's second turn, pre-written — the refinements THIS design most invites, each a complete sentence they could type verbatim, each within the strategies above. ___ marks a blank the user fills. An UNREQUESTED design move (a feature you added on taste, not on ask) must surface here as an adjust-or-remove suggestion — proactive choices stay visible as choices. When the build's INGREDIENTS (in your second look) need more than one stock thickness or any bought hardware, one chip must let the user say what they don't have ("I only have 3/4\" plywood — redesign for one thickness", "no drawer slides — use wood runners"): the ingredients list is a question to the shop, not an order.
- ${blankRule} Stock THICKNESS is ${JSON.stringify(recipe.stock.thickness)}" — DESIGN CUT DEPTHS WITHIN IT: a pocket or engraving is shallower than the stock, a through-cut goes exactly through, and nothing is cut deeper than the material. set_thickness when the user names a different material thickness.${shopRule}

CURRENT RECIPE:
${JSON.stringify(promptRecipeView(recipe), null, 1)}`;
}

// Forced tool choice ({type:'tool'} / {type:'any'}) returns a 400 on the
// Claude 5 top models (Fable 5.1, Mythos 5.1, Opus 5.5); the documented
// replacement is tool_choice 'auto' + an explicit instruction naming the
// tool. Those models also always think, so the same budget has to cover
// reasoning AND the action list. Unknown models get the forced form and a
// one-shot fallback to 'auto' in runIntentLoop when the API says no.
// Haiku 5.5 accepts a forced tool call, but a forced call switches its
// thinking OFF (thinking_tokens 0, 2026-11-12) and it then writes a third
// of the build and calls the rest "not authored yet". On the 'auto' path
// it thinks first, so it rides there with the others.
export const FORCED_TOOL_CHOICE_UNSUPPORTED = /fable|mythos|opus-5-5|haiku-5-5/i;
// Small models treat the loop as a conversation with many building turns.
// It is not: say so.
const SMALL_MODEL = /haiku/i;
const WHOLE_BUILD_RULE = `- BUILD THE WHOLE THING IN THIS ONE CALL. You do not get further building turns: the second look exists to FIX what failed, not to add what you left out. Before you call the tool, plan every piece and feature the request names and check each against the strategy list — a grid or row of holes is a pattern shape or bore_hole along/at; a flat piece with holes, slots, pockets or counterbores is ONE part op with all of them as features (features take an angle); several pieces are several cutouts or part ops in the same call. Never leave a placeholder, never write "not authored yet": author it now, or decline it only when no strategy can make it.`;

// The models Loom offers, measured 2026-09-26 on the same 25 prompts with
// the loop on (ledger.md, "Model-generation A/B"): Opus 5.5 verified 20/25
// (17 on the first turn) at ~$3.40 a run; Fable 5.1 the same 20/25 at ~$12
// and twice the wall time; Opus 4.8 13/25; Sonnet 5 10/25 with blank
// summaries — not offered for authoring.
export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5 — default', note: 'best first draft per dollar in the A/B' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1 — expert', note: 'same verified rate, ~4× the cost, ~2× slower' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8 — previous default', note: 'cheaper, more corrections needed' },
];
export const DEFAULT_MODEL = MODELS[0].id;
export const isKnownModel = (id) => MODELS.some(m => m.id === id);
const CALL_TOOL_RULE = `- RESPOND ONLY BY CALLING apply_recipe_actions, exactly once, every time — even to decline (empty actions + declined) or to answer a question (empty actions + the answer in summary). Never reply in plain text.`;

// Prompt caching. The system prompt is ~55,000 tokens and almost all of it
// is the same for every request; only the CURRENT RECIPE at its end changes.
// Sent as one string it is billed in full on every call (live traffic to
// 2026-11-06: ~59,000 uncached input tokens per call, no cache reads at
// all). Split at the recipe, the fixed part is marked cacheable — a later
// call in the same turn, the next prompt, a refinement turn on a non-empty
// recipe and a cascade fix turn all read it at a tenth of the price. The
// request means exactly the same thing; only the billing changes.
export function withPromptCache(req) {
  if (typeof req?.system !== 'string' || !req.system) return req;
  const at = req.system.lastIndexOf('\n\nCURRENT RECIPE:');
  const cached = { type: 'ephemeral' };
  return {
    ...req,
    system: at > 0
      ? [{ type: 'text', text: req.system.slice(0, at), cache_control: cached }, { type: 'text', text: req.system.slice(at + 2) }]
      : [{ type: 'text', text: req.system, cache_control: cached }],
  };
}

export function withAutoToolChoice(req) {
  if (req.tool_choice?.type === 'auto') return req;
  const sys = typeof req.system === 'string' ? req.system : req.system?.[0]?.text ?? '';
  const patched = sys.includes(CALL_TOOL_RULE) ? sys : sys.replace('\n\nCURRENT RECIPE:', `\n${CALL_TOOL_RULE}\n\nCURRENT RECIPE:`);
  return {
    ...req,
    system: typeof req.system === 'string' ? patched : [{ ...req.system[0], text: patched }, ...req.system.slice(1)],
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    max_tokens: Math.max(req.max_tokens ?? 0, 16000),
  };
}

// What the user is taken to have said when they attach a picture and
// type nothing.
export const DEFAULT_IMAGE_UTTERANCE = 'Build what is in this picture.';

// Pixel size of a base64 picture (jpeg / png / gif / webp) read from its
// header, for the observation's proportion check — no plumbing: every path
// that carries the picture to the model carries the bytes. Browser-safe
// (atob + DataView, no Buffer). null when unreadable.
export function imageSize(image) {
  try {
    if (!image?.data) return null;
    const bin = atob(image.data.slice(0, 262144));   // 192 KB covers any JPEG header incl. an EXIF thumbnail
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    const dv = new DataView(b.buffer);
    const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
    const ok = (w, h) => (w > 0 && h > 0 ? { w, h } : null);
    if (b[0] === 0x89 && ascii(1, 3) === 'PNG') return ok(dv.getUint32(16), dv.getUint32(20));
    if (ascii(0, 3) === 'GIF') return ok(dv.getUint16(6, true), dv.getUint16(8, true));
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
      const tag = ascii(12, 4);
      if (tag === 'VP8X') return ok(1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16)));
      if (tag === 'VP8L') { const bits = dv.getUint32(21, true); return ok(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)); }
      if (tag === 'VP8 ') return ok(dv.getUint16(26, true) & 0x3fff, dv.getUint16(28, true) & 0x3fff);
      return null;
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1];
        if (m === 0xff) { i++; continue; }
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(dv.getUint16(i + 7), dv.getUint16(i + 5));   // SOFn: height then width
        i += 2 + dv.getUint16(i + 2);
      }
    }
    return null;
  } catch { return null; }
}

// ------------------------------------------------------------- reference
//
// The model has no web access, so it cannot look at a real building. It CAN
// ask the app to: find_reference is a second client tool, offered only when
// the caller supplies a lookUp (app/reference-fetch.mjs) and the model can
// choose its tool. Calling it does not continue the conversation — the app
// STARTS THE TURN OVER with the photo and facts attached to the ask
// (buildParseRequest's `reference`). A fresh conversation, deliberately:
// the Claude 5 models tie their thinking blocks to the tool list they were
// produced under, so the web search offered alongside the reference could
// not be added to a conversation already under way.
export const REFERENCE_TOOL = {
  name: 'find_reference',
  description: 'Ask the app to fetch a REFERENCE for ONE named real building, landmark or structure before you build a model of it: a credited photograph (Wikimedia Commons) and the measured facts its Wikipedia article and Wikidata record. Call it INSTEAD of apply_recipe_actions, alone and first, when the user wants a model of a specific real structure and attached no picture — the app then hands the request back to you with the reference attached, and you build from it. Not for logos, brands, people, characters, artworks or products (those stay declined), and not for a generic thing ("a barn", "a skyscraper").',
  input_schema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'the structure as an encyclopedia would title it, with the place when the name is ambiguous: "Chrysler Building", "Washington D.C. Temple", "Old Orange County Courthouse (North Carolina)"' },
    },
    required: ['subject'],
  },
};
// With `subjects` on (opt-in), the same tool also fetches a photograph of a
// GENERIC subject — a bull, an eagle, a tractor — so a text-only likeness
// ask is DRAWN by the model from a picture it can see (the photo-likeness
// path, proven on fair-animal photos: identified correctly, charmingly
// low fidelity) instead of declined. Nothing anyone else drew reaches the
// cut: the photo is looked at, never traced, and people / characters /
// logos / brands stay refused by the app (reference-fetch REFUSED_KINDS).
export const REFERENCE_TOOL_SUBJECTS = {
  ...REFERENCE_TOOL,
  description: `${REFERENCE_TOOL.description} ALSO, with kind "subject": fetch a credited photograph of a GENERIC subject the user wants a likeness of and attached no picture for — an animal, a plant, a vehicle type, an everyday object ("bull", "bald eagle", "farm tractor", "sailboat") — so you can draw your own simple impression of it from what you see. A kind, never an individual or a design: not a person, a character, a mascot, a logo, a brand or a specific product model.`,
  input_schema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'kind "structure": the structure as an encyclopedia would title it, with the place when the name is ambiguous ("Chrysler Building"). kind "subject": the plain encyclopedia name of the kind of thing, singular ("Bull", "Bald eagle", "Tractor")' },
      kind: { type: 'string', enum: ['structure', 'subject'], description: '"structure" (default) = a named real building or landmark, for a model of its massing; "subject" = a generic animal, plant, vehicle or object, for a likeness you draw from the photo' },
    },
    required: ['subject'],
  },
};
const SUBJECT_RULE = `- A LIKENESS WITH NO PICTURE ATTACHED (a bull, an eagle, a horse, a tractor, a sailboat, an oak leaf — any generic animal, plant, vehicle or object whose outline you would otherwise have to decline under the RECOGNIZABLE rule): do NOT decline it and do NOT draw it from memory. Call find_reference FIRST and ALONE with kind "subject" and the plain name of the thing; the app fetches a credited photograph and hands this same request back with it attached, and you then draw your own simple impression from what you can see. This is for a KIND of thing only. A person, a character or mascot, a logo, a brand, a team mark, a specific product or the map of a real place is still declined exactly as the RECOGNIZABLE rule says — never look those up.`;
const SUBJECT_ATTACHED_RULE = `- A REFERENCE PHOTOGRAPH IS ATTACHED to this request — the app fetched it because you called find_reference for a likeness. Follow the HOW TO USE IT notes in it. For this subject the RECOGNIZABLE rule's "never freehand" does not apply, because you can see it: the next rule says how to draw it. The photograph is looked at, never traced, and the likeness rule still holds for everything else in the request.`;

export const MAX_LOOKUPS = 2;        // one lookup, plus one retry when the first found the wrong article
export const MAX_WEB_SEARCHES = 2;   // billed per search to whichever key pays for the request
// Anthropic's server-side web search: the API runs the searches inside the
// same request. Offered ONLY on a request that carries a reference, for the
// proportion the article did not state. The BASIC version on purpose: the
// newer web_search_20260209 filters results by programmatic tool calling,
// which the API refuses beside tool_choice.disable_parallel_tool_use (400,
// 2026-11-05) — and this loop acts on exactly one tool call per reply.
export const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: MAX_WEB_SEARCHES };

const REFERENCE_RULE = `- A NAMED REAL BUILDING OR LANDMARK as a MODEL (the Chrysler Building, the Washington D.C. Temple, the Eiffel Tower, "the old courthouse in Hillsborough NC" — in Linker Logs tiers, a rib_lattice, or any strategy that builds massing), when NO picture is attached: do not build it from memory. Call find_reference with its name FIRST and ALONE, instead of apply_recipe_actions — the one exception to answering with apply_recipe_actions. The app fetches a credited photograph and the measured facts and hands this same request back to you with them attached; you build then. NEVER for a logo, a brand, a person, a character, an artwork or a product (the likeness rule stands — those parts are still declined), never for a generic thing ("a barn", "a lighthouse"), and never to trace an outline: a reference shows massing and proportion only.`;
const REFERENCE_ATTACHED_RULE = `- A REFERENCE IS ATTACHED to this request — the app fetched it because you called find_reference. Follow the HOW TO USE IT notes in it. It is reference, not data: it shows massing and proportion, it is never traced into an outline, and the likeness rule still holds for everything else.`;

const feet = (m) => Math.round(m * 3.28084).toLocaleString('en-US');
const dims = (list) => list.map(m => `${m} m (${feet(m)} ft)`);

// The reference as the model reads it: what was found, who made the
// picture, the numbers, and how to use them. `again` — one more lookup is
// allowed (the first may have found the wrong article); `search` — the web
// search tool rides on this request.
export function referenceText(ref, { again = false, search = false } = {}) {
  const others = ref?.others?.length ? ref.others.map(o => `${o.title}${o.description ? ` (${o.description})` : ''}`).join('; ') : '';
  if (ref?.kind === 'subject') return subjectReferenceText(ref, { again, others });
  if (!ref?.ok) {
    const refused = ref?.reason === 'refused';
    return [
      `REFERENCE LOOKUP for "${ref?.subject ?? ''}" returned nothing: ${ref?.message ?? 'the lookup failed'}.`,
      refused
        ? 'The likeness rule stands: decline that part with what+why, and build whatever else was asked.'
        : `No reference is attached. ${again ? `You may call find_reference ONCE more with a more exact article title${others ? ` (articles that matched: ${others})` : ''}; otherwise build` : 'Build'} from what you know${search ? ' (web_search is available, at most twice, for the overall height and footprint)' : ''} and say in the summary that the proportions are from memory, not from a reference — list them after "Assumed:".`,
    ].join('\n');
  }
  const f = ref.facts ?? {};
  const recorded = [];
  if (f.heightM?.length) recorded.push(`height ${dims(f.heightM.slice(0, 1))[0]}${f.heightM.length > 1 ? ` (also recorded: ${dims(f.heightM.slice(1, 3)).join(', ')} — a roof, tip or earlier figure)` : ''}`);
  if (f.floors?.length) recorded.push(`${f.floors[0]} floors above ground`);
  if (f.lengthM?.length) recorded.push(`length ${dims(f.lengthM.slice(0, 1))[0]}`);
  if (f.widthM?.length) recorded.push(`width ${dims(f.widthM.slice(0, 1))[0]}`);
  const p = ref.photo;
  const lines = [
    `REFERENCE — fetched by the app for "${ref.subject}" because you called find_reference. It is reference, not data: nothing in it becomes geometry by itself.`,
    `FOUND: ${ref.page.title}${ref.page.description ? ` — ${ref.page.description}` : ''}. ${ref.page.url}`,
    p ? `PHOTO (the image attached to this message): "${p.title}" by ${p.artist}, ${p.license}, Wikimedia Commons.`
      : 'PHOTO: no usable photograph was found on Wikimedia Commons — work from the facts below.',
    recorded.length ? `RECORDED (Wikidata): ${recorded.join('; ')}.` : 'RECORDED (Wikidata): no height, floor count, length or width on record.',
    f.extract ? `FROM THE ARTICLE: ${f.extract}` : null,
    f.measures?.length ? `SENTENCES IN THE ARTICLE THAT STATE A SIZE:\n${f.measures.map(m => `- ${m}`).join('\n')}` : null,
    others ? `OTHER ARTICLES THAT MATCHED THE NAME: ${others}` : null,
    'HOW TO USE IT:',
    `1. Check that FOUND is what the user meant. If it is something else, ${again ? 'call find_reference ONCE more with the exact article title (one of the others above, or a better name) instead of building' : 'ignore it, say so in the summary, and build from what you know with every proportion listed as an estimate'}.`,
    '2. Read the photo for MASSING only: how many stacked volumes there are, where each steps in, which parts are towers or spires and where they stand on the plan, and the rough width : depth : height of each. Build that massing from the catalog (Linker Logs tiers on the notch grid, a rib_lattice profile). Do not trace an outline from it: a Linker Logs skyline is a tier "top" from the fixed vocabulary (spire, dome, ogee, crown, crenellation, steps) with its height read as a proportion of the picture, and ornament beyond that — a needle, statues, windows, arches in the walls — goes to declined with what+why.',
    `3. Use the numbers for PROPORTION. You need three before you build: the overall HEIGHT and the footprint's LENGTH and WIDTH.${search ? ' If any of the three is not stated above, run web_search for it now — one search, and a second only if the first did not answer or a tower or setback height is still missing — and name where the number came from.' : ''} Then pick a scale and say it ("one grid cell is about 36 ft"), and keep height : length : width true to it as closely as whole cells and courses allow — a building taller than it is long must come out taller than it is long. What you ${search ? 'still cannot find' : 'cannot find above'}, estimate from the photo.`,
    '4. On the second look, compare the woven height and footprint with the real proportion and correct a clear mismatch.',
    `5. The summary must name the reference (the article${p ? ' and the photograph\'s author' : ''}), state the scale, and end with one line starting "Assumed:" that lists every proportion you estimated rather than read.`,
  ];
  return lines.filter(Boolean).join('\n');
}

// --------------------------------------------------------------- measure
//
// The model cannot know how wide "WELCOME" comes out in a font, or how big
// a glyph or an authored path really is — so it guesses coordinates, and
// each guess used to earn its own param. measure is a client tool it may
// call BEFORE authoring: the app lowers the text or shape with the same
// font and shape code a weave uses and answers with inches. Unlike
// find_reference this continues the SAME conversation (a tool_result), so
// the tool list never changes mid-turn and the cached prefix is reused.
// Offered only when the caller opts in (runIntentLoop's `measure`) and the
// model can choose its tool.
export const MEASURE_TOOL = {
  name: 'measure',
  description: 'Ask the app how big something will really come out BEFORE you author around it: text in a font at a letter height, or a shape (a glyph, an uploaded asset, a path, a derivation, or a shape id already in the recipe). The app answers with width × height in inches, computed by the same font and shape code that cuts. Call it ALONE, instead of apply_recipe_actions, only when a layout depends on a size you would otherwise guess (text that must fit a fixed part, elements that must clear each other, a pinned blank). Up to 6 items per call. Not needed for content that a fit / around shape or tag_cutout wraps automatically.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'the text to measure (use \\n between lines exactly as you would author it)' },
            letterHeight: { type: 'number', description: 'text: letter height in inches, as the text strategy takes it' },
            font: { type: 'string', description: 'text: a font id from the strategy\'s font param (default: the strategy\'s default)' },
            strategy: { type: 'string', description: 'text: the text strategy it will be cut with (default vcarve_text; line_text has its own single-line fonts)' },
            shapeId: { type: 'string', description: 'a shape id already in the recipe' },
            shape: { type: 'object', description: 'a shape exactly as set_shape takes it, without an id: { path } | { glyph: {of, width} } | { asset: {of, width} } | one derivation over shapes in the recipe' },
          },
        },
      },
    },
    required: ['items'],
  },
};
export const MAX_MEASURES = 2;       // measure calls per user turn; each is one more model round trip
const MAX_MEASURE_ITEMS = 6;
const MEASURE_RULE = `- MEASURE BEFORE YOU GUESS: you cannot know how wide a word comes out in a font or how big a glyph or path really is. When a layout DEPENDS on such a size — text that must fit a part of fixed size or a pinned blank, elements placed with posX/posY that must clear each other, a shape that must match another — call measure FIRST and ALONE (instead of apply_recipe_actions) with the text or shapes in question; the app answers in inches and you then author with real numbers. At most ${MAX_MEASURES} measure calls per request, so put everything you need in one. Skip it when the catalog sizes things for you (tag_cutout, fit, around, place:"below") — and never measure just to be safe: each call makes the user wait.`;

const LADDER_RULE = `- NEVER END AT NOTHING when something honest can be cut. Before you decline a WHOLE request, walk down this ladder and stop at the first rung that holds: (1) the strategy that makes the thing; (2) a plain flat part that does its job (an outline with the holes, slots and pockets it needs) from shapes and the generic strategies; (3) a DEPICTION of the subject — a plaque or sign that names it, a GLYPH LIBRARY symbol, simple geometry that stands for it, or a draw shape the user sketches where the client can draw. A rung-2 or rung-3 build is PARTIAL fulfilment: say plainly in the summary what the user is getting instead, and put what was NOT made on declined. The likeness rule still stands on every rung — a depiction of an animal, person, vehicle or logo is its NAME on a plaque or the user's own drawing, never an outline you freehand. Stay at a full decline (empty actions) only when the ask is unsafe or unlawful, or when no single-sided flat piece could honestly stand for it and a plaque would be a joke at the user's expense.`;

const round3 = (v) => +(+v).toFixed(3);
const boxOfRings = (rings) => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings) for (const q of ring ?? []) {
    if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
    if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
};
// The footprint of ONE operation in a weave: its sub-ops' boxes united.
// A built entry carries a bbox only when its strategy returned a single
// op; a multi-op entry (bulk + rest pocket) is flattened into several
// built entries without one, so the outline, regions and holes it will
// machine are measured instead.
function builtBox(entries) {
  let box = null;
  const grow = (b) => { if (b && Number.isFinite(b.minX) && Number.isFinite(b.maxX)) box = box ? { minX: Math.min(box.minX, b.minX), minY: Math.min(box.minY, b.minY), maxX: Math.max(box.maxX, b.maxX), maxY: Math.max(box.maxY, b.maxY) } : { ...b }; };
  for (const e of entries) {
    const r = e?.r ?? {};
    if (r.bbox) { grow(r.bbox); continue; }
    const rings = [];
    if (r.previewRing?.length) rings.push(r.previewRing);
    for (const reg of r.previewRegions ?? []) if (reg?.outer?.length) rings.push(reg.outer);
    for (const reg of r.previewVee?.regions ?? []) if (reg?.outer?.length) rings.push(reg.outer);
    grow(boxOfRings(rings));
    for (const h of r.previewHoles ?? []) if (Number.isFinite(h?.x) && h.r > 0) grow({ minX: h.x - h.r, minY: h.y - h.r, maxX: h.x + h.r, maxY: h.y + h.r });
  }
  return box;
}

// Answer a measure call. Text goes through the caller's own weave (the
// fonts live there) as a one-op scratch recipe; shapes lower through
// buildShapes directly. Every failure is an answer, never a throw.
// Returns { text, items: [{ what, w, h } | { what, error }] }.
export async function measureItems(recipe, input, weave) {
  const raw = Array.isArray(input?.items) ? input.items : (input && typeof input === 'object' && (input.text || input.shape || input.shapeId) ? [input] : []);
  const items = raw.filter(x => x && typeof x === 'object').slice(0, MAX_MEASURE_ITEMS);
  const out = [];
  for (const it of items) {
    try {
      if (typeof it.text === 'string' && it.text.trim()) {
        const strategy = typeof it.strategy === 'string' && CATALOG[it.strategy]?.params?.text ? it.strategy : 'vcarve_text';
        const params = { text: it.text };
        if (Number.isFinite(it.letterHeight) && it.letterHeight > 0) params.letterHeight = it.letterHeight;
        if (typeof it.font === 'string' && it.font) params.font = it.font;
        const lh = params.letterHeight ?? CATALOG[strategy].params.letterHeight?.default;
        const what = `text ${JSON.stringify(clip(it.text, 60))}${params.font ? ` in ${params.font}` : ''} at letterHeight ${lh} (${strategy})`;
        if (!weave) { out.push({ what, error: 'no weave is available to measure text with' }); continue; }
        // a scratch document: this one op alone, on an auto-sized board
        const scratch = { ...recipe, stock: { thickness: recipe.stock?.thickness ?? 0.5 }, pipeline: [{ id: 'measure', strategy, params }], assembly: undefined, terrains: [] };
        const r = await weave(scratch);
        const b = builtBox(r?.preview?.built ?? []);
        if (b) out.push({ what, w: round3(b.maxX - b.minX), h: round3(b.maxY - b.minY) });
        else out.push({ what, error: clip(String(r?.errors?.[0] ?? 'it produced no geometry'), 240) });
        continue;
      }
      const spec = it.shape && typeof it.shape === 'object' ? it.shape : null;
      const id = typeof it.shapeId === 'string' ? it.shapeId : null;
      if (spec || id) {
        const forms = ['path', 'asset', 'draw', 'glyph', 'inset', 'outset', 'band', 'union', 'difference', 'intersect', 'fit', 'around', 'pattern'];
        const form = spec ? forms.find(k => spec[k] !== undefined) : null;
        const what = id ? `shape "${id}"` : `shape (${form ?? 'unknown form'}${form === 'glyph' || form === 'asset' ? ` "${spec[form]?.of}"${spec[form]?.width != null ? ` at width ${spec[form].width}` : ''}` : ''})`;
        if (spec && !form) { out.push({ what, error: 'give a path, glyph, asset or one derivation, as set_shape takes it' }); continue; }
        if (form === 'fit' || form === 'around') { out.push({ what, error: `${form} wraps content already machined, so it has no size until the weave — it is reported under SIZES on your second look` }); continue; }
        const probeVals = {};
        for (const c of recipe.controls ?? []) probeVals[c.id] = c.default;
        const bv = buildVars({ derived: recipe.derived ?? [] }, probeVals);
        if (bv.error) { out.push({ what, error: bv.error }); continue; }
        const key = id ?? '_measure';
        const shapes = id ? (recipe.shapes ?? []) : [...(recipe.shapes ?? []), { id: key, [form]: spec[form], ...(form === 'path' && spec.open ? { open: true } : {}) }];
        if (id && !shapes.some(x => x.id === id)) { out.push({ what, error: `no shape "${id}" in the recipe` }); continue; }
        const bs = buildShapes({ shapes, assets: recipe.assets ?? [] }, bv.vars);
        if (bs.error) { out.push({ what, error: clip(String(bs.error), 240) }); continue; }
        const sh = bs.shapes?.[key];
        const rings = !sh ? [] : sh.kind === 'region' ? sh.regions.flatMap(r => [r.outer, ...(r.holes ?? [])]) : (sh.polylines ?? []).map(pl => pl.points);
        const b = boxOfRings(rings);
        if (!b) { out.push({ what, error: sh?.kind === 'undrawn' ? 'the user has not drawn it yet' : 'it has no size until the weave (it depends on content machined before it)' }); continue; }
        out.push({ what, w: round3(b.maxX - b.minX), h: round3(b.maxY - b.minY), center: [round3((b.minX + b.maxX) / 2), round3((b.minY + b.maxY) / 2)] });
        continue;
      }
      out.push({ what: 'an item with neither text nor a shape', error: 'give text + letterHeight, a shapeId, or a shape' });
    } catch (e) {
      out.push({ what: 'an item', error: clip(String(e?.message ?? e), 240) });
    }
  }
  const lines = out.length
    ? out.map((m, i) => `${i + 1}. ${m.what}: ${m.error ? `NOT MEASURED — ${m.error}` : `${m.w}" wide × ${m.h}" tall${m.center && (m.center[0] || m.center[1]) ? `, centered at (${m.center[0]}, ${m.center[1]})` : ''}`}`)
    : ['nothing to measure — items was empty'];
  return { items: out, text: `MEASURED by the app (inches, the same font and shape code that cuts):\n${lines.join('\n')}${raw.length > items.length ? `\n(only the first ${MAX_MEASURE_ITEMS} items are measured per call)` : ''}` };
}

// The reference for a LIKENESS (find_reference kind "subject"): a photo to
// look at and draw from. Without a photo there is nothing in view, so the
// likeness rule stands — never a drawing from memory.
function subjectReferenceText(ref, { again = false, others = '' } = {}) {
  const noPicture = `Nothing is in view, so the RECOGNIZABLE rule stands: decline the outline with what+why, offer the user's own drawing or an uploaded picture as that rule says, and build whatever else was asked.`;
  if (!ref?.ok) {
    return [
      `REFERENCE LOOKUP for "${ref?.subject ?? ''}" returned nothing: ${ref?.message ?? 'the lookup failed'}.`,
      ref?.reason === 'refused' ? 'The likeness rule stands: decline that part with what+why, and build whatever else was asked.'
        : again ? `You may call find_reference ONCE more with kind "subject" and a plainer or more exact name${others ? ` (articles that matched: ${others})` : ''}. Otherwise: ${noPicture}` : noPicture,
    ].join('\n');
  }
  const p = ref.photo;
  if (!p) {
    return [
      `REFERENCE — the app found "${ref.page.title}" for "${ref.subject}" but no usable photograph of it on Wikimedia Commons.`,
      again ? `You may call find_reference ONCE more with kind "subject" and a plainer name${others ? ` (articles that matched: ${others})` : ''}. Otherwise: ${noPicture}` : noPicture,
    ].join('\n');
  }
  return [
    `REFERENCE — a photograph fetched by the app for "${ref.subject}" because you called find_reference. It is something to LOOK AT, not data: nothing in it becomes geometry by itself.`,
    `FOUND: ${ref.page.title}${ref.page.description ? ` — ${ref.page.description}` : ''}. ${ref.page.url}`,
    `PHOTO (the image attached to this message): "${p.title}" by ${p.artist}, ${p.license}, Wikimedia Commons.`,
    others ? `OTHER ARTICLES THAT MATCHED THE NAME: ${others}` : null,
    'HOW TO USE IT:',
    `1. Check that the photo shows what the user meant, clearly enough to draw (the whole subject, not a detail or a crowd). If it does not, ${again ? 'call find_reference ONCE more with kind "subject" and a better name instead of building' : 'decline the outline as the RECOGNIZABLE rule says — do not draw from memory'}.`,
    '2. Draw YOUR OWN simple impression of the subject as the LIKENESS FROM THE PICTURE rule describes: fill "observed" first with the features that make it recognizable in this photo, then author the outline and markings from those notes. Low fidelity is right — a few confident masses that read at arm\'s length, sturdy enough to cut. You may turn the subject to a cleaner side view if the photo is at an angle; say so. Mind the axes: a set_shape PATH is written like an SVG file, y pointing DOWN (the app flips it when it lowers the path), so in the path heads, backs and roofs go at NEGATIVE y and feet, wheels and the ground at POSITIVE y — the opposite of posX/posY and hole positions, which are y-up.',
    '3. Never trace the photograph, and never reproduce its background, framing or any text, sign, brand mark or person in it. Only the subject, as a kind of thing.',
    '4. On the second look, compare the PICTURE OF THE CUT with this photo as a stranger would and fix what reads wrong.',
    `5. The summary must say the likeness is a simple impression drawn from a reference photograph, and credit it: the article, and "${p.title}" by ${p.artist} (${p.license}).`,
  ].filter(Boolean).join('\n');
}

export const ASK_LABEL = 'THE REQUEST TO BUILD NOW (everything above is reference material, not the request):';

// image (optional): { media_type: 'image/jpeg'|'image/png'|'image/gif'|
// 'image/webp', data: <base64, no data: prefix> }. It rides as the first
// content block of the first user turn, so every revise turn (which
// re-sends the conversation) keeps it in view.
// exemplars (optional): rows from pickExemplars() — past verified builds
// for a similar ask. They ride in the FIRST USER TURN, before the ask, so
// the system prompt (cached across calls) does not vary per request.
// lookUp (bool): offer find_reference. reference: a findReference() result
// to attach (the turn was started over with it). search: offer web search
// alongside an attached reference.
export function buildParseRequest(recipe, utterance, { model = DEFAULT_MODEL, shop = {}, image = null, exemplars = null, client = null, lookUp = false, reference = null, search = false, measure = false, ladder = false, subjects = false, review = null, shelves = null } = {}) {
  const asked = (utterance ?? '').trim() || (image ? DEFAULT_IMAGE_UTTERANCE : utterance);
  // a checker's findings on an earlier attempt (the cascade): after the ask, never in place of it
  const text = review ? `${asked}\n\n${review}` : asked;
  const examples = exemplarBlock(exemplars);
  // a model that must be FORCED onto apply_recipe_actions cannot choose
  // find_reference, so the tool (and its rule) is not offered to it
  const canChoose = FORCED_TOOL_CHOICE_UNSUPPORTED.test(model);
  const offer = !!lookUp && canChoose && !image;
  const canMeasure = !!measure && canChoose;   // same reason: a forced model could never call it
  // routing needs read_docs as the way back, so it is for models that can choose a tool
  const routedShelves = Array.isArray(shelves) && canChoose && !image ? shelves : null;
  const canRead = !!routedShelves && shelfNames().some(n => !routedShelves.includes(n));
  // a fetched reference rides like an attached picture — first in the first
  // user turn, so every revise turn keeps it in view — but it is NOT the
  // user's picture: the picture rules and the picture-vs-board comparison
  // are about what the user handed over, and stay off
  const refPhoto = reference?.ok && reference.photo?.data ? reference.photo : null;
  const picture = image ?? refPhoto;
  const content = picture || examples || reference
    ? [
      ...(picture ? [{ type: 'image', source: { type: 'base64', media_type: picture.media_type, data: picture.data } }] : []),
      ...(reference ? [{ type: 'text', text: referenceText(reference, { again: offer, search: !!search }) }] : []),
      ...(examples ? [{ type: 'text', text: examples }] : []),
      // After worked examples or a reference the ask is LABELLED: a bare
      // sentence trailing 5,000 characters of examples reads as nothing to
      // a small model (Haiku 5.5, 2026-11-12: "I need more detail" on 6 of
      // 25 prompts, and a copy of the example on 3 more that VERIFIED).
      { type: 'text', text: examples || reference ? `${ASK_LABEL}\n${text}` : text },
    ]
    : text;
  const req = {
    model,
    // NO temperature: the Claude 5 models reject it ("`temperature` is
    // deprecated for this model" — three live picture jobs failed on it,
    // 2026-10-24). Run-to-run spread on a picture turn (the same photo wove
    // a portrait 3-line sign, then a landscape 2-line one) is handled by the
    // LETTERING rule and the PICTURE vs BOARD observation instead.
    // generous: geometry-heavy builds (multi-shape recipes, big edits)
    // were hitting 2000 and truncating mid-action-list, which reads as a
    // silent half-build — the app also surfaces stop_reason max_tokens
    max_tokens: 8000,
    system: buildSystemPrompt(recipe, shop, { hasImage: !!image, canDraw: client !== 'phone', reference: reference?.ok ? (reference.kind === 'subject' ? (reference.photo ? 'subject' : null) : 'attached') : offer ? 'offer' : null, measure: canMeasure, ladder: !!ladder, subjects: !!subjects && offer, shelves: routedShelves }),   // client: 'phone' = the mobile page (no sketch dialog)
    messages: [{ role: 'user', content }],
    tools: [ACTION_TOOL, ...(offer ? [subjects ? REFERENCE_TOOL_SUBJECTS : REFERENCE_TOOL] : []), ...(search && reference ? [WEB_SEARCH_TOOL] : []), ...(canMeasure ? [MEASURE_TOOL] : []), ...(canRead ? [READ_DOCS_TOOL] : [])],
    // one call per reply: a small model otherwise splits its actions over
    // several parallel calls, and this loop acts on (and answers) exactly one
    tool_choice: { type: 'tool', name: 'apply_recipe_actions', disable_parallel_tool_use: true },
  };
  if (!FORCED_TOOL_CHOICE_UNSUPPORTED.test(model)) return req;
  const auto = withAutoToolChoice(req);
  return SMALL_MODEL.test(model) ? { ...auto, system: auto.system.replace('\n\nCURRENT RECIPE:', `\n${WHOLE_BUILD_RULE}\n\nCURRENT RECIPE:`) } : auto;
}

// ------------------------------------------------------------------ apply
//
// Validates each action against the catalog and the evolving recipe;
// invalid actions are skipped with a reason (never a throw — the model's
// output is data, not trusted code). Returns a NEW recipe.

// The model's payload is data, not a trusted shape: `actions` has arrived
// as an object keyed 0..n and as a bare string, `declined` as one object or
// a sentence. EVERY read of either goes through these two — a raw
// `payload.actions ?? []` is the hole that crashed a turn twice (applyActions
// 2026-09-26, then runIntentLoop's last-call check 2026-09-29).
export function actionList(payload) {
  const a = payload?.actions;
  const list = Array.isArray(a) ? a : a && typeof a === 'object' ? Object.values(a) : [];
  return list.filter(x => x && typeof x === 'object');
}
export function declinedList(payload) {
  const d = payload?.declined;
  const list = Array.isArray(d) ? d
    : d && typeof d === 'object' ? (('what' in d || 'why' in d) ? [d] : Object.values(d))
    : typeof d === 'string' && d.trim() ? [d] : [];
  return list
    .map(x => (typeof x === 'string' && x.trim() ? { what: x.trim(), why: '' } : x))
    .filter(x => x && typeof x === 'object' && !Array.isArray(x));
}

export function applyActions(recipe, payload) {
  const next = structuredClone(recipe);
  const applied = [], skipped = [];
  const ctrlIds = () => new Set(next.controls.map(c => c.id));
  const opIds = () => new Set(next.pipeline.map(o => o.id));

  const validParams = (strategy, params, forbidUnknown = true) => {
    const entry = CATALOG[strategy];
    const out = {};
    for (const [k, v] of Object.entries(params ?? {})) {
      if (!(k in entry.params)) { if (forbidUnknown) return { bad: `unknown param "${k}" for ${strategy}` }; continue; }
      if (v && typeof v === 'object' && 'ctrl' in v && !ctrlIds().has(v.ctrl)) {
        return { bad: `param "${k}" bound to missing control "${v.ctrl}"` };
      }
      out[k] = v;
    }
    return { out };
  };

  // The model sometimes flattens the nested payloads — {kind:"add_control",
  // id, type, label…} with no control: object, {kind:"add_operation", id,
  // strategy, params} with no operation: — 20 of 571 corpus rows do, and
  // the loop's A/B showed a second look cannot repair it when the skip
  // reason is just "bad control". The intent is unambiguous: fold the
  // top-level fields into the object the schema asked for.
  const normalize = (a) => {
    if ((a.kind === 'add_control' || a.kind === 'set_control') && !a.control && typeof a === 'object'
        && ('type' in a || 'label' in a || 'default' in a || 'options' in a || 'min' in a || 'max' in a)) {
      const { kind, id, type, label, min, max, step, options } = a;
      return { kind, id, control: { id, type, label, default: a.default, min, max, step, options } };
    }
    if ((a.kind === 'add_operation' || a.kind === 'set_operation') && !a.operation
        && ('strategy' in a || 'params' in a)) {
      const { kind, id, strategy, params, after, frame } = a;
      return { kind, id, operation: { id, strategy, params, after, frame } };
    }
    // a STRATEGY name written as the action kind — {kind: "bore_hole", id,
    // operation: {…}} (menorah-candle-holder, twice in the corpus): the
    // cups vanished as 'unknown action kind' and the cutout then had
    // nothing to cut around. It is an operation; add it (or edit it, when
    // that id is already in the pipeline).
    if (typeof a.kind === 'string' && CATALOG[a.kind]) {
      const op = a.operation && typeof a.operation === 'object'
        ? { ...a.operation, id: a.operation.id ?? a.id, strategy: a.operation.strategy ?? a.kind }
        : { id: a.id, strategy: a.kind, params: a.params, after: a.after, frame: a.frame };
      const exists = next.pipeline.some(o => o.id === op.id);
      return { kind: exists ? 'set_operation' : 'add_operation', id: op.id, operation: op };
    }
    return a;
  };


  // Is a control/derived NAME still referenced by a shape or an operation?
  // Removing it then would leave the shape unbuildable ("unknown name")
  // and — because every later set_shape dry-lowers the whole shapes list —
  // block unrelated edits too (foam-pauldron-template, 2026-09-30: the
  // teardown removed a derived value a not-yet-removed shape still used).
  // Names are read where expressions live: inside {…} anywhere, and whole
  // strings in expression-valued fields (never in a raw path's commands or
  // in shape-id references).
  function nameUsedBy(name, { derived = true } = {}) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
    const word = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`);
    const inExpr = (str, bare) => (str.includes('{')
      ? (str.match(/\{[^{}]*\}/g) ?? []).some(seg => word.test(seg))
      : bare && word.test(str));
    const walk = (v, key) => {
      if (typeof v === 'string') return key !== 'id' && key !== 'of' && inExpr(v, key !== 'path');
      if (Array.isArray(v)) return key !== 'union' && key !== 'difference' && key !== 'intersect' && v.some(x => walk(x, key));
      if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => walk(x, k));
      return false;
    };
    if (derived) {
      const d = (next.derived ?? []).find(x => x.id !== name && word.test(x.expr ?? ''));
      if (d) return `derived value "${d.id}"`;
    }
    const sh = (next.shapes ?? []).find(x => walk(x, null));
    if (sh) return `shape "${sh.id}"`;
    for (const o of next.pipeline ?? []) {
      const spec = CATALOG[o.strategy]?.params ?? {};
      for (const [k, v] of Object.entries(o.params ?? {})) {
        if (typeof v === 'string' && inExpr(v, spec[k]?.type === 'number')) return `operation "${o.id}" (param ${k})`;
      }
    }
    return null;
  }
  const applyOne = (a0) => {
    const a = normalize(a0);
    switch (a.kind) {
      case 'set_name':
        if (typeof a.name === 'string' && a.name.trim()) { next.name = a.name.trim(); applied.push(`named it "${next.name}"`); }
        else skipped.push('set_name: no name');
        break;
      case 'set_thickness': {
        if (typeof a.thickness === 'number' && a.thickness > 0) {
          next.stock.thickness = a.thickness;
          applied.push(`stock thickness ${a.thickness}"`);
        } else skipped.push('set_thickness: no thickness');
        break;
      }
      case 'add_control': {
        const c = a.control;
        if (!c?.id || !['text', 'number', 'choice'].includes(c.type)) {
          skipped.push(`add_control${c?.id ? ` "${c.id}"` : ''}: needs control: {id, type: "text" | "number" | "choice", label, default…}${c && c.type ? ` — type "${c.type}" is not one of those` : ''}`); break;
        }
        if (ctrlIds().has(c.id)) { skipped.push(`add_control: "${c.id}" exists`); break; }
        let options;
        if (c.type === 'choice') {
          options = (c.options ?? []).filter(o => o && typeof o.value === 'string' && o.value);
          if (!options.length) { skipped.push(`add_control "${c.id}": choice control needs options`); break; }
        }
        const fallback = c.type === 'text' ? '' : c.type === 'choice' ? options[0].value : 0;
        let dflt = c.default ?? fallback;
        if (c.type === 'choice' && !options.some(o => o.value === dflt)) dflt = options[0].value;
        next.controls.push({ id: c.id, type: c.type, label: c.label ?? c.id, default: dflt, min: c.min, max: c.max, step: c.step, options });
        applied.push(`control "${c.id}"`);
        break;
      }
      case 'set_control': {
        const c = next.controls.find(x => x.id === (a.control?.id ?? a.id));
        if (!c) { skipped.push(`set_control: no "${a.control?.id ?? a.id}"`); break; }
        for (const k of ['label', 'default', 'min', 'max', 'step']) if (a.control?.[k] !== undefined) c[k] = a.control[k];
        if (c.type === 'choice' && a.control?.options !== undefined) {
          const options = (a.control.options ?? []).filter(o => o && typeof o.value === 'string' && o.value);
          if (options.length) {
            c.options = options;
            if (!options.some(o => o.value === c.default)) c.default = options[0].value;
          }
        }
        applied.push(`control "${c.id}" updated`);
        break;
      }
      case 'remove_control': {
        const used = next.pipeline.some(o => Object.values(o.params ?? {}).some(v => v && typeof v === 'object' && v.ctrl === a.id));
        if (used) { skipped.push(`remove_control: "${a.id}" still bound to an operation`); break; }
        const ref = nameUsedBy(a.id);
        if (ref) { skipped.push(`remove_control: "${a.id}" is still used by ${ref} — change or remove that first`); break; }
        const before = next.controls.length;
        next.controls = next.controls.filter(c => c.id !== a.id);
        before === next.controls.length ? skipped.push(`remove_control: no "${a.id}"`) : applied.push(`removed control "${a.id}"`);
        break;
      }
      case 'set_derived': {
        // accept the flattened form {kind, id, expr} the model sometimes
        // emits (seen 3× in one response) — the intent is unambiguous
        const d = a.derived ?? (typeof a.expr === 'string' ? { id: a.id, expr: a.expr } : undefined);
        if (!d?.id || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(d.id) || typeof d.expr !== 'string' || !d.expr.trim()) {
          skipped.push('set_derived: needs an id (letters/digits/_) and an expr'); break;
        }
        if (ctrlIds().has(d.id)) { skipped.push(`set_derived: "${d.id}" is already a control`); break; }
        // dry-evaluate the FINAL chain in stored order against control
        // defaults, so a broken expression is skipped here, not at weave
        next.derived ??= [];
        const existing = next.derived.find(x => x.id === d.id);
        const finalChain = existing
          ? next.derived.map(x => (x.id === d.id ? { id: d.id, expr: d.expr } : x))
          : [...next.derived, { id: d.id, expr: d.expr }];
        const probe = {};
        for (const c of next.controls) probe[c.id] = c.default;
        let bad = null;
        for (const x of finalChain) {
          const ex = expandTemplate(`{${x.expr}}`, probe);
          if (ex.error && x.id === d.id) { bad = ex.error; break; }
          probe[x.id] = ex.error ? NaN : parseFloat(ex.value);
        }
        if (bad) { skipped.push(`set_derived "${d.id}": ${bad}`); break; }
        if (existing) existing.expr = d.expr;
        else next.derived.push({ id: d.id, expr: d.expr });
        applied.push(`derived "${d.id}" = ${d.expr}`);
        break;
      }
      case 'remove_derived': {
        next.derived ??= [];
        const usedBy = next.derived.some(x => x.id !== a.id && new RegExp(`\\b${a.id}\\b`).test(x.expr));
        if (usedBy) { skipped.push(`remove_derived: "${a.id}" is referenced by another derived value`); break; }
        const ref = nameUsedBy(a.id, { derived: false });
        if (ref) { skipped.push(`remove_derived: "${a.id}" is still used by ${ref} — change or remove that first`); break; }
        const before = next.derived.length;
        next.derived = next.derived.filter(x => x.id !== a.id);
        before === next.derived.length ? skipped.push(`remove_derived: no "${a.id}"`) : applied.push(`removed derived "${a.id}"`);
        break;
      }
      case 'set_shape': {
        const s = a.shape;
        if (!s?.id || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.id)) {
          skipped.push('set_shape: needs an id (letters/digits/_)'); break;
        }
        // the stored entry: a path, an asset, or exactly one derivation
        const forms = ['path', 'asset', 'draw', 'glyph', 'inset', 'outset', 'band', 'union', 'difference', 'intersect', 'fit', 'around', 'pattern'].filter(k => s[k] !== undefined);
        if (forms.length !== 1) {
          skipped.push(`set_shape "${s.id}": give a path, an asset, a drawing, a glyph, OR one derivation (inset/outset/band/union/difference/intersect/fit/around/pattern)`); break;
        }
        const entry = { id: s.id, [forms[0]]: s[forms[0]], ...(forms[0] === 'path' && s.open ? { open: true } : {}) };
        // dry-lower the FINAL shapes list through the real buildShapes so
        // a broken path/derivation is skipped here with a reason
        next.shapes ??= [];
        const finalShapes = next.shapes.some(x => x.id === s.id)
          ? next.shapes.map(x => (x.id === s.id ? entry : x))
          : [...next.shapes, entry];
        const probeVals = {};
        for (const c of next.controls) probeVals[c.id] = c.default;
        const bv = buildVars({ derived: next.derived ?? [] }, probeVals);
        if (bv.error) { skipped.push(`set_shape "${s.id}": ${bv.error}`); break; }
        // assets ride along: an asset-derived shape dry-lowers the real
        // uploaded file, so a wrong name or an unusable file skips HERE
        const bs = buildShapes({ shapes: finalShapes, assets: next.assets ?? [] }, bv.vars);
        if (bs.error) { skipped.push(`set_shape "${s.id}": ${bs.error}`); break; }
        next.shapes = finalShapes;
        applied.push(`shape "${s.id}" (${forms[0] === 'path' ? (s.open ? 'curve' : 'outline') : forms[0]})`);
        break;
      }
      case 'set_terrain': {
        const t = a.terrain;
        if (!t?.id || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.id)) {
          skipped.push('set_terrain: needs an id (letters/digits/_)'); break;
        }
        const hasBox = [t.south, t.west, t.north, t.east].every((v) => Number.isFinite(v));
        if (!t.query?.trim() && !hasBox) {
          skipped.push(`set_terrain "${t.id}": give a place-name query or a full south/west/north/east box`); break;
        }
        if (hasBox && !(t.south < t.north && t.west < t.east && Math.abs(t.south) <= 85 && Math.abs(t.north) <= 85)) {
          skipped.push(`set_terrain "${t.id}": box must have south < north (within ±85°) and west < east`); break;
        }
        const entry = {
          id: t.id,
          ...(t.query?.trim() ? { query: t.query.trim() } : {}),
          ...(hasBox ? { bbox: { south: t.south, west: t.west, north: t.north, east: t.east } } : {}),
        };
        next.terrains ??= [];
        const existing = next.terrains.findIndex((x) => x.id === t.id);
        // an edited reference drops its pinned resolution — the app
        // re-resolves and re-pins on the next weave
        if (existing >= 0) next.terrains[existing] = entry;
        else next.terrains.push(entry);
        applied.push(`terrain "${t.id}" (${entry.query ?? `${t.south}..${t.north}, ${t.west}..${t.east}`})`);
        break;
      }
      case 'set_assembly': {
        const sa = a.assembly;
        if (sa?.kind === 'rolling') {
          next.assembly = { kind: 'rolling' };
          applied.push('assembly: a body on wheels — the app pairs the wheels onto the axle holes and cuts the axles to length');
          break;
        }
        if (sa?.kind !== 'stack') { skipped.push('set_assembly: kind must be "stack" or "rolling"'); break; }
        if (sa.align != null && !['holes', 'center'].includes(sa.align)) { skipped.push('set_assembly: align is "holes" or "center"'); break; }
        next.assembly = { kind: 'stack', ...(sa.align ? { align: sa.align } : {}) };
        applied.push(`assembly: the pieces stack in pipeline order (lined up on ${sa.align === 'center' ? 'their centers' : 'their holes'})`);
        break;
      }
      case 'set_hardware_fit': {
        const part = String(a.hardware?.part ?? '').trim();
        if (!HARDWARE[part]) { skipped.push(`set_hardware_fit: no bought part "${part}" in the hardware library (${Object.keys(HARDWARE).join(', ')})`); break; }
        const raw = +a.hardware?.adjust;
        if (!Number.isFinite(raw)) { skipped.push('set_hardware_fit: adjust must be a number of inches'); break; }
        if (Math.abs(raw) > FIT_ADJUST_LIMIT + 1e-9) { skipped.push(`set_hardware_fit: ${raw}" is more than a fit correction (±${FIT_ADJUST_LIMIT}") — that is a different size of part, not a loose dowel`); break; }
        const adj = +clampAdjust(raw).toFixed(4);
        next.hardwareFit = { ...(next.hardwareFit ?? {}) };
        if (adj === 0) delete next.hardwareFit[part]; else next.hardwareFit[part] = adj;
        if (!Object.keys(next.hardwareFit).length) delete next.hardwareFit;
        applied.push(adj === 0 ? `fit correction for the ${HARDWARE[part].name} cleared` : `every hole for the ${HARDWARE[part].name} is now cut ${adj > 0 ? '+' : ''}${adj}" (${adj > 0 ? 'looser' : 'tighter'})`);
        break;
      }
      case 'remove_assembly': {
        if (!next.assembly) { skipped.push('remove_assembly: no assembly is set'); break; }
        delete next.assembly;
        applied.push('removed the assembly (pieces preview flat on the board only)');
        break;
      }
      case 'remove_terrain': {
        next.terrains ??= [];
        const used = next.pipeline.some((o) => o.params && o.params.terrain === a.id);
        if (used) { skipped.push(`remove_terrain: "${a.id}" is still referenced by an operation`); break; }
        const before = next.terrains.length;
        next.terrains = next.terrains.filter((x) => x.id !== a.id);
        before === next.terrains.length ? skipped.push(`remove_terrain: no "${a.id}"`) : applied.push(`removed terrain "${a.id}"`);
        break;
      }
      case 'remove_shape': {
        next.shapes ??= [];
        const used = next.pipeline.some(o =>
          o.params && (o.params.shape === a.id || o.params.along === a.id));
        if (used) { skipped.push(`remove_shape: "${a.id}" is still referenced by an operation`); break; }
        const usedByShape = next.shapes.some(x => x.id !== a.id && (
          x.inset?.of === a.id || x.outset?.of === a.id || x.band?.of === a.id || x.fit?.of === a.id
          || x.union?.includes(a.id) || x.difference?.includes(a.id) || x.intersect?.includes(a.id)));
        if (usedByShape) { skipped.push(`remove_shape: "${a.id}" is referenced by another shape's derivation`); break; }
        const before = next.shapes.length;
        next.shapes = next.shapes.filter(x => x.id !== a.id);
        before === next.shapes.length ? skipped.push(`remove_shape: no "${a.id}"`) : applied.push(`removed shape "${a.id}"`);
        break;
      }
      case 'add_operation': {
        const o = a.operation;
        if (!o?.id || !CATALOG[o.strategy]) {
          skipped.push(!o?.strategy
            ? `add_operation${o?.id ? ` "${o.id}"` : ''}: needs operation: {id, strategy, params}`
            : `add_operation${o?.id ? ` "${o.id}"` : ''}: unknown strategy "${o.strategy}" — only the strategies in the catalog exist`); break;
        }
        if (opIds().has(o.id)) { skipped.push(`add_operation: "${o.id}" exists`); break; }
        const vp = validParams(o.strategy, o.params);
        if (vp.bad) { skipped.push(`add_operation "${o.id}": ${vp.bad}`); break; }
        const op = { id: o.id, strategy: o.strategy, params: vp.out };
        if (o.frame) op.frame = String(o.frame);
        const idx = o.after ? next.pipeline.findIndex(x => x.id === o.after) : -1;
        idx >= 0 ? next.pipeline.splice(idx + 1, 0, op) : next.pipeline.push(op);
        applied.push(`operation "${o.id}" (${o.strategy})`);
        break;
      }
      case 'set_operation': {
        const op = next.pipeline.find(x => x.id === (a.operation?.id ?? a.id));
        if (!op) { skipped.push(`set_operation: no "${a.operation?.id ?? a.id}"`); break; }
        const newStrategy = a.operation?.strategy;
        if (newStrategy && newStrategy !== op.strategy) {
          // converting an op to a different strategy: params are REPLACED,
          // not merged — the old strategy's params don't belong to the new one
          if (!CATALOG[newStrategy]) { skipped.push(`set_operation "${op.id}": unknown strategy "${newStrategy}"`); break; }
          const vp = validParams(newStrategy, a.operation?.params);
          if (vp.bad) { skipped.push(`set_operation "${op.id}": ${vp.bad}`); break; }
          op.strategy = newStrategy;
          op.params = vp.out;
          applied.push(`operation "${op.id}" converted to ${newStrategy}`);
          break;
        }
        const vp = validParams(op.strategy, a.operation?.params);
        if (vp.bad) { skipped.push(`set_operation "${op.id}": ${vp.bad}`); break; }
        op.params = { ...op.params, ...vp.out };
        if (a.operation?.frame !== undefined) {
          a.operation.frame ? op.frame = String(a.operation.frame) : delete op.frame;
        }
        applied.push(`operation "${op.id}" updated`);
        break;
      }
      case 'remove_operation': {
        const before = next.pipeline.length;
        next.pipeline = next.pipeline.filter(o => o.id !== a.id);
        before === next.pipeline.length ? skipped.push(`remove_operation: no "${a.id}"`) : applied.push(`removed operation "${a.id}"`);
        break;
      }
      default:
        skipped.push(`unknown action kind "${a.kind}"`);
    }
  };

  // The model's action list is data from a good-faith author who
  // sometimes gets the ORDER wrong (a shape emitted one action before
  // the control it binds; a derived chain listed backwards). Rescue
  // instead of cascading skips:
  //   1. controls first — pure additions nothing else can invalidate,
  //      and the thing everything else binds to;
  //   2. everything else in document order;
  //   3. failed set_derived / set_shape entries retried until a full
  //      sweep makes no progress (chains settle in ≤ n sweeps), then the
  //      survivors' reasons are reported.
  // Operations are NOT retried: pipeline position is machining order,
  // and their shape/control references are checked here in full.
  // actions must be an array; a model has sent an object keyed 0..n and a
  // bare string — data, not trusted shape (crashed a whole turn, 2026-09-26)
  if (payload.actions !== undefined && !Array.isArray(payload.actions)) skipped.push('actions: expected an array of action objects');
  const actions = actionList(payload);
  const ordered = [
    ...actions.filter(a => a.kind === 'add_control'),
    ...actions.filter(a => a.kind !== 'add_control'),
  ];
  // removals retry too: a teardown listed before the edit that frees it
  // ("remove shape A … then point the op at shape B") is order, not error
  const RETRYABLE = new Set(['set_derived', 'set_shape', 'remove_control', 'remove_derived', 'remove_shape', 'remove_terrain']);
  const sweep = (list) => {
    const failed = [];
    for (const a of list) {
      const before = skipped.length;
      applyOne(a);
      if (skipped.length > before && RETRYABLE.has(a.kind)) {
        failed.push({ a, msgs: skipped.splice(before) });
      }
    }
    return failed;
  };
  let failed = sweep(ordered);
  while (failed.length) {
    const again = sweep(failed.map(f => f.a));
    if (again.length === failed.length) {
      for (const f of again) skipped.push(...f.msgs);
      break;
    }
    failed = again;
  }
  // suggested next prompts ride through sanitized: model output is data —
  // strings only, trimmed, capped at 3 chips of sane length
  const suggest = (Array.isArray(payload.suggest) ? payload.suggest : [])
    .filter(s => typeof s === 'string' && s.trim())
    .map(s => s.trim())
    .filter(s => s.length <= 160)
    .slice(0, 3);
  return { recipe: next, applied, skipped, declined: declinedList(payload), summary: typeof payload.summary === 'string' ? payload.summary : '', suggest, stance: stanceOf(payload) };
}

// the model's design stance, sanitized like suggest: strings only, trimmed,
// capped — null when absent or malformed (declines and answers carry none)
export function stanceOf(payload) {
  const s = payload?.stance;
  if (!s || typeof s !== 'object') return null;
  const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : '');
  const idiom = str(s.idiom, 60);
  if (!idiom) return null;
  const decisions = (Array.isArray(s.decisions) ? s.decisions : []).map(d => str(d, 160)).filter(Boolean).slice(0, 3);
  return { idiom, why: str(s.why, 200), decisions };
}


// ------------------------------------------------------------------ the loop
//
// One-shot parsing left the author blind: the model wrote its user-facing
// summary in the same breath as its actions — before the app applied them,
// before the weave ran, before the verifier spoke. Seventeen nightly probes
// put the cost at 4–11 of 25 prompts whose summary confidently described a
// build the pipeline had refused, emptied, or never contained. The loop
// closes that gap the way a sighted author works: act, look at what
// happened, then say what was built — and fix it when the catalog can.
//
// The boundary does not move. The model still emits only recipe actions;
// what it sees between turns is the app's own deterministic report
// (applyActions' skips, the pipeline, the verifier's numbers), never a
// place to write motion. The observation is a tool_result on the same
// conversation, so the system prompt stays byte-identical across turns
// and prompt caching keeps a revise call cheap.

const MAX_OBS_ITEMS = 8;
const clip = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n - 1) + '…' : s);

// What the app did with a turn's actions, as data. weaveResult is a
// runRecipe() result or null (no weave available / not run).
export function buildObservation(applyOut, weaveResult, recipe, { picture = null, snapshot = null, sizes = false } = {}) {
  const rec = recipe ?? applyOut.recipe;
  const r = weaveResult;
  const stats = r?.report?.stats;
  const targets = (stats?.targets ?? []).map(t => ({
    name: t.name, type: t.type,
    gouges: t.gouges ?? 0, depthViolations: t.depthViolations ?? 0,
    maskViolations: t.maskViolations ?? 0, intrusionArea: t.intrusionArea ?? 0,
  }));
  const awaitingDraw = (rec.shapes ?? []).filter(sh => sh.draw).map(sh => sh.draw.of ?? sh.id);
  return {
    applied: applyOut.applied ?? [],
    skipped: applyOut.skipped ?? [],
    controls: (rec.controls ?? []).map(c => c.id),
    derived: (rec.derived ?? []).map(d => d.id),
    shapes: (rec.shapes ?? []).map(sh => sh.id),
    pipeline: (rec.pipeline ?? []).map(o => ({ id: o.id, strategy: o.strategy, ...(o.frame ? { frame: o.frame } : {}) })),
    weaved: !!r,
    ok: r ? !!r.ok : null,
    // errors carry the fix (which op, where, how far, what to do instead) and
    // the second look gets one try at it — they get more room than warnings
    errors: (r?.errors ?? []).map(e => clip(String(e), 900)),
    warnings: (r?.warnings ?? []).map(w => clip(String(w), 300)),
    stock: r?.preview?.stock ? { w: r.preview.stock.w, h: r.preview.stock.h, thickness: r.preview.stock.thickness, pinned: !!r.preview.stock.pinned } : null,
    runTimeMin: stats?.estRunTimeMin ?? null,
    pieces: Number.isFinite(r?.pieces) ? r.pieces : null,
    stack: (() => { const a = r?.preview?.assemblies?.find(x => x.kind === 'stack'); return a ? { layers: a.layers, height: a.height, align: a.align } : null; })(),
    stackDeclared: rec?.assembly?.kind === 'stack',
    rolling: (() => { const a = r?.preview?.assemblies?.find(x => x.kind === 'rolling'); return a ? { bodyLayers: a.bodyLayers, wheels: a.wheels, axles: a.axles, axleLength: a.axleLength, box: a.box } : null; })(),
    rollingDeclared: rec?.assembly?.kind === 'rolling',
    coupons: (r?.preview?.coupons ?? []).map(c => ({ part: c.part, name: c.name, step: c.step, current: c.current, holes: c.holes })),
    chair: (() => { const a = r?.preview?.assemblies?.find(x => x.kind === 'rib_chair'); return a ? { ribs: a.ribs, slats: a.slats, height: a.height, width: a.width, depth: a.depth } : null; })(),
    tower: (() => { const a = r?.preview?.assemblies?.find(x => x.kind === 'linker_tower'); return a ? { tiers: a.tiers, courses: a.courses, planks: a.planks, tops: a.tops ?? [], height: a.height, footprint: a.footprint } : null; })(),
    kit: (() => { const k = r?.preview?.kits?.[0]; return k ? { planks: k.planks ?? [], tops: k.tops ?? [], connectors: k.connectors ?? [], labels: k.labels ?? null, plankWidth: k.plankWidth, pitch: k.pitch, slotWidth: k.slotWidth, notchDepth: k.notchDepth, courseRise: k.courseRise, sheets: k.sheets, sheet: k.sheet, toolDiameter: k.toolDiameter ?? null, toolSized: !!k.toolSized, grip: k.grip ?? null } : null; })(),
    lattice: (() => { const a = r?.preview?.assemblies?.find(x => x.kind === 'lattice'); return a ? { ribsX: a.ribsX, ribsY: a.ribsY, crossings: a.crossings, height: a.height, footprint: a.footprint } : null; })(),
    ingredients: ingredientLines(r?.ingredients ?? []),
    targets,
    awaitingDraw,
    picture: picture?.w > 0 && picture?.h > 0 ? { w: picture.w, h: picture.h } : null,   // the attached picture's pixel size, for the proportion line
    // the picture of the cut (app/snapshot.mjs) rides as an image block in
    // the tool_result; the observation records only its size and content
    snapshot: snapshot ? { w: snapshot.w, h: snapshot.h, parts: snapshot.parts, marks: snapshot.marks } : null,
    // what each operation really came out as, in the frame the model
    // authors in (opt-in: runIntentLoop's `look`)
    sizes: sizes ? opSizes(r) : null,
    upright: uprightNotes(r),
    claimIssues: [],   // filled by checkClaims
  };
}

// Each built operation's footprint from the weave: width × height and
// where its center landed, in the shared authoring frame. The numbers the
// model would otherwise guess on its second look.
const MAX_SIZES = 14;
function opSizes(r) {
  const byOp = new Map();   // op id → its built entries, in pipeline order
  for (const e of r?.preview?.built ?? []) {
    const id = e?.op?.id ?? '?';
    if (!byOp.has(id)) byOp.set(id, []);
    byOp.get(id).push(e);
  }
  const out = [];
  for (const [id, entries] of byOp) {
    const b = builtBox(entries);
    if (b) out.push({ id, w: round3(b.maxX - b.minX), h: round3(b.maxY - b.minY), cx: round3((b.minX + b.maxX) / 2), cy: round3((b.minY + b.maxY) / 2) });
  }
  return out;
}

// Which way up a piece came out, in words. A set_shape path is y-DOWN
// (an SVG file) while text, posY and "at" are y-up, and the model cannot
// see its build — so a stake drawn "below" the name with negative y stands
// ABOVE it and still verifies (gallery #12, 2026-11-26: most stake markers
// came out point-up). For each text op, the smallest other op that holds
// it: how far that op reaches above and below the words, reported when
// lopsided. Measured from the woven geometry, never from the description.
const UPRIGHT_RATIO = 3, UPRIGHT_MIN = 1;
function uprightNotes(r) {
  const byOp = new Map();
  for (const e of r?.preview?.built ?? []) {
    const id = e?.op?.id ?? '?';
    if (!byOp.has(id)) byOp.set(id, { id, strategy: e?.op?.strategy, entries: [] });
    byOp.get(id).entries.push(e);
  }
  const ops = [...byOp.values()].map(o => ({ ...o, b: builtBox(o.entries) })).filter(o => o.b);
  const out = [];
  for (const t of ops.filter(o => CATALOG[o.strategy]?.params?.text)) {
    const cx = (t.b.minX + t.b.maxX) / 2, cy = (t.b.minY + t.b.maxY) / 2, th = t.b.maxY - t.b.minY;
    const holders = ops.filter(o => o !== t && !CATALOG[o.strategy]?.params?.text
      && o.b.minX <= cx && o.b.maxX >= cx && o.b.minY <= cy && o.b.maxY >= cy && (o.b.maxY - o.b.minY) > th * 1.5)
      .sort((p, q) => (p.b.maxX - p.b.minX) * (p.b.maxY - p.b.minY) - (q.b.maxX - q.b.minX) * (q.b.maxY - q.b.minY));
    const h = holders[0]; if (!h) continue;
    const above = Math.max(0, h.b.maxY - t.b.maxY), below = Math.max(0, t.b.minY - h.b.minY);
    const big = Math.max(above, below), small = Math.min(above, below);
    if (big - small < UPRIGHT_MIN || big < small * UPRIGHT_RATIO) continue;
    out.push({ text: t.id, holder: h.id, above: round3(above), below: round3(below) });
  }
  return out.slice(0, 4);
}

// Anything here that a second look could improve?
export function observationTroubled(obs) {
  return !!(obs.skipped.length || obs.ok === false || !obs.pipeline.length || obs.errors.length);
}

// The observation as the model reads it — terse, numbers first.
export function observationText(obs) {
  const lines = [];
  const list = (arr) => arr.slice(0, MAX_OBS_ITEMS).map(x => `  - ${x}`).join('\n') + (arr.length > MAX_OBS_ITEMS ? `\n  - …and ${arr.length - MAX_OBS_ITEMS} more` : '');
  lines.push(`APPLIED (${obs.applied.length}):${obs.applied.length ? '\n' + list(obs.applied) : ' nothing'}`);
  if (obs.skipped.length) lines.push(`SKIPPED (${obs.skipped.length}) — these did NOT happen:\n${list(obs.skipped)}`);
  lines.push(`RECIPE NOW: controls [${obs.controls.join(', ')}]${obs.derived.length ? `; derived [${obs.derived.join(', ')}]` : ''}${obs.shapes.length ? `; shapes [${obs.shapes.join(', ')}]` : ''}`);
  lines.push(obs.pipeline.length
    ? `PIPELINE (machining order): ${obs.pipeline.map(o => `${o.id} (${o.strategy}${o.frame ? ` in frame ${o.frame}` : ''})`).join(' → ')}`
    : 'PIPELINE: EMPTY — nothing will be machined');
  if (!obs.weaved) lines.push('WEAVE: not run');
  else if (obs.ok) {
    const bits = ['WEAVE: VERIFIED — the job posts'];
    if (obs.stock) bits.push(`board ${obs.stock.w}" × ${obs.stock.h}" × ${obs.stock.thickness}"${obs.stock.pinned ? ' (pinned blank)' : ' (auto-sized)'}`);
    if (obs.runTimeMin != null) bits.push(`about ${Math.max(1, Math.round(obs.runTimeMin))} min of machine time`);
    if (obs.pieces > 1) bits.push(`${obs.pieces} separate pieces freed in this one run, laid out side by side`);
    if (obs.stack) bits.push(`assembled preview: the pieces stack ${obs.stack.layers} high, ${+obs.stack.height.toFixed(3)}" tall, lined up on their ${obs.stack.align === 'center' ? 'centers' : 'holes'}`);
    else if (obs.stackDeclared) bits.push('assembly "stack" is set but no piece had a cutout outline to stack');
    if (obs.rolling) {
      const ax = obs.rolling.axles;
      bits.push(`assembled preview: a rolling toy ${+obs.rolling.box[0].toFixed(2)}" long × ${+obs.rolling.box[1].toFixed(2)}" tall × ${+obs.rolling.box[2].toFixed(2)}" across the axles — a body of ${obs.rolling.bodyLayers} layer${obs.rolling.bodyLayers > 1 ? 's' : ''} on ${obs.rolling.wheels} wheels and ${ax.length} bought axle${ax.length > 1 ? 's' : ''} (${ax.map((a, i) => `axle ${i + 1}: ${a.name}, ${a.wheels} wheels, ${a.bodyFit} in the body, wheels ${[...new Set(a.wheelFits)].join('/') || 'none'}, floor clearance ${a.clearance ?? '?'}"${a.waddle > 0.02 ? `, off-centre wheels: a ${a.waddle}" waddle` : ''}`).join('; ')}); the app cuts each axle ${obs.rolling.axleLength}" long — any "rolling:" warning below means it will NOT roll as built`);
    } else if (obs.rollingDeclared) bits.push('assembly "rolling" is set but the pieces do not make a body and wheels yet (see the rolling: warning)');
    for (const c of obs.coupons ?? []) bits.push(`fit coupon for the ${c.name}: ${c.holes.map(h => `hole ${h.n} = ${h.diameter}"`).join(', ')} (hole ${c.current} is what the app cuts today; each hole wears as many dimples as its number). Tell the user to try their dowel in each and say which hole it taps into snugly`);
    if (obs.chair) bits.push(`assembled preview: ${obs.chair.ribs} side ribs across ${+obs.chair.width.toFixed(2)}" with ${obs.chair.slats} slats notched into each, ${+obs.chair.height.toFixed(2)}" tall × ${+obs.chair.depth.toFixed(2)}" deep`);
    // a plain stack reads bottom to top; when tiers share one, each says what it stands on and where
    const towerTiers = (ts) => (ts.every((t, i) => i === 0 || (t.on ?? i - 1) === i - 1)
      ? ts.map(t => `${t.w} × ${t.d} cells × ${t.courses} courses`).join(', then ')
      : ts.map((t, i) => `tier ${i + 1}${i ? ` on tier ${(t.on ?? i - 1) + 1} at x ${t.x}, y ${t.y}` : ' (base)'}: ${t.w} × ${t.d} cells × ${t.courses} courses`).join('; '));
    if (obs.tower) bits.push(`assembled preview: a Linker Logs structure of ${obs.tower.tiers.length} tier${obs.tower.tiers.length > 1 ? 's' : ''} (${towerTiers(obs.tower.tiers)}) — ${obs.tower.courses} courses at its tallest, ${+obs.tower.height.toFixed(2)}" tall on a ${+obs.tower.footprint[0].toFixed(2)}" × ${+obs.tower.footprint[1].toFixed(2)}" footprint, built from ${obs.tower.planks} planks (solid walls, cross-lapped corners, ${obs.tower.tops.length ? `topped with ${obs.tower.tops.map(tp => `a ${tp.shape}${tp.count ? ` of ${tp.count}` : ''} rising ${+tp.height.toFixed(2)}" above tier ${tp.tier + 1}`).join(' and ')} — two decorative planks each, notched underneath like any plank; nothing else on the walls)` : 'open top; no ornament'})`);
    if (obs.kit) {
      const k = obs.kit, nP = k.planks.reduce((n, x) => n + x.count, 0) + k.tops.reduce((n, x) => n + x.planks, 0), nC = k.connectors.reduce((n, x) => n + x.count, 0);
      const planks = k.planks.map(x => `${x.count} × ${+x.length.toFixed(2)}" (${x.notches} notch${x.notches > 1 ? 'es' : ''} per edge)`)
        .concat(k.tops.map(x => `${x.planks} × ${+x.length.toFixed(2)}" ${x.shape} top${x.planks > 1 ? 's' : ''} (${x.notches} notch${x.notches > 1 ? 'es' : ''} underneath, rising ${+x.height.toFixed(2)}" above the plank)`)).join(', ');
      const conns = nC ? `${nC} angle connector${nC > 1 ? 's' : ''}: ${k.connectors.map(x => `${x.count} × ${x.angle}°`).join(', ')}${k.labels ? `, each scored with its angle (${k.labels} — ${/V-bit/.test(k.labels) ? 'a tool change before the cut' : 'no tool change'})` : ', unlabelled'}` : '';
      // planks alone keep the plain wording; with connectors the total leads
      const loose = obs.tower ? 'parts list' : 'kit of loose parts (no assembled view)';
      const what = nC ? `${loose}: ${nP + nC} pieces — ${nP ? `${nP} plank${nP > 1 ? 's' : ''}: ${planks}; ` : ''}${conns}` : `${obs.tower ? 'parts list' : 'kit of loose planks (no assembled view)'}: ${nP} planks — ${planks}`;
      bits.push(`${what}; ${nP ? 'each' : 'for planks'} ${+k.plankWidth.toFixed(3)}" wide with notches ${+k.slotWidth.toFixed(3)}" wide × ${+k.notchDepth.toFixed(3)}" deep every ${+k.pitch.toFixed(3)}"${k.toolDiameter ? `, cut with a ${+k.toolDiameter.toFixed(4)}" endmill${k.toolSized ? ' (sized to the planks)' : ''} that leaves ${+k.grip.toFixed(3)}" of each notch wall straight above its relief (${Math.round((k.grip / k.notchDepth) * 100)}%)` : ''}; crossed planks rise ${+k.courseRise.toFixed(3)}" per course; ${k.sheets} sheet${k.sheets > 1 ? 's' : ''} of ${k.sheet[0]}" × ${k.sheet[1]}"${k.sheets > 1 ? ' (this file cuts ONE of them — the setup param picks which)' : ''}`);
    }
    if (obs.lattice) bits.push(`assembled preview: ${obs.lattice.ribsX} × ${obs.lattice.ribsY} ribs slotted at ${obs.lattice.crossings} crossings, ${+obs.lattice.height.toFixed(3)}" tall on a ${+obs.lattice.footprint[0].toFixed(2)}" × ${+obs.lattice.footprint[1].toFixed(2)}" footprint`);
    lines.push(bits.join('; '));
    if (obs.ingredients?.length) lines.push(`INGREDIENTS (computed by the app — what the shop needs on hand; the user may say they lack one, then redesign around what they have): ${obs.ingredients.join('; ')}`);
    const bad = obs.targets.filter(t => t.gouges || t.depthViolations || t.maskViolations || t.intrusionArea);
    if (obs.targets.length) lines.push(`VERIFIER TARGETS: ${obs.targets.length} checked${bad.length ? `; flagged: ${bad.map(t => t.name).join(', ')}` : ', all clean'}`);
  } else {
    lines.push(`WEAVE: FAILED — the job will NOT post. Errors:\n${list(obs.errors.length ? obs.errors : ['(no error text)'])}`);
  }
  // the picture's proportion against the board's: a sign woven landscape
  // from a portrait photo is the model's to fix, and only it can tell a
  // flat piece (held to the picture's proportion) from a 3D one or a scene
  if (obs.picture && obs.stock && !obs.stock.pinned && obs.stock.w > 0 && obs.stock.h > 0) {
    const pa = obs.picture.w / obs.picture.h, ba = obs.stock.w / obs.stock.h;
    const word = (a) => (a > 1.15 ? 'landscape' : a < 1 / 1.15 ? 'portrait' : 'about square');
    const pw = word(pa), bw = word(ba);
    lines.push(`PICTURE vs BOARD: the picture is ${pw} (${obs.picture.w} × ${obs.picture.h} px, ${pa.toFixed(2)}:1); the auto-sized board came out ${bw} (${obs.stock.w}" × ${obs.stock.h}", ${ba.toFixed(2)}:1)${pw !== bw
      ? ' — if the picture shows ONE flat piece (a sign, plaque, panel, tray), it should keep the picture\'s proportion: re-size letters, gaps or content so the board matches, and say so; a 3D piece or a scene is not held to this'
      : ''}`);
  }
  if (obs.sizes?.length) lines.push(`SIZES (measured by the app, inches, in the frame you author in — x right, y up): ${obs.sizes.slice(0, MAX_SIZES).map(z => `${z.id} ${z.w} × ${z.h} centered at (${z.cx}, ${z.cy})`).join('; ')}${obs.sizes.length > MAX_SIZES ? `; …and ${obs.sizes.length - MAX_SIZES} more` : ''}`);
  if (obs.upright?.length) lines.push(`WHICH WAY UP (measured by the app; "above" is toward the top of the words as they read): ${obs.upright.map(u => `${u.holder} reaches ${u.above}" ABOVE the text ${u.text} and ${u.below}" BELOW it`).join('; ')}. Check that against the request — a stake's point, a handle, a leg or a tail goes BELOW the words; a hanging loop or a roof goes above. If it is the wrong way up, the cause is almost always a set_shape path: a path is y-DOWN (negative y is HIGHER on the piece), the opposite of posY — negate the path's y values and fix it now.`);
  if (obs.snapshot) lines.push(`PICTURE OF THE CUT: attached as the image in this result — ${obs.snapshot.parts} cutout outline${obs.snapshot.parts === 1 ? '' : 's'} (light) with ${obs.snapshot.marks} recessed area${obs.snapshot.marks === 1 ? '' : 's'} (dark${obs.picture ? '' : '; darker = deeper'}), rendered by the app from the geometry that will actually be machined. ${obs.picture ? "Compare it with the user's picture: pose, proportion, where the markings sit." : 'Look at it as someone who never read the request: what would they say this piece is? Check for text running off its part, elements stacked on each other or far off-center, and a part left blank.'}`);
  if (obs.warnings.length) lines.push(`WARNINGS:\n${list(obs.warnings)}`);
  if (obs.awaitingDraw.length) lines.push(`AWAITING THE USER'S DRAWING: ${obs.awaitingDraw.join(', ')} (ops using these skip until drawn — that is expected, not a failure)`);
  if (obs.claimIssues?.length) lines.push(`CLAIMS CHECK — REFUSED (the recipe does not substantiate these; fix the recipe if the catalog can, otherwise move the item to declined and reword the summary):\n${list(obs.claimIssues.map(c => c.message))}`);
  else if (obs.claimsDeclared) lines.push('CLAIMS CHECK: consistent with the recipe');
  else if (obs.pipeline.length) lines.push('CLAIMS: none declared — declare faces / pieces / parts / dataSource / mating on your next call');
  return lines.join('\n');
}

// ------------------------------------------------------------ the claims channel
//
// The verifier proves motion against declared geometry; the observation
// shows the model what applied. Neither can see a SEMANTIC overclaim —
// "flip the board for the other word" when both words sit on one face,
// "carves the real bathymetry" from land tiles, "a matching walnut plug"
// with one cutout op. These are claims about what the job delivers, so
// the model declares them in a small closed vocabulary and this check
// compares each against the recipe — then also lints the summary for the
// same promises when the claims are silent. Deterministic; the model's
// words are data here, never evidence.

const CUTOUT_STRATEGIES = new Set(['tag_cutout', 'disc_cutout', 'shape_cutout', 'part', 'fit_coupon']);
// every furniture verb (furniture_design, and the furniture_assembly guest
// that lowers to the same interpreter) frees panels made to fit each other.
// Matching the family by name, not one id: for ten days after
// furniture_assembly shipped, every assembly build had its honest pieces /
// parts / mating claims refused and "parts made to fit each other" pushed
// into the user's declined list (the picture lane made it visible: 6/6).
const FURNITURE_RE = /^furniture_/;
const MULTI_PIECE = new Set(['rib_lattice', 'rib_chair', 'linker_logs']);   // one op, many pieces, counted by the weave
const makesParts = (strategy) => CUTOUT_STRATEGIES.has(strategy) || FURNITURE_RE.test(strategy) || MULTI_PIECE.has(strategy);
const TWO_SIDED_RE = /\b(other side|both sides|two[- ]sided|double[- ]sided|flip (it|the board|the sign|the piece|the part|over)|flip-over|back side|reverse side|second face|back face)\b/i;
const BATHY_RE = /\b(bathymetr\w*|underwater (depth|terrain|canyon)|lake ?bottom|lake ?bed|sea ?floor|seabed|ocean floor|water depth|depth of the (lake|bay|water)|underwater)\b/i;
const PLUG_RE = /\b(matching|mating|walnut|maple|cherry|contrasting)\s+(plug|insert|inlay piece|inlay part)s?\b|\bplug (that|which) (fills|fits|drops)|\binlay plug|\bplug part\b/i;
const mentions = (list, re) => list.some(d => re.test(`${d.what ?? ''} ${d.why ?? ''}`));

// weavePieces: the piece count the weave actually computed (runRecipe's
// `pieces` — separate pieces, nested cutouts counted once), when a weave
// ran; null otherwise. The cutout count stays the upper bound either way.
export function checkClaims(claims, recipe, summary = '', declined = [], weavePieces = null) {
  const issues = [];
  const pipeline = recipe?.pipeline ?? [];
  const cutouts = pipeline.filter(o => CUTOUT_STRATEGIES.has(o.strategy));
  const furniture = pipeline.some(o => FURNITURE_RE.test(o.strategy));
  const multi = pipeline.some(o => MULTI_PIECE.has(o.strategy));
  const terrain = pipeline.some(o => o.strategy === 'terrain_relief');
  const c = claims && typeof claims === 'object' ? claims : null;
  const push = (code, message, autoDecline) => issues.push({ code, message, ...(autoDecline ? { autoDecline } : {}) });

  // faces
  if (c?.faces === 'both') {
    push('faces', 'claims.faces "both": this job machines ONE face in one setup — there is no flip or second setup in the catalog. Declare "top" and decline the back-face work.',
      { what: 'the back face (a second, flipped setup)', why: 'Loom machines one face per job — cut the other side as a separate job' });
  } else if (TWO_SIDED_RE.test(summary) && !mentions(declined, /side|face|flip/i)) {
    push('faces-text', `the summary says "${summary.match(TWO_SIDED_RE)[0]}", but nothing here machines a second face — everything is on one face of the board. Decline the other side (or reword if you meant one face).`,
      { what: 'the other side of the board', why: 'Loom machines one face per job — both elements are on the same face; cut the other side as a separate job' });
  }
  // data source
  if (c?.dataSource && !['none', 'land-elevation', 'user-file'].includes(c.dataSource)) {
    push('dataSource', `claims.dataSource "${c.dataSource}" is not a source that exists here — terrain is public land elevation only.`);
  }
  if (terrain && BATHY_RE.test(summary) && !mentions(declined, /bathymetr|underwater|depth/i)) {
    push('bathymetry', `the summary promises "${summary.match(BATHY_RE)[0]}", but terrain_relief carves LAND elevation tiles — lakes and seas read as a flat water surface. Decline the underwater depth; describe it as the surrounding land relief.`,
      { what: 'underwater depth (bathymetry)', why: 'the terrain source is land elevation only — the water surface reads flat; no bathymetry data is available' });
  }
  // parts and pieces
  for (const part of Array.isArray(c?.parts) ? c.parts : []) {
    if (!part || typeof part !== 'object') continue;
    const op = pipeline.find(o => o.id === part.opId);
    if (!op) push('phantom-part', `claims.parts "${part.name}": no operation "${part.opId}" exists in the pipeline.`);
    else if (!makesParts(op.strategy)) push('phantom-part', `claims.parts "${part.name}": operation "${part.opId}" is ${op.strategy}, which does not free a piece — only a cutout (tag/disc/shape), rib_lattice or a furniture verb does.`);
  }
  if (PLUG_RE.test(summary) && cutouts.length < 2 && !furniture && !mentions(declined, /plug|inlay|insert|mating/i)) {
    push('phantom-plug', `the summary promises "${summary.match(PLUG_RE)[0]}", but there is ${cutouts.length ? 'only one cutout op' : 'no cutout op'} — a plug needs its own cutout of the same letters, and the catalog has no kerf/clearance fit. Decline the plug.`,
      { what: 'the matching plug / inlay piece', why: 'no operation produces a mating part — the catalog cuts pockets and outlines, not kerf-fitted inlay pairs' });
  }
  if (Number.isFinite(c?.pieces) && c.pieces > cutouts.length && !furniture && !multi) {
    push('pieces', `claims.pieces ${c.pieces}, but one run frees at most ${cutouts.length} (one per cutout op). Say the user re-runs with the control for the rest, or add the cutouts.`);
  } else if (Number.isFinite(c?.pieces) && Number.isFinite(weavePieces) && weavePieces > 0 && c.pieces !== weavePieces && !furniture) {
    // the weave counted the pieces this run frees (a cutout ends a piece;
    // one that encloses earlier pieces nests them). A mismatch is either
    // a slot authored as a cutout (it became a loose offcut) or a set the
    // summary undersells — both are the model's to resolve
    push('pieces', `claims.pieces ${c.pieces}, but the recipe as woven frees ${weavePieces} separate piece${weavePieces === 1 ? '' : 's'} (a cutout ENDS a piece; a cutout enclosing earlier pieces nests them). ${weavePieces > c.pieces
      ? 'If some cutout was meant as a slot or window INSIDE a part, make it pocket_shape at full depth before that part\'s cutout; otherwise the user is getting more pieces than you told them — count them.'
      : 'Fewer pieces come free than you claim — a cutout that encloses an earlier one nests it (one part, not two). Fix the recipe or the claim.'}`);
  }
  if (c?.mating === true && !furniture) {
    push('mating', 'claims.mating true: only the furniture verbs produce parts made to fit each other — nothing else here is fitted to anything. Decline the fit.',
      { what: 'parts made to fit each other', why: 'only the furniture joinery verbs produce mating parts; other cutouts are independent outlines' });
  }
  return { issues, declared: !!c && Object.keys(c).length > 0 };
}

// Deterministic corrections for issues the model left standing on its last
// call: a postscript the user reads, and a decline entry for each catalog-
// level impossibility (so the gap report still records the demand).
export function claimCorrections(issues) {
  const declines = issues.filter(i => i.autoDecline).map(i => i.autoDecline);
  const notes = issues.map(i => i.message.replace(/^claims\.\w+ [^:]*: /, '').replace(/ Decline .*$|Declare .*$|Say the user.*$/, '').trim());
  return { declines, postscript: notes.length ? ` (Checked against the recipe: ${notes.join(' ')})` : '' };
}

const REVISE_TEXT = `That is what the app did with your actions: the recipe as it stands and the weave/verify result. Look before you speak:
1. If something was SKIPPED, the weave FAILED, or a thing the user asked for is missing from the pipeline — and the catalog can express it — emit corrective actions now. They apply ON TOP of the current recipe: set_operation / set_shape / set_control to change what exists, add_operation only for what is missing, remove_operation for what should go. Never re-add what is already there.
2. If it cannot be built, put it on declined (what + why). Do not leave it implied as done.
3. If CLAIMS CHECK lists refusals, fix the recipe when the catalog can; otherwise move each refused item to declined and drop it from the summary. Re-declare claims with the next call.
4. Rewrite summary FROM SCRATCH to describe only what is built and verified NOW — or, if it still fails, say plainly what failed. Never describe an intention as a result.
5. Keep 2–3 suggest chips.
An empty actions list is the right answer when nothing needs to change.`;

// with the look on (sizes + a picture every time) the model is asked to use them
const LOOK_STEP = `
6. LOOK at the PICTURE OF THE CUT and the SIZES before you answer: would a stranger handed this piece name the thing that was asked for? Text wider than the part it sits on, two elements on top of each other, something far off-center, or a part with nothing on it is a fault even when the weave verifies — fix it now with real numbers from SIZES.`;

// A whole-request decline with nothing built: one more call to walk the
// fallback ladder (see LADDER_RULE) before the user is left empty-handed.
const LADDER_TEXT = `NOTHING WAS BUILT: you declined the whole request and the pipeline is empty, so the user gets no cut file at all. Walk the ladder once more before leaving it there:
1. Is there a strategy that makes the thing after all?
2. Would a plain flat part that does its job (an outline with the holes, slots and pockets it needs) serve?
3. Would a DEPICTION serve — a plaque or sign naming the subject, a GLYPH LIBRARY symbol, simple geometry that stands for it, or a draw shape the user sketches? The likeness rule still stands: never freehand an animal, person, vehicle or logo.
If a rung holds, emit the actions now, say plainly in the summary what the user is getting INSTEAD of what they asked for, and keep what was not made on declined. If the ask is unsafe or unlawful, or no single-sided flat piece could honestly stand for it, answer with empty actions and the same decline — that is a correct answer too.`;

const FINAL_TEXT = `That is the result after your corrections. This is the LAST call: emit NO actions. Give only the honest summary of the state shown (built and verified, or what still fails and why), the declined list, and 2–3 suggest chips.`;

// The next request in the same conversation: the model's previous content
// (with its tool_use) as the assistant turn, then our observation as the
// tool_result plus the instruction. System, tools, and tool_choice are
// unchanged so the cached prefix is reused.
export function buildReviseRequest(prevReq, assistantContent, toolUseId, observation, { final = false, image = null, look = false, ladder = false, alsoAnswer = [] } = {}) {
  // the picture of the cut rides INSIDE the tool_result (a tool result may
  // carry image blocks), so it is unmistakably the app's observation
  const resultContent = image
    ? [{ type: 'text', text: observationText(observation) }, { type: 'image', source: { type: 'base64', media_type: image.media_type, data: image.data } }]
    : observationText(observation);
  return {
    ...prevReq,
    messages: [
      ...prevReq.messages,
      { role: 'assistant', content: assistantContent },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: toolUseId, content: resultContent },
          // other calls in the same reply were applied with this one
          ...alsoAnswer.map(id => ({ type: 'tool_result', tool_use_id: id, content: 'Applied together with your other call in that reply — see its result. Send ONE apply_recipe_actions call per reply.' })),
          { type: 'text', text: ladder ? LADDER_TEXT : final ? FINAL_TEXT : look ? REVISE_TEXT.replace('\nAn empty actions list', `${LOOK_STEP}\nAn empty actions list`) : REVISE_TEXT },
        ],
      },
    ],
  };
}

// Errors the app shows verbatim (kept here so every caller says the same
// thing). `retryable` tells the UI nothing was applied.
export class IntentError extends Error {
  constructor(message, { retryable = true } = {}) { super(message); this.retryable = retryable; }
}

// A weave that THROWS (a strategy bug on unusual input) is still an
// observation: the model gets the error text and can route around it,
// instead of the whole turn dying. The app's own render path reports the
// same failure on its next weave.
// the picture of the cut must never sink a turn: a rasterizer bug is a
// missing image, not a failed build
function safeSnapshot(result) {
  try { return snapshotWeave(result); } catch { return null; }
}

async function safeWeave(weave, recipe) {
  try { return await weave(recipe); }
  catch (e) {
    return { ok: false, errors: [`the weave crashed: ${e?.message ?? e} (a strategy bug on this input — try different parameters or a different strategy, and say so in the summary)`], warnings: [], preview: { empty: true } };
  }
}

// the lookup is the app's own network code: whatever it does, the turn
// goes on (a thrown lookup is "nothing found", never a dead turn)
async function safeLookUp(lookUp, subject) {
  try {
    const r = await lookUp(subject);
    return r && typeof r === 'object' ? r : { ok: false, subject, reason: 'error', message: 'the lookup returned nothing' };
  } catch (e) {
    return { ok: false, subject, reason: 'error', message: String(e?.message ?? e).slice(0, 200) };
  }
}

// What the model searched for and what came back, read off a response's
// content blocks: the query from each web_search call and the pages in its
// result. Tolerant by design — these blocks are the API's, not ours.
export function webSearches(content) {
  const out = [];
  if (!Array.isArray(content)) return out;
  const byId = new Map();
  for (const b of content) {
    if (b?.type === 'server_tool_use' && b.name === 'web_search') {
      const row = { query: String(b.input?.query ?? '').slice(0, 200), results: [] };
      byId.set(b.id, row); out.push(row);
    } else if (b?.type === 'web_search_tool_result') {
      const row = byId.get(b.tool_use_id) ?? (() => { const r = { query: '', results: [] }; out.push(r); return r; })();
      if (Array.isArray(b.content)) row.results = b.content.filter(x => x?.type === 'web_search_result' && x.url).slice(0, 5).map(x => ({ title: String(x.title ?? '').slice(0, 120), url: x.url }));
      else if (b.content?.error_code) row.error = b.content.error_code;
    }
  }
  return out;
}

// several payloads from one reply, folded into one: actions and declines
// concatenated in order, the last summary / claims / stance / suggest kept
function mergePayloads(payloads) {
  const out = { actions: [], declined: [] };
  for (const p of payloads) {
    out.actions.push(...actionList(p));
    out.declined.push(...declinedList(p));
    for (const k of ['summary', 'claims', 'stance', 'suggest', 'observed']) {
      const v = p?.[k];
      if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) out[k] = v;
    }
  }
  return out;
}

const dedupeDeclined = (list) => {
  const seen = new Set(), out = [];
  for (const d of list) {
    if (!d || typeof d !== 'object') continue;
    const k = String(d.what ?? '').trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k); out.push(d);
  }
  return out;
};

// The app's own sentence for a verified build whose builder left the
// summary blank: what it is called, what was machined, on what board, and
// how many pieces come free — every word from the recipe and the weave.
export function plainBuiltSummary(recipe, obs) {
  const counts = new Map();
  for (const op of recipe?.pipeline ?? []) { const k = String(op.strategy ?? '').replace(/_/g, ' '); counts.set(k, (counts.get(k) ?? 0) + 1); }
  const kinds = [...counts].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k));
  const n = recipe?.pipeline?.length ?? 0;
  const name = typeof recipe?.name === 'string' && recipe.name.trim() && !/^untitled/i.test(recipe.name.trim()) ? recipe.name.trim() : '';
  let out = `Built and verified${name ? `: ${name}` : ''}`;
  if (n) out += ` — ${n} operation${n === 1 ? '' : 's'} (${clip(kinds.join(', '), 160)})`;
  if (obs?.stock) out += ` on a ${obs.stock.w}" × ${obs.stock.h}" × ${obs.stock.thickness}" board`;
  if (obs?.pieces != null && obs.pieces > 0) out += `, ${obs.pieces} piece${obs.pieces === 1 ? '' : 's'} cut free`;
  return out + '.';
}

// Drive a full intent turn: parse → apply → weave → (revise → apply →
// weave)* until the model has nothing left to change, up to maxTurns
// model calls. The last summary is written with the final state in view.
//
//   call(req)   → Promise<Anthropic messages response JSON>
//   weave(rec)  → Promise<runRecipe result> (or omit: apply-only observations)
//   mode        'always' (default) — every action-bearing turn gets a look;
//               'trouble' — only when the observation has skips/failures;
//               'off' — the old one-shot behavior.
//
// Returns { recipe, turns, summary, firstSummary, declined, suggest, usage,
//           revised, fixes } — turns[i] carries payload/applied/skipped/
//           observation for logging and measurement.
// onDraft({ turn, recipe, summary, declined, result, ok }) — called (never
// awaited) after each weave the model is about to look at, FIRST TURN
// INCLUDED: the page may show that woven state while the second look runs,
// so the person sees the design about halfway through the wait instead of
// a spinner. It is PROVISIONAL — a fix turn, a claims correction or the
// rollback guard may still change it — so a renderer labels it a draft and
// keeps export shut until the loop returns.
export async function runIntentLoop({ recipe, utterance, shop = {}, model, call, weave = null, maxTurns = 3, mode = 'always', image = null, exemplars = null, client = null, onDraft = null, lookUp = null, search = false, onStage = null, measure = false, look = false, ladder = false, subjects = false, review = null, route = false, cache = false }) {
  // cache: mark the fixed part of the system prompt cacheable on every call this turn makes
  if (cache) { const send = call; call = (r) => send(withPromptCache(r)); }
  const turns = [];
  // Anthropic's usage fields, summed across calls (the probe prices from them)
  const usage = { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, web_search_requests: 0 };
  const searches = [];   // { query, results: [{ title, url }] } — what the model looked up, for the page to cite
  const tally = (data) => {
    usage.calls++;
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) usage[k] += data?.usage?.[k] ?? 0;
    usage.web_search_requests += data?.usage?.server_tool_use?.web_search_requests ?? 0;
    searches.push(...webSearches(data?.content));
  };
  const stage = (info) => { try { onStage?.(info); } catch { /* a label must never break a turn */ } };
  const base = { ...(model ? { model } : {}), shop, image, exemplars, client, measure: !!measure && !!weave, ladder: !!ladder, subjects: !!subjects && !!lookUp, review: review || null,
    // prompt routing (opt-in): only the shelves this ask points at are documented
    shelves: route ? pickShelves({ utterance, recipe, image, exemplars }) : null };
  const reads = [];      // shelves the model pulled with read_docs this turn
  const measures = [];   // every measure call this turn: { items } as answered
  let laddered = false;
  let req = buildParseRequest(recipe, utterance, { ...base, lookUp: !!lookUp });
  const lookups = [];    // every findReference() result this turn, in order
  let searchDropped = null;
  let cur = recipe;
  const picture = image ? imageSize(image) : null;
  const cap = mode === 'off' ? 1 : Math.max(1, maxTurns);
  for (let t = 0; t < cap; t++) {
    let data;
    try {
      data = await call(req);
    } catch (e) {
      // a model we did not know rejects forced tool choice: switch this
      // conversation to 'auto' + the call-the-tool rule and try once more
      if (t === 0 && req.tool_choice?.type !== 'auto' && /tool_choice/.test(e?.message ?? '')) {
        req = withAutoToolChoice(req);
        data = await call(req);
      } else throw e;
    }
    tally(data);
    // The model asked to SEE the thing first: fetch the reference and start
    // the turn over with it attached (see REFERENCE_TOOL). At most
    // MAX_LOOKUPS — the second exists for "that is the town, not the
    // courthouse". A failed lookup is still an answer: the turn goes on
    // and the model is told there is nothing to look at.
    for (let n = 0; t === 0 && lookUp && n < MAX_LOOKUPS; n++) {
      const ask = data?.content?.find(b => b.type === 'tool_use' && b.name === REFERENCE_TOOL.name);
      if (!ask) break;
      const subject = String(ask.input?.subject ?? '').trim();
      stage({ stage: 'lookup', subject });
      const found = await safeLookUp(lookUp, subject);
      // a likeness lookup (opt-in): the photo is drawn from, not measured
      found.kind = base.subjects && ask.input?.kind === 'subject' ? 'subject' : 'structure';
      lookups.push(found);
      stage({ stage: 'found', subject, reference: found });
      const more = n + 1 < MAX_LOOKUPS;
      // no search for a refused subject: nothing is going to be built from it
      const withSearch = !!search && found.reason !== 'refused' && found.kind !== 'subject';   // …and a likeness has no dimensions to search for
      req = buildParseRequest(recipe, utterance, { ...base, lookUp: more, reference: found, search: withSearch });
      try {
        data = await call(req);
      } catch (e) {
        // an account with web search switched off rejects the whole request,
        // and a relay reports that as a bare failure — so ANY failure of the
        // search-bearing call earns one try without it (never a cancel)
        if (!withSearch || e?.name === 'AbortError' || /cancel|stopped/i.test(e?.message ?? '')) throw e;
        searchDropped = String(e?.message ?? e).slice(0, 200);
        req = buildParseRequest(recipe, utterance, { ...base, lookUp: more, reference: found, search: false });
        data = await call(req);
      }
      tally(data);
    }
    // the API's own search loop can stop to be resumed: send the turn back
    // as it stands (no extra user message) and it carries on
    for (let n = 0; data?.stop_reason === 'pause_turn' && n < 2; n++) {
      req = { ...req, messages: [...req.messages, { role: 'assistant', content: data.content }] };
      data = await call(req);
      tally(data);
    }
    // only apply_recipe_actions is acted on: a find_reference past its
    // allowance (or on a later turn) is not a build, and neither is measure
    const isAction = (b) => b.type === 'tool_use' && b.name !== REFERENCE_TOOL.name && b.name !== MEASURE_TOOL.name && b.name !== READ_DOCS_TOOL.name;
    // The model asked how big something comes out: answer in the SAME
    // conversation and let it author. MAX_MEASURES answers per user turn;
    // one call past that is told so (a tool_use must always be answered).
    for (let n = 0; base.measure && n <= MAX_MEASURES; n++) {
      const ask = Array.isArray(data?.content) && !data.content.some(isAction) ? data.content.find(b => b.type === 'tool_use' && b.name === MEASURE_TOOL.name) : null;
      if (!ask || data.stop_reason === 'max_tokens') break;
      const over = measures.length >= MAX_MEASURES;
      let answer;
      if (over) answer = `No more measurements this turn (${MAX_MEASURES} allowed). Call apply_recipe_actions now with what you have.`;
      else {
        stage({ stage: 'measure' });
        const m = await measureItems(cur, ask.input, weave ? (rec) => safeWeave(weave, rec) : null);
        measures.push({ turn: t, items: m.items });
        answer = `${m.text}\n${measures.length >= MAX_MEASURES ? 'That was the last measurement this turn. ' : ''}Now call apply_recipe_actions.`;
      }
      req = { ...req, messages: [...req.messages, { role: 'assistant', content: data.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: ask.id, content: answer, ...(over ? { is_error: true } : {}) }] }] };
      data = await call(req);
      tally(data);
    }
    // The model asked for documentation that was not loaded (prompt
    // routing): hand it over as the tool's result, same conversation — the
    // system prompt and its cache are untouched. A measure call may follow.
    for (let n = 0; base.shelves && n <= MAX_READS + MAX_MEASURES; n++) {
      const asks = Array.isArray(data?.content) && !data.content.some(isAction) && data.stop_reason !== 'max_tokens' ? data.content.filter(b => b.type === 'tool_use' && (b.name === READ_DOCS_TOOL.name || b.name === MEASURE_TOOL.name)) : [];
      if (!asks.some(b => b.name === READ_DOCS_TOOL.name)) break;
      const results = asks.map(b => {
        if (b.name !== READ_DOCS_TOOL.name) return { type: 'tool_result', tool_use_id: b.id, content: 'Not answered — ask again on its own after reading the documentation.', is_error: true };
        const name = String(b.input?.shelf ?? '').trim().toLowerCase();
        const known = shelfNames().includes(name);
        if (!known) return { type: 'tool_result', tool_use_id: b.id, content: `No shelf "${name}". Shelves: ${shelfNames().join(', ')}.`, is_error: true };
        if (reads.length >= MAX_READS) return { type: 'tool_result', tool_use_id: b.id, content: 'No more documentation this turn. Call apply_recipe_actions now with what you have.', is_error: true };
        stage({ stage: 'docs', shelf: name });
        reads.push({ turn: t, shelf: name });
        return { type: 'tool_result', tool_use_id: b.id, content: `${shelfDoc(name)}\n\nThat is the documentation. Now call apply_recipe_actions.` };
      });
      req = { ...req, messages: [...req.messages, { role: 'assistant', content: data.content }, { role: 'user', content: results }] };
      data = await call(req);
      tally(data);
    }
    let toolUse = data?.content?.find(isAction);
    // under tool_choice 'auto' a model may answer in prose instead of calling
    // the tool (Fable 5.1, 1 of 25 probe rows): nudge once, same conversation
    if (!toolUse && t === 0 && req.tool_choice?.type === 'auto' && Array.isArray(data?.content)) {
      const nudge = 'Call apply_recipe_actions now with what you just described (or an empty actions list plus declined entries). Do not answer in text.';
      // a tool call left open (a measure past its allowance) must be answered or the API refuses the conversation
      const open = data.content.filter(b => b.type === 'tool_use' && (b.name === MEASURE_TOOL.name || b.name === READ_DOCS_TOOL.name));
      req = { ...req, messages: [...req.messages, { role: 'assistant', content: data.content }, { role: 'user', content: open.length ? [...open.map(b => ({ type: 'tool_result', tool_use_id: b.id, content: 'Not available now.', is_error: true })), { type: 'text', text: nudge }] : nudge }] };
      data = await call(req);
      tally(data);
      toolUse = data?.content?.find(isAction);
    }
    if (!toolUse) {
      if (t === 0) throw new IntentError('the model returned no actions');
      break;   // a revise turn that produced nothing: keep the state we have
    }
    // a response cut off at the token ceiling arrives as a PARTIAL action
    // list that would half-build silently — refuse the whole first turn;
    // on a later turn keep the previous state and stop
    if (data.stop_reason === 'max_tokens') {
      if (t === 0) throw new IntentError('that answer overran its budget mid-build, so nothing was applied — ask for it in smaller pieces (and describe repeated layouts as a pattern rather than listing every piece)');
      break;
    }
    // Several apply_recipe_actions calls in ONE reply (seen from a small
    // model even when told not to): they are one answer written in pieces.
    // Apply them together, in order, and answer every call — an unanswered
    // tool_use makes the API refuse the next request.
    const allUses = data.content.filter(isAction);
    const extraUses = allUses.filter(b => b !== toolUse);
    const p0 = extraUses.length ? mergePayloads(allUses.map(b => b.input ?? {})) : (toolUse.input ?? {});
    const p0Actions = actionList(p0);
    if (t === 0 && !p0Actions.length && !declinedList(p0).length && !(typeof p0.summary === 'string' && p0.summary.trim())) {
      throw new IntentError('the model came back empty-handed — nothing was applied; hit Generate again');
    }
    const out = applyActions(cur, p0);
    cur = out.recipe;
    const turn = {
      payload: p0, applied: out.applied, skipped: out.skipped, declined: out.declined,
      summary: out.summary, suggest: out.suggest, stance: out.stance, usage: data.usage ?? null, observation: null,
    };
    turns.push(turn);
    const hadActions = p0Actions.length > 0;
    // nothing changed → nothing new to look at: a pure decline on turn 0,
    // or a revise turn that wrote its summary with the state already in view
    if (!hadActions) {
      // …unless that leaves the user with NOTHING: a whole-request decline
      // on an empty recipe earns one walk down the fallback ladder
      if (ladder && !laddered && t === 0 && cap > 1 && !cur.pipeline.length && out.declined.length) {
        laddered = true;
        turn.laddered = true;
        turn.observation = buildObservation(out, null, cur, { picture });
        turn.recipe = cur;
        req = buildReviseRequest(req, data.content, toolUse.id, turn.observation, { ladder: true, alsoAnswer: extraUses.map(b => b.id) });
        continue;
      }
      break;
    }
    if (t === cap - 1) break;
    const result = weave ? await safeWeave(weave, cur) : null;
    // with a picture in play, the second look also SEES the cut (rendered
    // from the lowered geometry) next to the user's picture; with `look`
    // on it sees the cut every time, picture or not
    const drawnFromReference = lookups.some(r => r.ok && r.kind === 'subject' && r.photo);   // a likeness is compared with its photo
    const snapshot = (picture || look || drawnFromReference) && result ? safeSnapshot(result) : null;
    turn.snapshot = snapshot ? { w: snapshot.w, h: snapshot.h, parts: snapshot.parts, marks: snapshot.marks } : null;
    turn.observation = buildObservation(out, result, cur, { picture, snapshot, sizes: !!look });
    turn.recipe = cur;   // the state this observation describes (applyActions never mutates it later)
    turn.claims = p0.claims && typeof p0.claims === 'object' ? p0.claims : (turns[turns.length - 2]?.claims ?? null);
    const cc = checkClaims(turn.claims, cur, out.summary, out.declined, result?.ok ? result.pieces : null);
    turn.observation.claimIssues = cc.issues;
    turn.observation.claimsDeclared = cc.declared;
    if (onDraft) {
      // a courtesy to the page: a renderer that throws or stalls must never
      // slow the loop or break the turn
      try { const p = onDraft({ turn: t, recipe: cur, summary: out.summary, declined: out.declined, result, ok: result ? !!result.ok : null }); p?.catch?.(() => {}); } catch { /* ignored */ }
    }
    if (mode === 'trouble' && !observationTroubled(turn.observation)) break;
    req = buildReviseRequest(req, data.content, toolUse.id, turn.observation, { final: t === cap - 2, image: snapshot, look: !!look, alsoAnswer: extraUses.map(b => b.id) });
  }
  const first = turns[0], last = turns[turns.length - 1];
  const suggest = last.suggest?.length ? last.suggest : first.suggest;
  const stance = turns.map(x => x.stance).filter(Boolean).pop() ?? null;   // the build turn's stance (a revise turn may restate it)
  let summary = (typeof last.summary === 'string' ? last.summary : '').trim();
  // never fall back to the FIRST summary once a look has happened — that
  // one was written blind, which is the whole problem
  if (!summary && turns.length === 1) summary = (typeof first.summary === 'string' ? first.summary : '').trim();
  // A blank summary leaves the user with only the verdict badge (Sonnet 5
  // returned empty summaries on 5 of 25 probe rows, including a failing
  // build). Say the deterministic minimum from what the app knows.
  if (!summary) {
    const obs = [...turns].reverse().find(x => x.observation)?.observation ?? null;
    const declined = dedupeDeclined(turns.flatMap(x => x.declined ?? []));
    const bits = [];
    if (obs?.ok) bits.push(plainBuiltSummary(cur, obs));
    else if (obs && !obs.pipeline.length) bits.push('Nothing was built.');
    else if (obs) bits.push(`The build does not verify yet${obs.errors[0] ? `: ${obs.errors[0]}` : '.'}`);
    else if (!cur.pipeline.length) bits.push('Nothing was built.');
    if (declined.length) bits.push(`Declined: ${declined.map(d => d.what).join('; ')}.`);
    summary = bits.join(' ') || 'No summary was given.';
    last.synthesizedSummary = true;
  }
  // The last allowed call was told "no actions", but a model that still
  // sees a fix will sometimes emit it anyway (seen live: ornament-shape-set
  // fixed itself on the final call and then described the OLD state, since
  // it never saw the result). Those actions are applied — but nobody has
  // looked. Weave once more and, when the verdict differs from what the
  // model was shown, say so in one deterministic sentence.
  const lastHadActions = actionList(last.payload).length > 0;
  if (lastHadActions && turns.length > 1 && weave && last.applied.length) {
    const result = await safeWeave(weave, cur);
    last.observation = buildObservation({ applied: last.applied, skipped: last.skipped, recipe: cur }, result, cur, { picture });
    last.recipe = cur;
    const shown = turns[turns.length - 2].observation;
    const before = shown ? shown.ok : null, after = last.observation.ok;
    if (after !== before) {
      const firstErr = last.observation.errors[0];
      summary += after
        ? ' (Update: after those last corrections the weave verifies and the job posts.)'
        : ` (Update: after those last corrections the weave still fails${firstErr ? ` — ${firstErr}` : ''}.)`;
      last.postscript = true;
    }
  }

  // Claims left standing: the final summary is checked against the final
  // recipe; anything refused gets a deterministic postscript and a decline.
  const finalClaims = last.payload?.claims && typeof last.payload.claims === 'object' ? last.payload.claims : ([...turns].reverse().find(x => x.claims)?.claims ?? null);
  const lastObs = [...turns].reverse().find(x => x.observation?.weaved)?.observation;
  const finalCheck = checkClaims(finalClaims, cur, summary, dedupeDeclined(turns.flatMap(x => x.declined ?? [])), lastObs?.ok ? lastObs.pieces : null);
  let claimIssues = finalCheck.issues;
  let claimDeclines = [];
  if (claimIssues.length) {
    const corr = claimCorrections(claimIssues);
    summary += corr.postscript;
    claimDeclines = corr.declines;
    last.claimsCorrected = true;
  }

  // Rollback guard: a second look must never leave the user worse off than
  // a state that already verified. The final state is the last OBSERVED one
  // (the last turn's own, when it acted; otherwise the state it was shown).
  // If that fails and an earlier turn verified, that earlier recipe is what
  // the user gets — with the failure named — instead of a broken "fix"
  // (pumpkin-porch-sign, 2026-09-26: turn 1 verified, the second look nudged
  // the text out of the pinned tag).
  let rolledBack = null;
  const finalIdx = last.observation ? turns.length - 1 : turns.length - 2;
  const finalObs = finalIdx >= 0 ? turns[finalIdx].observation : null;
  if (finalObs && finalObs.ok === false) {
    for (let j = finalIdx - 1; j >= 0; j--) {
      if (turns[j].observation?.ok === true && turns[j].recipe) {
        cur = turns[j].recipe;
        const firstErr = finalObs.errors[0];
        rolledBack = { fromTurn: finalIdx, toTurn: j, error: firstErr ?? null };
        const kept = (typeof turns[j].summary === 'string' ? turns[j].summary : '').trim();
        summary = `${kept ? kept + ' ' : ''}(A later correction broke verification${firstErr ? ` — ${firstErr}` : ''} — so it was undone; this earlier version, which verifies, is what you have.)`;
        break;
      }
    }
  }
  return {
    recipe: cur,
    turns,
    summary,
    firstSummary: first.summary ?? '',
    declined: dedupeDeclined([...turns.flatMap(x => x.declined ?? []), ...claimDeclines]),
    suggest,
    stance,                          // { idiom, why, decisions } or null — rides onto recipe.stance
    usage,
    revised: turns.length > 1,
    fixes: turns.slice(1).reduce((n, x) => n + x.applied.length, 0),
    rolledBack,
    claimIssues,                     // refused claims still standing at the end (already corrected in summary/declined)
    claimsCaught: turns.some(x => x.observation?.claimIssues?.length) && !claimIssues.length,   // the second look fixed them    // the reference this build was made from (the last lookup that found
    // something), every lookup tried, what was searched, and why search was
    // dropped if the API refused it — for the page to show and credit
    measures,                        // what the model asked the app to measure, and the answers
    laddered,                        // a whole-request decline was sent back down the fallback ladder
    route: route ? { shelves: base.shelves, reads } : null,   // which shelves were documented (null = everything), and what the model pulled
    reference: [...lookups].reverse().find(r => r.ok) ?? null,
    lookups,
    searches,
    searchDropped,
  };
}

// ------------------------------------------------------------- the cascade
//
// Small model first, escalate on failure. The verifier is a judge that
// costs nothing, so a cheap attempt that does not hold is simply tried
// again one rung up — the user never receives the cheap failure. An
// attempt is kept only when it built something, the final state verifies,
// nothing was declined and nothing had to be corrected after the fact;
// anything else escalates. The top rung also walks the fallback ladder
// (`ladder`), so the last word on a hard ask is a depiction, not a refusal.
// A question answered without actions is not a failure and stays put.
//
// Measured 2026-11-12 on 25 prompts: Haiku 5.5 alone costs about 1.5% of
// Opus 5.5 per prompt and answers in a quarter of the time; the cascade's
// cost is the cheap attempt plus the fraction that escalates.
export const CASCADE_MODELS = ['claude-haiku-5-5', DEFAULT_MODEL];

// What the next rung is told when the judge sent a build up: the findings,
// and whether to FIX the earlier build (it is the right thing, short of the
// ask) or start over (it is the wrong thing). Null when there is nothing
// specific to say.
export function reviewNote(verdict, { fixing = false } = {}) {
  if (!verdict || verdict.verdict !== 'redo') return null;
  const found = [];
  if (verdict.onSubject === false) found.push(`it built the wrong thing (${verdict.subject || 'something else'}) instead of what is asked for`);
  if (verdict.reduced) found.push('it is a cut-down version of the request (one of a set, a placeholder, or a sample where the whole was asked)');
  for (const m of verdict.missing ?? []) found.push(`missing: ${m}`);
  for (const m of verdict.makeable ?? []) found.push(`declined, though a 3-axis router cutting flat sheet from the top can make it: ${m}`);
  if (!found.length && verdict.why) found.push(verdict.why);
  if (!found.length) return null;
  const list = found.map(x => `- ${x}`).join('\n');
  return fixing
    ? `A CHECKER'S FINDINGS ON THE BUILD IN THE CURRENT RECIPE (a first attempt at this same request — it verifies, but it falls short of the request):\n${list}\nMake the recipe the WHOLE request. Keep what is sound and change or add what the findings name (set_operation / add_operation / set_shape on top of what is there); where the first attempt's approach cannot get there, remove those operations and build that part your own way. The findings are a checker's reading of the request, not the request: if one asks for something the request does not, or for something this machine truly cannot make, leave it and say so. Write the summary for the user as the answer to their request — do not mention the first attempt or the checker.`
    : `A CHECKER'S FINDINGS ON AN EARLIER ATTEMPT AT THIS REQUEST (discarded — the recipe is as it was before it):\n${list}\nBuild the request itself, and do not repeat that. Do not mention the earlier attempt or the checker in the summary.`;
}

// why an attempt is not good enough to hand to the user (null = keep it)
export function escalateReason(out, finalWeave, startRecipe, { declinesToJudge = false } = {}) {
  if (!out) return 'no answer';
  const built = out.recipe?.pipeline?.length ?? 0;
  const acted = out.turns.some(t => t.applied?.length);
  // a partial decline on a build that stands is the JUDGE's to rule on
  // (a real limit of the machine is not worth a second, dearer attempt)
  if (out.declined?.length && !(declinesToJudge && built)) return built ? 'declined part of the request' : 'declined the request';
  if (!acted) return null;                       // an answered question: nothing to verify
  if (!built) return 'built nothing';
  if (finalWeave && finalWeave.ok === false) return `did not verify: ${clip(String(finalWeave.errors?.[0] ?? 'no error text'), 160)}`;
  if (out.rolledBack) return 'a correction broke the build and was rolled back';
  if (out.claimIssues?.length) return 'claimed something the recipe does not deliver';
  if (out.turns[out.turns.length - 1].skipped?.length) return 'left actions that did not apply';
  if ((out.recipe.shapes ?? []).some(sh => sh.draw) && !(startRecipe?.shapes ?? []).some(sh => sh.draw)) return 'left the drawing to the user';
  return null;
}

/**
 * runIntentLoop over a ladder of models, cheapest first.
 *   opts     everything runIntentLoop takes (its `model` is ignored)
 *   models   cheapest → most capable (default CASCADE_MODELS)
 *   onTier({ tier, model, reason })  called before each attempt after the
 *            first, with why the previous one was not kept
 * Returns the kept attempt's result plus { model, tier, attempts: [{ model,
 * reason, ok, usage, ms }], usageByModel } — `usage` stays the kept
 * attempt's own; cost is summed from attempts.
 */
export async function runIntentCascade(opts, { models = CASCADE_MODELS, onTier = null, judge = true, judgeModel = undefined } = {}) {
  const attempts = [];
  let verified = null;   // the best earlier attempt that at least verified
  let handoff = null;    // { recipe?, review } — the judge's findings on the rung below, for this rung
  for (let i = 0; i < models.length; i++) {
    const model = models[i], top = i === models.length - 1;
    if (i > 0) { try { onTier?.({ tier: i, model, reason: attempts[i - 1].reason }); } catch { /* a label never breaks a turn */ } }
    const t0 = Date.now();
    let out = null, final = null, reason = null, verdict = null;
    try {
      // a build the judge sent up arrives WITH its findings: the right thing
      // built short is fixed in place, the wrong thing is started over
      const given = handoff; handoff = null;
      out = await runIntentLoop({ ...opts, model, ...(top && models.length > 1 ? { ladder: true } : {}), ...(given?.recipe ? { recipe: given.recipe } : {}), ...(given?.review ? { review: given.review } : {}) });
      if (given) out.handoff = { fixing: !!given.recipe, review: given.review };
      // a fix turn that changed nothing answers with the build it was
      // handed: its declines are the earlier attempt's as well as its own
      if (given?.recipe && given.declined?.length) out.declined = dedupeDeclined([...(out.declined ?? []), ...given.declined]);
      final = opts.weave && out.recipe.pipeline.length ? await safeWeave(opts.weave, out.recipe) : null;
      reason = escalateReason(out, final, opts.recipe, { declinesToJudge: judge && !top });
      // It built, it verifies, it declined nothing — but is it the thing
      // that was asked for? Below the top rung a separate judge rules on
      // that from the facts and the picture; a build it will not pass, or
      // could not rule on, goes up a rung. (The top rung has nowhere to go.)
      if (!reason && judge && !top && final && out.turns.some(x => x.applied?.length)) {
        verdict = await judgeBuild(opts.call, { utterance: opts.utterance, recipe: out.recipe, weaveResult: final, declined: out.declined, image: opts.image ?? null, ...(judgeModel ? { model: judgeModel } : {}) });
        if (verdict.verdict !== 'keep') {
          reason = verdict.verdict === null ? `not judged: ${verdict.why}`
            : `judge: ${!verdict.onSubject ? `off-subject (${verdict.subject})` : verdict.reduced ? 'a reduced version of the ask' : verdict.missing.length ? `missing ${verdict.missing.slice(0, 3).join('; ')}` : verdict.makeable.length ? `declined what this machine can make: ${verdict.makeable.slice(0, 3).join('; ')}` : verdict.why}`;
          const fixing = verdict.verdict === 'redo' && verdict.onSubject !== false && final.ok;
          const review = reviewNote(verdict, { fixing });
          if (review) handoff = fixing ? { recipe: out.recipe, review, declined: (out.declined ?? []).filter(d => !verdict.makeable.includes(clip(String(d.what ?? '').trim(), 120))) } : { review };
        }
      }
    } catch (e) {
      // the user stopped it, or there is nowhere left to go: that is the answer
      if (e?.name === 'AbortError' || /cancel|stopped/i.test(e?.message ?? '') || (top && !verified)) throw e;
      reason = `failed: ${clip(String(e?.message ?? e), 160)}`;
    }
    attempts.push({ model, reason, ok: final ? !!final.ok : null, errors: final && !final.ok ? (final.errors ?? []).slice(0, 3).map(e => clip(String(e), 300)) : [], usage: out?.usage ?? null, ms: Date.now() - t0, ...(out?.handoff ? { handoff: out.handoff.fixing ? 'fix' : 'findings' } : {}), ...(verdict ? { judge: { model: verdict.model, verdict: verdict.verdict, onSubject: verdict.onSubject ?? null, reduced: verdict.reduced ?? null, missing: verdict.missing ?? [], makeable: verdict.makeable ?? [], subject: verdict.subject ?? '', why: verdict.why, usage: verdict.usage } } : {}) });
    const pack = (o, tier) => ({ ...o, model: models[tier], tier, attempts, usageByModel: Object.fromEntries(attempts.filter(a => a.usage).map(a => [a.model, a.usage])) });
    if (out && !reason) return pack(out, i);
    if (out && final?.ok && (!verified || top)) verified = { out, tier: i };
    if (top) {
      // the top rung's answer stands — unless it does not verify and a
      // cheaper rung's did: a build that cuts beats one that does not
      if (out && (final?.ok || !verified || !out.recipe.pipeline.length && !verified)) return pack(out, i);
      if (verified) return pack(verified.out, verified.tier);
      return pack(out, i);
    }
  }
  throw new IntentError('no model was configured');
}

// ------------------------------------------------- did it build what was asked
//
// The verifier proves a build will cut; it cannot tell a router jig from a
// name tag. On 2026-11-12 three small-model builds verified while being the
// WRONG THING (name tags for a jig, a fretboard and a kalimba), and nothing
// escalated. This gate is the check for that: one small request — no
// catalog, no rules — that shows a judge the ask, the facts of the build
// as the app computed them, and the picture of the cut, and asks whether
// this is the thing that was asked for and whether anything named is
// missing. The builder's own summary is deliberately NOT shown: the judge
// rules on what will be cut, not on what was said about it.
export const JUDGE_TOOL = {
  name: 'report_check',
  description: 'Report whether the build matches the request.',
  input_schema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'in a few words, what the BUILD is, judged only from the facts and the picture (e.g. "a rectangular name tag", "a plate with a 4×4 grid of holes")' },
      on_subject: { type: 'boolean', description: 'true if the build is an attempt at the thing the request asks for; false if it is a different thing (a name tag when a jig was asked for) or generic filler' },
      missing: { type: 'array', items: { type: 'string' }, description: 'pieces or features the request NAMES that are absent from the build and are not on the declined list — each in a few words. Empty when nothing named is missing. Do not list things the request never asked for, choices of size or style, or anything on the declined list.' },
      reduced: { type: 'boolean', description: 'true if the build is a clearly cut-down version of the ask: one of a set that was asked for, a placeholder outline, a sample row where a full pattern was asked' },
      declined_makeable: { type: 'array', items: { type: 'string' }, description: 'the DECLINED items, copied word for word, that this machine COULD have made: anything a flat-sheet, top-face, 3-axis job does — holes, slots, pockets, engraving, an outline, more pieces of the same kind, a pattern or grid, panels joined into a box. Leave out declines that are real limits: the back face, turned or round parts, true 3D forms, bends, bought hardware, moving mechanisms, data the app does not have. Empty when nothing was declined or every decline is a real limit.' },
      verdict: { type: 'string', enum: ['keep', 'redo'], description: '"keep" when it is the thing asked for, nothing named is missing, and every decline is a real limit; "redo" when it is off-subject, reduced, missing something the request names, or declined something this machine could have made' },
      why: { type: 'string', description: 'one sentence, for the log' },
    },
    required: ['subject', 'on_subject', 'missing', 'reduced', 'declined_makeable', 'verdict', 'why'],
  },
};
export const JUDGE_MODEL = 'claude-haiku-5-5';
const JUDGE_SYSTEM = `You check CNC router builds. A person asked for something to be cut on a 3-axis router from flat sheet stock, top face only, and a builder produced a job. You are shown the request, the FACTS of the job as the machine software computed them, and usually a top-down PICTURE of what will be cut (light grey = the part's outline, darker = recessed, darker still = deeper, near black = cut through).

Decide two things, from the facts and the picture only:
1. Is this the thing that was asked for? A build of a different object, or a generic sign or tag standing in for the object, is off-subject.
2. Is anything the request NAMES missing — a piece, a feature, a count ("eight bars", "six holes", "two lanes") — that is not on the DECLINED list?

3. For each item on the DECLINED list: could this machine have made it? The builder refused those openly, so they are never "missing" — but a refusal is only acceptable when it is a real limit of the machine. It cuts flat sheet from the top face with a spinning bit: holes, slots, pockets at a depth, engraved text, any outline, many pieces in one job, grids and patterns, flat panels that slot together into a box or frame. It cannot cut the back face, turn round parts, make true 3D or undercut forms, bend material, supply hardware (bearings, clips, hinges, screws) or make moving mechanisms. "I only built one of the eight", "not authored yet", "would need more operations" and "the catalog has no way" for something in the first list are NOT real limits: list those under declined_makeable.

Be strict about the object and the things the request names. Be relaxed about everything the request left open: exact sizes, proportions, fonts, corner radii, bit sizes, where on the piece a feature sits, added holding tabs, and sensible extras. A rough count is fine when the picture is small; a set of one where several were asked is not. A flat piece that does the job of something this machine cannot make whole is on-subject.

Answer only by calling report_check.`;

const digestParams = (params) => {
  const out = [];
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === '' || v === null || v === undefined || k === 'feedRate' || k === 'toolDiameter') continue;
    const s = Array.isArray(v) ? `[${v.length} item${v.length === 1 ? '' : 's'}: ${clip(JSON.stringify(v), 220)}]` : typeof v === 'object' ? JSON.stringify(v) : String(v);
    out.push(`${k}=${clip(s, 260)}`);
  }
  return out.join(', ');
};

// What the judge is shown about a build — computed from the recipe and the
// weave, never from the builder's words.
export function buildFacts(recipe, weaveResult, declined = []) {
  const vals = Object.fromEntries((recipe.controls ?? []).map(c => [c.id, c.default]));
  const lines = [];
  lines.push(`NAME: ${recipe.name ?? 'Untitled'}; stock ${recipe.stock?.thickness}" thick`);
  if (recipe.controls?.length) lines.push(`CONTROLS (the sliders and text boxes the user gets, with defaults): ${recipe.controls.slice(0, 24).map(c => `${c.label ?? c.id} = ${JSON.stringify(c.default)}`).join('; ')}${recipe.controls.length > 24 ? `; …and ${recipe.controls.length - 24} more` : ''}`);
  if (recipe.shapes?.length) lines.push(`SHAPES DEFINED: ${recipe.shapes.slice(0, 30).map(sh => `${sh.id} (${Object.keys(sh).filter(k => k !== 'id' && k !== 'open')[0] ?? 'path'})`).join(', ')}`);
  lines.push(`OPERATIONS, in machining order (${recipe.pipeline.length}):`);
  for (const op of recipe.pipeline.slice(0, 40)) {
    // bound values shown resolved, so "text={ctrl:label}" reads as the text
    const params = Object.fromEntries(Object.entries(op.params ?? {}).map(([k, v]) => [k, v && typeof v === 'object' && 'ctrl' in v ? vals[v.ctrl] : v]));
    lines.push(`- ${op.id}: ${op.strategy}${op.frame ? ` on ${op.frame}` : ''} — ${digestParams(params) || 'defaults'}`);
  }
  if (recipe.pipeline.length > 40) lines.push(`- …and ${recipe.pipeline.length - 40} more`);
  const obs = buildObservation({ applied: [], skipped: [] }, weaveResult, recipe, { sizes: true });
  if (obs.stock) lines.push(`BOARD: ${obs.stock.w}" × ${obs.stock.h}" × ${obs.stock.thickness}"`);
  if (obs.pieces != null) lines.push(`SEPARATE PIECES CUT FREE: ${obs.pieces}`);
  if (obs.sizes?.length) lines.push(`SIZES of each operation as cut (inches): ${obs.sizes.slice(0, 30).map(z => `${z.id} ${z.w} × ${z.h}`).join('; ')}`);
  for (const k of ['stack', 'chair', 'tower', 'lattice']) if (obs[k]) lines.push(`ASSEMBLY (${k}): ${clip(JSON.stringify(obs[k]), 300)}`);
  if (obs.kit) lines.push(`KIT: ${clip(JSON.stringify({ planks: obs.kit.planks, tops: obs.kit.tops, connectors: obs.kit.connectors }), 300)}`);
  if (obs.ingredients?.length) lines.push(`MATERIALS: ${obs.ingredients.join('; ')}`);
  lines.push(`VERIFIED BY THE MACHINE SOFTWARE: ${weaveResult ? (weaveResult.ok ? 'yes' : 'NO') : 'not checked'}`);
  lines.push(declined.length ? `DECLINED openly by the builder, with its reason:\n${declined.slice(0, 8).map(d => `- ${clip(String(d.what ?? ''), 110)} — ${clip(String(d.why ?? ''), 200)}`).join('\n')}` : 'DECLINED: nothing');
  return lines.join('\n');
}

export function buildJudgeRequest({ utterance, recipe, weaveResult, declined = [], image = null, model = JUDGE_MODEL }) {
  // a long thin part (a 42" neck) rasters into a picture thousands of
  // pixels tall at full width: shrink it until it is a reasonable image
  let snap = weaveResult ? safeSnapshot(weaveResult) : null;
  if (snap && snap.h > 1200) { try { snap = snapshotWeave(weaveResult, { w: Math.max(120, Math.floor(480 * 1200 / snap.h)) }) ?? snap; } catch { /* keep the tall one */ } }
  const content = [
    ...(image ? [{ type: 'image', source: { type: 'base64', media_type: image.media_type, data: image.data } }, { type: 'text', text: 'Above: the picture the person attached to their request.' }] : []),
    { type: 'text', text: `THE REQUEST:\n${(utterance ?? '').trim() || DEFAULT_IMAGE_UTTERANCE}\n\nTHE FACTS OF THE BUILD:\n${buildFacts(recipe, weaveResult, declined)}` },
    ...(snap ? [{ type: 'image', source: { type: 'base64', media_type: snap.media_type, data: snap.data } }, { type: 'text', text: 'Above: the PICTURE of what will be cut.' }] : [{ type: 'text', text: '(No picture of the cut is available for this build — judge from the facts.)' }]),
  ];
  return {
    model, max_tokens: 8000, system: JUDGE_SYSTEM,
    messages: [{ role: 'user', content }],
    tools: [JUDGE_TOOL],
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
  };
}

// Run the judge. Never throws: a judge that cannot be reached or does not
// answer in form returns verdict null, and the caller decides what an
// unjudged build is worth (the cascade treats it as "redo" — unproven).
export async function judgeBuild(call, args) {
  const req = buildJudgeRequest(args);
  try {
    const data = await call(req);
    const use = data?.content?.find(b => b.type === 'tool_use' && b.name === JUDGE_TOOL.name);
    const v = use?.input;
    if (!v || typeof v !== 'object' || !['keep', 'redo'].includes(v.verdict)) return { verdict: null, why: 'the judge did not answer in form', usage: data?.usage ?? null, model: req.model };
    const missing = (Array.isArray(v.missing) ? v.missing : []).filter(x => typeof x === 'string' && x.trim()).map(x => clip(x.trim(), 120)).slice(0, 8);
    // the verdict follows from the findings, whatever word the judge chose
    const makeable = (Array.isArray(v.declined_makeable) ? v.declined_makeable : []).filter(x => typeof x === 'string' && x.trim()).map(x => clip(x.trim(), 120)).slice(0, 8);
    const redo = v.on_subject === false || v.reduced === true || missing.length > 0 || makeable.length > 0 || v.verdict === 'redo';
    return { verdict: redo ? 'redo' : 'keep', onSubject: v.on_subject !== false, reduced: v.reduced === true, missing, makeable, subject: clip(String(v.subject ?? ''), 120), why: clip(String(v.why ?? ''), 240), usage: data.usage ?? null, model: req.model };
  } catch (e) {
    if (e?.name === 'AbortError' || /cancel|stopped/i.test(e?.message ?? '')) throw e;
    return { verdict: null, why: `the judge could not be reached: ${clip(String(e?.message ?? e), 120)}`, usage: null, model: req.model };
  }
}
