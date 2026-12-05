import { Worker } from 'node:worker_threads';
import type { frameComparisons } from './screen-comparison.js';

export class ScreenFrameProcessor {
  private readonly worker = new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './screen-worker-dev.mjs' : './screen-worker.js',
      import.meta.url,
    ),
  );
  private pending?: PromiseWithResolvers<string | undefined>;
  private failure?: Error;

  constructor() {
    this.worker.on('message', ({ thumbnail, error }) => {
      const pending = this.pending;
      this.pending = undefined;
      if (typeof error === 'string') pending?.reject(new Error(error));
      else pending?.resolve(thumbnail);
    });
    this.worker.on('error', (error) => this.fail(error));
    this.worker.on('exit', () => this.fail(new Error('屏幕图像处理已停止。')));
  }

  process(png: Buffer, comparison: keyof typeof frameComparisons) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error('上一张画面仍在处理。'));
    const pending = Promise.withResolvers<string | undefined>();
    this.pending = pending;
    try {
      // Copy exactly the live PNG bytes. Other views may share the original backing store.
      const bytes = Uint8Array.from(png);
      this.worker.postMessage({ png: bytes, comparison }, [bytes.buffer]);
    } catch (error) {
      this.pending = undefined;
      pending.reject(error);
    }
    return pending.promise;
  }

  private fail(error: Error) {
    this.failure ??= error;
    this.pending?.reject(error);
    this.pending = undefined;
  }

  async close() {
    this.fail(new Error('屏幕图像处理已停止。'));
    await this.worker.terminate();
  }
}
