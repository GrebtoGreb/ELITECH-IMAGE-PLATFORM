/** Deterministic decorative-only RND for approved ELITECH footer raster assets.
 * Footer base and warranty badge are immutable input PNGs. No AI or font redraw.
 */
export type FooterKind = 'FOOTER_01' | 'FOOTER_02';
export type Band = { topX: number; width: number; opacity: number };
export const FOOTER_WIDTH = 1529;
export const FOOTER_HEIGHT = 368;
export const LOGO_START_X = 900;
const BASE_OFFSET_Y = 32;
const BADGE_TOP = 71;

export function randomBands(seed: number): Band[] {
  let state = seed >>> 0;
  const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const n = 1 + Math.floor(rand() * 3);
  return Array.from({length: n}, () => ({
    topX: 615 + Math.floor(rand() * 202),
    width: 30 + Math.floor(rand() * 75),
    opacity: 0.14 + Math.round(rand() * 18) / 100,
  }));
}

export function accentPixels(pixels: ImageData, seed: number): { count: number; bands: Band[] } {
  if (pixels.width !== FOOTER_WIDTH || pixels.height !== FOOTER_HEIGHT) throw new Error('Неверные размеры эталона FOOTER');
  const data = pixels.data;
  const bands = randomBands(seed);
  let count = 0;
  for (const { topX, width, opacity } of bands) {
    for (let y = 100; y < FOOTER_HEIGHT; y++) {
      const start = Math.max(390, Math.floor(topX - 0.56 * (y - 100)));
      const end = Math.min(875, Math.ceil(topX - 0.56 * (y - 100) + width));
      for (let x = start; x < end; x++) {
        const originalTop = Math.round(1806.2 - 0.0374 * x) - 1680;
        if (y < originalTop + 17) continue; // never touch bevel or transparent edge
        const idx = (y * FOOTER_WIDTH + x) * 4;
        if (data[idx+3] !== 255) continue; // no change outside original opaque artwork
        data[idx]   = Math.round(data[idx]   * (1-opacity) + 255 * opacity);
        data[idx+1] = Math.round(data[idx+1] * (1-opacity) + 45  * opacity);
        data[idx+2] = Math.round(data[idx+2] * (1-opacity) + 53  * opacity);
        count++;
      }
    }
  }
  return {count, bands};
}

export function makeFooter(base: HTMLImageElement, badge: HTMLImageElement, kind: FooterKind, seed: number) {
  if (base.naturalWidth !== FOOTER_WIDTH || base.naturalHeight !== FOOTER_HEIGHT) {
    throw new Error('Размеры FOOTER_02 должны быть 1529 × 368 px');
  }
  const canvas = document.createElement('canvas');
  canvas.width = FOOTER_WIDTH;
  canvas.height = FOOTER_HEIGHT;
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  if (!ctx) throw new Error('Canvas2D недоступен');
  ctx.drawImage(base, 0, 0);
  const original = ctx.getImageData(0,0,FOOTER_WIDTH,FOOTER_HEIGHT);
  const changed = ctx.createImageData(FOOTER_WIDTH,FOOTER_HEIGHT);
  changed.data.set(original.data);
  const meta = accentPixels(changed,seed);
  // Mandatory pixel invariance: logo, slogan, right region and alpha everywhere.
  for(let y=0;y<FOOTER_HEIGHT;y++) {
    for(let x=0;x<FOOTER_WIDTH;x++){
      const i=(y*FOOTER_WIDTH+x)*4;
      if(changed.data[i+3]!==original.data[i+3]) throw new Error('QC FAIL: изменена прозрачность');
      if(x>=LOGO_START_X && (
        changed.data[i]!==original.data[i] ||
        changed.data[i+1]!==original.data[i+1] ||
        changed.data[i+2]!==original.data[i+2])) throw new Error('QC FAIL: изменён логотип');
    }
  }
  // Lower the upper edge and crop the bottom red margin without scaling the artwork.
  ctx.clearRect(0, 0, FOOTER_WIDTH, FOOTER_HEIGHT);
  ctx.putImageData(changed, 0, BASE_OFFSET_Y);
  if(kind==='FOOTER_01'){
    if(badge.naturalWidth!==290 || badge.naturalHeight!==290) throw new Error('Некорректный эталон знака гарантии');
    ctx.drawImage(badge, 58, BADGE_TOP);
  }
  return {canvas,meta};
}

export function composeCard(image: HTMLImageElement, footer: HTMLCanvasElement): HTMLCanvasElement {
  const target=document.createElement('canvas');
  target.width=image.naturalWidth;target.height=image.naturalHeight;
  const ctx=target.getContext('2d');
  if(!ctx) throw new Error('Canvas2D недоступен');
  ctx.drawImage(image,0,0);
  const h=Math.round(target.width*FOOTER_HEIGHT/FOOTER_WIDTH);
  if(h>target.height) throw new Error('Футер больше исходного изображения');
  ctx.drawImage(footer,0,target.height-h,target.width,h);
  return target;
}
