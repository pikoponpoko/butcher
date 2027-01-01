// Safari (iPad / iPhone / Mac) can show WebP but its canvas can't encode it: toBlob('image/webp') quietly returns a PNG.
// There the image is encoded with libwebp (WebAssembly, loaded on first use).
export const webpNative = (() => { try { const c = document.createElement('canvas'); c.width = c.height = 1; return c.toDataURL('image/webp').startsWith('data:image/webp'); } catch { return false; } })();

type Cv = HTMLCanvasElement | OffscreenCanvas;
// q 0–1 as for toBlob; 1 = lossless, as Chrome does
export async function webpEncode(c: Cv, q: number): Promise<Blob> {
  const ctx = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  const d = ctx.getImageData(0, 0, c.width, c.height);
  const { default: encode } = await import('@jsquash/webp/encode.js');
  const buf = await encode(d, q >= 1 ? { lossless: 1, quality: 100, exact: 1 } : { quality: Math.round(q * 100), alpha_quality: 100 });
  return new Blob([buf], { type: 'image/webp' });
}

// toBlob that also yields WebP on Safari
export function canvasBlob(c: HTMLCanvasElement, type: string, q?: number): Promise<Blob | null> {
  if (type === 'image/webp' && !webpNative) return webpEncode(c, q ?? 0.8).catch(() => null);
  return new Promise(res => c.toBlob(res, type, q));
}
