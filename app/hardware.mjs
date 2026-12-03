// BOUGHT PARTS — the small library of stock hardware a Loom job may be
// designed around (2026-12-02, the toymaking season: a pull toy needs an
// axle, and an axle is a dowel from the hardware store).
//
// The rule that keeps this honest: A BOUGHT PART IS ONLY EVER CUT TO
// LENGTH, never shaped. Everything else is still cut on the machine; the
// library only says what a hole must measure for the part to fit it, and
// the app works out how much of the part to buy and how long to cut it.
//
// Fit is the whole job. A hole "for a 1/4 dowel" means three different
// sizes depending on what the joint does:
//   spin — the part turns freely in the hole (an axle running in a body)
//   slip — slides on by hand without slop (a ring on a peg)
//   snug — taps in and holds with a drop of glue (a wheel on its axle)
// and store-bought dowels are rarely their nominal size, so every part
// carries an ADJUST (inches, added to every hole cut for it): the fit
// coupon (catalog fit_coupon) is how a shop finds its number once.

export const FIT_ALLOWANCE = {
  spin: 1 / 32,     // the classic toy-maker's 9/32" hole for a 1/4" axle
  slip: 0.010,
  snug: 0,
};
export const FITS = Object.keys(FIT_ALLOWANCE);
export const FIT_ADJUST_LIMIT = 0.03;   // a bigger correction means the wrong part, not a loose dowel

const dowel = (frac, d) => ({
  kind: 'dowel',
  name: `${frac}" hardwood dowel`,
  diameter: d,
  stick: 36,                       // sold length, inches
  fits: FITS,
});

export const HARDWARE = {
  'dowel-1/4': dowel('1/4', 0.25),
  'dowel-3/8': dowel('3/8', 0.375),
  'dowel-1/2': dowel('1/2', 0.5),
  'dowel-3/4': dowel('3/4', 0.75),
  // a pull string: the hole only has to pass it, so every fit is the same
  'cord-1/8': { kind: 'cord', name: '1/8" cotton cord', diameter: 0.125, passAllowance: 1 / 16, length: 30, fits: ['slip'] },
};

/** Clamp a fit adjustment to the believable range; NaN → 0. */
export function clampAdjust(v) {
  const n = +v;
  if (!Number.isFinite(n)) return 0;
  return Math.max(-FIT_ADJUST_LIMIT, Math.min(FIT_ADJUST_LIMIT, n));
}

/**
 * The hole a bought part needs. adjusts: { [partId]: inches } — the
 * recipe's own fit corrections laid over the shop's.
 * @returns {{ diameter, part, fit, def, adjust } | { error }}
 */
export function holeFor(partId, fit, adjusts = {}) {
  const id = String(partId ?? '').trim();
  const def = HARDWARE[id];
  if (!def) return { error: `no bought part "${id}" in the hardware library (${Object.keys(HARDWARE).join(', ')})` };
  const f = String(fit || (def.kind === 'cord' ? 'slip' : 'snug')).trim();
  if (def.kind !== 'cord' && !(f in FIT_ALLOWANCE)) return { error: `unknown fit "${f}" — spin (turns freely), slip (slides on by hand) or snug (taps in, glued)` };
  const adjust = clampAdjust(adjusts?.[id]);
  const allowance = def.kind === 'cord' ? def.passAllowance : FIT_ALLOWANCE[f];
  return { diameter: +(def.diameter + allowance + adjust).toFixed(4), part: id, fit: def.kind === 'cord' ? 'slip' : f, def, adjust };
}

/** recipe-level corrections over shop-level ones. */
export function fitAdjusts(recipe, shop) {
  return { ...(shop?.hardwareFit ?? {}), ...(recipe?.hardwareFit ?? {}) };
}

/** A length in shop fractions, rounded UP to the next 1/16" (an axle cut short is scrap). */
export function shopLength(inches) {
  const s = Math.ceil(inches * 16 - 1e-6);
  const whole = Math.floor(s / 16), num = s % 16;
  if (!num) return `${whole}"`;
  const g = [8, 4, 2, 1].find(k => num % k === 0);
  return `${whole ? `${whole} ` : ''}${num / g}/${16 / g}"`;
}
export const roundUp16 = (inches) => Math.ceil(inches * 16 - 1e-6) / 16;

/** How many sold lengths cover these cut pieces (kerf and a squaring cut per piece allowed for). */
export function sticksFor(def, lengths) {
  const total = lengths.reduce((a, l) => a + l + 0.125, 0);
  return Math.max(1, Math.ceil(total / (def.stick ?? 36)));
}

/** The library as the model reads it. */
export function hardwareDoc() {
  return Object.entries(HARDWARE).map(([id, d]) => d.kind === 'cord'
    ? `  "${id}" — ${d.name}, a pull string (the hole passes it: ${+(d.diameter + d.passAllowance).toFixed(4)}")`
    : `  "${id}" — ${d.name} (holes: spin ${+(d.diameter + FIT_ALLOWANCE.spin).toFixed(4)}", slip ${+(d.diameter + FIT_ALLOWANCE.slip).toFixed(4)}", snug ${+(d.diameter + FIT_ALLOWANCE.snug).toFixed(4)}")`).join('\n');
}
