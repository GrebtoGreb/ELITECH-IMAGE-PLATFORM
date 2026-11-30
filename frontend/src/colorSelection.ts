/**
 * Browser-only, deterministic connected-color region selection.
 * Works on a downsampled canvas; does not transmit image data.
 * This is a color-based assistant, NOT AI object segmentation.
 */
export type ColorSelection = {
  mask: HTMLCanvasElement;
  overlay: HTMLCanvasElement;
  coverage: number;
  width: number;
  height: number;
};

export function selectConnectedColorRegion(
  image: HTMLImageElement,
  seedX: number,
  seedY: number,
  tolerance: number,
  kind: 'allow' | 'protect',
  maxSide = 640,
): ColorSelection {
  const width = Math.max(1, Math.round(image.naturalWidth * Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight))));
  const height = Math.max(1, Math.round(image.naturalHeight * Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight))));
  const sample = document.createElement('canvas');
  sample.width = width;
  sample.height = height;
  const ctx = sample.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas недоступен');
  ctx.drawImage(image, 0, 0, width, height);
  let data: Uint8ClampedArray;
  try { data = ctx.getImageData(0, 0, width, height).data; }
  catch { throw new Error('Нельзя прочитать пиксели изображения из другого источника (CORS). Загрузите локальный файл.'); }
  const sx = Math.max(0, Math.min(width - 1, Math.floor(seedX * width / image.naturalWidth)));
  const sy = Math.max(0, Math.min(height - 1, Math.floor(seedY * height / image.naturalHeight)));
  const seed = sy * width + sx;
  const seedIndex = seed * 4;
  const red = data[seedIndex], green = data[seedIndex + 1], blue = data[seedIndex + 2];
  // Euclidean RGB distance, where tolerance is the per-channel distance.
  const maxDistanceSquared = 3 * tolerance * tolerance;
  const visited = new Uint8Array(width * height);
  const chosen = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0, tail = 1, selected = 0;
  queue[0] = seed;
  visited[seed] = 1;
  while (head < tail) {
    const p = queue[head++];
    const i = p * 4;
    const dr = data[i] - red, dg = data[i + 1] - green, db = data[i + 2] - blue;
    if (dr * dr + dg * dg + db * db > maxDistanceSquared) continue;
    chosen[p] = 1;
    selected++;
    const x = p % width, y = Math.floor(p / width);
    const neighbors = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, y > 0 ? p - width : -1, y < height - 1 ? p + width : -1];
    for (const n of neighbors) if (n >= 0 && !visited[n]) {
      visited[n] = 1;
      queue[tail++] = n;
    }
  }

  const mask = document.createElement('canvas'), overlay = document.createElement('canvas');
  mask.width = overlay.width = width;
  mask.height = overlay.height = height;
  const maskContext = mask.getContext('2d'), overlayContext = overlay.getContext('2d');
  if (!maskContext || !overlayContext) throw new Error('Canvas недоступен');
  const maskImage = maskContext.createImageData(width, height);
  const overlayImage = overlayContext.createImageData(width, height);
  const isAllow = kind === 'allow';
  for (let p = 0; p < chosen.length; p++) {
    if (!chosen[p]) continue;
    const i = p * 4;
    const value = isAllow ? 255 : 0;
    maskImage.data[i] = maskImage.data[i + 1] = maskImage.data[i + 2] = value;
    maskImage.data[i + 3] = 255;
    overlayImage.data[i] = isAllow ? 68 : 252;
    overlayImage.data[i + 1] = isAllow ? 220 : 76;
    overlayImage.data[i + 2] = isAllow ? 114 : 90;
    overlayImage.data[i + 3] = 130;
  }
  maskContext.putImageData(maskImage, 0, 0);
  overlayContext.putImageData(overlayImage, 0, 0);
  return { mask, overlay, coverage: selected / (width * height), width, height };
}
