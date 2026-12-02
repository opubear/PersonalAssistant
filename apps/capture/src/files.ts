import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export function atomicWrite(path: string, data: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** A rejected job never blocks subsequent work in this independent queue. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private count = 0;
  stopped = false;
  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('任务已停止；资料仍保留。'));
    if (this.count >= 20)
      return Promise.reject(new Error('等待任务已达 20 条，请稍后重试。资料已保存。'));
    this.count++;
    const result = this.tail
      .then(() => {
        if (this.stopped) throw new Error('任务已取消；资料仍保留。');
        return operation();
      })
      .finally(() => {
        this.count--;
      });
    this.tail = result.catch(() => {});
    return result;
  }
}
