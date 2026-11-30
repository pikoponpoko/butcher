// Image tool state. Documents are large mutable objects (parsed PSD trees), so they stay mutable and
// `bump()` re-renders after an in-place change.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { type Doc, type Node, type Slice, type Snap, SRC_RE, TooLarge, hiddenKey, makeDoc, restore, sameSnap, snap, clampSlice, curSlice, nextSliceName, newSliceId, openFile, persistSlices, renderNode, safe, sliceData, stem, summarize } from './model';
import { type Rect, detectSlices } from './panels';
import { type Settings, type Status, exportAll, saveCurrent } from './exporter';
import { saveBlob } from '../save';
import { openPreview } from '../preview';
import { isPdf, pdfToImages } from '../pdf';
import { tr } from '../i18n';
import { fmtMem } from '../memory';
import { FITS_DEFAULT, PICKS_DEFAULT } from '../presets';

export type Pane = 'layer' | 'slice';
const INIT: Settings = {
  mode: 'folder', fmt: 'png', quality: '90', size: 'orig', picks: PICKS_DEFAULT, fits: FITS_DEFAULT, px: '1080', basis: 'canvas', trim: true, slTrim: true, slIso: false,
  prefix: '', suffix: '', naming: 'orig', seqText: 'image_', seqStart: '1', seqDigits: '3', hidden: false, tree: true, slFill: false, allFiles: false, incWarn: false, out: 'zip',
};

// export settings are remembered across reloads (the slice pane's mode is not: it follows the pane)
const SET_KEY = 'img:settings';
function loadSettings(): Settings {
  const o = { ...INIT };
  try {
    const v = JSON.parse(localStorage.getItem(SET_KEY) || '{}');
    for (const k of Object.keys(INIT) as (keyof Settings)[]) {
      const x = v[k], d = INIT[k];
      if (x !== undefined && typeof x === typeof d && Array.isArray(x) === Array.isArray(d)) (o as Record<string, unknown>)[k] = x;
    }
    if (o.mode === 'slice') o.mode = INIT.mode;
    if (o.out === 'dir' && !('showDirectoryPicker' in window)) o.out = INIT.out;
  } catch {}
  return o;
}

export function useImageTool() {
  const [ver, bump] = useReducer((x: number) => x + 1, 0);
  const docs = useRef<Doc[]>([]).current;
  const [cur, setCur] = useState(0);
  const [sel, setSel] = useState<Node | null>(null);
  const [pane, setPaneState] = useState<Pane>('layer');
  const [o, setO] = useState<Settings>(loadSettings);
  const prevMode = useRef<Settings['mode']>(o.mode);
  useEffect(() => { try { localStorage.setItem(SET_KEY, JSON.stringify({ ...o, mode: o.mode === 'slice' ? prevMode.current : o.mode })); } catch {} }, [o]);
  const [status, setStatus] = useState<Status>([]);
  const [busy, setBusy] = useState(false);
  const [outDir, setOutDir] = useState('showDirectoryPicker' in window);
  const doc = docs[cur] as Doc | undefined;
  const set = useCallback(<K extends keyof Settings>(k: K, v: Settings[K]) => setO(p => ({ ...p, [k]: v })), []);

  const hid = doc ? hiddenKey(doc) : '';
  const preview = useMemo(() => {
    if (!doc) return null;
    const t0 = performance.now();
    const r = renderNode(doc, sel, o.hidden);
    return { ...r, ms: Math.round(performance.now() - t0) };
  }, [doc, sel, o.hidden, hid]);

  const summary = useMemo(() => summarize(o.allFiles ? docs : doc ? [doc] : [], o.mode, o.hidden),
    [doc, o.allFiles, o.mode, o.hidden, ver, docs.length]);

  function setPane(p: Pane) {
    setPaneState(p);
    if (p === 'slice') { if (o.mode !== 'slice') prevMode.current = o.mode; set('mode', 'slice'); setSel(null); }
    else if (o.mode === 'slice') set('mode', prevMode.current || 'folder');
  }
  function sliceChanged() { if (doc) persistSlices(doc); bump(); }

  // undo / redo per document: begin() before an edit, end() after it (drops the entry when nothing changed)
  // closing a tab is undoable too: the newest of (closed tab, edit of the open document) is undone first
  const hist = useRef(new WeakMap<Doc, { u: Snap[]; r: Snap[]; n: number[] }>()).current;
  const stacks = (d: Doc) => { let h = hist.get(d); if (!h) hist.set(d, h = { u: [], r: [], n: [] }); return h; };
  const seq = useRef(0), closed = useRef<{ d: Doc; i: number; n: number }[]>([]).current, reopened = useRef<{ d: Doc; i: number }[]>([]).current;
  function begin() { if (!doc) return; const h = stacks(doc); h.u.push(snap(doc)); h.n.push(++seq.current); if (h.u.length > 200) { h.u.shift(); h.n.shift(); } }
  function end() { if (!doc) return; const h = stacks(doc), top = h.u[h.u.length - 1]; if (!top) return; if (sameSnap(top, snap(doc))) { h.u.pop(); h.n.pop(); } else { h.r.length = 0; reopened.length = 0; } }
  function edit(f: () => void) { begin(); f(); end(); sliceChanged(); }
  function step(back: boolean) {
    const c = closed[closed.length - 1], h = doc && stacks(doc);
    if (back && c && (!h || !h.n.length || c.n > h.n[h.n.length - 1])) { reopen(); return; }
    if (!back && reopened.length && !h?.r.length) { const r = reopened.pop()!, i = docs.indexOf(r.d); if (i >= 0) closeDoc(i, true); return; }
    if (!doc || !h) return; const [from, to] = back ? [h.u, h.r] : [h.r, h.u], s = from.pop(); if (!s) return;
    if (back) h.n.pop(); else h.n.push(++seq.current);
    to.push(snap(doc)); restore(doc, s); sliceChanged();
  }
  function reopen() {
    const c = closed.pop(); if (!c) return;
    const i = Math.min(c.i, docs.length); docs.splice(i, 0, c.d); reopened.push({ d: c.d, i });
    setCur(i); setSel(null); setStatus([]); bump();
  }

  // a file that is likely too large waits here until このまま開く (force) or the next open
  const [big, setBig] = useState<File | null>(null);
  // a PDF (scanner output) opens as one image per page
  async function expandPdfs(files: File[]) {
    const out: File[] = [];
    for (const f of files) {
      if (!isPdf(f)) { out.push(f); continue; }
      try { setStatus([{ t: f.name }]); out.push(...await pdfToImages(f)); }
      catch (err: any) { setStatus([{ t: tr('{f}: 読み込めません（{e}）', { f: f.name, e: tr(String(err.message || err)) }), c: 'err' }]); }
    }
    return out;
  }
  async function openFiles(files: File[], force = false) {
    let last: Doc | undefined;
    setBig(null);
    for (const f of await expandPdfs(files)) {
      try { setStatus([{ t: f.name }]); last = await openFile(f.name, await f.arrayBuffer(), force); docs.push(last); setStatus([]); }
      catch (err: any) {
        if (err instanceof TooLarge) { setBig(f); setStatus([{ t: tr('{f}（{w}×{h}）は処理に約 {m} のメモリが必要です。画像を縮小するか、メモリの多い端末で開いてください', { f: f.name, w: err.W, h: err.H, m: fmtMem(err.need) }), c: 'warn' }]); }
        else setStatus([{ t: tr('{f}: 読み込めません（{e}）', { f: f.name, e: tr(String(err.message || err)) }), c: 'err' }]);
      }
    }
    if (last) { setCur(docs.length - 1); setSel(null); if (last.isImage && pane !== 'slice') setPane('slice'); }
    bump();
  }
  // a document made elsewhere (the 線画 tool's layers). Each send starts the slices over: auto slices per drawing
  // and the slice settings back to their defaults.
  function addDoc(name: string, psd: Parameters<typeof makeDoc>[1]) {
    if (job.current) return;
    const d = makeDoc(name, psd), i = docs.findIndex(x => x.fromLine && x.name === name);
    d.fromLine = true; d.slices = []; d.sliceSel = null;
    // detect on the line layer (top): the filled composite is all ink on a clear background
    const top = psd.children?.[psd.children.length - 1]?.imageData;
    d.ink = top && top.width === psd.width && top.height === psd.height ? top.data as Uint8ClampedArray : undefined;
    if (i >= 0) { docs[i] = d; setCur(i); } else { docs.push(d); setCur(docs.length - 1); }
    const src = d.ink || psd.imageData?.data as Uint8ClampedArray | undefined;
    const found = src ? detectSlices(src, psd.width, psd.height) : [];
    for (const p of found) d.slices.push({ id: newSliceId(), name: nextSliceName(d), ...p, on: true });
    d.sliceSel = d.slices[0]?.id ?? null;
    persistSlices(d);
    setO(p => ({ ...p, slTrim: INIT.slTrim, slIso: found.drawings ? true : INIT.slIso, slFill: INIT.slFill }));
    setSel(null); setStatus([]); if (pane !== 'slice') setPane('slice'); bump();
  }
  function selectDoc(i: number) { setCur(i); setSel(null); }
  function closeDoc(i: number, redo = false) {
    if (job.current) return;
    const [d] = docs.splice(i, 1);
    if (d) { closed.push({ d, i, n: ++seq.current }); if (closed.length > 5) closed.shift(); if (!redo) reopened.length = 0; }
    if (i <= cur) { const c = Math.max(0, i < cur ? cur - 1 : Math.min(cur, docs.length - 1)); setCur(c); if (i === cur) setSel(null); }
    setStatus([]); bump();
  }

  // one export at a time; the panels are locked while it runs and the export button cancels it
  const job = useRef<AbortController | null>(null);
  async function doExport() {
    if (job.current || !doc) return;
    const ac = job.current = new AbortController();
    setBusy(true);
    try { setStatus(await exportAll(o, o.allFiles ? docs.slice() : [doc], setStatus, () => { setOutDir(false); set('out', 'zip'); }, ac.signal)); }
    catch (e: any) { setStatus([{ t: tr('エラー: {e}', { e: tr(String(e?.message || e)) }), c: 'err' }]); }
    finally { job.current = null; setBusy(false); }
  }
  const cancel = () => job.current?.abort();
  // the same files 一括書き出し would write, shown in the preview window
  async function previewExport() {
    if (!doc) return;
    const pv = openPreview();
    try { pv.done(await exportAll(o, o.allFiles ? docs.slice() : [doc], st => pv.progress(st.map(p => p.t).join('')), () => {}, pv.signal, pv)); }
    catch (e: any) { pv.done([{ t: tr('エラー: {e}', { e: tr(String(e?.message || e)) }), c: 'err' }]); }
  }
  async function saveOne() {
    if (!doc) return;
    setStatus(await saveCurrent(o, doc, sel, pane === 'slice' ? curSlice(doc) : null));
  }

  // slices
  function deleteSlice() {
    if (!doc) return; const i = doc.slices.findIndex(s => s.id === doc.sliceSel); if (i < 0) return;
    edit(() => { doc.slices.splice(i, 1); doc.sliceSel = (doc.slices[i] || doc.slices[i - 1] || {} as Partial<Slice>).id ?? null; });
  }
  function clearSlices() {
    if (!doc || !doc.slices.length) return;
    edit(() => { doc.slices = []; doc.sliceSel = null; });
  }
  // one slice per detected panel frame (or per drawing on a sheet of drawings), in order; panels that already have a slice are skipped
  function autoSlice() {
    if (!doc) return;
    const W = doc.psd.width, H = doc.psd.height, r = doc.ink ? { rgba: doc.ink, W, H } : preview && !sel && preview.W === W && preview.H === H ? preview : renderNode(doc, null, o.hidden);
    const found = detectSlices(r.rgba, r.W, r.H);
    if (!found.length) { setStatus([{ t: tr('枠や絵が見つかりません'), c: 'warn' }]); return; }
    const has = (p: Rect) => doc.slices.some(s => s.x === p.x && s.y === p.y && s.w === p.w && s.h === p.h);
    const add = found.filter(p => !has(p));
    if (add.length) edit(() => {
      for (const p of add) doc.slices.push({ id: newSliceId(), name: nextSliceName(doc), ...p, on: true });
      doc.sliceSel = doc.slices[doc.slices.length - add.length].id;
    });
    // separate drawings on a sheet: cut each one clear of its neighbors and down to the drawing
    if (found.drawings && add.length) setO(p => ({ ...p, slIso: true, slTrim: true }));
    setStatus([{ t: tr('{n} 件のスライスを追加', { n: add.length }), c: 'ok' }]);
  }
  async function saveSlices() {
    if (!doc) return;
    if (!doc.slices.length) { setStatus([{ t: tr('スライスがありません'), c: 'err' }]); return; }
    const data = { type: 'slices', version: 2, width: doc.psd.width, height: doc.psd.height, slices: sliceData(doc).map(({ name, x, y, w, h, on }) => ({ name, cx: x + w / 2, cy: y + h / 2, w, h, on })) };
    if (await saveBlob(safe(stem(doc.name)) + '_slices.json', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })) === 'ok') setStatus([{ t: tr('スライス設定を保存'), c: 'ok' }]);
  }
  async function loadSlices(f: File) {
    if (!doc) return;
    try {
      const j = JSON.parse(await f.text()); if (!Array.isArray(j.slices)) throw new Error();
      const W = doc.psd.width, H = doc.psd.height;
      begin();
      doc.slices = j.slices.map((s: any) => { const o: Slice = { id: newSliceId(), name: String(s.name || '') || nextSliceName(doc), x: +s.x || 0, y: +s.y || 0, w: +s.w || 1, h: +s.h || 1, on: s.on !== false };
        if (s.cx != null) { o.x = (+s.cx || 0) - o.w / 2; o.y = (+s.cy || 0) - o.h / 2; } clampSlice(o, W, H); return o; });
      doc.sliceSel = doc.slices[0]?.id ?? null; end(); if (pane !== 'slice') setPane('slice'); sliceChanged();
      setStatus((j.width && (j.width !== W || j.height !== H)) ? [{ t: tr('キャンバスサイズが異なります（{w}×{h}）', { w: j.width, h: j.height }), c: 'warn' }] : [{ t: tr('{n} 件のスライスを読込', { n: doc.slices.length }), c: 'ok' }]);
    } catch { setStatus([{ t: tr('スライス設定を読み込めません'), c: 'err' }]); }
  }

  return {
    ver, bump, docs, cur, doc, sel, setSel, pane, setPane, o, set, status, setStatus, busy, outDir, preview, summary,
    openFiles, addDoc, big, openBig: () => { if (big) openFiles([big], true); }, selectDoc, closeDoc, doExport, cancel, previewExport, saveOne, sliceChanged, deleteSlice, clearSlices, autoSlice, saveSlices, loadSlices,
    begin, end, edit, undo: () => step(true), redo: () => step(false),
    accepts: (f: File) => SRC_RE.test(f.name) || isPdf(f),
  };
}
export type ImageTool = ReturnType<typeof useImageTool>;
