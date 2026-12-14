import { Worker } from 'node:worker_threads';
import type { frameComparisons } from './screen-comparison.js';
import type { ScreenUpload } from './screen-regions.js';

export interface ProcessedFrame {
  thumbnail?: string;
  comparisonMs?: number;
  upload?: ScreenUpload;
}
export type ScreenWork =
  | { kind: 'sample'; comparison: keyof typeof frameComparisons; regional: boolean }
  | { kind: 'upload'; full: boolean };

export class ScreenFrameProcessor {
  private readonly worker = new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './screen-worker-dev.mjs' : './screen-worker.js',
      import.meta.url,
    ),
  );
  private pending?: PromiseWithResolvers<ProcessedFrame>;
  private failure?: Error;

  constructor() {
    this.worker.on('message', (result: ProcessedFrame & { error?: string }) => {
      const pending = this.pending;
      this.pending = undefined;
      if (result.error) pending?.reject(new Error(result.error));
      else pending?.resolve(result);
    });
    this.worker.on('error', (error) => this.fail(error));
    this.worker.on('exit', () => this.fail(new Error('屏幕图像处理已停止。')));
  }

  process(png: Buffer, comparison: keyof typeof frameComparisons, regional = false) {
    return this.run(png, { kind: 'sample', comparison, regional });
  }

  async prepareUpload(png: Buffer, full: boolean) {
    const result = await this.run(png, { kind: 'upload', full });
    if (!result.upload) throw new Error('屏幕图像处理未返回上传画面。');
    return result.upload;
  }

  private run(png: Buffer, work: ScreenWork): Promise<ProcessedFrame> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error('上一张画面仍在处理。'));
    const pending = Promise.withResolvers<ProcessedFrame>();
    this.pending = pending;
    try {
      // Copy exactly the live PNG bytes. Other views may share the original backing store.
      const bytes = Uint8Array.from(png);
      this.worker.postMessage({ png: bytes, work }, [bytes.buffer]);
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
