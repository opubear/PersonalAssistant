import { PNG } from 'pngjs';
import { maximumImageBytes, pngSignature } from './knowledge-store.js';

export interface ScreenSample {
  width: number;
  height: number;
  preview: { width: number; height: number; data: Buffer };
}

// Strategies receive normalized pixels, independent of PNG compression or metadata.
export type FrameComparison = (previous: ScreenSample, current: ScreenSample) => boolean;

export function decodeScreen(png: Buffer) {
  if (png.length < 24 || png.length > maximumImageBytes || !png.subarray(0, 8).equals(pngSignature))
    throw new Error('屏幕截图格式无效或超过 20 MB。');
  const pixels = png.readUInt32BE(16) * png.readUInt32BE(20);
  if (!pixels || pixels > 64_000_000) throw new Error('屏幕截图尺寸无效或过大。');
  return PNG.sync.read(png);
}

export function sampleScreen(png: Buffer): ScreenSample {
  return samplePixels(decodeScreen(png));
}

export function samplePixels(image: ReturnType<typeof decodeScreen>): ScreenSample {
  const scale = Math.min(1, 192 / image.width, 128 / image.height);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = Math.floor(((y + 0.5) * image.height) / height) * image.width;
    for (let x = 0; x < width; x++) {
      const source = (row + Math.floor(((x + 0.5) * image.width) / width)) * 4;
      image.data.copy(data, (y * width + x) * 4, source, source + 4);
    }
  }
  return { width: image.width, height: image.height, preview: { width, height, data } };
}

// Look at the entire screen for large changes, or at smaller regions for
// localized changes such as a dialog or a terminal updating in one corner.
function changedRegions(columns: number, rows: number, minimumFraction: number): FrameComparison {
  return (previous, current) => {
    if (previous.width !== current.width || previous.height !== current.height) return true;
    const { width, height, data: after } = current.preview;
    const before = previous.preview.data;
    const tileWidth = Math.ceil(width / columns),
      tileHeight = Math.ceil(height / rows);
    for (let top = 0; top < height; top += tileHeight) {
      for (let left = 0; left < width; left += tileWidth) {
        const right = Math.min(left + tileWidth, width),
          bottom = Math.min(top + tileHeight, height);
        const required = Math.ceil((right - left) * (bottom - top) * minimumFraction);
        let changed = 0;
        for (let y = top; y < bottom; y++) {
          for (let x = left; x < right; x++) {
            const i = (y * width + x) * 4;
            const delta = Math.max(
              Math.abs(after[i]! - before[i]!),
              Math.abs(after[i + 1]! - before[i + 1]!),
              Math.abs(after[i + 2]! - before[i + 2]!),
            );
            if (delta >= 24 && ++changed >= required) return true;
          }
        }
      }
    }
    return false;
  };
}

export const frameComparisons = {
  balanced: changedRegions(1, 1, 0.04),
  sensitive: changedRegions(6, 4, 0.2),
} satisfies Record<string, FrameComparison>;

export function screenThumbnail(sample: ScreenSample) {
  return PNG.sync.write(sample.preview).toString('base64');
}
