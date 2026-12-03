/** Deterministic decorative-only RND for approved ELITECH footer raster assets.
 * Footer base and warranty badge are immutable input PNGs. No AI or font redraw.
 */
import { restoreFooterBackground } from './footerBackground';
import type { ColorSelection } from './colorSelection';

export type FooterKind = 'FOOTER_01' | 'FOOTER_02';
export type Band = { topX: number; width: number; opacity: number };
export const FOOTER_WIDTH = 1529;
export const FOOTER_HEIGHT = 368;
export const LOGO_START_X = 900;
const BASE_OFFSET_Y = 32;
const BADGE_TOP = 71;
const assetRoot = '/footer-assets/';

export function loadFooterAssets() {
  return Promise.all(['footer-base.png', 'footer-badge.png'].map(name => new Promise<HTMLImageElement>((resolve, reject) => {
    const asset = new Image();
    asset.onload = () => resolve(asset);
    asset.onerror = () => reject(new Error('Установите эталоны в frontend/public/footer-assets/'));
    asset.src = assetRoot + name;
  })));
}

function scaledFooterHeight(width: number, height: number) {
  const scaled = Math.max(1, Math.round(width * FOOTER_HEIGHT / FOOTER_WIDTH));
  if (scaled > height) throw new Error('Футер больше исходного изображения');
  return scaled;
}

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
  const brands = document.createElement('canvas');
  brands.width = FOOTER_WIDTH;
  brands.height = FOOTER_HEIGHT;
  const brandContext = brands.getContext('2d');
  if (!brandContext) throw new Error('Canvas2D недоступен');
  // Bounds of the logo, registered mark, and slogan on the approved base PNG.
  brandContext.fillRect(916, 124 + BASE_OFFSET_Y, 539, 185);
  if(kind==='FOOTER_01'){
    if(badge.naturalWidth!==290 || badge.naturalHeight!==290) throw new Error('Некорректный эталон знака гарантии');
    ctx.drawImage(badge, 58, BADGE_TOP);
    brandContext.drawImage(badge, 58, BADGE_TOP);
  }
  return {canvas, meta, brands};
}

export async function makeFooterSelection(kind: FooterKind, width: number, height: number): Promise<ColorSelection> {
  const [base, badge] = await loadFooterAssets();
  const { canvas: footer } = makeFooter(base, badge, kind, 0);
  const mask = document.createElement('canvas');
  const overlay = document.createElement('canvas');
  mask.width = overlay.width = width;
  mask.height = overlay.height = height;
  const maskContext = mask.getContext('2d', { willReadFrequently: true });
  const overlayContext = overlay.getContext('2d');
  if (!maskContext || !overlayContext) throw new Error('Canvas2D недоступен');

  const scaled = scaledFooterHeight(width, height);
  const top = height - scaled;
  maskContext.drawImage(footer, 0, top, width, scaled);
  const pixels = maskContext.getImageData(0, top, width, scaled);
  const preview = overlayContext.createImageData(width, scaled);
  let selected = 0;
  for (let i = 0; i < pixels.data.length; i += 4) {
    if (!pixels.data[i + 3]) continue;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = pixels.data[i + 3] = 255;
    preview.data[i] = 68;
    preview.data[i + 1] = 220;
    preview.data[i + 2] = 114;
    preview.data[i + 3] = 130;
    selected++;
  }
  maskContext.putImageData(pixels, 0, top);
  overlayContext.putImageData(preview, 0, top);
  return { mask, overlay, width, height, coverage: selected / (width * height) };
}

type MaskSource = HTMLImageElement | HTMLCanvasElement;
type FooterReplacement = {
  clean?: HTMLImageElement;
  mask: MaskSource;
  foreground?: { mask: MaskSource; brands: HTMLCanvasElement };
};

const collisionColors = {
  protected: [255, 211, 106],
  brand: [102, 227, 255],
} as const;
type CollisionKind = keyof typeof collisionColors;
type CollisionArea = { count: number; left: number; top: number; right: number; bottom: number };

export class FooterCollisionError extends Error {
  constructor(readonly preview: HTMLCanvasElement, readonly highlight: HTMLCanvasElement, readonly areas: Partial<Record<CollisionKind, CollisionArea>>) {
    super(areas.protected && areas.brand ? 'Футер пересекает защищённую область, а передний план закрывает фирменные элементы'
      : areas.brand ? 'Передний план перекрывает логотип, подстрочник или знак гарантии. Проверьте компоновку'
      : 'Новый футер пересекает защищённую область. Проверьте маску и положение текста');
  }
}

export function composeCard(image: HTMLImageElement, footer: HTMLCanvasElement, replacement?: FooterReplacement): HTMLCanvasElement {
  const target=document.createElement('canvas');
  target.width=image.naturalWidth;target.height=image.naturalHeight;
  const ctx = target.getContext('2d', { willReadFrequently: Boolean(replacement) });
  if(!ctx) throw new Error('Canvas2D недоступен');
  ctx.drawImage(image,0,0);
  const h = scaledFooterHeight(target.width, target.height);
  if (replacement) {
    const { width, height } = target;
    const { clean, mask, foreground } = replacement;
    const matchesSource = (input: MaskSource) => ('naturalWidth' in input ? input.naturalWidth : input.width) === width &&
      ('naturalHeight' in input ? input.naturalHeight : input.height) === height;
    if (!matchesSource(mask) || (clean && !matchesSource(clean)) || (foreground && !matchesSource(foreground.mask))) {
      throw new Error('Размеры очищенной карточки и масок должны совпадать с исходником');
    }

    const scratch = document.createElement('canvas');
    scratch.width = width;
    scratch.height = height;
    const reader = scratch.getContext('2d', { willReadFrequently: true });
    if (!reader) throw new Error('Canvas2D недоступен');

    const readMask = (source: MaskSource) => {
      reader.drawImage(source, 0, 0);
      const pixels = reader.getImageData(0, 0, width, height).data;
      reader.clearRect(0, 0, width, height);
      return pixels;
    };
    const allowed = readMask(mask);
    const front = foreground ? readMask(foreground.mask) : null;
    const top = height - h;
    let brandPixels: Uint8ClampedArray | null = null;
    if (foreground) {
      reader.drawImage(foreground.brands, 0, top, width, h);
      brandPixels = reader.getImageData(0, top, width, h).data;
      reader.clearRect(0, top, width, h);
    }
    reader.drawImage(footer, 0, top, width, h);
    const overlay = reader.getImageData(0, top, width, h).data;
    const overlayStart = top * width * 4;
    let highlights: ImageData | undefined;
    const areas: Partial<Record<CollisionKind, CollisionArea>> = {};
    const markCollision = (kind: CollisionKind, offset: number) => {
      highlights ??= ctx.createImageData(width, h);
      const [r, g, b] = collisionColors[kind];
      highlights.data[offset] = r;
      highlights.data[offset + 1] = g;
      highlights.data[offset + 2] = b;
      highlights.data[offset + 3] = 235;
      const pixel = offset / 4;
      const x = pixel % width;
      const y = top + Math.floor(pixel / width);
      const area = areas[kind] ??= { count: 0, left: x, top: y, right: x, bottom: y };
      area.count++;
      area.left = Math.min(area.left, x);
      area.top = Math.min(area.top, y);
      area.right = Math.max(area.right, x);
      area.bottom = Math.max(area.bottom, y);
    };
    const isBinaryAt = (pixels: Uint8ClampedArray, i: number) => {
      const shade = pixels[i];
      return (shade === 0 || shade === 255) && pixels[i + 1] === shade && pixels[i + 2] === shade && pixels[i + 3] === 255;
    };
    for (let i = 0; i < allowed.length; i += 4) {
      if (!isBinaryAt(allowed, i) || (front && !isBinaryAt(front, i))) {
        throw new Error('Используйте непрозрачные чёрно-белые PNG-маски');
      }
      const offset = i - overlayStart;
      const intersectsFooter = offset >= 0 && overlay[offset + 3] > 0;
      if (front?.[i] === 255) {
        allowed[i] = 0;
        if (intersectsFooter && brandPixels?.[offset + 3]) markCollision('brand', offset);
      } else if (allowed[i] === 0 && intersectsFooter) {
        markCollision('protected', offset);
      }
    }
    if (highlights) {
      ctx.save();
      ctx.globalAlpha = 0.22;
      ctx.drawImage(scratch, 0, 0);
      ctx.restore();
      reader.putImageData(highlights, 0, top);
      // Mark narrow intersections that can disappear when the preview is scaled down.
      const padding = Math.max(5, Math.round(width / 150));
      for (const kind of Object.keys(areas) as CollisionKind[]) {
        const area = areas[kind]!;
        if (area.count > 400 && area.right - area.left > 5 && area.bottom - area.top > 5) continue;
        reader.strokeStyle = `rgb(${collisionColors[kind].join(',')})`;
        reader.lineWidth = Math.max(2, width / 500);
        const left = Math.max(reader.lineWidth, area.left - padding);
        const upper = Math.max(reader.lineWidth, area.top - padding);
        const right = Math.min(width - reader.lineWidth, area.right + padding);
        const bottom = Math.min(height - reader.lineWidth, area.bottom + padding);
        reader.strokeRect(left, upper, right - left, bottom - upper);
      }
      ctx.drawImage(scratch, 0, 0);
      throw new FooterCollisionError(target, scratch, areas);
    }

    const original = ctx.getImageData(0, 0, width, height);
    if (clean) {
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(clean, 0, 0);
    } else {
      const restored = restoreFooterBackground(ctx.getImageData(0, 0, width, height), allowed);
      ctx.putImageData(restored, 0, 0);
    }
    // Reuse the rasterized footer so the export uses the exact coverage checked above.
    ctx.drawImage(scratch, 0, 0);
    const candidate = ctx.getImageData(0, 0, width, height).data;
    for (let i = 0; i < allowed.length; i += 4) {
      if (allowed[i] === 255) original.data.set(candidate.subarray(i, i + 4), i);
    }
    ctx.putImageData(original, 0, 0);
    return target;
  }
  ctx.drawImage(footer,0,target.height-h,target.width,h);
  return target;
}
