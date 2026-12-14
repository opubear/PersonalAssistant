import { execFile, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { ScreenCaptureEnded, type ScreenSource } from './screen-session.js';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWrite, messageOf } from './files.js';
import { maximumImageBytes, pngSignature } from './knowledge-store.js';
import { JsonlProcess, type JsonRecord } from '../../shared/src/jsonl-process.js';

export interface PlatformStatus {
  platform: string;
  captureSupported: boolean;
  captureMode: 'focusedWindow' | 'interactive' | 'unavailable';
  permissionMode: 'systemSettings' | 'onCapture' | 'none';
  accessibility: boolean;
  screenCapture: boolean;
  shortcutRegistered: boolean;
  shortcutLabel: string;
  shortcutError: string;
  message: string;
}
export interface ScreenshotReceipt {
  fileURL: string;
  appName: string;
  capturedAt: string;
  byteCount: number;
}
interface X11Window {
  window: string;
  appName: string;
}
export interface CapturePlatform {
  onShortcut: (receipt?: ScreenshotReceipt) => void;
  onWarning: (message: string) => void;
  onStatusChanged: (status: PlatformStatus) => void;
  initialize(hotkey: boolean): Promise<void>;
  status(): Promise<PlatformStatus>;
  requestPermission(kind: 'accessibility' | 'screenCapture'): Promise<PlatformStatus>;
  capture(signal?: AbortSignal): Promise<ScreenshotReceipt>;
  openScreen?(): ScreenSource;
  close(): Promise<void>;
}
const unavailable = (platform: string): PlatformStatus => ({
  platform,
  captureSupported: false,
  captureMode: 'unavailable',
  permissionMode: 'none',
  accessibility: false,
  screenCapture: false,
  shortcutRegistered: false,
  shortcutLabel: '',
  shortcutError: '',
  message: '',
});

export function capturePlatform(
  platform: string,
  directory: string,
  { linuxHelper, nativeHelper }: { linuxHelper: string; nativeHelper: string },
): CapturePlatform {
  if (platform === 'linux') return new LinuxPlatform(directory, linuxHelper);
  if (platform === 'darwin') return new MacOSPlatform(directory, nativeHelper);
  const message = `当前平台（${platform === 'win32' ? 'Windows' : platform}）未提供原生截图、快捷键和屏幕共享。`;
  const status = { ...unavailable(platform === 'win32' ? 'Windows' : platform), message };
  return {
    onShortcut() {},
    onWarning() {},
    onStatusChanged() {},
    async initialize() {},
    async status() {
      return { ...status };
    },
    async requestPermission() {
      throw new Error(message);
    },
    async capture() {
      throw new Error(message);
    },
    async close() {},
  };
}

export class LinuxPlatform implements CapturePlatform {
  onShortcut: (receipt?: ScreenshotReceipt) => void = () => {};
  onWarning = (_message: string) => {};
  onStatusChanged = (_status: PlatformStatus) => {};
  private value = unavailable('Linux');
  private usesX11 = false;
  private watcher?: JsonlProcess;
  private operations = new Map<AbortController, Promise<void>>();
  private screens = new Set<() => Promise<void>>();
  private busy = false;
  private closed = false;
  constructor(
    readonly directory: string,
    readonly helper: string,
  ) {}
  async initialize(hotkey: boolean) {
    try {
      await this.refreshStatus();
      if (hotkey && this.value.captureSupported && !this.closed) {
        const watcher = new JsonlProcess(this.helper, ['watch-shortcut'], this.directory);
        this.watcher = watcher;
        watcher.onEvent = (record) => {
          if (this.closed) return;
          if (record.error) watcher.fail(new Error(record.error));
          else if (record.event === 'warning') this.onWarning(record.message ?? '截图失败。');
          else if (record.event === 'shortcut') {
            if (!this.usesX11) this.onShortcut();
            else {
              try {
                const target = this.x11Window(record);
                void this.captureWindow(target).then(
                  (receipt) => this.onShortcut(receipt),
                  (error) => this.onWarning(messageOf(error)),
                );
              } catch (error) {
                this.onWarning(messageOf(error));
              }
            }
          } else if (record.event === 'ready') {
            this.value.shortcutRegistered = true;
            this.value.shortcutLabel = record.label ?? 'Ctrl+Alt+S';
            this.value.shortcutError = '';
            this.onStatusChanged({ ...this.value });
          }
        };
        watcher.onFailure = (error) => {
          if (this.closed) return;
          this.value.shortcutRegistered = false;
          this.value.shortcutError = error.message;
          this.onStatusChanged({ ...this.value });
        };
      }
    } catch (error) {
      this.value.message = messageOf(error);
    }
  }
  async status() {
    if (!this.closed) {
      try {
        await this.refreshStatus();
      } catch (error) {
        this.value.message = messageOf(error);
      }
    }
    return { ...this.value };
  }
  private async refreshStatus() {
    const info = await this.run(['status']);
    this.value = { ...this.value, ...info, platform: 'Linux' };
    this.usesX11 = info.captureBackend === 'x11';
  }
  async requestPermission(_kind: 'accessibility' | 'screenCapture') {
    if (!this.value.captureSupported) throw new Error(this.value.message);
    return this.status();
  }
  capture(signal?: AbortSignal): Promise<ScreenshotReceipt> {
    return this.captureWindow(undefined, signal);
  }
  openScreen(): ScreenSource {
    let stream: JsonlProcess | undefined;
    let failure: ScreenCaptureEnded | undefined;
    const close = async () => {
      this.screens.delete(close);
      failure ??= new ScreenCaptureEnded('屏幕共享已停止。');
      await stream?.close();
    };
    this.screens.add(close);
    return {
      capture: async (signal) => {
        signal.throwIfAborted();
        if (failure) throw failure;
        if (this.closed) throw new ScreenCaptureEnded('平台服务已停止。');
        if (!stream) {
          stream = new JsonlProcess(this.helper, ['share-screen'], this.directory);
          const connection = stream;
          connection.onEvent = (record) => {
            if (record.error) connection.fail(new Error(String(record.error)));
          };
          connection.onFailure = (error) => {
            failure ??= new ScreenCaptureEnded(error.message);
          };
        }
        try {
          const frame = await stream.rpc('frame', {}, 125_000);
          signal.throwIfAborted();
          return {
            png: frame.unchanged === true ? undefined : screenBytes(frame),
            comparisonMs: typeof frame.comparisonMs === 'number' ? frame.comparisonMs : undefined,
          };
        } catch (error) {
          throw failure ?? error;
        }
      },
      close,
    };
  }
  private x11Window(value: JsonRecord): X11Window {
    if (typeof value.window !== 'string' || !/^\d+$/.test(value.window))
      throw new Error('未找到聚焦窗口。');
    return {
      window: value.window,
      appName: typeof value.appName === 'string' ? value.appName : 'Window',
    };
  }
  private async captureWindow(
    target?: X11Window,
    signal?: AbortSignal,
  ): Promise<ScreenshotReceipt> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('平台服务已停止。');
    if (!this.value.captureSupported) throw new Error(this.value.message || '当前桌面不支持截图。');
    if (this.busy) throw new Error('正在截图，请稍后重试。');
    this.busy = true;
    const capturedAt = new Date().toISOString();
    try {
      let appName = this.value.captureMode === 'focusedWindow' ? '活动窗口' : '系统选择截图';
      let args = ['capture', '--desktop'];
      if (this.usesX11) {
        // Pin the X11 handle before the first await, as on macOS. Subsequent
        // focus changes must not redirect the capture to another window.
        const focus =
          target ??
          this.x11Window(
            this.decode(
              execFileSync(this.helper, ['focus'], {
                timeout: 5000,
                maxBuffer: 1024 * 1024,
                encoding: 'utf8',
              }),
            ),
          );
        appName = focus.appName;
        args = ['capture', '--window', focus.window];
      }
      const result = await this.run(args, signal);
      signal?.throwIfAborted();
      if (this.closed) throw new Error('截图已取消。');
      if (typeof result.png !== 'string') throw new Error('系统没有返回 PNG 截图。');
      const png = Buffer.from(result.png, 'base64');
      if (!png.subarray(0, 8).equals(pngSignature) || png.length > maximumImageBytes)
        throw new Error('截图格式无效或超过 20 MB。');
      if (typeof result.appName === 'string' && result.appName.trim()) appName = result.appName;
      const label =
        Array.from(appName.replace(/[^\p{L}\p{N}_-]/gu, '_'))
          .slice(0, 40)
          .join('') || 'Window';
      const path = join(
        this.directory,
        `${capturedAt.replace(/[:.]/g, '-')}_${label}_${randomUUID()}.png`,
      );
      atomicWrite(path, png);
      return { fileURL: pathToFileURL(path).href, appName, capturedAt, byteCount: png.length };
    } finally {
      this.busy = false;
    }
  }
  private decode(output: string): JsonRecord {
    const value = JSON.parse(output);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Linux 平台程序返回了无效结果。');
    if (value.error) throw new Error(String(value.error));
    return value;
  }
  private run(args: string[], signal?: AbortSignal): Promise<JsonRecord> {
    if (this.closed) return Promise.reject(new Error('平台服务已停止。'));
    const controller = new AbortController();
    let finish!: () => void;
    this.operations.set(
      controller,
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.helper,
        args,
        {
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
          timeout: args[0] === 'status' ? 5000 : 125_000,
          signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
          killSignal: 'SIGKILL',
        },
        (error, stdout, stderr) => {
          try {
            if (stdout.trim()) {
              const result = this.decode(stdout);
              if (!error) {
                resolve(result);
                return;
              }
            }
            throw new Error(
              error
                ? `Linux 平台程序失败：${error.message}\n${stderr.slice(-8192)}`
                : '平台程序没有返回结果。',
            );
          } catch (cause) {
            reject(cause);
          }
        },
      );
      child.once('close', () => {
        this.operations.delete(controller);
        finish();
      });
    });
  }
  async close() {
    this.closed = true;
    const operations = [...this.operations.values()];
    for (const operation of this.operations.keys()) operation.abort();
    this.value.shortcutRegistered = false;
    await Promise.all([
      ...operations,
      this.watcher?.close(),
      ...[...this.screens].map((close) => close()),
    ]);
  }
}

/** Only the macOS adapter launches Swift, and only for native desktop APIs. */
export class MacOSPlatform implements CapturePlatform {
  onShortcut: (receipt?: ScreenshotReceipt) => void = () => {};
  onWarning = (_message: string) => {};
  onStatusChanged = (_status: PlatformStatus) => {};
  private connection?: JsonlProcess;
  private screens = new Set<() => Promise<void>>();
  constructor(
    readonly directory: string,
    readonly executable: string,
  ) {}
  async initialize(hotkey: boolean) {
    const connection = new JsonlProcess(
      this.executable,
      ['--directory', this.directory, ...(hotkey ? [] : ['--no-hotkey'])],
      this.directory,
    );
    this.connection = connection;
    connection.onFailure = (error) =>
      this.onStatusChanged({ ...unavailable('macOS'), message: error.message });
    connection.onEvent = (record) => {
      if (record.event === 'captureRequested') this.onShortcut();
      if (record.event === 'captured') this.onShortcut(record.data as ScreenshotReceipt);
      if (record.event === 'warning')
        this.onWarning(record.data?.message ?? 'macOS 原生操作失败。');
      if (record.event === 'permissionsChanged') this.onStatusChanged(record.data);
    };
    await connection.rpc('initialize');
  }
  async status(): Promise<PlatformStatus> {
    if (!this.connection) throw new Error('macOS 原生服务未启动。');
    return (await this.connection.rpc('permissions/status')) as PlatformStatus;
  }
  async requestPermission(kind: 'accessibility' | 'screenCapture') {
    return (await this.connection!.rpc('permissions/request', { kind })) as PlatformStatus;
  }
  openScreen(): ScreenSource {
    let stream: JsonlProcess | undefined;
    let closed = false;
    let initialized: Promise<unknown> | undefined;
    let failure: ScreenCaptureEnded | undefined;
    const close = async () => {
      closed = true;
      this.screens.delete(close);
      await stream?.close();
    };
    this.screens.add(close);
    return {
      capture: async (signal) => {
        signal.throwIfAborted();
        if (failure) throw failure;
        if (closed) throw new ScreenCaptureEnded('屏幕共享已停止。');
        if (!stream) {
          // The screen-only helper can be terminated during a native snapshot
          // without closing the window screenshot and shortcut connection.
          stream = new JsonlProcess(
            this.executable,
            ['--directory', this.directory, '--no-hotkey'],
            this.directory,
          );
          stream.onFailure = (error) => {
            if (!closed) failure ??= new ScreenCaptureEnded(error.message);
          };
          initialized = stream.rpc('initialize').catch(async (error) => {
            failure ??= new ScreenCaptureEnded(messageOf(error));
            await close();
            throw failure;
          });
        }
        try {
          await initialized;
          signal.throwIfAborted();
          const result = await stream.rpc('screen/frame', {}, 30_000);
          signal.throwIfAborted();
          return { png: screenBytes(result) };
        } catch (error) {
          signal.throwIfAborted();
          if (failure) throw failure;
          const status = await stream.rpc('permissions/status').catch(() => undefined);
          signal.throwIfAborted();
          if (failure || closed || status?.screenCapture === false) throw new ScreenCaptureEnded(messageOf(error));
          throw error;
        }
      },
      close,
    };
  }
  async capture() {
    const result = await this.connection!.rpc('capture', {}, 125_000);
    fileURLToPath(result.fileURL);
    return result as ScreenshotReceipt;
  }
  async close() {
    await Promise.all([this.connection?.close(), ...[...this.screens].map((close) => close())]);
  }
}

function screenBytes(record: JsonRecord) {
  if (typeof record.png !== 'string' || record.png.length > Math.ceil(maximumImageBytes / 3) * 4)
    throw new Error('屏幕截图为空或超过 20 MB。');
  return Buffer.from(record.png, 'base64');
}
