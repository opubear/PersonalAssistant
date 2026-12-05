import { readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AssistantClient, HttpTransport } from '@qiyi/client';
import { AppError } from '@qiyi/contracts';
import type { Remote } from './publications.js';

const settings = z.object({ url: z.url(), token: z.string().min(32) }).strict();

/** Separate credentials from server/collector configuration; loading never connects. */
export class ServerConnection {
  private config?: z.infer<typeof settings>;
  private configurationError?: string;
  private readonly shutdown = new AbortController();
  readonly path: string;
  constructor(directory: string) {
    this.path = join(directory, 'server-connection.json');
    if (existsSync(this.path)) {
      try { this.config = this.validate(JSON.parse(readFileSync(this.path, 'utf8'))); }
      catch { this.configurationError = '服务器配置无效，请重新设置；原配置文件未修改。'; }
    }
  }
  private validate(input: unknown) {
    const config = settings.parse(input);
    return { ...config, url: this.normalizeUrl(config.url) };
  }
  private normalizeUrl(input: string) {
    let url: URL;
    try { url = new URL(input); }
    catch { throw new AppError('INVALID_SERVER', '请填写有效的服务器地址，例如 https://assistant.example.com'); }
    if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname))
      throw new AppError('INVALID_SERVER', '请填写服务器基础地址，不带路径、查询参数或账号');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      throw new AppError('INVALID_SERVER', '远程服务器必须使用 HTTPS，本机可使用 HTTP');
    return url.origin;
  }
  status() { return { configured: Boolean(this.config), url: this.config?.url ?? '', hasToken: Boolean(this.config?.token), error: this.configurationError }; }
  save(url: string, token: string) {
    const existing = this.config;
    const normalized = this.normalizeUrl(url);
    const config = settings.parse({ url: normalized, token: token || (normalized === existing?.url ? existing.token : '') });
    writeFileSync(this.path + '.tmp', JSON.stringify(config, null, 2), { mode: 0o600 });
    renameSync(this.path + '.tmp', this.path);
    this.config = config;
    this.configurationError = undefined;
    return this.status();
  }
  clear() { rmSync(this.path, { force: true }); this.config = undefined; this.configurationError = undefined; }
  cancelRequests() { this.shutdown.abort(new Error('桌面后端正在关闭，未确认的上传可手动重试')); }
  remote(): Remote {
    if (!this.config) throw new AppError('SERVER_NOT_CONFIGURED', '请先配置个人助手服务器；本地功能不受影响');
    const { url, token } = this.config;
    const fetcher: typeof fetch = (input, init) => fetch(input, {
      ...init, signal: AbortSignal.any([this.shutdown.signal, ...(init?.signal ? [init.signal] : [])]),
    });
    return { client: new AssistantClient(new HttpTransport(url + '/rpc', token, fetcher)), label: url,
      identity: createHash('sha256').update(url + '\0' + token).digest('hex') };
  }
}
