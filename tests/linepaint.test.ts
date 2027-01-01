import { describe, expect, it } from 'vitest';
import { applyCov, clearRegion, cutLine, newPaint, regionBoxes, strokeCov } from '../src/core/linepaint';

describe('linepaint', () => {
  const W = 40, H = 30;
  it('draws a stroke as soft-edged coverage and reports the pixels it touched', () => {
    const cov = new Uint8Array(W * H);
    const box = strokeCov(cov, W, H, [10, 15, 4, 30, 15, 4])!;
    expect(box).toEqual([5, 10, 35, 20]);
    expect(cov[15 * W + 20]).toBe(255);          // on the path
    expect(cov[11 * W + 20]).toBe(128);          // on the rim: half covered
    expect(cov[9 * W + 20]).toBe(0);
    // drawing only the newest segment gives the same as drawing the whole stroke
    const pts = [5, 5, 2, 12, 20, 3, 30, 8, 1.5], a = new Uint8Array(W * H), b = new Uint8Array(W * H);
    strokeCov(a, W, H, pts);
    strokeCov(b, W, H, pts.slice(0, 3)); strokeCov(b, W, H, pts.slice(0, 6), 1); strokeCov(b, W, H, pts, 2);
    expect(b).toEqual(a);
  });
  it('keeps a clipped stroke inside its region', () => {
    const region = new Int32Array(W * H).map((_, i) => (i % W < 20 ? 0 : 1)), cov = new Uint8Array(W * H);
    strokeCov(cov, W, H, [15, 15, 5, 25, 15, 5], 0, { region, r: 0 });
    expect(cov[15 * W + 19]).toBe(255); expect(cov[15 * W + 20]).toBe(0);
  });
  it('paints over, erases, and a region fill starts the region afresh', () => {
    const p = newPaint(W, H), cov = new Uint8Array(W * H), i = 15 * W + 20;
    applyCov(p, cov, strokeCov(cov, W, H, [10, 15, 4, 30, 15, 4])!, [255, 0, 0]);
    expect([...p.rgba!.slice(i * 4, i * 4 + 4)]).toEqual([255, 0, 0, 255]);
    expect(cov.every(v => v === 0)).toBe(true);
    applyCov(p, cov, strokeCov(cov, W, H, [20, 5, 2, 20, 25, 2])!, [0, 0, 255]);
    expect([...p.rgba!.slice(i * 4, i * 4 + 4)]).toEqual([0, 0, 255, 255]);
    applyCov(p, cov, strokeCov(cov, W, H, [20, 15, 3])!, null, true);
    expect(p.rgba![i * 4 + 3]).toBe(0); expect(p.cut![i]).toBe(255); expect(p.hole![i]).toBe(255);
    expect(p.rgba![(15 * W + 12) * 4 + 3]).toBe(255);
    const region = new Int32Array(W * H), boxes = regionBoxes(region, W, H, 1);
    expect([...boxes]).toEqual([0, 0, W - 1, H - 1]);
    expect(clearRegion(p, region, 0, boxes, true)).toBe(true);
    expect(p.cut![i]).toBe(0); expect(p.hole![i]).toBe(0); expect(p.rgba![(15 * W + 12) * 4 + 3]).toBe(0);
  });
  it('takes eraser strokes out of the line', () => {
    const alpha = new Uint8Array(W * H).fill(255);
    expect(cutLine(alpha, W, H, [])).toBe(alpha);
    const out = cutLine(alpha, W, H, [[10, 15, 4, 30, 15, 4]]);
    expect(out[15 * W + 20]).toBe(0); expect(out[11 * W + 20]).toBe(127); expect(out[5 * W + 20]).toBe(255); expect(alpha[15 * W + 20]).toBe(255);
  });
});
