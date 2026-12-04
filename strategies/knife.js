// Tangential knife: cut along lines with a steered blade.
//
//   generateKnifeCuts(paths, tool, params) → { moves, target, warnings, stats }
//     paths   [{ points: [{x,y}…], depth, closed? }]   cut in the order given
//     tool    { bladeWidth, maxTurnDeg = 120 }
//     params  { safeZ }
//
// A knife has no kerf and no radius: the tool point rides the line itself.
// What it does have is a heading. The blade must point along the cut, so:
//   - it is turned to the first segment's direction in the air, then plunged;
//   - at a corner it keeps cutting straight to one blade-width short of the
//     corner, then swings to the next direction over that last blade-width
//     (the machine point stays on the line throughout);
//   - a corner sharper than maxTurnDeg is not swung through: finish the
//     segment, lift, turn in the air, plunge again.
// This is the tangential_knife app's algorithm (the one that has cut real
// sheet), lowered onto the rail: headings ride the moves as `b` (degrees
// CCW from +X, continuous within a cut) and the post makes axis words.
//
// The target is { type:'paths' }: the lines and how deep each is cut.
// Different depths are how one tool both scores (part way) and cuts through.

export function generateKnifeCuts(paths, tool = {}, params = {}) {
  const width = tool.bladeWidth;
  if (!(width > 0)) throw new Error('generateKnifeCuts: tool.bladeWidth must be > 0');
  const maxTurn = tool.maxTurnDeg ?? 120;
  const safeZ = params.safeZ;
  if (!(safeZ > 0)) throw new Error('generateKnifeCuts: params.safeZ must be > 0');
  const moves = [], warnings = [], kept = [];
  let cutLength = 0, lifts = 0, short = 0;
  const norm = a => { while (a > 180) a -= 360; while (a <= -180) a += 360; return a; };

  for (const path of paths) {
    if (!(path.depth > 0)) throw new Error('generateKnifeCuts: every path needs a positive depth');
    const raw = path.closed ? [...path.points, path.points[0]] : path.points;
    const pts = [];
    for (const p of raw) { const q = pts[pts.length - 1]; if (!q || Math.hypot(p.x - q.x, p.y - q.y) > 1e-6) pts.push({ x: p.x, y: p.y }); }
    if (pts.length < 2) continue;
    kept.push({ points: pts, depth: path.depth });
    const z = -path.depth;
    const dir = pts.slice(1).map((p, i) => Math.atan2(p.y - pts[i].y, p.x - pts[i].x) * 180 / Math.PI);
    let b = norm(dir[0]);
    if (moves.length) moves.push({ type: 'rapid', z: safeZ });
    moves.push({ type: 'rapid', x: pts[0].x, y: pts[0].y });
    moves.push({ type: 'rapid', b });
    moves.push({ type: 'linear', z });
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i], a = pts[i - 1], len = Math.hypot(p.x - a.x, p.y - a.y);
      cutLength += len;
      if (i === pts.length - 1) { moves.push({ type: 'linear', x: p.x, y: p.y }); break; }
      const turn = norm(dir[i] - dir[i - 1]);
      if (Math.abs(turn) <= maxTurn + 0.01) {
        if (Math.abs(turn) > 0.01 && len >= width) {
          const k = 1 - width / len;
          if (k > 1e-6) moves.push({ type: 'linear', x: a.x + (p.x - a.x) * k, y: a.y + (p.y - a.y) * k });
        } else if (Math.abs(turn) > 0.01) short++;
        b += turn;
        moves.push(Math.abs(turn) > 0.01 ? { type: 'linear', x: p.x, y: p.y, b } : { type: 'linear', x: p.x, y: p.y });
      } else {
        moves.push({ type: 'linear', x: p.x, y: p.y });
        moves.push({ type: 'rapid', z: safeZ });
        b = norm(dir[i]);
        moves.push({ type: 'rapid', b });
        moves.push({ type: 'linear', z });
        lifts++;
      }
    }
  }
  if (short) warnings.push(`${short} corner(s) follow a segment shorter than the blade is wide (${width}) — the blade turns across the whole segment there`);
  return {
    moves,
    target: { type: 'paths', paths: kept },
    warnings,
    stats: { paths: kept.length, cutLength: Math.round(cutLength * 1000) / 1000, lifts },
  };
}
