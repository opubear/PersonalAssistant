import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, memoryInputSchema, type Memory, type MemoryInput, type RpcParams } from '@qiyi/contracts';
import type { AssistantClient } from '@qiyi/client';
import { Store, assertRevision } from '../../server/src/store.js';

export type Remote = { client: AssistantClient; identity: string; label: string };
export type LocalAttachment = { mimeType: 'image/png' | 'image/jpeg' | 'text/plain'; data: Buffer };
type Publication = {
  id: string; memoryId: string; localRevision: number; target: string; targetLabel: string;
  memory: MemoryInput; attachment?: { path: string; digest: string; mimeType: LocalAttachment['mimeType']; size: number };
  previous?: { id: string; revision: number }; remoteBefore?: Memory;
  state: 'prepared' | 'sending' | 'failed' | 'uploaded'; error?: string; code?: string;
  preflightFailed?: boolean;
  remoteId?: string; remoteRevision?: number; createdAt: string;
};
const republishMessage = '服务器副本已删除。需要重新发布时，请新建一条本地记忆再上传。';
type PublicationStatus = { latest: Publication['state']; code: string | null; uploadedRevision?: number };

function snapshotBytes(asset: NonNullable<Publication['attachment']>) {
  let data: Buffer;
  try { data = readFileSync(asset.path); }
  catch { throw new AppError('INVALID_ASSET', '无法读取待上传原件，请重新生成预览'); }
  if (data.length !== asset.size || createHash('sha256').update(data).digest('hex') !== asset.digest)
    throw new AppError('INVALID_ASSET', '待上传原件发生变化，请重新生成预览');
  return data;
}

function canDiscard(value: Publication) {
  return value.state === 'prepared' || (value.state === 'failed' &&
    (value.preflightFailed || ['CONFLICT', 'NOT_FOUND', 'UPLOAD_DELETED'].includes(value.code ?? '')));
}

/** No background synchronization. A durable snapshot is sent only by commit(). */
export class Publications {
  private readonly db: DatabaseSync;
  private readonly active = new Set<string>();
  constructor(private readonly directory: string, private readonly memories: Store) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'publications.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS publications(id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS links(id TEXT PRIMARY KEY, source TEXT NOT NULL);');
    const existing = new Set(this.memories.list('memories').map(memory => memory.id));
    for (const value of this.list()) if (!existing.has(value.memoryId) && canDiscard(value)) this.discard(value);
    for (const { id } of this.db.prepare('SELECT id FROM links').all() as { id: string }[]) {
      if (!existing.has(id)) this.db.prepare('DELETE FROM links WHERE id=?').run(id);
    }
  }
  close() { this.db.close(); }
  link(id: string, source: string) { this.db.prepare('INSERT INTO links VALUES(?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source').run(id, source); }
  source(id: string): string | undefined { return (this.db.prepare('SELECT source FROM links WHERE id=?').get(id) as { source: string } | undefined)?.source; }
  assertIdle(id: string) { if (this.active.has(id)) throw new AppError('UPLOAD_BUSY', '这条记忆正在上传，请等待结果'); }
  private discard(value: Publication) {
    if (value.attachment) rmSync(value.attachment.path, { force: true });
    this.db.prepare('DELETE FROM publications WHERE id=?').run(value.id);
  }
  forgetMemory(id: string) {
    for (const value of this.history(id)) if (canDiscard(value)) this.discard(value);
    this.db.prepare('DELETE FROM links WHERE id=?').run(id);
  }
  list(): Publication[] { return (this.db.prepare('SELECT body FROM publications ORDER BY rowid DESC').all() as { body: string }[]).map(row => JSON.parse(row.body) as Publication); }
  private history(id: string): Publication[] {
    return (this.db.prepare("SELECT body FROM publications WHERE json_extract(body, '$.memoryId') = ? ORDER BY rowid DESC").all(id) as { body: string }[])
      .map(row => JSON.parse(row.body) as Publication);
  }
  private save(value: Publication) { this.db.prepare('INSERT INTO publications VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(value.id, JSON.stringify(value)); return value; }
  private need(id: string) {
    const row = this.db.prepare('SELECT body FROM publications WHERE id=?').get(id) as { body: string } | undefined;
    if (!row) throw new AppError('NOT_FOUND', '上传预览已失效，请重新选择');
    return JSON.parse(row.body) as Publication;
  }
  status(memory: Memory, target?: string): string {
    return this.describe(memory, this.statuses(target).get(memory.id));
  }
  memoryRows(memories: Memory[], target?: string) {
    const statuses = this.statuses(target);
    const sources = new Map((this.db.prepare('SELECT id, source FROM links').all() as { id: string; source: string }[])
      .map(row => [row.id, row.source]));
    return memories.map(memory => ({ ...memory, sourceId: sources.get(memory.id), storage: this.describe(memory, statuses.get(memory.id)) }));
  }
  private statuses(target?: string) {
    const result = new Map<string, PublicationStatus>();
    if (!target) return result;
    const rows = this.db.prepare(`
      SELECT json_extract(body, '$.memoryId') AS memoryId,
             json_extract(body, '$.state') AS state,
             json_extract(body, '$.code') AS code,
             json_extract(body, '$.localRevision') AS localRevision
        FROM publications WHERE json_extract(body, '$.target') = ? ORDER BY rowid DESC
    `).iterate(target) as Iterable<{ memoryId: string; state: Publication['state']; code: string | null; localRevision: number }>;
    for (const row of rows) {
      const current = result.get(row.memoryId) ?? { latest: row.state, code: row.code };
      if (row.state === 'uploaded') current.uploadedRevision ??= row.localRevision;
      result.set(row.memoryId, current);
    }
    return result;
  }
  private describe(memory: Memory, status?: PublicationStatus) {
    if (status?.code === 'UPLOAD_DELETED') return republishMessage;
    if (status?.latest === 'sending' || status?.latest === 'failed') return '上传未完成，可手动重试';
    if (status?.uploadedRevision === undefined) return '仅本地';
    return status.uploadedRevision === memory.revision ? '已上传此版本' : '本地有修改，未上传';
  }

  async prepare(id: string, revision: number, remote: Remote, attachment: () => Promise<LocalAttachment | undefined>) {
    this.assertIdle(id);
    this.active.add(id);
    try { return await this.prepareSnapshot(id, revision, remote, attachment); }
    finally { this.active.delete(id); }
  }

  private async prepareSnapshot(id: string, revision: number, remote: Remote, attachment: () => Promise<LocalAttachment | undefined>) {
    const currentMemory = () => {
      const current = this.memories.need('memories', id);
      assertRevision(current, revision);
      return current;
    };
    const memory = currentMemory();
    if (memory.status !== 'confirmed' || memory.evidenceStale)
      throw new AppError('UNCONFIRMED_MEMORY', '请先确认记忆及其依据');
    const history = this.history(id).filter(p => p.target === remote.identity);
    const last = history[0];
    // An uncertain network result must retry the exact operation, including
    // after restart or local edits. The UI previews that original snapshot.
    if (last?.code === 'UPLOAD_DELETED') throw new AppError('UPLOAD_DELETED', republishMessage, 409);
    if (last && !canDiscard(last) && last.state !== 'uploaded') {
      if (last.attachment) {
        const repair = await this.retryAssetBytes(last.attachment, attachment);
        currentMemory();
        if (repair) writeFileSync(last.attachment.path, repair, { mode: 0o600 });
      }
      return this.preview(last);
    }
    const published = history.find(p => p.state === 'uploaded');
    const remoteBefore = published?.remoteId ? await this.fetchPublished(remote, published.remoteId) : undefined;
    const original = await attachment();
    currentMemory();
    for (const obsolete of history.filter(canDiscard)) this.discard(obsolete);
    const requestId = randomUUID();
    let asset: Publication['attachment'];
    if (original) {
      if (!original.data.length || original.data.length > 20 * 1024 * 1024) throw new AppError('INVALID_ASSET', '原件超过 20 MiB 或为空');
      const path = join(this.directory, requestId + '.asset');
      writeFileSync(path, original.data, { flag: 'wx', mode: 0o600 });
      asset = { path, mimeType: original.mimeType, size: original.data.length, digest: createHash('sha256').update(original.data).digest('hex') };
    }
    const { category, title, content, summary, tags, confidence, status } = memory;
    const publication: Publication = {
      id: requestId, memoryId: id, localRevision: revision, target: remote.identity, targetLabel: remote.label,
      memory: memoryInputSchema.parse({ category, title, content, summary, tags, confidence, status }),
      attachment: asset, state: 'prepared', createdAt: new Date().toISOString(),
      ...(remoteBefore ? { previous: { id: remoteBefore.id, revision: remoteBefore.revision }, remoteBefore } : {}),
    };
    return this.preview(this.save(publication));
  }

  private async retryAssetBytes(asset: NonNullable<Publication['attachment']>, attachment: () => Promise<LocalAttachment | undefined>): Promise<Buffer | undefined> {
    try {
      snapshotBytes(asset);
      return undefined;
    }
    catch {
      // An earlier send may have succeeded. Restore only the exact frozen bytes.
      const original = await attachment();
      if (original?.mimeType !== asset.mimeType || original.data.length !== asset.size ||
          createHash('sha256').update(original.data).digest('hex') !== asset.digest)
        throw new AppError('INVALID_ASSET', '找不到校验一致的原件，无法重试这次上传');
      return original.data;
    }
  }

  private async fetchPublished(remote: Remote, id: string) {
    try { return await remote.client.call('memories.get', { id }); }
    catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') throw new AppError('UPLOAD_DELETED', republishMessage, 404);
      throw error;
    }
  }

  private preview(value: Publication) {
    return { id: value.id, memoryId: value.memoryId, localRevision: value.localRevision, memory: value.memory,
      target: value.targetLabel, previous: value.remoteBefore,
      retry: value.state !== 'prepared',
      attachment: value.attachment ? { mimeType: value.attachment.mimeType, size: value.attachment.size, path: value.attachment.path } : null };
  }

  async commit(id: string, remote: Remote): Promise<Memory> {
    const operation = this.need(id);
    if (operation.target !== remote.identity) throw new AppError('TARGET_CHANGED', '服务器配置已改变，请重新预览');
    this.assertIdle(operation.memoryId);
    if (operation.state === 'uploaded') return this.fetchPublished(remote, operation.remoteId!);
    if (operation.preflightFailed) throw new AppError('INVALID_ASSET', '待上传原件发生变化，请重新生成预览');
    if (operation.state === 'prepared') assertRevision(this.memories.need('memories', operation.memoryId), operation.localRevision);
    this.active.add(operation.memoryId);
    let sent = false;
    try {
      const payload: RpcParams<'memories.upload'> = { requestId: operation.id, memory: operation.memory, ...(operation.previous ? { previous: operation.previous } : {}) };
      if (operation.attachment) {
        const data = snapshotBytes(operation.attachment);
        payload.attachment = { mimeType: operation.attachment.mimeType, data: data.toString('base64') };
      }
      this.save({ ...operation, state: 'sending', error: undefined, code: undefined });
      sent = true;
      const result = await remote.client.call('memories.upload', payload);
      this.save({ ...operation, state: 'uploaded', remoteId: result.id, remoteRevision: result.revision });
      return result;
    } catch (error) {
      if (!sent && !canDiscard(operation)) throw error;
      const code = error instanceof AppError ? error.code : 'NETWORK_UNKNOWN';
      const deleted = code === 'UPLOAD_DELETED' || (sent && code === 'NOT_FOUND' && operation.previous);
      const failure = deleted ? new AppError('UPLOAD_DELETED', republishMessage, 409) : error;
      this.save({ ...operation, state: 'failed', error: failure instanceof Error ? failure.message : '上传失败',
        code: deleted ? 'UPLOAD_DELETED' : code, preflightFailed: !sent });
      throw failure;
    } finally { this.active.delete(operation.memoryId); }
  }
}
