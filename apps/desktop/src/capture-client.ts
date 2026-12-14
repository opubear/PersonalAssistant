import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

const maxFrameBytes = 64 * 1024 * 1024;

export class CaptureClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private sequence = 0;
  private chunks: Buffer[] = [];
  private frameBytes = 0;
  private closing = false;
  private closeDeadline?: NodeJS.Timeout;
  readonly ended: Promise<void>;
  onEvent: (name: string, data: Record<string, unknown>) => void = () => {};
  onExit: (error: Error) => void = () => {};

  constructor(executable: string, directory: string, hotkey: boolean) {
    this.child = spawn(executable, ['--directory', directory, ...(hotkey ? [] : ['--no-hotkey'])], {
      cwd: directory, stdio: 'pipe', shell: false, env: { ...process.env, QIYI_NODE_EXECUTABLE: process.execPath },
    });
    this.ended = new Promise(resolve => this.child.once('close', () => resolve()));
    this.child.stdout.on('data', (data: Buffer) => this.consume(data));
    this.child.stderr.on('data', (data: Buffer) => process.stderr.write(data));
    this.child.stdin.on('error', error => this.terminate(error));
    this.child.once('error', error => this.terminate(error));
    this.child.once('close', code => {
      if (!this.closing) this.terminate(new Error(`截图服务已退出（${code}）`));
    });
  }
  request(method: string, params: unknown = {}): Promise<unknown> {
    if (this.closing || this.child.exitCode !== null || this.child.signalCode !== null)
      return Promise.reject(new Error('截图服务未连接'));
    const id = String(++this.sequence);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
        if (error) { this.pending.delete(id); reject(error); }
      });
    });
  }
  private consume(data: Buffer) {
    let start = 0;
    while ((!this.closing || this.closeDeadline) && start < data.length) {
      const newline = data.indexOf(10, start);
      const chunk = data.subarray(start, newline < 0 ? data.length : newline);
      this.frameBytes += chunk.length;
      if (this.frameBytes > maxFrameBytes) {
        this.terminate(new Error('截图服务响应过大'));
        return;
      }
      if (chunk.length) this.chunks.push(chunk);
      if (newline < 0) return;
      start = newline + 1;
      const line = (this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.frameBytes)).toString('utf8');
      this.chunks = [];
      this.frameBytes = 0;
      let value;
      try { value = JSON.parse(line); }
      catch { this.terminate(new Error('截图服务返回无效 JSON')); return; }
      if (value && typeof value.event === 'string') {
        if (this.closing) {
          if (value.event !== 'screenCleanupProgress') continue;
          this.closeDeadline?.refresh();
        }
        try { this.onEvent(value.event, value.data ?? {}); }
        catch (error) { console.error('处理截图服务事件失败', error); }
      } else if (this.closing) continue;
      else if (value && typeof value.id === 'string' && ('result' in value || typeof value.error?.message === 'string')) {
        const pending = this.pending.get(value.id);
        this.pending.delete(value.id);
        if (value.error) pending?.reject(new Error(value.error.message));
        else pending?.resolve(value.result);
      } else this.terminate(new Error('截图服务返回无效记录'));
    }
  }
  private seal(error: Error) {
    this.closing = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
  private terminate(error: Error) {
    if (this.closing) return;
    this.seal(error);
    this.chunks = [];
    this.frameBytes = 0;
    this.child.kill();
    this.onExit(error);
  }
  async close() {
    if (!this.closing) {
      this.seal(new Error('截图服务正在关闭'));
      this.child.stdin.end();
    }
    this.closeDeadline ??= setTimeout(() => this.child.kill('SIGKILL'), 4500);
    try {
      await this.ended;
    } finally {
      clearTimeout(this.closeDeadline);
      this.closeDeadline = undefined;
    }
  }
}
