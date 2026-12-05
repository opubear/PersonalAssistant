import { parentPort } from 'node:worker_threads';
import {
  frameComparisons,
  sampleScreen,
  screenThumbnail,
  type ScreenSample,
} from './screen-comparison.js';
import { messageOf } from './files.js';

let previous: ScreenSample | undefined;
parentPort?.on(
  'message',
  ({ png, comparison }: { png: Uint8Array; comparison: keyof typeof frameComparisons }) => {
    try {
      const current = sampleScreen(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
      if (previous && !frameComparisons[comparison](previous, current)) {
        parentPort!.postMessage({});
        return;
      }
      const thumbnail = screenThumbnail(current);
      previous = current;
      parentPort!.postMessage({ thumbnail });
    } catch (error) {
      parentPort!.postMessage({ error: messageOf(error) });
    }
  },
);
