// Image export: encode composites (trim / slice crop / resize) and write them to a ZIP, single files or a folder.
import { canvasBlob } from '../webp';
import type { Preview } from '../preview';
import * as PsdCore from '../../core/psdcore';
import { saveBlob, saveFailText, saveFiles, shareMode } from '../save';
import { tr } from '../i18n';
import { type Sign, drawSign, getSign, signReady } from '../sign';
import { type Fit, type Group, type Preset, IMAGE_PRESETS, picked } from '../presets';
import { isolateDrawing } from './isolate';
import { loadZip } from '../lazy';
import { type NameRule, ruleName } from '../conv/convert';
import { type Doc, type Mode, type Node, type Slice, type Rendered, WARN_JA, dedupe, makeNamer, nameOf, renderNode, safe, stem, targetsOf } from './model';

export interface Settings extends NameRule {
  mode: Mode; fmt: 'png' | 'jpeg' | 'webp' | 'ico'; quality: string; size: 'orig' | 'w' | 'h' | Group; picks: string[]; fits: Record<Group, Fit>; px: string; basis: 'canvas' | 'image'; trim: boolean; slTrim: boolean; slIso: boolean;
  prefix: string; suffix: string; hidden: boolean; tree: boolean; slFill: boolean; allFiles: boolean; incWarn: boolean; out: 'zip' | 'each' | 'dir';
}
// Status line in the inspector footer: plain text or colored parts.
export type StatusPart = { t: string; c?: 'ok' | 'warn' | 'err' };
export type Status = StatusPart[];

function toCanvas(rgba: Uint8ClampedArray, W: number, H: number) { const c = document.createElement('canvas'); c.width = W; c.height = H; c.getContext('2d')!.putImageData(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, W, H), 0, 0); return c; }
export { toCanvas };

// Cut a canvas-space rect (outside the canvas = transparent). With fill, pixels that aren't fully opaque are
// filled with the most common color along the edge of the transparent area (the background color).
function cropPixels(rgba: Uint8ClampedArray, W: number, H: number, r: Slice, fill: boolean) {
  const out = new Uint8ClampedArray(r.w * r.h * 4), src = new Uint32Array(rgba.buffer, rgba.byteOffset, W * H), dst = new Uint32Array(out.buffer);
  for (let j = 0; j < r.h; j++) {
    const sy = r.y + j; if (sy < 0 || sy >= H) continue;
    for (let i = 0; i < r.w; i++) { const sx = r.x + i; if (sx >= 0 && sx < W) dst[j * r.w + i] = src[sy * W + sx]; }
  }
  if (fill) fillTransparent(out, r.w, r.h);
  return out;
}
// The slice rect shrunk to its non-transparent pixels (canvas coordinates), or null when the slice is empty.
export function trimSlice(rgba: Uint8ClampedArray, W: number, H: number, r: Slice): Slice | null {
  const b = PsdCore.alphaBounds(cropPixels(rgba, W, H, r, false), r.w, r.h);
  return b && { ...r, x: r.x + b.x, y: r.y + b.y, w: b.w, h: b.h };
}
// A slice's pixels as exported (neighbor removal, trim, fill) and its final rect in canvas coordinates.
export function renderSlice(o: Pick<Settings, 'slTrim' | 'slFill' | 'slIso'>, rgba: Uint8ClampedArray, W: number, H: number, r: Slice): { px: Uint8ClampedArray; r: Slice } | null {
  if (!o.slIso) {
    if (o.slTrim) { const t = trimSlice(rgba, W, H, r); if (!t) return null; r = t; }
    return { px: cropPixels(rgba, W, H, r, o.slFill), r };
  }
  const iso = isolateDrawing(cropPixels(rgba, W, H, r, false), r.w, r.h);
  let px = iso.px;
  if (o.slTrim) {
    const b = iso.clear ? PsdCore.alphaBounds(px, r.w, r.h) : iso.ink; if (!b) return null;
    const out = new Uint8ClampedArray(b.w * b.h * 4);
    for (let j = 0; j < b.h; j++) out.set(px.subarray(((b.y + j) * r.w + b.x) * 4, ((b.y + j) * r.w + b.x + b.w) * 4), j * b.w * 4);
    px = out; r = { ...r, x: r.x + b.x, y: r.y + b.y, w: b.w, h: b.h };
  }
  if (o.slFill) fillTransparent(px, r.w, r.h);
  return { px, r };
}
function fillTransparent(px: Uint8ClampedArray, w: number, h: number) {
  const bins = new Map<number, number[]>(); let any = false;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4; if (px[p + 3] !== 255) { any = true; continue; }
    let edge = false;
    for (let dy = -1; dy <= 1 && !edge; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy; if (nx >= 0 && ny >= 0 && nx < w && ny < h && px[(ny * w + nx) * 4 + 3] < 255) { edge = true; break; }
    }
    if (!edge) continue;
    const k = (px[p] >> 4) << 8 | (px[p + 1] >> 4) << 4 | px[p + 2] >> 4, b = bins.get(k) || [0, 0, 0, 0];
    b[0] += px[p]; b[1] += px[p + 1]; b[2] += px[p + 2]; b[3]++; bins.set(k, b);
  }
  if (!any || !bins.size) return;
  let best: number[] | null = null; for (const b of bins.values()) if (!best || b[3] > best[3]) best = b;
  const c = [best![0] / best![3], best![1] / best![3], best![2] / best![3]];
  for (let p = 0; p < px.length; p += 4) {
    const a = px[p + 3]; if (a === 255) continue; const k = a / 255;
    px[p] = px[p] * k + c[0] * (1 - k); px[p + 1] = px[p + 1] * k + c[1] * (1 - k); px[p + 2] = px[p + 2] * k + c[2] * (1 - k); px[p + 3] = 255;
  }
}
// Encoded files for one image: `tail` follows the file stem (".png", or for Favicon ".ico" / "-180.png" ...).
type Encoded = { tail: string; blob: Blob }[];
const ICO_SIZES = [16, 32, 48], FAVICON_PNG = [180, 192, 512];

// Most common color along the border of a rect, or null when the border is mostly transparent.
function borderColor(c: HTMLCanvasElement, x: number, y: number, w: number, h: number) {
  const px = c.getContext('2d')!.getImageData(x, y, w, h).data, bins = new Map<number, number[]>(); let n = 0, op = 0;
  const add = (i: number, j: number) => {
    const p = (j * w + i) * 4; n++; if (px[p + 3] < 255) return; op++;
    const k = (px[p] >> 4) << 8 | (px[p + 1] >> 4) << 4 | px[p + 2] >> 4, b = bins.get(k) || [0, 0, 0, 0];
    b[0] += px[p]; b[1] += px[p + 1]; b[2] += px[p + 2]; b[3]++; bins.set(k, b);
  };
  for (let i = 0; i < w; i++) { add(i, 0); if (h > 1) add(i, h - 1); }
  for (let j = 1; j < h - 1; j++) { add(0, j); if (w > 1) add(w - 1, j); }
  if (op * 2 < n) return null;
  let best: number[] | null = null; for (const b of bins.values()) if (!best || b[3] > best[3]) best = b;
  return `rgb(${Math.round(best![0] / best![3])},${Math.round(best![1] / best![3])},${Math.round(best![2] / best![3])})`;
}
async function encode(o: Settings, rgba: Uint8ClampedArray, W: number, H: number, crop?: Slice | null, ps?: Preset | null, sign: Sign = getSign()): Promise<Encoded | null> {
  let c = toCanvas(rgba, W, H), x = 0, y = 0, w = W, h = H;
  if (crop) { const s = renderSlice(o, rgba, W, H, crop); if (!s) return null; c = toCanvas(s.px, s.r.w, s.r.h); w = s.r.w; h = s.r.h; }
  else if (o.trim) { const b = PsdCore.alphaBounds(rgba, W, H); if (!b) return null; ({ x, y, w, h } = b); }
  if (o.fmt === 'ico' && !ps) return favicon(c, x, y, w, h);
  const fmt = ps ? fmtOf(o, ps) : o.fmt, fit = ps && o.fits[ps.group];
  const out = document.createElement('canvas'), ctx = out.getContext('2d')!;
  let dx = 0, dy = 0, dw: number, dh: number;
  if (ps) {
    // cover crops the center; contain pads with the image's border color (transparent when the border is)
    out.width = ps.w; out.height = ps.h;
    const k = fit === 'cover' ? Math.max(ps.w / w, ps.h / h) : Math.min(ps.w / w, ps.h / h);
    dw = w * k; dh = h * k; dx = (ps.w - dw) / 2; dy = (ps.h - dh) / 2;
  } else {
    const px = Math.max(1, +o.px || 1);
    const s = o.size === 'orig' ? 1 : o.basis === 'canvas' ? px / (o.size === 'w' ? W : H) : px / (o.size === 'w' ? w : h);
    out.width = dw = Math.max(1, Math.round(w * s)); out.height = dh = Math.max(1, Math.round(h * s));
  }
  ctx.imageSmoothingQuality = 'high';
  const pad = fit === 'contain' ? borderColor(c, x, y, w, h) : null;
  if (fmt === 'jpeg' || pad) { ctx.fillStyle = pad || '#ffffff'; ctx.fillRect(0, 0, out.width, out.height); }
  ctx.drawImage(c, x, y, w, h, dx, dy, dw, dh);
  drawSign(ctx, 0, 0, out.width, out.height, sign);
  const q = Math.min(100, Math.max(1, +o.quality || 90)) / 100;
  const blob = await canvasBlob(out, 'image/' + fmt, q);
  // free the canvas memory now instead of at the next GC (matters on phones with large images)
  out.width = out.height = c.width = c.height = 0;
  return blob && [{ tail: tagOf(ps ?? null) + '.' + extOf(o, ps), blob }];
}
const pngBlob = (c: HTMLCanvasElement) => new Promise<Blob>((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('PNG')), 'image/png'));
// Favicon set: the region fitted (centered, transparent margin) into a square, as a 16/32/48 .ico and 180/192/512 PNGs.
async function favicon(c: HTMLCanvasElement, x: number, y: number, w: number, h: number): Promise<Encoded> {
  const side = Math.max(w, h), sq = document.createElement('canvas'); sq.width = sq.height = side;
  sq.getContext('2d')!.drawImage(c, x, y, w, h, (side - w) >> 1, (side - h) >> 1, w, h);
  const at = async (n: number) => {
    const out = document.createElement('canvas'); out.width = out.height = n;
    const ctx = out.getContext('2d')!; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(sq, 0, 0, n, n);
    return pngBlob(out);
  };
  const ico = await Promise.all(ICO_SIZES.map(at));
  return [{ tail: '.ico', blob: await icoFile(ico, ICO_SIZES) }, ...await Promise.all(FAVICON_PNG.map(async n => ({ tail: `-${n}.png`, blob: await at(n) })))];
}
// ICO container with PNG-compressed entries.
export async function icoFile(pngs: Blob[], sizes: number[]) {
  const head = new DataView(new ArrayBuffer(6 + 16 * pngs.length));
  head.setUint16(2, 1, true); head.setUint16(4, pngs.length, true);
  let off = head.byteLength;
  pngs.forEach((p, i) => {
    const e = 6 + 16 * i, n = sizes[i] >= 256 ? 0 : sizes[i];
    head.setUint8(e, n); head.setUint8(e + 1, n); head.setUint16(e + 4, 1, true); head.setUint16(e + 6, 32, true);
    head.setUint32(e + 8, p.size, true); head.setUint32(e + 12, off, true); off += p.size;
  });
  return new Blob([head.buffer, ...pngs], { type: 'image/x-icon' });
}
export async function writeTo(dir: FileSystemDirectoryHandle, path: string, blob: Blob) {
  const parts = path.split('/'), file = parts.pop()!;
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
  const w = await (await dir.getFileHandle(file, { create: true })).createWritable(); await w.write(blob); await w.close();
}

// Presets: SNS files are PNG for X and JPEG for Instagram; wallpapers use the chosen format.
const fmtOf = (o: Settings, v: Preset) => v.group === 'sns' ? v.svc === 'ig' ? 'jpeg' : 'png' : o.fmt;
const extOf = (o: Settings, v?: Preset | null) => { const f = v ? fmtOf(o, v) : o.fmt; return f === 'jpeg' ? 'jpg' : f; };
// One entry per file written for each target: the checked preset sizes, or the plain export.
export const variantsOf = (o: Settings): (Preset | null)[] => (o.size === 'sns' || o.size === 'wp') && o.fmt !== 'ico' ? picked(IMAGE_PRESETS, o.size, o.picks) : [null];
const tagOf = (v: Preset | null) => v ? '_' + v.id : '';
export const filesPerTarget = (o: Settings) => o.fmt === 'ico' ? 1 + FAVICON_PNG.length : variantsOf(o).length;

// Output preview: the first file 選択中を保存 would write for these pixels (trim, slice crop, fill, size, signature,
// JPEG background). Favicon shows its largest PNG.
export async function previewOutput(o: Settings, rgba: Uint8ClampedArray, W: number, H: number, s: Slice | null): Promise<Blob | null> {
  const v = variantsOf(o)[0]; if (v === undefined) return null;
  await signReady();
  const f = await encode(o, rgba, W, H, s, v);
  return f ? f.filter(x => !x.tail.endsWith('.ico')).pop()?.blob ?? null : null;
}

export async function saveCurrent(o: Settings, d: Doc, n: Node | null, s: Slice | null): Promise<Status> {
  const r = renderNode(d, n, o.hidden), vs = variantsOf(o);
  if (!vs.length) return [{ t: tr('サイズを選んでください'), c: 'err' }];
  await signReady();
  const name = ruleName(o, safe(s ? s.name : n ? nameOf(n) : stem(d.name)), 0), files: Encoded = [];
  for (const v of vs) { const f = await encode(o, r.rgba, r.W, r.H, s, v); if (!f) return [{ t: tr('空の画像です'), c: 'err' }]; files.push(...f); }
  // a Favicon set goes out as one zip; SNS sizes are saved one by one
  if (o.fmt === 'ico') {
    const zip = new (await loadZip())(); for (const f of files) zip.file(name + f.tail, f.blob);
    const res = await saveBlob(name + '.zip', await zip.generateAsync({ type: 'blob' })); if (res !== 'ok') return [{ t: saveFailText(res) }];
  } else { const res = await saveFiles(files.map(f => ({ name: name + f.tail, data: f.blob }))); if (res !== 'ok') return [{ t: saveFailText(res) }]; }
  return [{ t: tr('{n} ファイルを書き出し', { n: files.length }), c: 'ok' }];
}

declare global { function showDirectoryPicker(o?: { id?: string; mode?: string }): Promise<FileSystemDirectoryHandle> }
// Returns the final status; `progress` reports per-file progress, `noDir` is called when folder output isn't available.
// The job is fixed when it starts: settings `o`, the documents, their export targets (slices copied, names resolved)
// and the signature. `signal` cancels between files. With `pv` the files go to the preview window instead of being saved.
export async function exportAll(o: Settings, docs: Doc[], progress: (s: Status) => void, noDir: () => void, signal?: AbortSignal, pv?: Preview): Promise<Status> {
  const zip = new (await loadZip())(), report: string[] = [], vs = variantsOf(o), sign = getSign();
  const jobs = docs.map(d => ({ d, name: d.name, ts: targetsOf(d, o.mode, o.hidden).map(t => ({ ...t, s: t.s && { ...t.s }, label: t.s ? t.s.name : nameOf(t.n!) })) }));
  if (!vs.length) return [{ t: tr('サイズを選んでください'), c: 'err' }];
  let dir: FileSystemDirectoryHandle | null = null;
  if (o.out === 'dir' && !pv) {
    try { dir = await showDirectoryPicker({ id: 'butcher-out', mode: 'readwrite' }); }
    catch (e: any) { if (e.name === 'AbortError') return [{ t: tr('保存を取り消しました') }]; noDir(); return [{ t: tr('この環境ではフォルダに保存できません'), c: 'err' }]; }
  }
  let written = 0, skipped = 0, seq = 0;
  const share = o.out === 'each' && shareMode(), shared: { name: string; data: Blob }[] = [];
  await signReady(sign);
  // one naming rule for ZIP, folder and 個別: the same path ("/" flattened to "_" when files are saved one by one)
  const flat = o.out === 'each', names = makeNamer(flat), bases = makeNamer(false);
  names.reserve('warnings.txt');
  try {
    for (const { d, name: dname, ts } of jobs) {
      const base = docs.length > 1 ? bases.take(safe(stem(dname)), ['/']) + '/' : '';
      let full: Rendered | null = null;
      for (let i = 0; i < ts.length; i++) {
        const t = ts[i];
        progress([{ t: `${dname} ${i + 1}/${ts.length}` }]);
        await new Promise(r => setTimeout(r));
        if (signal?.aborted) return [{ t: written && o.out !== 'zip' ? tr('{n} ファイルを書き出して中止しました', { n: written }) : tr('中止しました') }];
        const r = t.s ? (full ||= renderNode(d, null, o.hidden)) : renderNode(d, t.n ?? null, o.hidden);
        const ws = dedupe(r.warnings.filter(w => w.type !== 'text'));
        const stemName = safe(t.label);
        const rel = o.mode === 'both' ? (t.kind === 'folder' ? 'folders/' : 'layers/') : '';
        const name0 = base + rel + (o.tree ? t.path.map(safe).map(p => p + '/').join('') : (t.path.length ? t.path.map(safe).join('_') + '_' : '')) + ruleName(o, stemName, seq);
        if (ws.length) report.push(`${name0}\n` + ws.map(w => `  - ${w.path}: ${tr(WARN_JA[w.type] || w.type)}${w.detail ? ` (${w.detail})` : ''}`).join('\n'));
        if (ws.length && !o.incWarn) { skipped++; continue; }
        const files: Encoded = [];
        for (const v of vs) {
          const f = await encode(o, r.rgba, r.W, r.H, t.s, v, sign);
          if (!f) { report.push(`${name0}${tagOf(v)}.${extOf(o, v)}\n  - ${tr('空の画像のため省略')}`); break; }
          files.push(...f);
        }
        if (files.length) seq++;
        const name1 = files.length ? names.take(name0, files.map(f => f.tail)) : name0;
        for (const f of files) {
          const path = name1 + f.tail;
          if (pv) pv.add(path, f.blob);
          else if (dir) await writeTo(dir, path, f.blob);
          else if (share) shared.push({ name: path.replace(/\//g, '_'), data: f.blob });
          else if (o.out === 'each') { const res = await saveBlob(path.replace(/\//g, '_'), f.blob); if (res !== 'ok') return [{ t: saveFailText(res) }]; }
          else zip.file(path, f.blob);
          written++;
        }
      }
    }
    const done: Status = [{ t: tr('{n} ファイルを書き出し', { n: written }), c: 'ok' }, ...(skipped ? [{ t: ' · ' }, { t: tr('{n} 件を省略', { n: skipped }), c: 'warn' as const }] : [])];
    const none: Status = [{ t: tr('書き出せる画像がありません'), c: 'err' }];
    if (pv) return written ? done : none;
    if (dir && report.length) await writeTo(dir, 'warnings.txt', new Blob([report.join('\n\n') + '\n']));
    if (share && shared.length) { const res = await saveFiles(shared); if (res !== 'ok') return [{ t: saveFailText(res) }]; }
    if (o.out !== 'zip') return written ? done : none;
    if (report.length) zip.file('warnings.txt', (skipped ? tr('警告のため書き出さなかった画像: {n}', { n: skipped }) + '\n\n' : '') + report.join('\n\n') + '\n');
    if (!written) return none;
    const data = await zip.generateAsync({ type: 'blob' });
    if (signal?.aborted) return [{ t: tr('中止しました') }];
    const name = (docs.length > 1 ? 'psd-export' : safe(stem(jobs[0].name))) + '.zip';
    const res = await saveBlob(name, data);
    return res === 'ok' ? done : [{ t: saveFailText(res) }];
  } catch (e: any) { return [{ t: tr('エラー: {e}', { e: tr(String(e.message || e)) }), c: 'err' }]; }
}
