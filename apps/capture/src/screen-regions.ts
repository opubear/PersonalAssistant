import { PNG } from 'pngjs';
import type { decodeScreen } from './screen-comparison.js';

type Pixels = ReturnType<typeof decodeScreen>;
interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface ScreenCrop {
  change: ScreenRect;
  rect: ScreenRect;
  png: Uint8Array;
}
export type ScreenUpload =
  | { kind: 'full'; width: number; height: number }
  | { kind: 'regions'; width: number; height: number; crops: ScreenCrop[] }
  | { kind: 'unchanged' };

const tileSize = 48;
const padding = 12;

// Report each changed horizontal span within a tile. Identical scanlines
// take the native Buffer fast path. A visitor can stop once a sample qualifies.
function scanChanges(
  before: Pixels,
  after: Pixels,
  threshold: number,
  visit: (left: number, right: number, y: number, count: number) => boolean,
) {
  const { width, height, data } = after;
  const old = before.data;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4,
      end = row + width * 4;
    if (old.compare(data, row, end, row, end) === 0) continue;
    for (let tile = 0; tile < width; tile += tileSize) {
      const limit = Math.min(tile + tileSize, width);
      let left = limit,
        right = tile,
        count = 0;
      for (let x = tile; x < limit; x++) {
        const i = row + 4 * x;
        if (
          Math.abs(old[i]! - data[i]!) < threshold &&
          Math.abs(old[i + 1]! - data[i + 1]!) < threshold &&
          Math.abs(old[i + 2]! - data[i + 2]!) < threshold &&
          Math.abs(old[i + 3]! - data[i + 3]!) < threshold
        )
          continue;
        left = Math.min(left, x);
        right = x + 1;
        count++;
      }
      if (count && visit(left, right, y, count)) return true;
    }
  }
  return false;
}

export function hasLocalChange(before: Pixels, after: Pixels, sensitive: boolean) {
  if (before.width !== after.width || before.height !== after.height) return true;
  let count = 0;
  const required = Math.min(sensitive ? 1 : 16, after.width * after.height);
  return scanChanges(
    before,
    after,
    24,
    (_left, _right, _y, changed) => (count += changed) >= required,
  );
}

function include(bounds: Bounds, next: Bounds) {
  bounds.left = Math.min(bounds.left, next.left);
  bounds.top = Math.min(bounds.top, next.top);
  bounds.right = Math.max(bounds.right, next.right);
  bounds.bottom = Math.max(bounds.bottom, next.bottom);
}

function changeRegions(before: Pixels, after: Pixels) {
  const columns = Math.ceil(after.width / tileSize);
  const tiles = new Map<number, Bounds>();
  scanChanges(before, after, 1, (left, right, y) => {
    const key = Math.floor(y / tileSize) * columns + Math.floor(left / tileSize);
    const span = { left, right, top: y, bottom: y + 1 };
    const tile = tiles.get(key);
    if (tile) include(tile, span);
    else tiles.set(key, span);
    return false;
  });
  const regions: Bounds[] = [];
  for (const [key, bounds] of tiles) {
    const queue = [key];
    tiles.delete(key);
    while (queue.length) {
      const cell = queue.pop()!;
      const column = cell % columns;
      for (let dx = -1; dx <= 1; dx++) {
        if (column + dx < 0 || column + dx >= columns) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const neighbor = cell + dy * columns + dx;
          const next = tiles.get(neighbor);
          if (!next) continue;
          include(bounds, next);
          queue.push(neighbor);
          tiles.delete(neighbor);
        }
      }
    }
    regions.push(bounds);
  }
  return regions;
}

function rectangle(bounds: Bounds, screen: Pixels, margin: number): ScreenRect {
  const x = Math.max(0, bounds.left - margin);
  const y = Math.max(0, bounds.top - margin);
  return {
    x,
    y,
    width: Math.min(screen.width, bounds.right + margin) - x,
    height: Math.min(screen.height, bounds.bottom + margin) - y,
  };
}

function crop(screen: Pixels, rect: ScreenRect) {
  const { x, y, width, height } = rect;
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * screen.width + x) * 4;
    screen.data.copy(data, row * width * 4, start, start + width * 4);
  }
  return PNG.sync.write({ width, height, data });
}

export function screenUpload(current: Pixels, previous?: Pixels, fullDue = false): ScreenUpload {
  const { width, height } = current;
  const full = { kind: 'full' as const, width, height };
  if (!previous || previous.width !== width || previous.height !== height) return full;
  if (fullDue) return current.data.equals(previous.data) ? { kind: 'unchanged' } : full;
  const regions = changeRegions(previous, current);
  if (!regions.length) return { kind: 'unchanged' };
  const rects = regions.map((bounds) => rectangle(bounds, current, padding));
  const area = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);
  if (rects.length > 6 || area >= width * height * 0.7) return full;
  return {
    kind: 'regions',
    width,
    height,
    crops: rects.map((rect, i) => ({
      rect,
      change: rectangle(regions[i]!, current, 0),
      png: crop(current, rect),
    })),
  };
}
