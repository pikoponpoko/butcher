// 線画 tool: a scanned line drawing → line / point color / base layers.
// Levels, speck and gap settings re-run the analysis (in a worker); taps on the stage paint regions.
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref, type PointerEvent as RPointerEvent } from 'react';
import { type LineArt, type LineSettings, type RGB, autoLevels, hexRGB, lineAlpha, luminance, regionsOf, strokeWidth } from '../../core/lineart';
import { type Push, shapedLine } from '../../core/lineshape';
import { type Box, type Paint, applyCov, clearCov, clearRegion, cutLine, newPaint, regionBoxes, strokeCov, unite } from '../../core/linepaint';
import LineWorker from '../../core/lineart.worker?worker&inline';
import type { PsdDoc } from '../../core/psdcore';
import { AddHint, DraftInput, Lbl, Seg, StatusText, ThemeRow } from '../ui';
import { tr } from '../i18n';
import { saveFiles, saveFailText } from '../save';
import { loadPsd } from '../lazy';
import type { Status } from '../image/exporter';

// send(): hands the finished layers to the image tool when they changed since the last send
export interface LineToolApi { open(f: File): void; export(): void; send(): void }
export interface LineState { open: boolean; busy: boolean }
// history: a tap fills the region under (x, y) with `c`; with no color (null) it takes the region's color off,
// or switches its base when there is none. `j` adds a join, `rm` takes one away.
// `b` is a brush stroke (x, y, radius per point) that paints `c` or erases (null) pixel by pixel; `base`: the
// eraser takes the base too; `clip`: the paint stays inside the region the stroke began in
// `fx`: a gradient from `c` to `c2`, or a dot screen tone (in the line color, `cov` = ink share, `per` = dot pitch px)
// that fades out from (x0, y0) to (x1, y1) when those are given
export type Fx = { k: 'grad'; c2: string; x0: number; y0: number; x1: number; y1: number } | { k: 'tone'; cov: number; per: number; x0?: number; y0?: number; x1?: number; y1?: number };
type Tap = { x: number; y: number; c: string | null; fx?: Fx };
// `g`: a traced sweep — one point per region it crossed (x, y, x, y…), all painted `c` (or cleared) as one step
type Sweep = { g: number[]; c: string | null; fx?: Fx };
type Stroke = { b: number[]; c: string | null; base?: boolean; clip?: boolean };
// `push`: a ならす stroke (path, brush radius `r`) that presses the line's outline smooth across the drag
// `cut`: an eraser stroke through the line itself (x, y, radius per point)
type Op = Tap | Sweep | Stroke | { j: number[] } | { rm: number[] } | { push: number[]; r: number } | { cut: number[] };
const isTap = (o: Op): o is Tap => 'x' in o;
// joins in effect after replaying the history
function joinsOf(ops: Op[]) {
  const on: number[][] = [];
  for (const o of ops) if ('j' in o) on.push(o.j); else if ('rm' in o) { const i = on.indexOf(o.rm); if (i >= 0) on.splice(i, 1); }
  return on;
}
const cutsOf = (ops: Op[]): number[][] => ops.flatMap(o => 'cut' in o ? [o.cut] : []);
const pushesOf = (ops: Op[]): Push[] => ops.flatMap(o => 'push' in o ? [{ p: o.push, r: o.r }] : []);
// The traced path as a join: evenly resampled and smoothed (hand shake), stretched so its ends sit on the
// snapped line ends, and near each snapped end bent to leave along that line's direction.
// a / b: [x, y, dx, dy] of the line end (dx, dy pointing out of the line), or null when that end didn't snap.
export function joinCurve(d: number[], a: number[] | null, b: number[] | null, n = 64) {
  const m = d.length / 2, acc = [0];
  for (let i = 1; i < m; i++) acc.push(acc[i - 1] + Math.hypot(d[i * 2] - d[i * 2 - 2], d[i * 2 + 1] - d[i * 2 - 1]));
  const total = acc[m - 1] || 1, P: number[] = [];
  for (let k = 0, i = 0; k <= n; k++) {
    const at = total * k / n; while (i < m - 2 && acc[i + 1] < at) i++;
    const f = acc[i + 1] > acc[i] ? (at - acc[i]) / (acc[i + 1] - acc[i]) : 0, j = Math.min(i + 1, m - 1);
    P.push(d[i * 2] + (d[j * 2] - d[i * 2]) * f, d[i * 2 + 1] + (d[j * 2 + 1] - d[i * 2 + 1]) * f);
  }
  for (let pass = 0; pass < 6; pass++) for (let k = 1; k < n; k++) for (let c = 0; c < 2; c++) P[k * 2 + c] = (P[k * 2 - 2 + c] + 2 * P[k * 2 + c] + P[k * 2 + 2 + c]) / 4;
  const A = a ? [a[0], a[1]] : [P[0], P[1]], B = b ? [b[0], b[1]] : [P[n * 2], P[n * 2 + 1]];
  const s0 = [A[0] - P[0], A[1] - P[1]], s1 = [B[0] - P[n * 2], B[1] - P[n * 2 + 1]];
  for (let k = 0; k <= n; k++) { const t = k / n; for (let c = 0; c < 2; c++) P[k * 2 + c] += s0[c] * (1 - t) + s1[c] * t; }
  const ease = (t: number) => t >= 1 ? 1 : t * t * (3 - 2 * t), span = 0.3, step = total / n;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    if (a && t < span) { const w = ease(t / span), l = step * k; P[k * 2] = (a[0] + a[2] * l) * (1 - w) + P[k * 2] * w; P[k * 2 + 1] = (a[1] + a[3] * l) * (1 - w) + P[k * 2 + 1] * w; }
    if (b && 1 - t < span) { const w = ease((1 - t) / span), l = step * (n - k); P[k * 2] = (b[0] + b[2] * l) * (1 - w) + P[k * 2] * w; P[k * 2 + 1] = (b[1] + b[3] * l) * (1 - w) + P[k * 2 + 1] * w; }
  }
  return P;
}
const RECENT_KEY = 'butcher.line.recent';
function loadRecent(): string[] { try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(v) ? v.filter(c => /^#[0-9a-f]{6}$/i.test(c)).slice(0, 8) : []; } catch { return []; } }
type Src = { name: string; W: number; H: number; rgba: Uint8ClampedArray; L: Uint8Array; sw: number };
export const LINE_RE = /\.(png|jpe?g|webp|bmp|gif)$/i;

// one worker for the session; null when this environment can't start one (then the main thread runs it)
let worker: Worker | null | undefined;
function getWorker() {
  if (worker === undefined) { try { worker = new LineWorker(); } catch { worker = null; } }
  return worker;
}

// The painting after the history so far: which regions carry a point color, which had their base switched,
// and the brush / eraser pixels. `n` ops are in it, so a new op only adds its own work.
type State = { la: LineArt; n: number; point: Map<number, { c: string; fx?: Fx }>; flip: Set<number>; paint: Paint; boxes: Int32Array; cov: Uint8Array };
const newState = (la: LineArt): State => ({ la, n: 0, point: new Map(), flip: new Set(), paint: newPaint(la.W, la.H), boxes: regionBoxes(la.region, la.W, la.H, la.count), cov: new Uint8Array(la.W * la.H) });
const regionAt = (la: LineArt, x: number, y: number) => {
  const xi = Math.round(x), yi = Math.round(y); if (xi < 0 || yi < 0 || xi >= la.W || yi >= la.H) return -1;
  const r = la.region[yi * la.W + xi]; return r == null || r < 0 ? -1 : r;
};
function applyOp(st: State, o: Op) {
  const la = st.la;
  if ('g' in o) {
    // a sweep without a color only takes the color off; the base stays
    for (let i = 0; i + 1 < o.g.length; i += 2) {
      const r = regionAt(la, o.g[i], o.g[i + 1]); if (r < 0) continue;
      clearRegion(st.paint, la.region, r, st.boxes, !!o.c);
      if (o.c) st.point.set(r, { c: o.c, fx: o.fx }); else st.point.delete(r);
    }
  } else if ('b' in o) {
    const r = o.clip ? regionAt(la, o.b[0], o.b[1]) : -1;
    const box = strokeCov(st.cov, la.W, la.H, o.b, 0, r >= 0 ? { region: la.region, r } : undefined);
    if (box) applyCov(st.paint, st.cov, box, o.c ? hexRGB(o.c) : null, !!o.base);
  } else if (isTap(o)) {
    const r = regionAt(la, o.x, o.y);
    if (r >= 0) {
      if (o.c) { clearRegion(st.paint, la.region, r, st.boxes, true); st.point.set(r, { c: o.c, fx: o.fx }); }
      else {
        const had = clearRegion(st.paint, la.region, r, st.boxes, false);
        if (st.point.delete(r) || had) { /* the color is off */ }
        else { clearRegion(st.paint, la.region, r, st.boxes, true); st.flip.has(r) ? st.flip.delete(r) : st.flip.add(r); }
      }
    }
  }
  st.n++;
}
function replay(la: LineArt, ops: Op[]) { const st = newState(la); for (const o of ops) applyOp(st, o); return st; }

type Layers = { line: Uint8ClampedArray; point: Uint8ClampedArray; base: Uint8ClampedArray; all: Uint8ClampedArray };

// position along a gradient: 0 at (x0, y0), 1 at (x1, y1)
const along = (f: { x0: number; y0: number; x1: number; y1: number }, x: number, y: number) => {
  const dx = f.x1 - f.x0, dy = f.y1 - f.y0, t = ((x - f.x0) * dx + (y - f.y0) * dy) / (dx * dx + dy * dy || 1);
  return t < 0 ? 0 : t > 1 ? 1 : t;
};
// ink of a 45° dot screen at (x, y), antialiased: 0..1
export function toneAt(x: number, y: number, cov: number, per: number) {
  const u = (x + y) * Math.SQRT1_2 / per, v = (y - x) * Math.SQRT1_2 / per;
  const du = u - Math.round(u), dv = v - Math.round(v), d = Math.sqrt(du * du + dv * dv) * per, rad = Math.sqrt(Math.min(0.95, cov) / Math.PI) * per;
  const a = rad - d + 0.5; return cov <= 0 ? 0 : a <= 0 ? 0 : a >= 1 ? 1 : a;
}

// the stroke being drawn, not yet in the state: its coverage, and what it does
type Live = { cov: Uint8Array; c: RGB | null; base: boolean };
// One pass for both the stage (composite only) and the output (separate layers too).
// Fills: base, then the point color / gradient / tone and the brush paint over it, then the line on top (straight alpha).
// `out` + `box`: redraw only those pixels of an earlier composite.
function render(st: State, lineC: string, baseC: string, sep: boolean, out?: Uint8ClampedArray | null, box?: Box | null, live?: Live | null, pointOver?: State['point']) {
  const la = st.la, N = la.W * la.H, W = la.W, point = pointOver || st.point, L = hexRGB(lineC), B = hexRGB(baseC);
  const pc = new Int32Array(la.count * 3).fill(-1), fx: (Fx | undefined)[] = [], c2: number[][] = [], bases = new Uint8Array(la.count);
  for (let r = 0; r < la.count; r++) {
    const q = point.get(r); bases[r] = !la.outside[r] !== st.flip.has(r) ? 1 : 0;
    if (q) { pc.set(hexRGB(q.c), r * 3); fx[r] = q.fx; if (q.fx?.k === 'grad') c2[r] = hexRGB(q.fx.c2); }
  }
  const P = st.paint.rgba, cut = st.paint.cut, hole = st.paint.hole, lc = live?.cov, lcol = live?.c, lbase = live?.base;
  const all = out && out.length === N * 4 ? out : new Uint8ClampedArray(N * 4), line = sep ? new Uint8ClampedArray(N * 4) : all, pt = sep ? new Uint8ClampedArray(N * 4) : all, bs = sep ? new Uint8ClampedArray(N * 4) : all;
  const bx = box || [0, 0, W - 1, la.H - 1];
  for (let y = bx[1]; y <= bx[3]; y++) for (let x = bx[0], i = y * W + bx[0], p = i * 4; x <= bx[2]; x++, i++, p += 4) {
    const r = la.region[i], a = la.alpha[i], r3 = r * 3;
    let HA = r >= 0 && bases[r] ? 1 : 0, PR = 0, PG = 0, PB = 0, PA = 0;
    if (r >= 0 && pc[r3] >= 0) {
      const f = fx[r];
      if (!f) { PR = pc[r3]; PG = pc[r3 + 1]; PB = pc[r3 + 2]; PA = 1; }
      else if (f.k === 'grad') { const t = along(f, x, y), u = 1 - t, e = c2[r]; PR = pc[r3] * u + e[0] * t; PG = pc[r3 + 1] * u + e[1] * t; PB = pc[r3 + 2] * u + e[2] * t; PA = 1; }
      else { const cov = f.x1 == null ? f.cov : f.cov * (1 - along(f as any, x, y)); PA = toneAt(x, y, cov, f.per); PR = L[0]; PG = L[1]; PB = L[2]; }
      if (cut && cut[i]) PA *= 1 - cut[i] / 255;
    }
    if (hole && hole[i]) HA *= 1 - hole[i] / 255;
    if (P && P[p + 3]) {
      const sa = P[p + 3] / 255, da = PA * (1 - sa), oa = sa + da;
      PR = (P[p] * sa + PR * da) / oa; PG = (P[p + 1] * sa + PG * da) / oa; PB = (P[p + 2] * sa + PB * da) / oa; PA = oa;
    }
    if (lc && lc[i]) {
      const sa = lc[i] / 255;
      if (lcol) { const da = PA * (1 - sa), oa = sa + da; PR = (lcol[0] * sa + PR * da) / oa; PG = (lcol[1] * sa + PG * da) / oa; PB = (lcol[2] * sa + PB * da) / oa; PA = oa; }
      else { PA *= 1 - sa; if (lbase) HA *= 1 - sa; }
    }
    // the fill under the line: point over base
    const hk = HA * (1 - PA), FA = PA + hk;
    let FR = 0, FG = 0, FB = 0;
    if (FA > 0) { FR = (PR * PA + B[0] * hk) / FA; FG = (PG * PA + B[1] * hk) / FA; FB = (PB * PA + B[2] * hk) / FA; }
    if (sep) {
      line[p] = L[0]; line[p + 1] = L[1]; line[p + 2] = L[2]; line[p + 3] = a;
      if (HA) { bs[p] = B[0]; bs[p + 1] = B[1]; bs[p + 2] = B[2]; bs[p + 3] = HA * 255; }
      if (PA) { pt[p] = PR; pt[p + 1] = PG; pt[p + 2] = PB; pt[p + 3] = PA * 255; }
    }
    const t = a / 255, oa = t + FA * (1 - t);
    if (oa > 0) {
      const k = FA * (1 - t);
      all[p] = (L[0] * t + FR * k) / oa; all[p + 1] = (L[1] * t + FG * k) / oa; all[p + 2] = (L[2] * t + FB * k) / oa; all[p + 3] = oa * 255;
    } else if (!sep) { all[p] = all[p + 1] = all[p + 2] = all[p + 3] = 0; }
  }
  return { line, point: pt, base: bs, all };
}

const img = (data: Uint8ClampedArray, W: number, H: number) => ({ width: W, height: H, data });
// three layers, bottom first, as the image tool and ag-psd read them
export function layeredDoc(L: Layers, W: number, H: number): PsdDoc {
  const layer = (name: string, data: Uint8ClampedArray) => ({ name, left: 0, top: 0, right: W, bottom: H, opacity: 1, blendMode: 'normal', imageData: img(data, W, H) });
  return { width: W, height: H, imageData: img(L.all, W, H), children: [layer(tr('ベース'), L.base), layer(tr('ポイントカラー'), L.point), layer(tr('線画'), L.line)] };
}

async function pngOf(rgba: Uint8ClampedArray, W: number, H: number) {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  c.getContext('2d')!.putImageData(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, W, H), 0, 0);
  const b = await new Promise<Blob | null>(r => c.toBlob(r, 'image/png')); c.width = c.height = 0;
  if (!b) throw new Error('png'); return b;
}

type Tool = 'fill' | 'brush' | 'erase' | 'pick' | 'join' | 'push';
const ico = (d: string, extra?: ReactNode) => <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" />{extra}</svg>;
const TOOL_ICON: Record<Tool, ReactNode> = {
  fill: ico('M6.8 2.2l5.5 5.5-4.6 4.6a1.2 1.2 0 01-1.7 0L2.2 8.5a1.2 1.2 0 010-1.7l4.6-4.6zM2.6 7.7h9.7M5.4 3.6L4 2.2', <path d="M13.6 10.2c-.8 1.2-1.2 1.9-1.2 2.5a1.2 1.2 0 002.4 0c0-.6-.4-1.3-1.2-2.5z" fill="currentColor" />),
  brush: ico('M13.6 2.4a1.3 1.3 0 00-1.9 0L6.6 7.5l1.9 1.9 5.1-5.1a1.3 1.3 0 000-1.9zM6.1 8.1c-1.5 0-2.5 1-2.6 2.4-.1 1.1-.5 1.8-1.3 2.3 2.8.9 5.5-.3 5.7-2.9L6.1 8.100z'),
  erase: ico('M9.2 2.6l4.2 4.2a1 1 0 010 1.4l-5 5H5.6l-3-3a1 1 0 010-1.400l6.600-6.200zM5.500 6.100l4.400 4.400M8.400 13.200h5.400'),
  pick: ico('M10.5 2.5l3 3M9 4l3 3M11.2 5.8L5 12l-2.5.8.8-2.5 6.2-6.2'),
  join: ico('M3.200 12.800C5.500 12.800 5 8 8 8s2.500-4.800 4.800-4.800', <><circle cx="3.2" cy="12.800" r="1.400" fill="currentColor" /><circle cx="12.800" cy="3.200" r="1.400" fill="currentColor" /></>),
  push: ico('M1.800 6c1.400-2 2.800-2 4.200 0s2.800 2 4.200 0 2.800-2 4.200 0M1.800 11.500h12.400'),
};
const TOOL_NAME: Record<Tool, [string, string]> = { fill: ['塗りつぶし', 'G'], brush: ['ブラシ', 'B'], erase: ['消しゴム', 'E'], pick: ['スポイト', 'I'], join: ['つなぐ', 'J'], push: ['ならす', 'S'] };
const TOOLS: Tool[] = ['fill', 'brush', 'erase', 'pick', 'join', 'push'];
// size slider: even steps feel even across 1–500 px
const SIZE_MAX = 500, toSlider = (v: number) => Math.round(Math.log(v) / Math.log(SIZE_MAX) * 100), fromSlider = (t: number) => Math.max(1, Math.round(Math.exp(t / 100 * Math.log(SIZE_MAX))));

export function LineTool({ active, ref, onPick, onState, onOpenImage }: {
  active: boolean; ref: Ref<LineToolApi>; onPick: () => void; onState: (st: LineState) => void; onOpenImage: (name: string, psd: PsdDoc) => void;
}) {
  const [src, setSrc] = useState<Src | null>(null);
  const [s, setS] = useState<LineSettings>({ black: 64, white: 180, speck: 4, gap: 20 });
  const [la, setLa] = useState<LineArt | null>(null);
  const [running, setRunning] = useState(false);
  const [lineC, setLineC] = useState('#000000'), [baseC, setBaseC] = useState('#ffffff'), [pointC, setPointC] = useState('#a2eaba');
  const [none, setNone] = useState(false); // 色なし: the fill and the brush take color off
  const [tool, setTool] = useState<Tool>('fill');
  const lastPaint = useRef<'fill' | 'brush'>('fill');
  const [smooth, setSmooth] = useState('1'), [thick, setThick] = useState('0'); // ブレ補正 off / weak / medium / strong, 太さ -1…2
  const [recent, setRecent] = useState<string[]>(loadRecent);
  const [jv, setJv] = useState(0); // bumped when the joins change
  const [drag, setDrag] = useState<number[] | null>(null); // the fill sweep, join or ならす stroke being traced, image px
  const [brush, setBrush] = useState(16), [eraseB, setEraseB] = useState(24), [pushB, setPushB] = useState(48); // diameters, image px
  const [clip, setClip] = useState(false), [press, setPress] = useState(true), [eraseBase, setEraseBase] = useState(false);
  const [eraseT, setEraseT] = useState<'color' | 'line'>('color'); // what the eraser takes: the paint, or the line itself
  const [fill, setFill] = useState<'solid' | 'grad' | 'tone'>('solid');
  const [pointC2, setPointC2] = useState('#ffffff'), [cov, setCov] = useState(20), [per, setPer] = useState(8);
  const [view, setView] = useState<'src' | 'res'>('res');
  const [fmt, setFmt] = useState<'psd' | 'png'>('psd');
  const [status, setStatus] = useState<Status>([]);
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState(false); // the stage over the whole window
  const ops = useRef<Op[]>([]), redo = useRef<Op[]>([]);
  const seq = useRef(0);
  const sized = tool === 'brush' || tool === 'erase' || tool === 'push';
  const size = tool === 'erase' ? eraseB : tool === 'push' ? pushB : brush;
  const setSize = (v: number) => { v = Math.max(1, Math.min(SIZE_MAX, Math.round(v))); (tool === 'erase' ? setEraseB : tool === 'push' ? setPushB : setBrush)(v); };
  const fk = none ? 'solid' : fill; // 色なし always works plain

  useEffect(() => { onState({ open: !!src, busy }); }, [src, busy]);

  async function open(f: File) {
    try {
      setStatus([{ t: f.name }]);
      const bmp = await createImageBitmap(f);
      const W = bmp.width, H = bmp.height, c = document.createElement('canvas'); c.width = W; c.height = H;
      const ctx = c.getContext('2d')!; ctx.drawImage(bmp, 0, 0); bmp.close();
      const rgba = ctx.getImageData(0, 0, W, H).data; c.width = c.height = 0;
      const L = luminance(rgba, W, H), lv = autoLevels(L), sw = strokeWidth(lineAlpha(L, W, H, { ...lv, speck: 0 }), W, H);
      ops.current = []; redo.current = []; stRef.current = null; shown.current = null; setJv(0);
      setLa(null); setView('res');
      setSrc({ name: f.name, W, H, rgba, L, sw });
      // defaults from the drawing: specks under half a line width, breaks up to two
      setBrush(Math.max(4, Math.round(sw * 2))); setEraseB(Math.max(6, Math.round(sw * 3))); setPushB(Math.max(8, Math.round(sw * 3.2))); setPer(Math.max(4, Math.round(sw / 4.5)));
      setS({ ...lv, speck: Math.max(2, Math.round(sw / 2)), gap: Math.max(2, Math.round(sw * 2)) });
      getWorker()?.postMessage({ src: { L, W, H } });
      setStatus([]);
    } catch (e: any) { setStatus([{ t: tr('{f}: 読み込めません（{e}）', { f: f.name, e: String(e?.message || e) }), c: 'err' }]); }
  }

  // re-run the analysis shortly after the settings change; only the latest run is shown
  useEffect(() => {
    if (!src) return;
    const id = ++seq.current;
    const t = setTimeout(() => {
      setRunning(true);
      const joins = joinsOf(ops.current), pushes = pushesOf(ops.current), cuts = cutsOf(ops.current), shape = { smooth: +smooth, thick: +thick };
      const done = (r: LineArt) => { if (id !== seq.current) return; setLa(r); setRunning(false); };
      const w = getWorker();
      if (w) {
        const on = (e: MessageEvent) => { if (e.data?.id !== id) return; w.removeEventListener('message', on); done(e.data.la); };
        w.addEventListener('message', on); w.postMessage({ id, s, shape, pushes, joins, cuts });
      } else setTimeout(() => {
        const a0 = lineAlpha(src.L, src.W, src.H, s), sw = strokeWidth(a0, src.W, src.H), a = shapedLine(a0, src.W, src.H, sw, shape, pushes);
        done(regionsOf(cutLine(a, src.W, src.H, cuts), src.W, src.H, s.gap, a === a0 ? sw : strokeWidth(a, src.W, src.H), joins));
      }, 0);
    }, 120);
    return () => clearTimeout(t);
  }, [src, s.black, s.white, s.speck, s.gap, smooth, thick, jv]);

  // the stage shows the composite; the separate layers are made only for output
  const shown = useRef<Uint8ClampedArray | null>(null);
  const stRef = useRef<State | null>(null);
  const [ver, setVer] = useState(0);
  // the painting for the history as it stands (only the ops it doesn't hold yet are worked in)
  const stateNow = () => {
    if (!la) return null;
    let st = stRef.current;
    if (!st || st.la !== la || st.n > ops.current.length) st = stRef.current = replay(la, ops.current);
    else while (st.n < ops.current.length) applyOp(st, ops.current[st.n]);
    return st;
  };
  const repaint = () => { const st = stateNow(); shown.current = st ? render(st, lineC, baseC, false, shown.current).all : null; setVer(v => v + 1); };
  useEffect(repaint, [la, lineC, baseC]);
  const layersNow = (): Layers | null => { const st = stateNow(); return st ? render(st, lineC, baseC, true) : null; };

  // ---------- stage: fit, pinch / ctrl+wheel zoom, drag to pan, the tools
  const stageRef = useRef<HTMLDivElement>(null), cv = useRef<HTMLCanvasElement>(null), cur = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = stageRef.current!;
    const ro = new ResizeObserver(() => { const cs = getComputedStyle(el); setAvail({ w: el.clientWidth - parseFloat(cs.paddingLeft) * 2, h: el.clientHeight - parseFloat(cs.paddingTop) * 2 }); });
    ro.observe(el); return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const c = cv.current!; if (!src) return;
    if (c.width !== src.W || c.height !== src.H) { c.width = src.W; c.height = src.H; }
    const data = view === 'src' || !shown.current ? src.rgba : shown.current;
    const ctx = c.getContext('2d')!; ctx.clearRect(0, 0, src.W, src.H); ctx.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, src.W, src.H), 0, 0);
  }, [src, ver, view]);
  // only the pixels a stroke touched
  const blit = (b: Box) => { const d = shown.current; if (src && d) cv.current!.getContext('2d')!.putImageData(new ImageData(d as Uint8ClampedArray<ArrayBuffer>, src.W, src.H), 0, 0, b[0], b[1], b[2] - b[0] + 1, b[3] - b[1] + 1); };

  type View = { K: number; L: number; T: number };
  const [zv, setZv] = useState<View | null>(null);
  const W = src?.W ?? 1, H = src?.H ?? 1;
  const fit = src && avail.w > 0 && avail.h > 0 ? Math.min(avail.w / W, avail.h / H, 8) : 0;
  useEffect(() => setZv(null), [src, avail.w, avail.h]);
  const box: CSSProperties | undefined = !fit ? undefined : zv ? { position: 'absolute', left: 0, top: 0, width: W * zv.K, height: H * zv.K, transform: `translate(${zv.L}px, ${zv.T}px)` }
    : { width: Math.floor(W * fit), height: Math.floor(H * fit) };
  const local = (x: number, y: number) => { const r = stageRef.current!.getBoundingClientRect(); return { x: x - r.left, y: y - r.top }; };
  const viewNow = (): View => { const r = cv.current!.getBoundingClientRect(), o = local(r.left, r.top); return { K: r.width / W, L: o.x, T: o.y }; };
  const clampV = (v: View): View => {
    const el = stageRef.current!, ax = (z: number, size: number, at: number) => z <= size ? (size - z) / 2 : Math.min(0, Math.max(size - z, at));
    return { K: v.K, L: ax(W * v.K, el.clientWidth, v.L), T: ax(H * v.K, el.clientHeight, v.T) };
  };
  const zoomAt = (v0: View, K: number, m0: { x: number; y: number }, m: { x: number; y: number }) => {
    K = Math.max(fit, Math.min(Math.max(fit, 32), K)); const r = K / v0.K;
    setZv(K <= fit * 1.01 ? null : clampV({ K, L: m.x - (m0.x - v0.L) * r, T: m.y - (m0.y - v0.T) * r }));
  };
  useEffect(() => {
    const el = stageRef.current!;
    const wheel = (e: WheelEvent) => {
      if (!fit) return;
      if (e.ctrlKey) { e.preventDefault(); const v0 = viewNow(), m = local(e.clientX, e.clientY); zoomAt(v0, v0.K * Math.exp(-e.deltaY * 0.01), m, m); }
      else if (zv) { e.preventDefault(); setZv(v => v && clampV({ K: v.K, L: v.L - e.deltaX, T: v.T - e.deltaY })); }
    };
    const tmove = (e: TouchEvent) => { if (e.touches.length >= 2 || zv) e.preventDefault(); };
    el.addEventListener('wheel', wheel, { passive: false }); el.addEventListener('touchmove', tmove, { passive: false });
    return () => { el.removeEventListener('wheel', wheel); el.removeEventListener('touchmove', tmove); };
  });

  // the brush outline under the pointer
  const hover = useRef<{ x: number; y: number } | null>(null);
  const showCursor = (at = hover.current) => {
    const el = cur.current; if (!el) return;
    hover.current = at;
    if (!at || !src || !sized || view !== 'res') { el.style.display = 'none'; return; }
    const d = Math.max(3, size * viewNow().K), o = local(at.x, at.y);
    el.style.display = 'block'; el.style.width = el.style.height = d + 'px'; el.style.transform = `translate(${o.x - d / 2}px, ${o.y - d / 2}px)`;
  };
  useEffect(() => showCursor(), [size, tool, zv, view]);

  // ---------- brush / eraser stroke: drawn live into the stage, entered in the history on release
  const sk = useRef<{ pts: number[]; box: Box | null; c: string | null; rgb: RGB | null; base: boolean; clipOn: boolean; clip?: { region: Int32Array; r: number }; R: number; pen: boolean; lx: number; ly: number } | null>(null);
  function strokeAdd(cx: number, cy: number, pressure: number, force = false) {
    const k = sk.current, st = stRef.current; if (!k || !st) return;
    if (!force && Math.hypot(cx - k.lx, cy - k.ly) < 1) return;
    k.lx = cx; k.ly = cy;
    const p = imgAt(cx, cy), r = k.pen ? k.R * (0.2 + 0.8 * Math.min(1, pressure * 1.2)) : k.R;
    k.pts.push(Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(r * 100) / 100);
    const b = strokeCov(st.cov, W, H, k.pts, k.pts.length / 3 - 1, k.clip);
    if (b) { render(st, lineC, baseC, false, shown.current, b, { cov: st.cov, c: k.rgb, base: k.base }); blit(b); k.box = unite(k.box, b); }
  }
  function strokeStart(e: RPointerEvent) {
    const st = stateNow(); if (!st || !shown.current) return false;
    const c = tool === 'erase' || none ? null : pointC, p = imgAt(e.clientX, e.clientY);
    const r = tool === 'brush' && clip ? regionAt(st.la, p.x, p.y) : -1;
    sk.current = { pts: [], box: null, c, rgb: c ? hexRGB(c) : null, base: tool === 'erase' && eraseBase, clipOn: r >= 0, clip: r >= 0 ? { region: st.la.region, r } : undefined,
      R: (tool === 'erase' ? eraseB : brush) / 2, pen: press && e.pointerType === 'pen', lx: e.clientX, ly: e.clientY };
    strokeAdd(e.clientX, e.clientY, e.pressure, true);
    return true;
  }
  function strokeEnd(commit: boolean) {
    const k = sk.current, st = stRef.current; sk.current = null;
    if (!k || !st || !k.box) return;
    if (!commit) { clearCov(st.cov, W, k.box); render(st, lineC, baseC, false, shown.current, k.box); blit(k.box); return; }
    applyCov(st.paint, st.cov, k.box, k.rgb, k.base);
    const o: Stroke = { b: k.pts, c: k.c }; if (k.base) o.base = true; if (k.clipOn) o.clip = true;
    ops.current.push(o); redo.current = []; st.n = ops.current.length;
    if (k.c) remember(k.c);
    setVer(v => v + 1);
  }

  const pts = useRef(new Map<number, { x: number; y: number }>()).current;
  const g = useRef<{ max: number; t0: number; moved: boolean; start: { x: number; y: number }; v0: View; d0: number; m0: { x: number; y: number }; pan: boolean; pick: boolean; rm: number[] | null } | null>(null);
  const space = useRef(false), penSeen = useRef(false);
  const [pen, setPen] = useState(false); // a pen has been used here: 筆圧 applies
  const sawPen = () => { if (!penSeen.current) { penSeen.current = true; setPen(true); } };
  function down(e: RPointerEvent) {
    if (!src || (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1)) return;
    if (e.pointerType === 'pen') sawPen();
    // a palm or finger landing while the pen draws is not part of the stroke
    if (sk.current && e.pointerType === 'touch') return;
    if (e.button === 1) e.preventDefault();
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const v0 = viewNow();
    if (pts.size === 1) {
      // hand: Space, the middle button, or a finger once a pen is in use
      const pan = space.current || e.button === 1 || (e.pointerType === 'touch' && penSeen.current);
      const q = g.current = { max: 1, t0: performance.now(), moved: false, start: { x: e.clientX, y: e.clientY }, v0, d0: 1, m0: { x: 0, y: 0 }, pan, pick: !pan && (tool === 'pick' || e.altKey), rm: null as number[] | null };
      if (pan || q.pick || !la || view !== 'res') return;
      const p = imgAt(e.clientX, e.clientY);
      if (tool === 'erase' && (q.rm = joinAt(p.x, p.y))) return;
      if (tool === 'brush' || (tool === 'erase' && eraseT === 'color')) { strokeStart(e); showCursor({ x: e.clientX, y: e.clientY }); }
      else setDrag([p.x, p.y]);
    } else if (g.current) {
      setDrag(null); strokeEnd(false);
      const [a, b] = [...pts.values()];
      g.current.max = Math.max(g.current.max, pts.size); g.current.v0 = v0;
      g.current.d0 = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)); g.current.m0 = local((a.x + b.x) / 2, (a.y + b.y) / 2);
    }
  }
  function move(e: RPointerEvent) {
    if (e.pointerType === 'pen') sawPen();
    if (e.pointerType !== 'touch' || sk.current) showCursor({ x: e.clientX, y: e.clientY });
    const q = g.current; if (!q || !pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size >= 2) {
      const [a, b] = [...pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (Math.abs(d - q.d0) > 10) q.moved = true;
      if (q.moved) zoomAt(q.v0, q.v0.K * d / q.d0, q.m0, local((a.x + b.x) / 2, (a.y + b.y) / 2));
    } else if (sk.current) {
      q.moved = true;
      const evs = e.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const c of evs.length ? evs : [e.nativeEvent]) strokeAdd(c.clientX, c.clientY, c.pressure);
    } else if (drag) {
      const p = imgAt(e.clientX, e.clientY), lx = drag[drag.length - 2], ly = drag[drag.length - 1];
      if (!q.moved && Math.hypot(e.clientX - q.start.x, e.clientY - q.start.y) > 6) q.moved = true;
      if (Math.hypot(p.x - lx, p.y - ly) * viewNow().K >= 3) {
        const d = [...drag, p.x, p.y]; setDrag(d);
        if (q.moved && tool === 'fill') { const o = sweepOf(d); if (o && o.g.length !== live.current) { live.current = o.g.length; preview(o); } }
      }
    } else {
      const dx = e.clientX - q.start.x, dy = e.clientY - q.start.y;
      if (!q.moved && Math.hypot(dx, dy) > 8) q.moved = true;
      if (q.moved && zv && !q.pick) setZv(clampV({ K: q.v0.K, L: q.v0.L + dx, T: q.v0.T + dy }));
    }
  }
  function up(e: RPointerEvent) {
    const q = g.current; if (!pts.delete(e.pointerId) || !q) return;
    if (e.pointerType === 'touch') showCursor(null);
    if (pts.size) {
      // a finger lifted mid-pinch: carry on from the current zoom (the rest pans / pinches from here)
      const rest = [...pts.values()]; q.v0 = viewNow(); q.start = rest[0];
      if (rest.length >= 2) { q.d0 = Math.max(1, Math.hypot(rest[0].x - rest[1].x, rest[0].y - rest[1].y)); q.m0 = local((rest[0].x + rest[1].x) / 2, (rest[0].y + rest[1].y) / 2); }
      return;
    }
    g.current = null;
    const cancel = e.type === 'pointercancel';
    if (sk.current) { strokeEnd(!cancel && q.max < 2); return; }
    if (drag) {
      const d = drag; setDrag(null);
      const wasLive = live.current; live.current = 0;
      if (cancel || q.max >= 2) { if (wasLive) repaint(); return; }
      if (tool === 'join') { if (q.moved) { addJoin(d); return; } }
      else if (tool === 'push') { if (q.moved && d.length >= 4) push({ push: d, r: pushB / 2 }); return; }
      else if (tool === 'erase') { const c: number[] = []; for (let i = 0; i + 1 < d.length; i += 2) c.push(Math.round(d[i] * 10) / 10, Math.round(d[i + 1] * 10) / 10, eraseB / 2); push({ cut: c }); return; }
      // a drag fills every region it crosses; a tap fills one region
      else if (q.moved) { const o = sweepOf(d); if (o) { if (o.c) { if (o.fx?.k === 'grad') remember(o.fx.c2); remember(o.c); } push(o); } else if (wasLive) repaint(); return; }
    }
    if (cancel) return;
    if (q.max >= 2) { if (!q.moved && performance.now() - q.t0 < 400) step(q.max === 2); return; }
    if (q.pick) { pickAt(e.clientX, e.clientY); return; }
    if (q.moved || q.pan) return;
    if (q.rm) { push({ rm: q.rm }); return; }
    tap(e.clientX, e.clientY);
  }
  const live = useRef(0); // points in the sweep being previewed
  // the regions a traced path crosses, one point each (taken off the line ink, so brushing past a line doesn't
  // reach over it). The paper outside the drawing stays transparent.
  // gradient / tone run from the start to the end of the path across all of them
  function sweepOf(d: number[]): Sweep | null {
    if (!la) return null;
    const seen = new Set<number>(), g: number[] = [];
    const visit = (x: number, y: number) => {
      const xi = Math.round(x), yi = Math.round(y); if (xi < 0 || yi < 0 || xi >= W || yi >= H) return;
      const i = yi * W + xi, r = la.region[i]; if (r < 0 || seen.has(r) || la.alpha[i] >= 128 || la.outside[r]) return;
      seen.add(r); g.push(xi, yi);
    };
    visit(d[0], d[1]);
    for (let i = 2; i + 1 < d.length; i += 2) {
      const x0 = d[i - 2], y0 = d[i - 1], dx = d[i] - x0, dy = d[i + 1] - y0, n = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
      for (let k = 1; k <= n; k++) visit(x0 + dx * k / n, y0 + dy * k / n);
    }
    if (!g.length) return null;
    if (none) return { g, c: null };
    const line = { x0: d[0], y0: d[1], x1: d[d.length - 2], y1: d[d.length - 1] };
    const fx: Fx | undefined = fill === 'grad' ? { k: 'grad', c2: pointC2, ...line } : fill === 'tone' ? { k: 'tone', cov: cov / 100, per, ...line } : undefined;
    return { g, c: pointC, fx };
  }
  // the sweep so far, shown without entering it
  const preview = (o: Sweep) => {
    const st = stateNow(); if (!st) return;
    const point = new Map(st.point);
    for (let i = 0; i + 1 < o.g.length; i += 2) { const r = regionAt(st.la, o.g[i], o.g[i + 1]); if (r >= 0) { if (o.c) point.set(r, { c: o.c, fx: o.fx }); else point.delete(r); } }
    shown.current = render(st, lineC, baseC, false, shown.current, null, null, point).all; setVer(v => v + 1);
  };
  function imgAt(cx: number, cy: number) { const r = cv.current!.getBoundingClientRect(); return { x: (cx - r.left) / r.width * W, y: (cy - r.top) / r.height * H }; }
  // ops that change the line or its regions (the analysis runs again)
  const isJoin = (o: Op) => 'j' in o || 'rm' in o || 'push' in o || 'cut' in o;
  const push = (o: Op) => { ops.current.push(o); redo.current = []; if (isJoin(o)) setJv(v => v + 1); else repaint(); };
  // a traced join: ends that land near a loose line end snap to it and follow its direction
  function addJoin(d: number[]) {
    if (!la || !src) return;
    const K = viewNow().K, reach = Math.max(src.sw * 2, 24 / K), n = d.length;
    const near = (x: number, y: number, skip = -1) => {
      let best = -1, bd = reach;
      for (let i = 0; i < la.ends.length; i += 4) { const dd = Math.hypot(la.ends[i] - x, la.ends[i + 1] - y); if (i !== skip && dd < bd) { bd = dd; best = i; } }
      return best;
    };
    const a = near(d[0], d[1]), b = near(d[n - 2], d[n - 1], a);
    if (n < 4) return;
    const path = joinCurve(d, a >= 0 ? la.ends.slice(a, a + 4) : null, b >= 0 ? la.ends.slice(b, b + 4) : null);
    if (path.length < 4 || Math.hypot(path[path.length - 2] - path[0], path[path.length - 1] - path[1]) * K < 8) return;
    push({ j: path });
  }
  // the join under a point, if any (the eraser and つなぐ take it away)
  function joinAt(x: number, y: number) {
    const lim = Math.max(src ? src.sw : 4, 12 / viewNow().K);
    let hit: number[] | null = null, bd = lim;
    for (const j of joinsOf(ops.current)) for (let i = 0; i + 3 < j.length; i += 2) {
      const ax = j[i], ay = j[i + 1], dx = j[i + 2] - ax, dy = j[i + 3] - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      const dd = Math.hypot(x - ax - dx * t, y - ay - dy * t); if (dd < bd) { bd = dd; hit = j; }
    }
    return hit;
  }
  function pickTool(t: Tool) { if (t === 'fill' || t === 'brush') lastPaint.current = t; setTool(t); }
  // choosing a color goes back to painting with it
  function usePoint(c: string) {
    setPointC(c); setNone(false);
    if (tool !== 'fill' && tool !== 'brush') setTool(lastPaint.current);
  }
  function remember(c: string) {
    setRecent(p => { const n = [c, ...p.filter(x => x !== c)].slice(0, 8); try { localStorage.setItem(RECENT_KEY, JSON.stringify(n)); } catch { } return n; });
  }
  // gradient / tone on the region under (x0, y0): a drag sets its direction; a tap runs a gradient top to bottom
  // over the region and lays a flat tone
  function paintFx(x0: number, y0: number) {
    if (!la) return;
    const xi = Math.max(0, Math.min(W - 1, Math.round(x0))), yi = Math.max(0, Math.min(H - 1, Math.round(y0))), r = la.region[yi * W + xi];
    let line: { x0: number; y0: number; x1: number; y1: number } | null = null;
    if (fill === 'grad') {
      let top = H, bot = -1; for (let i = 0; i < la.region.length; i++) if (la.region[i] === r) { const y = (i / W) | 0; if (y < top) top = y; if (y > bot) bot = y; }
      line = { x0: xi, y0: top, x1: xi, y1: Math.max(top + 1, bot) };
    }
    const fx: Fx = fill === 'grad' ? { k: 'grad', c2: pointC2, ...line! } : { k: 'tone', cov: cov / 100, per };
    if (fill === 'grad') { remember(pointC2); remember(pointC); }
    push({ x: xi, y: yi, c: pointC, fx });
  }
  function pickAt(cx: number, cy: number) {
    if (!src || view === 'src') return;
    const { x, y } = imgAt(cx, cy); if (x < 0 || y < 0 || x >= W || y >= H) return;
    const p = (Math.floor(y) * W + Math.floor(x)) * 4, d = shown.current;
    if (d && d[p + 3]) usePoint('#' + [d[p], d[p + 1], d[p + 2]].map(v => v.toString(16).padStart(2, '0')).join(''));
  }
  function tap(cx: number, cy: number) {
    if (!la || !src || view === 'src') return;
    const { x, y } = imgAt(cx, cy);
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    if (tool === 'join') { const j = joinAt(x, y); if (j) push({ rm: j }); return; }
    if (tool !== 'fill') return;
    if (fk !== 'solid') { paintFx(x, y); return; }
    if (!none) remember(pointC);
    push({ x, y, c: none ? null : pointC });
  }
  function step(back: boolean) {
    if (sk.current) return;
    const [from, to] = back ? [ops.current, redo.current] : [redo.current, ops.current];
    const o = from.pop(); if (!o) return; to.push(o);
    if (back) stRef.current = null;
    if (isJoin(o)) setJv(v => v + 1); else repaint();
  }
  useEffect(() => {
    if (!active) return;
    const typing = () => { const el = document.activeElement as HTMLElement | null; return !!el && (/^(SELECT|TEXTAREA)$/.test(el.tagName) || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'color'].includes((el as HTMLInputElement).type))); };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && full) { setFull(false); e.preventDefault(); return; }
      if (e.altKey || typing()) return;
      const k = e.key.toLowerCase();
      if (e.ctrlKey || e.metaKey) {
        if (k === 'z' && !e.shiftKey) step(true); else if ((k === 'z' && e.shiftKey) || k === 'y') step(false); else return;
        e.preventDefault(); return;
      }
      if (!src) return;
      if (e.key === ' ') { space.current = true; (document.activeElement as HTMLElement | null)?.blur?.(); e.preventDefault(); return; }
      const t = TOOLS.find(t => TOOL_NAME[t][1].toLowerCase() === k);
      if (t) pickTool(t);
      else if (k === '[' && sized) setSize(Math.min(size - 1, size / 1.2));
      else if (k === ']' && sized) setSize(Math.max(size + 1, size * 1.2));
      else if (k === 'x') setNone(v => !v);
      else return;
      e.preventDefault();
    };
    const keyup = (e: KeyboardEvent) => { if (e.key === ' ') space.current = false; };
    const blur = () => { space.current = false; };
    addEventListener('keydown', key); addEventListener('keyup', keyup); addEventListener('blur', blur);
    return () => { removeEventListener('keydown', key); removeEventListener('keyup', keyup); removeEventListener('blur', blur); };
  });

  // ---------- output
  const stem = () => (src?.name || 'line').replace(/\.[^.]+$/, '');
  async function doExport() {
    const L = layersNow(); if (!src || !L || busy) return;
    setBusy(true);
    try {
      const name = `${stem()}.${fmt}`;
      const writePsd = fmt === 'psd' ? (await loadPsd()).writePsd : null;
      const data = writePsd ? new Blob([writePsd(layeredDoc(L, src.W, src.H) as any, { noBackground: true } as any)], { type: 'image/vnd.adobe.photoshop' }) : await pngOf(L.all, src.W, src.H);
      const r = await saveFiles([{ name, data }]);
      setStatus(r === 'ok' ? [{ t: tr('{s} を書き出し', { s: name }), c: 'ok' }] : [{ t: saveFailText(r), c: 'err' }]);
    } catch (e: any) { setStatus([{ t: tr('エラー: {e}', { e: String(e?.message || e) }), c: 'err' }]); }
    finally { setBusy(false); }
  }
  const sent = useRef(-1);
  const toImage = () => { const L = layersNow(); if (src && L) { sent.current = ver; onOpenImage(`${stem()}.psd`, layeredDoc(L, src.W, src.H)); } };
  const send = () => { if (src && la && !busy && sent.current !== ver) toImage(); };
  useImperativeHandle(ref, () => ({ open, export: doExport, send }));

  const num = (k: keyof LineSettings, lo: number, hi: number) => (v: string) => { const n = Math.round(+v); if (v !== '' && isFinite(n)) setS(p => ({ ...p, [k]: Math.max(lo, Math.min(hi, n)) })); };
  const level = (k: 'black' | 'white') => (
    <span className="lv">
      <input type="range" min="0" max="255" value={s[k]} aria-label={tr(k === 'black' ? '黒' : '白')}
        onChange={e => { const v = +e.target.value; setS(p => k === 'black' ? { ...p, black: Math.min(v, p.white - 1) } : { ...p, white: Math.max(v, p.black + 1) }); }} />
      <DraftInput className="n" type="number" min="0" max="255" value={s[k]} onDraft={num(k, 0, 255)} />
    </span>
  );
  const ready = !!src && !!la;
  const tips = Object.fromEntries(TOOLS.map(t => [t, `${tr(TOOL_NAME[t][0])} (${TOOL_NAME[t][1]})`])) as Record<Tool, string>;
  const fullBtn = (
    <button className="ib" id="lFull" aria-label={tr(full ? '閉じる' : '大きく表示')} title={tr(full ? '閉じる' : '大きく表示')} onClick={() => setFull(!full)}>
      {full ? ico('M6.5 2.5v4h-4M9.5 2.5v4h4M6.5 13.5v-4h-4M9.5 13.5v-4h4') : ico('M2.5 6.5v-4h4M13.5 6.5v-4h-4M2.5 9.5v4h4M13.5 9.5v4h-4')}
    </button>
  );
  const sum = src ? `${src.W}×${src.H}` : '';
  const K = zv?.K || fit || 1;

  return (
    <section className={'gif line' + (src ? ' on' : '') + (full && src ? ' full' : '')} id="line">
      <main className="center" style={{ display: 'flex' }}>
        <div className={'stage' + (src ? zv ? ' zoomed' : '' : ' pick')} id="lStage" ref={stageRef} onClick={src ? undefined : onPick}
          style={src ? { '--sw': src.W, '--sh': src.H } as CSSProperties : undefined}
          role={src ? undefined : 'button'} tabIndex={src ? undefined : 0} aria-label={src ? undefined : tr('開く')}
          onKeyDown={src ? undefined : e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(); } }}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => { if (!sk.current) showCursor(null); }}>
          <canvas ref={cv} id="lPv" width="1" height="1" hidden={!src} style={box} />
          {src && la && view === 'res' && (tool === 'join' || tool === 'erase' || drag) && <svg className="jn" style={box} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
            {tool === 'join' && Array.from({ length: la.ends.length / 4 }, (_, i) => <circle key={i} cx={la.ends[i * 4]} cy={la.ends[i * 4 + 1]} r={5 / K} />)}
            {joinsOf(ops.current).map((j, i) => <polyline key={i} className="dash" points={j.join(' ')} />)}
            {drag && (tool === 'push' || tool === 'erase' ? <polyline className="brush" points={drag.length === 2 ? [...drag, ...drag].join(' ') : drag.join(' ')} style={{ strokeWidth: size * K }} />
              : tool === 'fill' && fk !== 'solid' ? <polyline points={[drag[0], drag[1], drag[drag.length - 2], drag[drag.length - 1]].join(' ')} />
              : <polyline points={drag.join(' ')} />)}
          </svg>}
          <div className="bcur" ref={cur} aria-hidden="true" />
          <AddHint hidden={!!src} formats="PNG · JPEG · WebP" />
        </div>
        {src && <div className="status tools" id="lTools">
          <Seg id="lMode" value={tool} options={TOOLS.map(t => [t, TOOL_ICON[t]])} tips={tips} onChange={pickTool} />
          <span className="unit hist">
            <button className="ib" id="lUndo" aria-label={tr('元に戻す')} title={tr('元に戻す')} onClick={() => step(true)}>{ico('M5.5 3.5l-3 3 3 3M2.5 6.5h7a4 4 0 010 8h-2')}</button>
            <button className="ib" id="lRedo" aria-label={tr('やり直し')} title={tr('やり直し')} onClick={() => step(false)}>{ico('M10.5 3.5l3 3-3 3M13.5 6.5h-7a4 4 0 000 8h2')}</button>
          </span>
          <i className="brk" />
          <span className="unit cols">
            <input type="color" className={'col' + (none ? '' : ' on')} id="lCol" aria-label={tr('色')} title={tr('色')} value={pointC} onChange={e => usePoint(e.target.value)} onClick={() => setNone(false)} />
            {fill === 'grad' && tool === 'fill' && <input type="color" className="col" id="lCol2" aria-label={tr('色') + ' 2'} title={tr('色') + ' 2'} value={pointC2} onChange={e => { setPointC2(e.target.value); setNone(false); }} />}
            <button className="ib" id="lNone" aria-label={tr('色なし')} title={`${tr('色なし')} (X)`} aria-pressed={none} onClick={() => { setNone(!none); if (tool !== 'fill' && tool !== 'brush') setTool(lastPaint.current); }}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.500" width="11" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M13 3L3 13" stroke="var(--danger)" strokeWidth="1.500" strokeLinecap="round" /></svg>
            </button>
          </span>
          {sized && <span className="unit bsz">
            <input type="range" id="lSizeR" min="0" max="100" aria-label={tr('サイズ')} title={tr('サイズ')} value={toSlider(size)} onChange={e => setSize(fromSlider(+e.target.value))} />
            <DraftInput className="n" id="lSizeN" type="number" min="1" max={SIZE_MAX} aria-label={tr('サイズ')} value={size} onDraft={v => { const n = Math.round(+v); if (v !== '' && isFinite(n)) setSize(n); }} />px
          </span>}
          {full && fullBtn}
        </div>}
        {!full && <div className="status" hidden={!src}>
          <span id="lName">{src ? src.name : ''}</span>
          <span id="lSize" className="num">{sum}</span>
          <span id="lState" className="muted">{running ? tr('処理中…') : ''}</span>
          <Seg id="lView" hidden={!src} value={view} options={[['src', tr('元')], ['res', tr('結果')]]} onChange={setView} />
          {src && fullBtn}
          <button className="link ic" id="lToImg" hidden={!src} disabled={!ready || busy} aria-label={tr('画像タブで開く')} title={tr('画像タブで開く')} onClick={toImage}><svg width="13" height="13" viewBox="0 0 13 13"><path d="M5.5 1.5h-4v10h10v-4M8 1.5h3.5V5M11.5 1.5 6 7" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg></button>
        </div>}
      </main>
      <aside className="panel inspector" aria-label={tr('線画')}>
        <div className="insp">
          <fieldset className="lock" disabled={busy}>
          <div className="sec">
            <div className="prop lvrow"><span><Lbl>{tr('黒')}</Lbl></span>{level('black')}</div>
            <div className="prop lvrow"><span><Lbl>{tr('白')}</Lbl></span>{level('white')}</div>
            <div className="prop pair"><span><Lbl>{tr('ごみ取り')}</Lbl></span><span className="unit"><DraftInput className="n" type="number" min="0" max="200" value={s.speck} onDraft={num('speck', 0, 200)} />px</span></div>
            <div className="prop pair"><span><Lbl>{tr('隙間')}</Lbl></span><span className="unit"><DraftInput className="n" type="number" min="0" max="400" value={s.gap} onDraft={num('gap', 0, 400)} />px</span></div>
            <div className="prop shape"><span><Lbl>{tr('ブレ補正')}</Lbl></span><Seg id="lSmooth" value={smooth} options={[['0', tr('オフ')], ['1', tr('弱')], ['2', tr('中')], ['3', tr('強')]]} onChange={setSmooth} /></div>
            <div className="prop shape"><span><Lbl>{tr('太さ')}</Lbl></span><Seg id="lThick" value={thick} options={[['-1', tr('細')], ['0', tr('元')], ['1', tr('太1')], ['2', tr('太2')]]} onChange={setThick} /></div>
          </div>
          <div className="sec">
            {tool === 'fill' && <div className="prop mrow"><span><Lbl>{tr('塗り')}</Lbl></span><Seg id="lFill" value={fill} options={[['solid', tr('ベタ')], ['grad', tr('グラデ')], ['tone', tr('トーン')]]} onChange={v => { setFill(v); setNone(false); }} /></div>}
            {tool === 'fill' && fill === 'tone' && <>
              <div className="prop pair"><span><Lbl>{tr('濃度')}</Lbl></span><span className="unit"><DraftInput className="n" type="number" min="1" max="90" value={cov} onDraft={v => { const n = Math.round(+v); if (v !== '' && isFinite(n)) setCov(Math.max(1, Math.min(90, n))); }} />%</span></div>
              <div className="prop pair"><span><Lbl>{tr('間隔')}</Lbl></span><span className="unit"><DraftInput className="n" type="number" min="3" max="200" value={per} onDraft={v => { const n = Math.round(+v); if (v !== '' && isFinite(n)) setPer(Math.max(3, Math.min(200, n))); }} />px</span></div>
            </>}
            {tool === 'brush' && <>
              <label className="prop pair sw" htmlFor="lClip"><span><Lbl>{tr('はみ出さない')}</Lbl></span><input id="lClip" type="checkbox" checked={clip} onChange={e => setClip(e.target.checked)} /></label>
              {pen && <label className="prop pair sw" htmlFor="lPress"><span><Lbl>{tr('筆圧')}</Lbl></span><input id="lPress" type="checkbox" checked={press} onChange={e => setPress(e.target.checked)} /></label>}
            </>}
            {tool === 'erase' && <>
              <div className="prop mrow"><span><Lbl>{tr('対象')}</Lbl></span><Seg id="lEraseT" value={eraseT} options={[['color', tr('色')], ['line', tr('線')]]} onChange={setEraseT} /></div>
              {eraseT === 'color' && <label className="prop pair sw" htmlFor="lEBase"><span><Lbl>{tr('ベースも消す')}</Lbl></span><input id="lEBase" type="checkbox" checked={eraseBase} onChange={e => setEraseBase(e.target.checked)} /></label>}
              {pen && eraseT === 'color' && <label className="prop pair sw" htmlFor="lPress"><span><Lbl>{tr('筆圧')}</Lbl></span><input id="lPress" type="checkbox" checked={press} onChange={e => setPress(e.target.checked)} /></label>}
            </>}
            {recent.length > 0 && <div className="prop recent"><span><Lbl>{tr('最近')}</Lbl></span><span className="sws">
              {recent.map(c => <button key={c} className="swc" aria-label={c} title={c} aria-pressed={!none && c === pointC} style={{ background: c }} onClick={() => usePoint(c)} />)}
            </span></div>}
            <label className="prop pair"><span><Lbl>{tr('ベース')}</Lbl></span><input type="color" className="col" value={baseC} onChange={e => setBaseC(e.target.value)} /></label>
            <label className="prop pair"><span><Lbl>{tr('線')}</Lbl></span><input type="color" className="col" value={lineC} onChange={e => setLineC(e.target.value)} /></label>
          </div>
          <div className="sec">
            <div className="prop"><span><Lbl>{tr('形式')}</Lbl></span><Seg id="lFmt" value={fmt} options={[['psd', 'PSD'], ['png', 'PNG']]} onChange={setFmt} /></div>
          </div>
          </fieldset>
          <div className="sec">
            <ThemeRow />
          </div>
        </div>
        <div className="foot" hidden={!status.length}>
          <div className="sumrow"><span className="num" /><span className="muted" role="status" aria-live="polite"><StatusText s={status} /></span></div>
        </div>
      </aside>
    </section>
  );
}
