import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// JSON is validated at the protocol's semantic boundaries; transport fields
// intentionally vary between Pi, JSON-RPC and native platform events.
export type JsonRecord = Record<string, any>;
export class JsonlProcess {
  onEvent: (record: JsonRecord) => void = () => {};
  onFailure: (error: Error) => void = () => {};
  readonly ended: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private pending = new Map<
    string,
    { resolve: (value: JsonRecord) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private fragments: Buffer[] = [];
  private lineBytes = 0;
  private diagnostics = '';
  private failure?: Error;
  private termination?: Promise<void>;

  constructor(executable: string, args: string[], directory: string, environment = process.env) {
    const extra = [
      join(homedir(), '.local/bin'),
      join(homedir(), '.cargo/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ];
    const inherited = (environment.PATH ?? '').split(delimiter);
    const path = [...inherited, ...extra.filter((value) => !inherited.includes(value))].join(
      delimiter,
    );
    const command = executable.startsWith('~/') ? join(homedir(), executable.slice(2)) : executable;
    this.child = spawn(command, args, {
      cwd: directory,
      env: { ...environment, PATH: path },
      shell: false,
      stdio: 'pipe',
      detached: process.platform !== 'win32',
    });
    const closed = new Promise<void>((resolve) => this.child.once('close', () => resolve()));
    this.ended = closed.then(() => this.terminate());
    // A launcher can exit before its descendants release inherited pipes.
    // Start cleanup at exit, but still drain stdout before rejecting requests.
    this.child.once('exit', () => {
      void this.terminate();
    });
    this.child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.diagnostics = (this.diagnostics + chunk.toString('utf8')).slice(-8192);
    });
    this.child.stdin.on('error', (error) => this.fail(error));
    this.child.once('error', (error: NodeJS.ErrnoException) =>
      this.fail(
        error.code === 'ENOENT'
          ? new Error(
              `找不到启动程序“${executable}”。请确认已安装，或在设置中修改启动程序和读图模型。`,
            )
          : error,
      ),
    );
    this.child.once('close', (code) => {
      this.fail(
        new Error(
          `子进程已退出（${code}）。${this.lineBytes ? '输出不完整。' : ''}\n${this.diagnostics}`,
        ),
      );
    });
  }
  async send(record: JsonRecord): Promise<void> {
    return this.write(JSON.stringify(record) + '\n');
  }
  private write(payload: string | Uint8Array): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) =>
      this.child.stdin.write(payload, (error) => {
        if (error) {
          this.fail(error);
          reject(error);
        } else resolve();
      }),
    );
  }
  async request(record: JsonRecord, timeout?: number): Promise<JsonRecord> {
    if (this.failure) return Promise.reject(this.failure);
    const id = randomUUID();
    return this.requestWire(id, JSON.stringify({ ...record, id }) + '\n', timeout);
  }
  requestWire(
    id: string,
    payload: string | Uint8Array,
    timeout = 30_000,
    onWritten?: () => void,
  ): Promise<JsonRecord> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('子进程响应超时，已停止会话。')), timeout);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      void this.write(payload)
        .then(onWritten)
        .catch((error) => this.fail(error));
    });
  }
  rpc(method: string, params: JsonRecord = {}, timeout?: number) {
    return this.request({ jsonrpc: '2.0', method, params }, timeout);
  }
  fail(cause: unknown) {
    if (this.failure) return;
    const error = cause instanceof Error ? cause : new Error(String(cause));
    this.failure = error;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.child.stdin.end();
    void this.terminate();
    this.onFailure(error);
  }
  private terminate(): Promise<void> {
    if (this.termination) return this.termination;
    const pid = this.child.pid;
    if (!pid) return Promise.resolve();
    const grouped = process.platform !== 'win32';
    const alive = () => {
      if (!grouped) return this.child.exitCode === null && this.child.signalCode === null;
      try {
        process.kill(-pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    };
    const signal = (value: NodeJS.Signals) => {
      try {
        if (grouped) process.kill(-pid, value);
        else this.child.kill(value);
      } catch {
        /* The process group may have exited between checks. */
      }
    };
    this.termination = new Promise<void>((resolve) => {
      signal('SIGTERM');
      const deadline = Date.now() + 2000;
      const check = () => {
        if (!alive()) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          signal('SIGKILL');
          resolve();
          return;
        }
        // Keep this timer referenced so host shutdown cannot abandon cleanup.
        setTimeout(check, 25);
      };
      check();
    });
    return this.termination;
  }
  async close() {
    this.fail(new Error('会话已停止。'));
    await this.ended;
  }
  private consume(chunk: Buffer) {
    // Screen frames can span hundreds of pipe reads. Assemble each JSON line
    // once instead of repeatedly copying and rescanning a growing PNG payload.
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      this.lineBytes += part.length;
      if (this.lineBytes > 32 * 1024 * 1024) {
        this.fail(new Error('子进程单条输出超过 32 MB。'));
        return;
      }
      if (part.length) this.fragments.push(part);
      if (newline < 0) return;
      const line = Buffer.concat(this.fragments, this.lineBytes).toString('utf8');
      this.fragments = [];
      this.lineBytes = 0;
      start = newline + 1;
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (!record || typeof record !== 'object' || Array.isArray(record))
          throw new Error('子进程输出了非 JSON 对象。');
        this.receive(record);
      } catch (error) {
        this.fail(error);
        return;
      }
    }
  }
  private receive(record: JsonRecord) {
    const reply =
      record.type === 'response' || 'result' in record || ('error' in record && !record.method);
    const request =
      reply && record.id !== undefined ? this.pending.get(String(record.id)) : undefined;
    if (!request) {
      this.onEvent(record);
      return;
    }
    this.pending.delete(String(record.id));
    clearTimeout(request.timer);
    if (record.error || record.success === false)
      request.reject(new Error(record.error?.message ?? 'Agent 拒绝了请求。'));
    else request.resolve(record.result ?? record.data ?? {});
  }
}
