import { parentPort } from 'node:worker_threads';
import {
  frameComparisons,
  decodeScreen,
  samplePixels,
  screenThumbnail,
  type ScreenSample,
} from './screen-comparison.js';
import type { ScreenWork } from './screen-processor.js';
import { hasLocalChange, screenUpload } from './screen-regions.js';
import { messageOf } from './files.js';

let previous: ScreenSample | undefined;
let previousPixels: ReturnType<typeof decodeScreen> | undefined;
parentPort?.on('message', ({ png, work }: { png: Uint8Array; work: ScreenWork }) => {
  try {
    const started = performance.now();
    const pixels = decodeScreen(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
    if (work.kind === 'upload') {
      // This worker belongs to the serial reader. After any failed delivery
      // the reader explicitly starts the next conversation with a full image.
      const upload = screenUpload(pixels, previousPixels, work.full);
      previousPixels = pixels;
      parentPort!.postMessage({ upload });
      return;
    }
    const current = samplePixels(pixels);
    const changed = work.regional
      ? !previousPixels || hasLocalChange(previousPixels, pixels, work.comparison === 'sensitive')
      : !previous || frameComparisons[work.comparison](previous, current);
    const comparisonMs = previous ? performance.now() - started : undefined;
    const thumbnail = changed ? screenThumbnail(current) : undefined;
    if (changed) {
      previous = current;
      previousPixels = work.regional ? pixels : undefined;
    }
    parentPort!.postMessage({ thumbnail, comparisonMs });
  } catch (error) {
    parentPort!.postMessage({ error: messageOf(error) });
  }
});
