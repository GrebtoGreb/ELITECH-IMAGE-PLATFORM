type Grid = { width: number; height: number; sampleCount: Uint32Array; rgba: Float32Array };

function makeGrid(width: number, height: number): Grid {
  return { width, height, sampleCount: new Uint32Array(width * height), rgba: new Float32Array(width * height * 4) };
}

function suppressBrightEdges(grid: Grid, cellSize: number) {
  const { width, height, rgba, sampleCount } = grid;
  const samples = new Float32Array(rgba);
  const brightness = sampleCount.map((count, i) => count
    ? (samples[i * 4] * 0.21 + samples[i * 4 + 1] * 0.72 + samples[i * 4 + 2] * 0.07) / count : 0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const count = sampleCount[i];
      if (!count) continue;

      const nearby: number[] = [];
      let touchesMask = false;
      for (let row = Math.max(0, y - 4); row <= Math.min(height - 1, y + 4); row++) {
        for (let col = Math.max(0, x - 4); col <= Math.min(width - 1, x + 4); col++) {
          const neighbor = row * width + col;
          if (sampleCount[neighbor] < cellSize * cellSize) touchesMask = true;
          if (sampleCount[neighbor]) nearby.push(neighbor);
        }
      }
      if (!touchesMask) continue;
      nearby.sort((a, b) => brightness[a] - brightness[b]);
      const local = nearby[Math.floor((nearby.length - 1) / 10)];
      if (brightness[i] <= brightness[local] + 14) continue;
      for (let c = 0; c < 3; c++) rgba[i * 4 + c] = samples[local * 4 + c] * count / sampleCount[local];
    }
  }
}

export function restoreFooterBackground(source: ImageData, allowed: Uint8ClampedArray): ImageData {
  const { width, height, data } = source;
  const cellSize = Math.max(1, Math.ceil(Math.max(width, height) / 240));
  const grid = makeGrid(Math.ceil(width / cellSize), Math.ceil(height / cellSize));

  // Sample only the preserved area so the old footer cannot tint the restored background.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = (y * width + x) * 4;
      if (allowed[pixel] !== 0) continue;
      const cell = Math.floor(y / cellSize) * grid.width + Math.floor(x / cellSize);
      grid.sampleCount[cell]++;
      for (let c = 0; c < 4; c++) grid.rgba[cell * 4 + c] += data[pixel + c];
    }
  }
  // Avoid spreading highlights from text and product edges into the plain background.
  suppressBrightEdges(grid, cellSize);

  const levels = [grid];
  let child = grid;
  while (child.sampleCount.length > 1) {
    const parent = makeGrid(Math.ceil(child.width / 2), Math.ceil(child.height / 2));
    for (let y = 0; y < child.height; y++) {
      for (let x = 0; x < child.width; x++) {
        const from = y * child.width + x;
        const to = Math.floor(y / 2) * parent.width + Math.floor(x / 2);
        parent.sampleCount[to] += child.sampleCount[from];
        for (let c = 0; c < 4; c++) parent.rgba[to * 4 + c] += child.rgba[from * 4 + c];
      }
    }
    levels.push(parent);
    child = parent;
  }
  if (!child.sampleCount[0]) throw new Error('Оставьте часть фона в чёрной зоне маски');

  // Start with coarse estimates and smooth progressively finer cells while keeping real samples fixed.
  for (let level = levels.length - 1; level >= 0; level--) {
    const { width: cols, height: rows, rgba, sampleCount } = levels[level];
    const parent = levels[level + 1];
    const missing: number[] = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        const count = sampleCount[i];
        if (count) {
          for (let c = 0; c < 4; c++) rgba[i * 4 + c] /= count;
        } else {
          const coarse = (Math.floor(y / 2) * parent.width + Math.floor(x / 2)) * 4;
          rgba.set(parent.rgba.subarray(coarse, coarse + 4), i * 4);
          missing.push(i);
        }
      }
    }
    const next = new Float32Array(rgba.length);
    for (let pass = 0; pass < 24; pass++) {
      for (const i of missing) {
        const left = i % cols > 0 ? i - 1 : i;
        const right = i % cols < cols - 1 ? i + 1 : i;
        const up = i >= cols ? i - cols : i;
        const down = i + cols < sampleCount.length ? i + cols : i;
        for (let c = 0; c < 4; c++) {
          next[i * 4 + c] = (rgba[left * 4 + c] + rgba[right * 4 + c] + rgba[up * 4 + c] + rgba[down * 4 + c]) / 4;
        }
      }
      for (const i of missing) {
        for (let c = 0; c < 4; c++) rgba[i * 4 + c] = next[i * 4 + c];
      }
    }
  }

  for (let y = 0; y < height; y++) {
    const row = Math.max(0, y / cellSize - 0.5);
    const top = Math.floor(row);
    const bottom = Math.min(top + 1, grid.height - 1);
    for (let x = 0; x < width; x++) {
      const pixel = (y * width + x) * 4;
      if (allowed[pixel] === 0) continue;
      const col = Math.max(0, x / cellSize - 0.5);
      const left = Math.floor(col);
      const right = Math.min(left + 1, grid.width - 1);
      for (let c = 0; c < 4; c++) {
        const a = grid.rgba[(top * grid.width + left) * 4 + c];
        const b = grid.rgba[(top * grid.width + right) * 4 + c];
        const d = grid.rgba[(bottom * grid.width + left) * 4 + c];
        const e = grid.rgba[(bottom * grid.width + right) * 4 + c];
        const upper = a + (b - a) * (col - left);
        const lower = d + (e - d) * (col - left);
        data[pixel + c] = upper + (lower - upper) * (row - top);
      }
    }
  }
  return source;
}
