// Pixel paint for the 線画 tool: antialiased brush and eraser strokes over the region fills.
// A stroke is first drawn as coverage (0–255, the most any part of the stroke covers a pixel), then laid on
// the paint in one go, so overlapping parts of one stroke don't pile up along its soft edge.

// rgba: the brush paint (straight alpha). cut: how far the eraser took the region fill away (0–255).
// hole: how far it took the base away. All made on first use.
export interface Paint { W: number; H: number; rgba: Uint8ClampedArray | null; cut: Uint8Array | null; hole: Uint8Array | null }
export type Box = [number, number, number, number]; // x0, y0, x1, y1, inclusive
export const newPaint = (W: number, H: number): Paint => ({ W, H, rgba: null, cut: null, hole: null });
export const unite = (a: Box | null, b: Box | null): Box | null => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

// Draws the stroke's segments from point `from` on into `cov`, keeping the larger coverage per pixel.
// pts: x, y, radius per point. clip: only pixels of that region take paint.
// Returns the pixels touched, or null.
export function strokeCov(cov: Uint8Array, W: number, H: number, pts: ArrayLike<number>, from = 0, clip?: { region: Int32Array; r: number }): Box | null {
  const n = Math.floor(pts.length / 3); if (!n) return null;
  let box: Box | null = null;
  const seg = (ax: number, ay: number, ar: number, bx: number, by: number, br: number) => {
    const R = Math.max(ar, br) + 1;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - R)), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + R));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - R)), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + R));
    if (x0 > x1 || y0 > y1) return;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy, dr = br - ar;
    for (let y = y0; y <= y1; y++) {
      const row = y * W, py = y - ay;
      for (let x = x0; x <= x1; x++) {
        const px = x - ax;
        let t = L2 > 0 ? (px * dx + py * dy) / L2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = px - dx * t, ey = py - dy * t, a = ar + dr * t - Math.sqrt(ex * ex + ey * ey) + 0.5;
        if (a <= 0) continue;
        const i = row + x; if (clip && clip.region[i] !== clip.r) continue;
        const v = a >= 1 ? 255 : Math.round(a * 255);
        if (v > cov[i]) cov[i] = v;
      }
    }
    box = unite(box, [x0, y0, x1, y1]);
  };
  if (n === 1) seg(pts[0], pts[1], pts[2], pts[0], pts[1], pts[2]);
  for (let k = Math.max(1, from); k < n; k++) { const i = k * 3; seg(pts[i - 3], pts[i - 2], pts[i - 1], pts[i], pts[i + 1], pts[i + 2]); }
  return box;
}

// Lays the coverage in `box` on the paint and clears it from `cov`.
// c: the color to paint, or null to erase (the brush paint and the region fill; the base too with `base`).
export function applyCov(p: Paint, cov: Uint8Array, box: Box, c: [number, number, number] | null, base = false) {
  const { W, H } = p, N = W * H;
  if (c) p.rgba ??= new Uint8ClampedArray(N * 4);
  else { p.cut ??= new Uint8Array(N); if (base) p.hole ??= new Uint8Array(N); }
  const P = p.rgba, cut = p.cut!, hole = p.hole;
  for (let y = box[1]; y <= box[3]; y++) for (let i = y * W + box[0], e = y * W + box[2]; i <= e; i++) {
    const v = cov[i]; if (!v) continue; cov[i] = 0;
    const q = i * 4;
    if (c) {
      const a = v / 255, da = P![q + 3] / 255 * (1 - a), oa = a + da;
      P![q] = (c[0] * a + P![q] * da) / oa; P![q + 1] = (c[1] * a + P![q + 1] * da) / oa; P![q + 2] = (c[2] * a + P![q + 2] * da) / oa; P![q + 3] = oa * 255;
    } else {
      const k = 255 - v;
      if (P) P[q + 3] = Math.round(P[q + 3] * k / 255);
      cut[i] = 255 - Math.round((255 - cut[i]) * k / 255);
      if (base && hole) hole[i] = 255 - Math.round((255 - hole[i]) * k / 255);
    }
  }
}
export const clearCov = (cov: Uint8Array, W: number, box: Box) => { for (let y = box[1]; y <= box[3]; y++) cov.fill(0, y * W + box[0], y * W + box[2] + 1); };

// The line with eraser strokes taken out of it (x, y, radius per point each). Returns `alpha` itself when there are none.
export function cutLine(alpha: Uint8Array, W: number, H: number, cuts: ArrayLike<number>[]): Uint8Array {
  if (!cuts.length) return alpha;
  const out = alpha.slice(), cov = new Uint8Array(W * H);
  for (const c of cuts) {
    const b = strokeCov(cov, W, H, c); if (!b) continue;
    for (let y = b[1]; y <= b[3]; y++) for (let i = y * W + b[0], e = y * W + b[2]; i <= e; i++) { const v = cov[i]; if (v) { out[i] = Math.round(out[i] * (255 - v) / 255); cov[i] = 0; } }
  }
  return out;
}

// the pixels each region spans: x0, y0, x1, y1 per region
export function regionBoxes(region: Int32Array, W: number, H: number, count: number): Int32Array {
  const b = new Int32Array(count * 4);
  for (let r = 0; r < count; r++) { b[r * 4] = W; b[r * 4 + 1] = H; b[r * 4 + 2] = -1; b[r * 4 + 3] = -1; }
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i++) {
    const r = region[i]; if (r < 0) continue; const q = r * 4;
    if (x < b[q]) b[q] = x; if (x > b[q + 2]) b[q + 2] = x; if (y < b[q + 1]) b[q + 1] = y; if (y > b[q + 3]) b[q + 3] = y;
  }
  return b;
}

// Takes the brush and eraser work off one region (a fill covers the region afresh). Returns whether there was brush paint.
export function clearRegion(p: Paint, region: Int32Array, r: number, boxes: Int32Array, hole: boolean): boolean {
  if (!p.rgba && !p.cut && !(hole && p.hole)) return false;
  const W = p.W, q = r * 4; let had = false;
  for (let y = boxes[q + 1]; y <= boxes[q + 3]; y++) for (let i = y * W + boxes[q], e = y * W + boxes[q + 2]; i <= e; i++) {
    if (region[i] !== r) continue;
    if (p.rgba && p.rgba[i * 4 + 3]) { p.rgba[i * 4 + 3] = 0; had = true; }
    if (p.cut) p.cut[i] = 0;
    if (hole && p.hole) p.hole[i] = 0;
  }
  return had;
}
