// GIF / animated WebP / MP4 export from a video. The video element and the settings live in refs because
// playback, seeking and encoding drive them outside React; `bump()` re-renders.
import { useEffect, useImperativeHandle, useLayoutEffect, useReducer, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent, type Ref } from 'react';
import { openPreview, type Preview } from '../preview';
import { saveBlob, saveFailText, saveFiles, shareMode } from '../save';
import type { Status } from '../image/exporter';
import { AddHint, DraftInput, Lbl, altOptions, Pick, Seg, SignRows, StatusText, ThemeRow, Toggles } from '../ui';
import { type Sign, type SignColor, contrastColor, drawSign, getSign, sampleUnder, signActive, signReady, useSign } from '../sign';
import { fmtMem, memBudget } from '../memory';
import { type Group, type Preset, PICKS_DEFAULT, SERVICES, VIDEO_PRESETS, X_GIF, picked, toggleId } from '../presets';
import { tr } from '../i18n';
import { loadZip } from '../lazy';
import { encodeGif, encodeMp4, encodeWebp, gifLibNow, loadGif, webpOK, type EncodeOpts, type Frames } from './encoders';

type Fmt = 'gif' | 'webp' | 'mp4';
// output aspect: 'src' = the video's own, 'free' = width and height set separately
type Ratio = 'src' | '1:1' | '4:3' | '3:4' | '16:9' | '9:16' | 'free';
const RATIOS: [Ratio, string][] = [['src', '元'], ['1:1', '1:1'], ['4:3', '4:3'], ['3:4', '3:4'], ['16:9', '16:9'], ['9:16', '9:16'], ['free', '自由']];
// settings saved before the ratio row had a lock on/off instead
function fixRatio(o: any) { if (o && o.ratio === undefined && typeof o.lock === 'boolean') o.ratio = o.lock ? 'src' : 'free'; return o; }
interface Template { id: string; fmt?: Fmt; w?: number; h?: number; ratio?: Ratio; fit?: 'cover' | 'contain'; target?: number; fps?: number }
// カスタム / Web (one size, GIF or WebP) / SNS and 壁紙 (every checked preset size, zipped)
type Use = 'custom' | 'web' | Group;
const TEMPLATES: Template[] = [
  { id: 'custom' },
  { id: 'web-gif', fmt: 'gif', w: 800, ratio: 'src', target: 2, fps: 0 },
  { id: 'web-webp', fmt: 'webp', w: 800, ratio: 'src', target: 1, fps: 0 },
  { id: 'sns', fmt: 'mp4', ratio: 'free', fit: 'cover', target: 0, fps: 0 },
  { id: 'sns-gif', fmt: 'gif', ratio: 'free', fit: 'cover', target: 15, fps: 0 },
  { id: 'wp', fmt: 'mp4', ratio: 'free', fit: 'cover', target: 0, fps: 0 },
];
const X_GIF_FRAMES = 350;
const KEYS = ['fmt', 'w', 'h', 'ratio', 'fit', 'bg', 'fps', 'speed', 'loop', 'target', 'colors', 'q', 'picks', 'dot', 'reps'] as const;
// ドット choices; a value saved before the list keeps its own entry
const DOTS = [0, 2, 3, 4, 5, 6, 8, 10, 12, 16];
const dotSizes = (d: number) => d > 1 && !DOTS.includes(d) ? [...DOTS, d].sort((a, b) => a - b) : DOTS;
// FPS choices; 0 = the video's own rate. A value saved before the list keeps its own entry.
const FPS = [0, 60, 50, 30, 25, 24, 20, 15, 12, 10, 8, 5];
const fpsChoices = (f: number) => FPS.includes(f) ? FPS : [...FPS, f].sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : b - a));
const COMMON_FPS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
const SPEEDS = ['0.25', '0.5', '0.75', '1', '1.25', '1.5', '2', '3', '4'];
const fmtMB = (b: number) => (b / 1048576).toFixed(b < 1048576 * 10 ? 2 : 1) + ' MB';
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
type Rect = { x: number; y: number; w: number; h: number };

function initState() {
  const g = {
    fmt: 'gif' as Fmt, w: 480, h: 270, ratio: 'src' as Ratio, fit: 'cover' as 'cover' | 'contain', bg: '#000000', fps: 0, speed: 1, loop: 0, target: 0, colors: 256, q: 80, dot: 0, reps: 1, tpl: 'custom', picks: PICKS_DEFAULT,
    signLock: undefined as SignColor | undefined, srcFps: 0, v: false, name: '', url: '', dur: 0, sw: 0, sh: 0, start: 0, end: 0, crop: null as Rect | null, result: null as Blob | null, resUrl: '', view: 'src' as 'src' | 'res', busy: false,
  };
  // settings saved before v2 had a fixed FPS as the default; start those on the video's own rate
  try { const o = fixRatio(JSON.parse(localStorage.getItem('gif:settings') || '{}')); if (!o.v2) delete o.fps; delete o.v2; Object.assign(g, o); } catch {}
  g.crop = null; // per video
  return g;
}
type G = ReturnType<typeof initState>;
// one opened video; the shared settings live in G, these are its own
type Item = { url: string; name: string; dur: number; sw: number; sh: number; srcFps: number; start: number; end: number; crop: Rect | null; hist: { u: (Rect | null)[]; r: (Rect | null)[] } };

export interface GifToolApi { open(fs: File[]): void; select(i: number): void; close(i: number): void; export(): void; cancel(): void; preview(): void }
export type GifState = { open: boolean; ready: boolean; busy: boolean; names: string[]; cur: number };
export const isVideo = (f: File) => /^video\//.test(f.type) || /\.(mp4|webm|mov|m4v)$/i.test(f.name);

export function GifTool({ active, ref, onPick, onState }: { active: boolean; ref: Ref<GifToolApi>; onPick: () => void; onState: (st: GifState) => void }) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const g = useRef<G>(null as unknown as G); if (!g.current) g.current = initState();
  const s = g.current;
  const vid = useRef<HTMLVideoElement>(null as unknown as HTMLVideoElement);
  if (!vid.current) { const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; vid.current = v; }
  const v = vid.current;
  const pv = useRef<HTMLCanvasElement>(null), stageRef = useRef<HTMLDivElement>(null), thumbs = useRef<HTMLCanvasElement>(null), track = useRef<HTMLDivElement>(null), resV = useRef<HTMLVideoElement>(null);
  const [statusLine, setStatusState] = useState<Status>([]);
  const status = (t: string, c?: 'ok' | 'warn' | 'err') => setStatusState([{ t, c }]);
  const [avail, setAvail] = useState({ w: 0, h: 0 });
  const scrubT = useRef<number | null>(null);
  // the running export: its cancel switch and the signature it started with (the signature is shared with the image tool)
  const job = useRef<{ ac: AbortController; sign: Sign } | null>(null);
  const signNow = () => job.current?.sign ?? getSign();
  const loading = useRef(0); // a video is loading (a counter, so a newer load wins)
  const items = useRef<Item[]>([]), cur = useRef(0);

  const outW = () => s.fmt === 'mp4' ? even(s.w) : s.w, outH = () => s.fmt === 'mp4' ? even(s.h) : s.h;
  const baseFps = () => s.fps || s.srcFps || 30;
  const effFps = () => s.fmt === 'gif' ? Math.min(baseFps(), 50) : baseFps(); // GIF delays under 20ms are slowed down by browsers
  const frameCount = () => Math.max(1, Math.round((s.end - s.start) / s.speed * effFps()));
  // MP4 ループ: the clip written this many times in a row
  const clipSecs = () => frameCount() / effFps();
  const reps = () => s.fmt === 'mp4' ? Math.max(1, Math.round(s.reps) || 1) : 1;
  const alpha = () => s.fmt !== 'mp4' && s.fit === 'contain' && s.bg === 'transparent';
  const persist = () => { try { localStorage.setItem('gif:settings', JSON.stringify({ ...Object.fromEntries(KEYS.map(k => [k, s[k]])), v2: true })); } catch {} };

  // ---------- crop frame (切り抜き): a rect in source px with the output's aspect ratio, kept inside the video
  const ratio = () => s.ratio === 'free' ? 0 : s.ratio === 'src' ? (s.sh ? s.sw / s.sh : 0) : (([a, b]) => a / b)(s.ratio.split(':').map(Number));
  const locked = () => s.ratio !== 'free';
  const cropOn = () => s.v && (s.fit === 'cover' || locked());
  // r = output aspect; sizes in a preset set each get the frame refitted around the same center
  function getCrop(r = outW() / outH()): Rect {
    const c = s.crop;
    let w = c ? Math.sqrt(c.w * c.h * r) : s.sw, h = w / r;
    const q = Math.min(1, s.sw / w, s.sh / h); w *= q; h *= q;
    const cx = c ? c.x + c.w / 2 : s.sw / 2, cy = c ? c.y + c.h / 2 : s.sh / 2;
    const x = Math.max(0, Math.min(s.sw - w, cx - w / 2)), y = Math.max(0, Math.min(s.sh - h, cy - h / 2));
    return { x, y, w, h };
  }

  // ---------- drawing
  function drawFit(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, W: number, H: number, sign = true) {
    ctx.clearRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';
    if (cropOn()) { const c = getCrop(W / H); ctx.drawImage(v, c.x, c.y, c.w, c.h, 0, 0, W, H); }
    else {
      if (!alpha()) { ctx.fillStyle = s.fmt === 'mp4' && s.bg === 'transparent' ? '#000000' : s.bg; ctx.fillRect(0, 0, W, H); }
      const k = Math.min(W / s.sw, H / s.sh), dw = s.sw * k, dh = s.sh * k;
      ctx.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }
    if (sign) drawSign(ctx, 0, 0, W, H, signNow(), s.signLock);
  }
  // Pixel look: draw into a canvas 1/dot the size, optionally reduce colors, then scale up without smoothing.
  // k = canvas px per output px (the preview is drawn smaller than the output).
  const dotC = useRef<OffscreenCanvas | null>(null), pal = useRef<number[][] | null>(null);
  const dotOn = () => s.dot > 1, posterize = () => dotOn() && s.colors < 256;
  function drawFrame(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, W: number, H: number, k = 1) {
    if (!dotOn()) return drawFit(ctx, W, H);
    const d = s.dot, sw = Math.max(1, Math.ceil(W / k / d)), sh = Math.max(1, Math.ceil(H / k / d));
    const c = dotC.current && dotC.current.width === sw && dotC.current.height === sh ? dotC.current : (dotC.current = new OffscreenCanvas(sw, sh));
    const sc = c.getContext('2d', { willReadFrequently: true })!;
    drawFit(sc, sw, sh, false);
    const lib = gifLibNow();
    if (alpha() || (posterize() && lib)) {
      const img = sc.getImageData(0, 0, sw, sh), px = img.data;
      if (alpha()) for (let i = 3; i < px.length; i += 4) px[i] = px[i] < 128 ? 0 : 255;
      if (posterize() && lib) {
        const fmt = alpha() ? 'rgba4444' : 'rgb565';
        // one palette per setting, taken from the first frame drawn, so colors don't flicker between frames
        if (!pal.current) pal.current = lib.quantize(px, s.colors, alpha() ? { format: fmt, oneBitAlpha: true } : { format: fmt });
        const p = pal.current, idx = lib.applyPalette(px, p, fmt);
        for (let i = 0; i < idx.length; i++) { const col = p[idx[i]]; px[i * 4] = col[0]; px[i * 4 + 1] = col[1]; px[i * 4 + 2] = col[2]; if (alpha()) px[i * 4 + 3] = col[3] ?? 255; }
      }
      sc.putImageData(img, 0, 0);
    }
    const dw = sw * d * k, dh = sh * d * k;
    ctx.clearRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(c, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.imageSmoothingEnabled = true;
    drawSign(ctx, 0, 0, W, H, signNow(), s.signLock);
  }
  function seek(t: number) {
    return new Promise<void>(res => {
      const done = () => { clearTimeout(to); v.removeEventListener('seeked', done); res(); };
      const to = setTimeout(done, 3000);
      v.addEventListener('seeked', done); v.currentTime = Math.min(Math.max(0, t), Math.max(0, s.dur - 0.001));
    });
  }
  const cropC = useRef<OffscreenCanvas | null>(null);
  function drawPreview() {
    const c = pv.current; if (!s.v || !c) return;
    if (cropOn()) {
      // whole video, outside the frame dimmed
      const k = Math.min(1, 960 / Math.max(s.sw, s.sh)), pw = Math.max(1, Math.round(s.sw * k)), ph = Math.max(1, Math.round(s.sh * k));
      if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
      const ctx = c.getContext('2d')!, r = getCrop();
      ctx.imageSmoothingQuality = 'high'; ctx.drawImage(v, 0, 0, pw, ph);
      ctx.save(); ctx.globalAlpha = 0.7; ctx.fillStyle = getComputedStyle(c).getPropertyValue('--bg').trim() || '#000';
      ctx.beginPath(); ctx.rect(0, 0, pw, ph); ctx.rect(r.x * k, r.y * k, r.w * k, r.h * k); ctx.fill('evenodd'); ctx.restore();
      // inside the frame: the output as rendered (dots, signature)
      const rw = Math.max(1, Math.round(r.w * k)), rh = Math.max(1, Math.round(r.h * k));
      const oc = cropC.current && cropC.current.width === rw && cropC.current.height === rh ? cropC.current : (cropC.current = new OffscreenCanvas(rw, rh));
      drawFrame(oc.getContext('2d')!, rw, rh, rw / outW());
      ctx.drawImage(oc, r.x * k, r.y * k, r.w * k, r.h * k);
      return;
    }
    const W = outW(), H = outH(), k = Math.min(1, 960 / Math.max(W, H));
    const pw = Math.max(1, Math.round(W * k)), ph = Math.max(1, Math.round(H * k));
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
    drawFrame(c.getContext('2d')!, pw, ph, pw / W);
  }
  const raf = useRef(0);
  function loopPreview() {
    if (v.paused) { raf.current = 0; return; }
    if (v.currentTime >= s.end || v.currentTime < s.start - 0.05) v.currentTime = s.start;
    drawPreview(); bump(); raf.current = requestAnimationFrame(loopPreview);
  }
  function setPlaying(on: boolean) {
    if (!s.v || s.busy) return;
    if (on) { setView('src'); v.playbackRate = s.speed; if (v.currentTime < s.start || v.currentTime >= s.end) v.currentTime = s.start; v.play().then(() => { if (!raf.current) raf.current = requestAnimationFrame(loopPreview); }).catch(() => {}); }
    else v.pause();
  }
  // handlers read the latest closure through a ref
  const live = useRef({ drawPreview, bump }); live.current = { drawPreview, bump };
  useEffect(() => {
    const onPlay = () => live.current.bump();
    const onSeeked = () => { if (v.paused && !g.current.busy) { live.current.drawPreview(); live.current.bump(); } };
    v.addEventListener('play', onPlay); v.addEventListener('pause', onPlay); v.addEventListener('seeked', onSeeked);
    return () => { v.removeEventListener('play', onPlay); v.removeEventListener('pause', onPlay); v.removeEventListener('seeked', onSeeked); };
  }, [v]);
  useLayoutEffect(() => {
    const st = stageRef.current!;
    const ro = new ResizeObserver(() => { const cs = getComputedStyle(st); setAvail({ w: st.clientWidth - parseFloat(cs.paddingLeft) * 2, h: st.clientHeight - parseFloat(cs.paddingTop) * 2 }); });
    ro.observe(st); return () => ro.disconnect();
  }, []);
  useEffect(() => { if (active && s.v) drawPreview(); }, [active]);
  const sign = useSign(), signSeen = useRef(sign);
  useEffect(() => {
    if (signSeen.current === sign) return; signSeen.current = sign;
    if (s.busy) return; // the running export keeps the signature it started with
    clearResult(); drawPreview(); signReady(sign).then(() => live.current.drawPreview());
  }, [sign]);
  // Space plays / pauses the preview unless a field has focus
  const playRef = useRef(setPlaying); playRef.current = setPlaying;
  // Ctrl/Cmd+Z, Ctrl+Shift+Z / Ctrl+Y undo/redo the crop frame; arrows move it (Shift = 10px)
  const cropKey = (e: KeyboardEvent) => {
    if (!s.v || s.busy) return false;
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z' || k === 'y') { cropUndo(k === 'y' || e.shiftKey); return true; }
      return false;
    }
    const m = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[e.key];
    if (!m || !cropOn() || e.altKey) return false;
    const before = s.crop, c = getCrop(), q = e.shiftKey ? 10 : 1;
    s.crop = { ...c, x: Math.max(0, Math.min(s.sw - c.w, c.x + m[0] * q)), y: Math.max(0, Math.min(s.sh - c.h, c.y + m[1] * q)) };
    pushHist(before); setCrop(s.crop); return true;
  };
  const cropKeyRef = useRef(cropKey); cropKeyRef.current = cropKey;
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      if (el && (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable)) return;
      if (cropKeyRef.current(e)) { e.preventDefault(); return; }
      if (e.code !== 'Space' || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      if (el instanceof HTMLButtonElement) el.blur(); // keep Space from also pressing the focused button
      if (!e.repeat && !g.current.busy) playRef.current(v.paused);
    };
    addEventListener('keydown', key); return () => removeEventListener('keydown', key);
  }, [active, v]);

  // ---------- crop editing: same gestures as image slices.
  // Drag inside = move, handles = resize, outside = draw a new frame. Alt / a 2nd finger anchors on the center.
  // Touch: drag starts after 8px, 2-finger tap = undo, 3-finger tap = redo.
  const hist = useRef({ u: [] as (Rect | null)[], r: [] as (Rect | null)[] });
  type CDrag = { id: number; type: 'new' | 'move' | 'resize'; h?: string; o: Rect; p: { x: number; y: number }; before: Rect | null };
  const cdrag = useRef<CDrag | null>(null), pend = useRef<{ id: number; target: Element; p: { x: number; y: number } } | null>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>()).current;
  const gest = useRef({ max: 0, t0: 0, moved: false, cancel: false });
  function setCrop(c: Rect | null) { s.crop = c; clearResult(); drawPreview(); bump(); }
  function pushHist(before: Rect | null) {
    const a = before ? JSON.stringify(before) : '', b = s.crop ? JSON.stringify(s.crop) : '';
    if (a !== b) { hist.current.u.push(before); hist.current.r = []; }
  }
  function cropUndo(redo = false) {
    const h = hist.current, from = redo ? h.r : h.u, to = redo ? h.u : h.r;
    if (!from.length || !s.v) return;
    to.push(s.crop); setCrop(from.pop()!);
  }
  const cpt = (e: { clientX: number; clientY: number }) => { const r = pv.current!.getBoundingClientRect(), q = r.width / s.sw; return { x: (e.clientX - r.left) / q, y: (e.clientY - r.top) / q }; };
  function cStart(id: number, target: Element, p: { x: number; y: number }) {
    const hd = target.closest<HTMLElement>('.hd'), o = getCrop(), before = s.crop;
    v.pause();
    if (hd) cdrag.current = { id, type: 'resize', h: hd.dataset.h, o, p, before };
    else if (target.closest('.sr')) cdrag.current = { id, type: 'move', o, p, before };
    else cdrag.current = { id, type: 'new', o: { x: Math.max(0, Math.min(s.sw, p.x)), y: Math.max(0, Math.min(s.sh, p.y)), w: 0, h: 0 }, p, before };
  }
  function cDown(e: RPointerEvent<HTMLDivElement>) {
    if (!cropOn() || s.busy || (s.view === 'res' && s.result)) return;
    const touch = e.pointerType === 'touch';
    if (touch) {
      if (!touches.size) gest.current = { max: 0, t0: performance.now(), moved: false, cancel: false };
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY }); gest.current.max = Math.max(gest.current.max, touches.size);
      e.currentTarget.setPointerCapture(e.pointerId);
      if (touches.size === 1 && !cdrag.current) pend.current = { id: e.pointerId, target: e.target as Element, p: cpt(e) };
      e.preventDefault(); return;
    }
    if (e.button !== 0) return;
    cStart(e.pointerId, e.target as Element, cpt(e));
    e.currentTarget.setPointerCapture(e.pointerId); e.preventDefault();
  }
  function cMove(e: RPointerEvent<HTMLDivElement>) {
    const t0 = touches.get(e.pointerId);
    if (t0 && Math.hypot(e.clientX - t0.x, e.clientY - t0.y) > 8) {
      gest.current.moved = true;
      const pd = pend.current; if (pd && pd.id === e.pointerId) { pend.current = null; cStart(pd.id, pd.target, pd.p); }
    }
    const g = cdrag.current; if (!g || g.id !== e.pointerId) return;
    const center = e.altKey || touches.size >= 2, r = outW() / outH(), p = cpt(e), o = g.o, SW = s.sw, SH = s.sh;
    if (g.type === 'move') {
      setCrop({ ...o, x: Math.max(0, Math.min(SW - o.w, o.x + p.x - g.p.x)), y: Math.max(0, Math.min(SH - o.h, o.y + p.y - g.p.y)) });
      return;
    }
    // anchor point and the directions the frame grows in from it
    let ax: number, ay: number, sx: number, sy: number, mode: 'xy' | 'x' | 'y';
    if (g.type === 'new') {
      ax = o.x; ay = o.y; sx = p.x < ax ? -1 : 1; sy = p.y < ay ? -1 : 1; mode = 'xy';
      if (center) { sx = sy = 0; }
    } else {
      const h = g.h!;
      sx = h.includes('w') ? -1 : h.includes('e') ? 1 : 0; sy = h.includes('n') ? -1 : h.includes('s') ? 1 : 0;
      mode = sx && sy ? 'xy' : sx ? 'x' : 'y';
      ax = sx < 0 ? o.x + o.w : sx > 0 ? o.x : o.x + o.w / 2; ay = sy < 0 ? o.y + o.h : sy > 0 ? o.y : o.y + o.h / 2;
      if (center) { ax = o.x + o.w / 2; ay = o.y + o.h / 2; sx = sy = 0; }
    }
    // wanted size from the pointer, aspect locked
    const fx = sx ? Math.abs(p.x - ax) : 2 * Math.abs(p.x - ax), fy = sy ? Math.abs(p.y - ay) : 2 * Math.abs(p.y - ay);
    let w = mode === 'x' ? fx : mode === 'y' ? fy * r : Math.max(fx, fy * r);
    // largest size that stays inside the video from this anchor
    const lx = sx < 0 ? ax : sx > 0 ? SW - ax : 2 * Math.min(ax, SW - ax), ly = sy < 0 ? ay : sy > 0 ? SH - ay : 2 * Math.min(ay, SH - ay);
    w = Math.max(Math.min(w, lx, ly * r), 1); const h = w / r;
    if (g.type === 'new' && w < 2 && !s.crop) return;
    setCrop({ x: sx < 0 ? ax - w : sx > 0 ? ax : ax - w / 2, y: sy < 0 ? ay - h : sy > 0 ? ay : ay - h / 2, w, h });
  }
  function cUp(e: RPointerEvent<HTMLDivElement>) {
    if (touches.delete(e.pointerId)) {
      if (e.type === 'pointercancel') gest.current.cancel = true;
      if (pend.current?.id === e.pointerId) pend.current = null;
      const gs = gest.current;
      if (!touches.size && gs.max >= 2 && !gs.moved && !gs.cancel && performance.now() - gs.t0 < 500) cropUndo(gs.max !== 2);
    }
    const g = cdrag.current; if (!g || g.id !== e.pointerId) return;
    cdrag.current = null;
    if (s.crop && s.crop.w < 2) s.crop = g.before;
    pushHist(g.before); setCrop(s.crop);
  }

  // ---------- timeline
  const thumbTok = useRef(0);
  async function makeThumbs() {
    const tok = ++thumbTok.current, url = s.url;
    const c = thumbs.current!, tr = track.current!, dpr = devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(tr.clientWidth * dpr)); c.height = Math.max(1, Math.round(tr.clientHeight * dpr));
    const ctx = c.getContext('2d')!, th = c.height, tw = Math.max(1, Math.round(th * s.sw / s.sh)), n = Math.max(1, Math.ceil(c.width / tw));
    ctx.clearRect(0, 0, c.width, c.height);
    const tv = document.createElement('video'); tv.muted = true; tv.preload = 'auto'; tv.src = url;
    await new Promise(r => { tv.onloadeddata = r; tv.onerror = r; });
    for (let i = 0; i < n && tok === thumbTok.current; i++) {
      await new Promise<void>(r => { const to = setTimeout(r, 2000); tv.onseeked = () => { clearTimeout(to); r(); }; tv.currentTime = Math.min(s.dur - 0.01, (i + 0.5) * s.dur / n); });
      if (tok !== thumbTok.current) break;
      try { ctx.drawImage(tv, i * tw, 0, tw, th); } catch {}
    }
    tv.removeAttribute('src'); tv.load();
  }
  // Scrubbing: only one seek in flight; later pointer moves overwrite the target, UI updates once per frame.
  const sk = useRef({ want: null as number | null, seeking: false, uiRaf: 0, drag: null as null | 'start' | 'end' | 'head', rect: null as DOMRect | null });
  async function pumpSeek() {
    const q = sk.current; q.seeking = true;
    while (q.want !== null) { const t = q.want; q.want = null; await seek(t); }
    q.seeking = false;
  }
  function scrub(t: number) { scrubT.current = t; sk.current.want = t; if (!sk.current.seeking) pumpSeek(); }
  function scheduleUi() { const q = sk.current; if (!q.uiRaf) q.uiRaf = requestAnimationFrame(() => { q.uiRaf = 0; bump(); }); }
  const tAt = (e: { clientX: number }) => { const r = sk.current.rect!; return Math.max(0, Math.min(s.dur, (e.clientX - r.left) / r.width * s.dur)); };
  function trackDown(e: RPointerEvent<HTMLDivElement>) {
    if (!s.dur || s.busy) return;
    const q = sk.current; q.rect = e.currentTarget.getBoundingClientRect();
    const t = tAt(e), px = s.dur / q.rect.width * 12;
    q.drag = Math.abs(t - s.start) < px ? 'start' : Math.abs(t - s.end) < px ? 'end' : 'head';
    v.pause(); clearResult();
    e.currentTarget.setPointerCapture(e.pointerId); trackMove(e);
  }
  function trackMove(e: { clientX: number }) {
    const q = sk.current; if (!q.drag) return;
    const t = tAt(e), min = 1 / Math.max(effFps(), 1);
    if (q.drag === 'start') { s.start = Math.min(t, s.end - min); scrub(s.start); }
    else if (q.drag === 'end') { s.end = Math.max(t, s.start + min); scrub(s.end); }
    else scrub(t);
    scheduleUi();
  }
  async function trackUp() {
    const q = sk.current; if (!q.drag) return;
    const d = q.drag; q.drag = null;
    if (d !== 'head') persist();
    while (q.seeking) await new Promise(r => setTimeout(r, 16));
    scrubT.current = null; bump();
  }

  // ---------- inspector
  function lockFromW() { const r = ratio(); if (r) s.h = Math.max(1, Math.round(s.w / r)); }
  // a new ratio gets the largest centered frame; the output keeps the old px per source px (never above 1)
  function setRatio(id: Ratio) {
    const k = !s.v ? 0 : cropOn() ? outW() / getCrop().w : Math.max(s.w / s.sw, s.h / s.sh);
    const before = s.crop; s.ratio = id; s.crop = null; const r = ratio();
    if (r && s.v) {
      const cw = Math.min(s.sw, s.sh * r);
      s.w = Math.max(1, Math.round(cw * Math.min(1, k))); lockFromW();
    } else if (r) { const l = Math.max(s.w, s.h); if (r >= 1) s.w = l; else s.w = Math.max(1, Math.round(l * r)); lockFromW(); }
    pushHist(before); changed();
  }
  const use = (): Use => s.tpl === 'custom' ? 'custom' : s.tpl.startsWith('web') ? 'web' : s.tpl === 'wp' ? 'wp' : 'sns';
  function changed(custom = true) {
    if (custom && use() === 'web') s.tpl = 'custom';
    pal.current = null; clearResult(); persist();
    if (posterize() && !gifLibNow()) loadGif().then(() => { live.current.drawPreview(); });
    drawPreview(); bump();
  }
  // preset sets: GIF is X only, at GIF-sized dimensions; the preview shows the first checked size
  function presetSizes(): Preset[] {
    const u = use(); if (u !== 'sns' && u !== 'wp') return [];
    const ps = picked(VIDEO_PRESETS, u, s.picks);
    return s.fmt === 'gif' ? ps.filter(p => X_GIF[p.id]).map(p => ({ ...p, w: X_GIF[p.id][0], h: X_GIF[p.id][1] })) : ps;
  }
  function presetPreview() { const f = presetSizes()[0]; if (f) { s.w = f.w; s.h = f.h; } }
  function applyTemplate(id: string) {
    const t = TEMPLATES.find(x => x.id === id)!; s.tpl = id;
    if (id !== 'custom') {
      for (const k of ['fmt', 'w', 'h', 'ratio', 'fit', 'target', 'fps'] as const) if (t[k] !== undefined) (s as any)[k] = t[k];
      if (id.startsWith('web')) lockFromW(); else presetPreview();
      if (s.fmt === 'mp4' && s.bg === 'transparent') s.bg = '#000000';
    }
    changed(false);
  }
  function setUse(u: Use) { applyTemplate(u === 'web' ? 'web-gif' : u); }
  function setFmt(f: Fmt) {
    const u = use();
    if (u === 'web') return applyTemplate('web-' + f);
    if (u === 'sns') return applyTemplate(f === 'gif' ? 'sns-gif' : 'sns');
    s.fmt = f; if (f === 'mp4' && s.bg === 'transparent') s.bg = '#000000'; changed();
  }
  const num = (k: 'w' | 'h' | 'fps' | 'target' | 'q' | 'start' | 'end' | 'reps', f: (v: number) => number) => (text: string) => {
    const val = +text; if (text === '' && k !== 'target' && k !== 'reps') return; if (!isFinite(val)) return; s[k] = f(val); changed();
  };

  // ---------- result / compare
  function clearResult() {
    if (s.resUrl) URL.revokeObjectURL(s.resUrl);
    s.result = null; s.resUrl = ''; setKeep(false);
    if (s.view === 'res') setView('src');
  }
  const [keep, setKeep] = useState(false);
  function setView(view: 'src' | 'res') { s.view = view; if (view === 'res') v.pause(); bump(); }
  function showResult(blob: Blob) {
    if (s.resUrl) URL.revokeObjectURL(s.resUrl);
    s.result = blob; s.resUrl = URL.createObjectURL(blob);
    setView('res');
  }
  const baseName = () => s.name.replace(/\.[^.]+$/, '');
  const outName = () => baseName() + '.' + s.fmt;
  async function saveResult() {
    if (!s.result) return;
    const r = await saveFiles([{ name: outName(), data: s.result }]);
    if (r === 'ok') status(tr('{s} を書き出し', { s: fmtMB(s.result.size) }), 'ok'); else status(saveFailText(r));
  }
  const showRes = s.view === 'res' && !!s.result;
  useEffect(() => { const rv = resV.current!; if (showRes && s.fmt === 'mp4') rv.play().catch(() => {}); else rv.pause(); });

  // ---------- frame capture
  async function captureFrames(W: number, H: number, onFrame: (i: number, n: number, c: OffscreenCanvas, ctx: OffscreenCanvasRenderingContext2D) => void | Promise<void>) {
    const n = frameCount(), fps = effFps(), c = new OffscreenCanvas(W, H), ctx = c.getContext('2d', { willReadFrequently: true })!;
    for (let i = 0; i < n; i++) {
      job.current?.ac.signal.throwIfAborted();
      await seek(s.start + (i + 0.5) * s.speed / fps);
      drawFrame(ctx, W, H);
      await onFrame(i, n, c, ctx);
    }
  }
  // GIF / WebP frames. With a target size every frame is kept for the retries (n × W × H × 4 bytes);
  // otherwise each frame is read when the encoder needs it, so only one frame is in memory at a time.
  const heldBytes = (W: number, H: number) => frameCount() * W * H * 4;
  function frameSource(W: number, H: number, say: (t: string) => void): Frames {
    const fps = effFps(), c = new OffscreenCanvas(W, H), ctx = c.getContext('2d', { willReadFrequently: true })!;
    return {
      n: frameCount(),
      async get(i) {
        job.current?.ac.signal.throwIfAborted();
        await seek(s.start + (i + 0.5) * s.speed / fps);
        drawFrame(ctx, W, H); say(tr('フレーム取得 {i}/{n}', { i: i + 1, n: frameCount() }));
        return ctx.getImageData(0, 0, W, H).data;
      },
    };
  }
  async function grabRGBA(W: number, H: number) {
    const frames: Uint8ClampedArray[] = [];
    await captureFrames(W, H, (i, n, _c, ctx) => { status(tr('フレーム取得 {i}/{n}', { i: i + 1, n })); frames.push(ctx.getImageData(0, 0, W, H).data); });
    return frames;
  }

  // 'auto' signature color for a whole export: judged from 5 frames across the range so it doesn't flicker
  async function lockSignColor(W: number, H: number) {
    const sg = signNow(); if (!signActive(sg) || sg.color !== 'auto') return undefined;
    const c = new OffscreenCanvas(W, H), ctx = c.getContext('2d', { willReadFrequently: true })!, parts: Uint8ClampedArray[] = [];
    for (let i = 0; i < 5; i++) { job.current?.ac.signal.throwIfAborted(); await seek(s.start + (s.end - s.start) * i / 4); drawFit(ctx, W, H, false); parts.push(sampleUnder(ctx, 0, 0, W, H, sg)); }
    const all = new Uint8ClampedArray(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
    return contrastColor(all);
  }

  // ---------- export with target size search
  // One file at W×H in the current format; `best` is the smallest try when the target size can't be reached.
  async function encodeAt(W: number, H: number, say: (t: string) => void) {
    const signal = job.current!.ac.signal;
    s.signLock = await lockSignColor(W, H);
    const target = s.target ? s.target * 1048576 : 0;
    if (s.fmt === 'mp4') { const b = await encodeMp4(W, H, effFps(), frameCount(), s.target, cb => captureFrames(W, H, (i, n, c) => cb(i, n, c)), say, reps(), signal); return { best: b, ok: !target || b.size <= target }; }
    if (s.fmt === 'webp' && !webpOK) throw new Error(tr('このブラウザはWebP書き出しに対応していません'));
    const eo: EncodeOpts = { fps: effFps(), loop: s.loop, useAlpha: alpha(), signal };
    if (!target) {
      const src = frameSource(W, H, say), b = s.fmt === 'gif' ? await encodeGif(src, W, H, s.colors, 1, eo) : await encodeWebp(src, W, H, s.q / 100, 1, eo, () => {});
      return { best: b, ok: true };
    }
    const frames = await grabRGBA(W, H);
    // per spec: keep px, lower colors / quality first, then drop frames
    const levels = s.fmt === 'gif'
      ? [256, 128, 64, 32, 16, 8, 4].filter(c => c <= s.colors)
      : [s.q, 70, 55, 40, 25, 10].filter((q, i) => i === 0 || q < s.q);
    let best: Blob | null = null, tries = 0;
    for (const step of [1, 2, 3]) for (const lv of levels) {
      if (frames.length / step < 2 && step > 1) return { best: best!, ok: false };
      tries++; say(tr('{f}作成 {n}回目', { f: s.fmt === 'gif' ? 'GIF' : 'WebP', n: tries }));
      const b = s.fmt === 'gif' ? await encodeGif(frames, W, H, lv, step, eo) : await encodeWebp(frames, W, H, lv / 100, step, eo, say);
      if (!best || b.size < best.size) best = b;
      if (b.size <= target) return { best: b, ok: true };
    }
    return { best: best!, ok: false };
  }
  // The current video with the current settings: one file, or one per checked size for SNS / 壁紙.
  async function encodeCurrent(say: (t: string) => void) {
    const u = use(), sets = u === 'sns' || u === 'wp', sizes = sets ? presetSizes() : [{ id: '', w: outW(), h: outH() }];
    if (!sizes.length) throw new Error(tr('サイズを選んでください'));
    // GIF / WebP with a target size keep every frame in memory: check that before starting
    if (s.fmt !== 'mp4' && s.target) {
      const need = Math.max(...sizes.map(z => heldBytes(z.w, z.h)));
      if (need > memBudget()) throw new Error(tr('メモリが足りません（目安 {m}）。範囲・サイズ・FPSを下げるか、目標サイズを外してください', { m: fmtMem(need) }));
    }
    const out: { name: string; data: Blob; ok: boolean }[] = [];
    for (let j = 0; j < sizes.length; j++) {
      const z = sizes[j], { best, ok } = await encodeAt(z.w, z.h, t => say(sets ? `${j + 1}/${sizes.length} ${t}` : t));
      out.push({ name: sets ? `${baseName()}_${z.id}.${s.fmt}` : outName(), data: best, ok });
    }
    return out;
  }
  const overText = (over: number) => tr('{n} 件は目標 {t} MB を超えています', { n: over, t: s.target });
  // With `pv` the files go to the preview window instead of being saved.
  async function doExport(pv?: Preview) {
    if (!s.v || s.busy || loading.current) return;
    // the settings, videos and signature are fixed for this export: the inspector, timeline, crop frame and
    // opening another video are locked until it ends (finally below), and the signature is copied here
    const j = job.current = { ac: new AbortController(), sign: getSign() };
    pv?.signal.addEventListener('abort', () => j.ac.abort(), { once: true });
    const say = (t: string) => { status(t); pv?.progress(t); };
    s.busy = true; v.pause(); if (!pv) clearResult(); bump();
    const all = items.current.length > 1, back = cur.current;
    try {
      if (posterize()) await loadGif();
      await signReady(job.current.sign);
      const u = use(), sets = u === 'sns' || u === 'wp';
      if (!all && !sets) {
        const [{ data, ok }] = await encodeCurrent(say);
        if (pv) { pv.add(outName(), data); status(''); pv.done(ok ? [] : [{ t: overText(1), c: 'warn' }]); return; }
        showResult(data);
        if (!ok) { status(tr('目標 {t} MB に届きません（最小 {s}）', { t: s.target, s: fmtMB(data.size) }), 'warn'); setKeep(true); }
        else await saveResult();
        return;
      }
      // every opened video, each with its own range and crop frame
      stash();
      const files: { name: string; data: Blob }[] = [], used = new Set<string>(); let over = 0;
      const list = all ? items.current.map((_, i) => i) : [back];
      for (const i of list) {
        if (i !== cur.current) await load(i, false);
        for (const f of await encodeCurrent(t => say(all ? `${i + 1}/${list.length} ${t}` : t))) {
          // the same file name from different folders gets _2, _3 …
          let name = f.name; for (let k = 2; used.has(name); k++) name = f.name.replace(/(\.[^.]+)$/, `_${k}$1`);
          used.add(name); files.push({ name, data: f.data }); if (!f.ok) over++;
        }
      }
      if (pv) { for (const f of files) pv.add(f.name, f.data); status(''); pv.done(over ? [{ t: overText(over), c: 'warn' }] : []); return; }
      // SNS / 壁紙 sets: one zip, except on phones (share sheet / gallery). Single files are saved one by one.
      const r = sets && !shareMode() ? await saveBlob(`${all ? 'butcher' : baseName()}_${u}.zip`, await zipOf(files)) : await saveFiles(files);
      if (r !== 'ok') status(saveFailText(r));
      else if (over) setStatusState([{ t: tr('{n} ファイルを書き出し', { n: files.length }), c: 'ok' }, { t: ' · ' }, { t: overText(over), c: 'warn' }]);
      else status(tr('{n} ファイルを書き出し', { n: files.length }), 'ok');
    } catch (e: any) {
      if (j.ac.signal.aborted) { status(tr('中止しました')); pv?.done([{ t: tr('中止しました') }]); }
      else { status(tr(String(e.message || e)), 'err'); pv?.done([{ t: tr(String(e.message || e)), c: 'err' }]); }
    }
    finally {
      s.busy = false; s.signLock = undefined; job.current = null;
      if (cur.current !== back && items.current[back]) { await load(back).catch(() => {}); }
      drawPreview(); bump();
    }
  }
  async function zipOf(files: { name: string; data: Blob }[]) {
    const zip = new (await loadZip())(); for (const f of files) zip.file(f.name, f.data);
    return zip.generateAsync({ type: 'blob' });
  }
  const cancel = () => job.current?.ac.abort();

  // ---------- open
  // The video's frame rate isn't exposed, so play a moment and read the gap between presented frames.
  async function measureFps() {
    if (!('requestVideoFrameCallback' in v)) return 0;
    const times: number[] = [];
    await new Promise<void>(res => {
      const to = setTimeout(res, 3000);
      const cb = (_: number, m: VideoFrameCallbackMetadata) => { times.push(m.mediaTime); if (times.length >= 31) { clearTimeout(to); res(); } else v.requestVideoFrameCallback(cb); };
      v.requestVideoFrameCallback(cb);
      v.play().catch(() => { clearTimeout(to); res(); });
    });
    v.pause();
    const d = times.slice(1).map((t, i) => t - times[i]).filter(x => x > 0.001);
    if (d.length < 3) return 0;
    // average over the run when no frame was skipped, otherwise the median gap
    const med = [...d].sort((a, b) => a - b)[d.length >> 1];
    const gap = d.every(x => x < med * 1.5) ? d.reduce((a, x) => a + x, 0) / d.length : med;
    // whole rates win unless the timing clearly points at an NTSC rate (23.976 / 29.97 / 59.94)
    const f = 1 / gap, near = COMMON_FPS.reduce((a, c) => Math.abs(c - f) * (Number.isInteger(c) ? 1 : 3) < Math.abs(a - f) * (Number.isInteger(a) ? 1 : 3) ? c : a);
    return Math.abs(near - f) / near < 0.015 ? near : Math.round(f * 100) / 100;
  }
  // keep the current video's own range, crop frame and its undo history
  function stash() {
    const it = items.current[cur.current]; if (!s.v || !it) return;
    it.start = s.start; it.end = s.end; it.crop = s.crop; it.hist = hist.current;
  }
  // Show video i. The first time it is read: duration, size, frame rate, default range.
  async function load(i: number, thumbsToo = true) {
    const it = items.current[i], tok = ++loading.current; bump();
    v.pause(); clearResult(); pal.current = null;
    try {
      v.src = it.url;
      await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error(tr('この動画は読み込めません'))); });
      if (!it.dur) {
        if (!isFinite(v.duration)) { v.currentTime = 1e9; await new Promise(r => v.addEventListener('seeked', r, { once: true })); }
        it.srcFps = await measureFps(); it.dur = v.duration; it.sw = v.videoWidth; it.sh = v.videoHeight; it.start = 0; it.end = Math.min(it.dur, 6);
      }
      if (tok !== loading.current) return; // another video was chosen meanwhile
      cur.current = i;
      Object.assign(s, { v: true, url: it.url, name: it.name, dur: it.dur, sw: it.sw, sh: it.sh, srcFps: it.srcFps, start: it.start, end: it.end, crop: it.crop });
      hist.current = it.hist;
      if (s.ratio === 'src') lockFromW(); // 元: each video keeps its own aspect
      bump();
      await seek(s.start); drawPreview(); bump();
      if (thumbsToo) makeThumbs();
    } finally { if (tok === loading.current) { loading.current = 0; bump(); } }
  }
  // Show video i; one that can't be read is closed and the one shown before (back) comes back.
  async function showItem(i: number, back: number | null) {
    try { await load(i); status(''); return true; }
    catch (e: any) {
      const name = items.current[i]?.name; drop(i);
      if (back !== null && items.current.length) { if (back > i) back--; await load(Math.min(back, items.current.length - 1)).catch(() => {}); }
      status(`${name}: ${String(e.message || e)}`, 'err'); return false;
    }
  }
  async function open(fs: File[]) {
    if (s.busy || !fs.length) return;
    const first = !items.current.length, back = s.v ? cur.current : null;
    stash();
    const at = items.current.length;
    for (const f of fs) items.current.push({ url: URL.createObjectURL(f), name: f.name, dur: 0, sw: 0, sh: 0, srcFps: 0, start: 0, end: 0, crop: null, hist: { u: [], r: [] } });
    // the first new video that opens is shown
    while (items.current.length > at && !await showItem(at, back !== null && items.current.length > at + 1 ? null : back));
    if (first && s.v && s.tpl === 'custom' && locked()) { const r = ratio(); s.w = Math.min(s.w, Math.round(Math.min(s.sw, s.sh * r))); lockFromW(); drawPreview(); bump(); }
  }
  async function select(i: number) {
    if (s.busy || loading.current || i === cur.current && s.v) return;
    stash(); await showItem(i, cur.current);
  }
  // remove item i without showing another one
  function drop(i: number) {
    const [it] = items.current.splice(i, 1); if (it) URL.revokeObjectURL(it.url);
    if (i < cur.current) cur.current--;
    if (!items.current.length) {
      cur.current = 0; loading.current = 0; ++thumbTok.current; // a load still running sees a newer token and stops
      v.pause(); v.removeAttribute('src'); v.load(); clearResult();
      Object.assign(s, { v: false, url: '', name: '', dur: 0, sw: 0, sh: 0, crop: null });
      const c = thumbs.current; if (c) c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
      bump();
    }
  }
  function close(i: number) {
    if (s.busy || !items.current[i]) return;
    const was = i === cur.current;
    if (!was) stash();
    drop(i);
    if (was && items.current.length) showItem(Math.min(i, items.current.length - 1), null);
    else bump();
  }
  useImperativeHandle(ref, () => ({ open, select, close, export: () => doExport(), cancel, preview: () => { if (s.v && !s.busy && !loading.current) doExport(openPreview()); } }));
  const ready = s.v && !s.busy && !loading.current, stSeen = useRef('');
  useEffect(() => {
    const names = items.current.map(x => x.name), k = JSON.stringify([s.v, ready, s.busy, names, cur.current]);
    if (k !== stSeen.current) { stSeen.current = k; onState({ open: s.v, ready, busy: s.busy, names, cur: cur.current }); }
  });

  // ---------- render
  const W = outW(), H = outH(), k = Math.min(avail.w / W, avail.h / H, 4);
  const box: CSSProperties | undefined = k > 0 ? { width: Math.floor(W * k) + 'px', height: Math.floor(H * k) + 'px' } : undefined;
  const crop = cropOn(), ck = crop ? Math.min(avail.w / s.sw, avail.h / s.sh, 4) : 0;
  const cbox: CSSProperties | undefined = ck > 0 ? { width: Math.floor(s.sw * ck) + 'px', height: Math.floor(s.sh * ck) + 'px' } : undefined;
  const cr = crop ? getCrop() : null, cq = ck > 0 ? Math.floor(s.sw * ck) / s.sw : 0;
  const show = showRes ? (s.fmt === 'mp4' ? 'v' : 'i') : 'pv';
  const p = (t: number) => (t / s.dur * 100) + '%';
  const n = frameCount(), u = use(), sets = u === 'sns' || u === 'wp', maxFrames = u === 'sns' && s.fmt === 'gif' ? X_GIF_FRAMES : 0;
  const fitHidden = locked(), bgHidden = s.fit !== 'contain' || locked();
  const sum = s.v ? <>
    {`${sets ? tr('{n} ファイル', { n: presetSizes().length }) : `${outW()}×${outH()}`} · ${tr('{n} フレーム', { n })} · ${tr('{s}秒', { s: (clipSecs() * reps()).toFixed(2) })}${reps() > 1 ? ` · ×${reps()}` : ''}`}
    {maxFrames && n > maxFrames ? <> · <span className="warn">{tr('{n} フレームを超えています', { n: maxFrames })}</span></> : null}
    {s.fmt === 'gif' && baseFps() > 50 ? <> · <span className="warn">{tr('GIFは50fpsまで')}</span></> : null}
    {s.fmt === 'mp4' ? ` · ${tr('音声なしで出力')}` : null}
  </> : null;
  const playIcon = v.paused
    ? <svg width="16" height="18" viewBox="0 0 16 18"><path d="M3 1v16l13-8z" fill="currentColor" /></svg>
    : <svg width="16" height="18" viewBox="0 0 16 18"><path d="M2 1h4.5v16H2zM9.5 1H14v16H9.5z" fill="currentColor" /></svg>;
  const fieldBlur = () => bump();

  return (
    <section className={'gif' + (s.v ? ' on' : '')} id="gif">
      <main className="center" style={{ display: 'flex' }}>
        <div className={'stage' + (s.v ? cr && show === 'pv' ? ' crop' : '' : ' pick')} id="gStage" ref={stageRef} onClick={s.v ? undefined : onPick} style={s.v ? { '--sw': s.sw, '--sh': s.sh } as CSSProperties : undefined}
          role={s.v ? undefined : 'button'} tabIndex={s.v ? undefined : 0} aria-label={s.v ? undefined : tr('開く')} onKeyDown={s.v ? undefined : e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(); } }} onPointerDown={cDown} onPointerMove={cMove} onPointerUp={cUp} onPointerCancel={cUp}>
          <div className="cv" hidden={show !== 'pv' || !s.v}>
            <canvas id="gPv" ref={pv} width="1" height="1" style={crop ? cbox : box} />
            {cr && <div className="sl on" id="gCrop">
              <div className="sr sel" style={{ left: cr.x * cq + 'px', top: cr.y * cq + 'px', width: cr.w * cq + 'px', height: cr.h * cq + 'px' }}>
                {HANDLES.map(h => <i key={h} className="hd" data-h={h} style={{ left: (h.includes('w') ? 0 : h.includes('e') ? 100 : 50) + '%', top: (h.includes('n') ? 0 : h.includes('s') ? 100 : 50) + '%', cursor: h + '-resize' }} />)}
              </div>
            </div>}
          </div>
          <img id="gResI" alt="" hidden={show !== 'i' || !s.v} style={box} src={show === 'i' ? s.resUrl : undefined} />
          <video id="gResV" ref={resV} muted loop playsInline hidden={show !== 'v' || !s.v} style={box} src={s.fmt === 'mp4' && s.resUrl ? s.resUrl : undefined} />
          <AddHint id="gEmpty" hidden={s.v} formats="MP4 · WebM · MOV" />
        </div>
        <div className="tl">
          <button className="play" id="gPlay" disabled={!s.v || s.busy} aria-label={tr(v.paused ? '再生' : '停止')} onClick={() => setPlaying(v.paused)}>{playIcon}</button>
          <div className="track" id="gTrack" ref={track} onPointerDown={trackDown} onPointerMove={trackMove} onPointerUp={trackUp} onPointerCancel={trackUp}>
            <canvas id="gThumbs" ref={thumbs} />
            <div className="dim" id="gDimL" style={s.dur ? { left: '0', width: p(s.start) } : undefined} />
            <div className="dim" id="gDimR" style={s.dur ? { left: p(s.end), right: '0' } : undefined} />
            <div className="rng" id="gRng" hidden={!s.dur} style={s.dur ? { left: p(s.start), width: p(s.end - s.start) } : undefined} />
            <div className="ph2" id="gHead" hidden={!s.dur} style={s.dur ? { left: p(scrubT.current ?? v.currentTime) } : undefined} />
          </div>
          <span className="num" id="gTime">{s.dur ? `${s.dur.toFixed(2)}s` : ''}</span>
        </div>
        <div className="status" hidden={!s.v}>
          <span id="gName">{s.v ? `${s.name}  ${s.sw}×${s.sh}` : ''}</span>
          {cr && !showRes && <span id="gCropInfo" className="num">{`${Math.round(cr.w)}×${Math.round(cr.h)}  x${Math.round(cr.x)} y${Math.round(cr.y)}`}</span>}
          <span id="gOut" className="num" style={{ marginLeft: 'auto' }}>{s.result ? fmtMB(s.result.size) : ''}</span>
          <Seg id="gView" hidden={!s.result} value={s.view} options={[['src', tr('元')], ['res', tr('結果')]]} onChange={setView} />
          <button className="link" id="gSave" hidden={!s.result} disabled={s.busy} onClick={saveResult}><Lbl>{tr('保存')}</Lbl></button>
        </div>
      </main>
      <aside className="panel inspector" aria-label={tr('GIF書き出し設定')}>
        <div className="insp">
          <fieldset className="lock" disabled={s.busy}>
          <div className="sec" id="gHeadSec">
            <div className="prop" id="gUseRow"><span><Lbl>{tr('用途')}</Lbl></span><Seg id="gUse" value={u} options={[['custom', tr('カスタム')], ['web', 'Web'], ['sns', tr('SNS')], ['wp', tr('壁紙')]]} onChange={setUse} /></div>
            <div className="prop" id="gFmtRow" hidden={u === 'wp'}><span><Lbl>{tr('形式')}</Lbl></span><Seg id="gFmt" value={s.fmt} options={[['gif', 'GIF'], ['webp', 'WebP'], ['mp4', 'MP4']]}
              hiddenValues={u === 'web' ? ['mp4'] : u === 'sns' ? ['webp'] : u === 'wp' ? ['gif', 'webp'] : []} onChange={setFmt} /></div>
            <div className="prop" id="gRatioRow" hidden={sets}><span><Lbl>{tr('比率')}</Lbl></span><Seg id="gRatio" value={s.ratio} options={RATIOS.map(([r, l]) => [r, tr(l)])} onChange={setRatio} /></div>
          </div>
          <div className="sec wh">
            {sets && SERVICES[u].filter(([svc]) => !(s.fmt === 'gif' && svc === 'ig')).map(([svc, label]) => (
              <div key={svc} className="prop ps"><span>{label}</span>
                <Toggles id={'gPs-' + svc} values={s.picks} options={VIDEO_PRESETS.filter(x => x.svc === svc && (s.fmt !== 'gif' || X_GIF[x.id])).map(x => [x.id, tr(x.label)])} onToggle={id => { s.picks = toggleId(s.picks, id); presetPreview(); changed(); }} /></div>
            ))}
            <div className="prop pair top" hidden={sets}><span><Lbl>{tr('幅')}</Lbl></span><span className="unit"><DraftInput id="gW" className="n" type="number" min="16" max="4096" value={s.w} onBlur={fieldBlur}
              onDraft={num('w', val => { const w = Math.max(1, Math.min(4096, Math.round(val))); s.w = w; lockFromW(); return w; })} />px</span></div>
            <div className="prop pair top" hidden={sets}><span><Lbl>{tr('高さ')}</Lbl></span><span className="unit"><DraftInput id="gH" className="n" type="number" min="16" max="4096" value={s.h} onBlur={fieldBlur}
              onDraft={num('h', val => { const h = Math.max(1, Math.min(4096, Math.round(val))); const r = ratio(); if (r) s.w = Math.max(1, Math.round(h * r)); return h; })} />px</span></div>
            <div className="prop pair" id="gFitRow" hidden={fitHidden}><span><Lbl>{tr('合わせ方')}</Lbl></span><Seg id="gFit" value={s.fit} options={[['cover', tr('切り抜き')], ['contain', tr('余白')]]} onChange={f => { s.fit = f; changed(); }} /></div>
            <div className="prop pair" id="gBgRow" hidden={bgHidden}><span><Lbl>{tr('背景')}</Lbl></span><Seg id="gBg" value={s.bg} options={[['transparent', tr('透明')], ['#000000', tr('黒')], ['#ffffff', tr('白')]]} hiddenValues={s.fmt === 'mp4' ? ['transparent'] : []} onChange={b => { s.bg = b; changed(); }} /></div>
          </div>
          <div className="sec">
            <div className="prop top"><span><Lbl>{tr('範囲')}</Lbl></span><span className="unit">
              <DraftInput id="gStart" className="n" type="number" min="0" step="0.01" aria-label={tr('開始')} value={s.start.toFixed(2)} onBlur={() => { fieldBlur(); seek(s.start); }}
                onDraft={num('start', val => Math.max(0, Math.min(val, s.end - 0.01)))} />–<DraftInput id="gEnd" className="n" type="number" min="0" step="0.01" aria-label={tr('終了')} value={s.end.toFixed(2)} onBlur={() => { fieldBlur(); seek(s.end); }}
                onDraft={num('end', val => Math.min(s.dur, Math.max(val, s.start + 0.01)))} />{tr('秒')}</span></div>
            <label className="prop pair" htmlFor="gFps"><span>FPS</span><select id="gFps" value={String(s.fps)} onChange={e => { s.fps = +e.target.value; changed(); }}>{fpsChoices(s.fps).map(f => <option key={f} value={f}>{f ? f : s.srcFps ? tr('元（{f}）', { f: +s.srcFps.toFixed(2) }) : tr('元')}</option>)}</select></label>
            <label className="prop pair" htmlFor="gSpeed"><span><Lbl>{tr('速度')}</Lbl></span><select id="gSpeed" value={String(s.speed)} onChange={e => { s.speed = +e.target.value; v.playbackRate = s.speed; changed(); }}>{SPEEDS.map(x => <option key={x}>{x}</option>)}</select></label>
            <div className="prop pair" id="gRepRow" hidden={s.fmt !== 'mp4'}><span><Lbl>{tr('ループ')}</Lbl></span><span className="unit"><DraftInput id="gRep" className="n" type="number" min="1" max="999" step="1" value={reps()} onBlur={fieldBlur} onDraft={num('reps', val => Math.max(1, Math.min(999, Math.round(val) || 1)))} />{tr('回')}</span></div>
            <label className="prop pair" htmlFor="gLoop" id="gLoopRow" hidden={s.fmt === 'mp4'}><span><Lbl>{tr('ループ')}</Lbl></span><select id="gLoop" value={String(s.loop)} onChange={e => { s.loop = +e.target.value; changed(); }}><option value="0">{tr('無限')}</option><option value="1">{tr('1回')}</option><option value="2">{tr('2回')}</option><option value="3">{tr('3回')}</option>{altOptions([['無限'], ['1回'], ['2回'], ['3回']])}</select></label>
          </div>
          <div className="sec">
            <SignRows />
          </div>
          <div className="sec">
            <div className="prop pair top"><span><Lbl>{tr('目標サイズ')}</Lbl></span><span className="unit"><DraftInput id="gTarget" className="n" type="number" min="0" step="0.1" placeholder={tr('なし')} value={s.target || ''} onBlur={fieldBlur} onDraft={num('target', val => Math.max(0, val))} />MB</span></div>
            <div className="prop pair" id="gDotRow"><span><Lbl>{tr('ドット')}</Lbl></span><span className="unit"><Pick id="gDot" label={tr('ドットの大きさ')} value={dotOn() ? s.dot : 0} options={dotSizes(s.dot).map(d => [d, d ? d + 'px' : tr('なし'), d || tr('なし')])} onChange={d => { s.dot = d; changed(); }} />
              <select id="gColors" aria-label={tr('色数')} value={String(s.colors)} hidden={s.fmt !== 'gif' && !dotOn()} onChange={e => { s.colors = +e.target.value; changed(); }}>{['256', '128', '64', '32', '16', '8', '4'].map(x => <option key={x} value={x}>{tr('{n}色', { n: x })}</option>)}{altOptions([['{n}色', { n: 256 }]])}</select></span></div>
            <label className="prop pair" htmlFor="gQ" id="gQRow" hidden={s.fmt !== 'webp'}><span><Lbl>{tr('画質')}</Lbl></span><span className="unit"><DraftInput id="gQ" className="n" type="number" min="1" max="100" value={s.q} onBlur={fieldBlur} onDraft={num('q', val => Math.max(1, Math.min(100, Math.round(val))))} /></span></label>
          </div>
          </fieldset>
          <div className="sec">
            <ThemeRow />
          </div>
        </div>
        <div className="foot">
          <div className="sumrow"><span id="gSum" className="num">{sum}</span><span id="gStatus" className="muted" role="status" aria-live="polite"><StatusText s={statusLine} /></span></div>
          <div className="act" hidden={!keep}><button className="link" id="gKeep" onClick={() => { setKeep(false); saveResult(); }}><Lbl>{tr('このまま保存')}</Lbl></button></div>
        </div>
      </aside>
    </section>
  );
}
