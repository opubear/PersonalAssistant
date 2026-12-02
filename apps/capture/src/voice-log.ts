import { constants } from 'node:fs';
import { lstat, open, rename } from 'node:fs/promises';
import { join } from 'node:path';

export type VoiceDiagnostic = (
  event: string,
  fields?: Record<string, string | number | boolean | null>,
) => void;

const maxLogBytes = 1024 * 1024;
const maxPendingRecords = 128;
const appendFlags =
  constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

export class VoiceLog {
  private readonly path: string;
  private pending: Promise<void> = Promise.resolve();
  private queued = 0;
  private warned = false;

  constructor(directory: string) {
    this.path = join(directory, 'voice-debug.jsonl');
  }

  readonly record: VoiceDiagnostic = (event, fields) => {
    if (this.queued >= maxPendingRecords) return;
    const line =
      JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...fields, event }) + '\n';
    this.queued++;
    this.pending = this.pending
      .then(() => this.append(line))
      .catch(() => {
        if (this.warned) return;
        this.warned = true;
        process.stderr.write('无法写入语音诊断日志 voice-debug.jsonl。\n');
      })
      .finally(() => {
        this.queued--;
      });
  };

  flush() {
    return this.pending;
  }

  private async append(line: string) {
    const stats = await lstat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (stats && !stats.isFile()) throw new Error('语音诊断日志需要普通文件。');
    if (stats && stats.size + Buffer.byteLength(line) > maxLogBytes) {
      await rename(this.path, this.path + '.1').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    const file = await open(this.path, appendFlags, 0o600);
    try {
      await file.appendFile(line);
    } finally {
      await file.close();
    }
  }
}
