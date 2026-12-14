// Run with node --import tsx scripts/benchmark-screen.mjs.
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';
import {
  frameComparisons,
  sampleScreen,
  screenThumbnail,
} from '../apps/capture/src/screen-comparison.ts';
import { ScreenFrameProcessor } from '../apps/capture/src/screen-processor.ts';

function percentiles(values) {
  const ordered = [...values].sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 100].map((p) => [
      `p${p}`,
      Math.round(ordered[Math.ceil((ordered.length * p) / 100) - 1] * 100) / 100,
    ]),
  );
}

function frame(width, height, phase) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      data[index] = (x + phase * 61) % 256;
      data[index + 1] = (y * 3 + phase * 70) % 256;
      data[index + 2] = (x + y * 5) % 256;
      data[index + 3] = 255;
    }
  }
  return PNG.sync.write({ width, height, data });
}

async function measure(frames, mode) {
  const processor = mode === 'worker' ? new ScreenFrameProcessor() : undefined;
  let previous;
  const processFrame = async (png) => {
    if (processor) return (await processor.process(png, 'balanced')).thumbnail;
    const current = sampleScreen(png);
    const thumbnail =
      !previous || frameComparisons.balanced(previous, current)
        ? screenThumbnail(current)
        : undefined;
    previous = current;
    return thumbnail;
  };

  const intervals = [];
  const audioSlots = [];
  const sampleTimes = [];
  let published = 0;
  let outstanding = 0;
  let maxPending = 0;
  try {
    await processFrame(frames[0]);
    const start = performance.now();
    let lastTick = start;
    const audio = setInterval(() => {
      const now = performance.now();
      intervals.push(now - lastTick);
      audioSlots.push(Math.round((now - start) / 20));
      lastTick = now;
    }, 20);
    try {
      for (let i = 0; i < 24; i++) {
        await delay(25);
        const started = performance.now();
        maxPending = Math.max(maxPending, ++outstanding);
        const result = await processFrame(frames[(i + 1) % frames.length]);
        outstanding--;
        if (result) published++;
        sampleTimes.push(performance.now() - started);
      }
      await delay(30);
    } finally {
      clearInterval(audio);
    }
    return {
      mode,
      sampleMs: percentiles(sampleTimes),
      audioIntervalMs: percentiles(intervals),
      audioTicks: audioSlots.length,
      missingAudioSlots: audioSlots.at(-1) - new Set(audioSlots).size,
      published,
      screenFramesDropped: sampleTimes.length - published,
      maxPending,
    };
  } finally {
    await processor?.close();
  }
}

for (const [width, height] of [
  [1920, 1080],
  [3840, 2160],
]) {
  const frames = [0, 1, 2].map((phase) => frame(width, height, phase));
  for (const mode of ['inline', 'worker']) {
    console.log(JSON.stringify({ width, height, ...(await measure(frames, mode)) }));
  }
}

async function measureInlineImages() {
  const { readFileSync } = await import('node:fs');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Worker } = await import('node:worker_threads');
  const directory = await mkdtemp(join(tmpdir(), 'qiyi-benchmark-images-'));
  const image = join(directory, 'synthetic.bin');
  try {
    await writeFile(image, Buffer.alloc(20 * 1024 * 1024));
    const images = Array.from({ length: 4 }, () => ({ path: image, mimeType: 'image/png' }));
    for (const mode of ['inline-cli', 'worker-cli']) {
      const spacing = [];
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        spacing.push(now - last);
        last = now;
      }, 20);
      try {
        await delay(45);
        const started = performance.now();
        const record = { type: 'prompt', message: 'fixture' };
        if (mode === 'inline-cli') {
          record.images = images.map(({ path, mimeType }) => ({
            type: 'image',
            data: readFileSync(path).toString('base64'),
            mimeType,
          }));
          JSON.stringify(record);
        } else {
          const worker = new Worker(
            new URL('../apps/ai/src/inline-agent-images.mjs', import.meta.url),
            {
              workerData: { record, images },
            },
          );
          await new Promise((resolve, reject) => {
            worker.once('message', resolve);
            worker.once('error', reject);
          });
          await worker.terminate();
        }
        const elapsed = performance.now() - started;
        await delay(45);
        console.log(
          JSON.stringify({
            mode,
            input: '4 x 20 MiB',
            elapsed,
            audioIntervalMs: percentiles(spacing),
          }),
        );
      } finally {
        clearInterval(timer);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await measureInlineImages();
