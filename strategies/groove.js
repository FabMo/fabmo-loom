// Grooves along lines: a spindle bit run down a line at one depth.
//
//   generateGrooves(lines, params) → { moves, target, warnings, stats }
//     lines   [{ points: [{x,y}…], depth, closed? }]
//     params  { safeZ }
//
// The fold line of sheet material is the case this exists for: a V-bit run
// along the bend to leave a thin skin as the hinge. The bit's shape decides
// what the groove looks like; the motion is only "tip on this line, this
// deep", and that is exactly what the { type:'paths' } target declares.

export function generateGrooves(lines, params = {}) {
  const safeZ = params.safeZ;
  if (!(safeZ > 0)) throw new Error('generateGrooves: params.safeZ must be > 0');
  const moves = [], kept = [];
  let cutLength = 0;
  for (const line of lines) {
    if (!(line.depth > 0)) throw new Error('generateGrooves: every line needs a positive depth');
    const raw = line.closed ? [...line.points, line.points[0]] : line.points;
    const pts = [];
    for (const p of raw) { const q = pts[pts.length - 1]; if (!q || Math.hypot(p.x - q.x, p.y - q.y) > 1e-6) pts.push({ x: p.x, y: p.y }); }
    if (pts.length < 2) continue;
    kept.push({ points: pts, depth: line.depth });
    if (moves.length) moves.push({ type: 'rapid', z: safeZ });
    moves.push({ type: 'rapid', x: pts[0].x, y: pts[0].y });
    moves.push({ type: 'linear', z: -line.depth });
    for (let i = 1; i < pts.length; i++) {
      moves.push({ type: 'linear', x: pts[i].x, y: pts[i].y });
      cutLength += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
  }
  return { moves, target: { type: 'paths', paths: kept }, warnings: [], stats: { lines: kept.length, cutLength: Math.round(cutLength * 1000) / 1000 } };
}
