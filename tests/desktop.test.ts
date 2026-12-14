import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { AssistantClient, HttpTransport } from '@qiyi/client';
import type { Memory, MemoryInput } from '@qiyi/contracts';
import { DesktopController, type CaptureTransport } from '../apps/desktop/src/controller.js';
import { CaptureClient } from '../apps/desktop/src/capture-client.js';
import { Publications, type Remote } from '../apps/desktop/src/publications.js';
import { ServerConnection } from '../apps/desktop/src/server-connection.js';
import { Store } from '../apps/server/src/store.js';
import { AssistantService } from '../apps/server/src/service.js';
import { createServer } from '../apps/server/src/http.js';
import { memory } from './helpers.js';

const token = 'test-desktop-token-at-least-32-characters';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY6sAAAAASUVORK5CYII=', 'base64');
function fakeCapture(root: string, script: string) {
  const file = join(root, 'capture.cjs');
  writeFileSync(file, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
  return file;
}
class Capture implements CaptureTransport {
  calls: { method: string; params: unknown }[] = [];
  constructor(readonly picture: string) {}
  async request(method: string, params: unknown = {}) {
    this.calls.push({ method, params });
    if (method === 'initialize') return { protocolVersion: 1, directory: '/synthetic' };
    if (method === 'library/content') return { path: this.picture, item: { id: 'local-picture', mimeType: 'image/png', kind: 'image' } };
    return {};
  }
}

test('capture and reader configuration do not forward personal memory to the temporary reader', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-reader-context-'));
  const capture = new Capture(join(root, 'synthetic.png'));
  const desktop = new DesktopController(join(root, 'local'), capture);
  t.after(() => { desktop.close(); rmSync(root, { recursive: true, force: true }); });
  await desktop.dispatch('memory/save', { memory: { ...memory, content: 'PRIVATE_PERSONAL_CONTEXT' } });
  capture.calls.length = 0;
  await desktop.dispatch('capture', {});
  const configuration = { provider: 'codex', executable: 'codex', arguments: ['app-server'], basePrompt: '', reasoningEffort: 'low' };
  await desktop.dispatch('reader/configure', { configuration });
  assert.deepEqual(capture.calls, [{ method: 'capture', params: {} }, { method: 'reader/configure', params: { configuration } }]);
  await desktop.dispatch('chat/ask', { text: '关于我的偏好' });
  assert.equal(capture.calls[2]?.method, 'context/set');
  assert.ok(JSON.stringify(capture.calls[2]?.params).includes('PRIVATE_PERSONAL_CONTEXT'));
});

test('desktop startup, capture, chat, local edits and upload preview do not send data; commit sends only selected memory and original', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-desktop-'));
  const serverStore = new Store(join(root, 'server.sqlite'));
  const service = new AssistantService(serverStore);
  const app = createServer(service, token);
  let requests = 0;
  app.addHook('onRequest', async () => { requests++; });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const picture = join(root, 'source.png'); writeFileSync(picture, png);
  const capture = new Capture(picture);
  const desktop = new DesktopController(join(root, 'local'), capture);
  t.after(async () => { desktop.close(); await app.close(); serverStore.close(); rmSync(root, { recursive: true, force: true }); });
  await desktop.dispatch('server/configure', { url: address, token });
  await desktop.dispatch('initialize', {});
  const first = await desktop.dispatch('memory/save', { memory: { ...memory, content: 'LOCAL_SELECTED', summary: '只上传这一条' }, sourceId: 'local-picture' }) as Memory;
  await desktop.dispatch('memory/save', { memory: { ...memory, content: 'NEVER_UPLOAD' } });
  await desktop.dispatch('capture', {});
  await desktop.dispatch('chat/ask', { text: 'PRIVATE_QUESTION' });
  assert.equal(requests, 0);
  assert.ok(JSON.stringify(capture.calls).includes('LOCAL_SELECTED'));
  const preview = await desktop.dispatch('upload/prepare', { id: first.id, revision: first.revision }) as { id: string; attachment: { size: number } };
  assert.equal(preview.attachment.size, png.length);
  assert.equal(requests, 0);
  assert.equal(serverStore.list('memories').length, 0);
  const uploaded = await desktop.dispatch('upload/commit', { id: preview.id }) as Memory;
  assert.equal(requests, 1);
  assert.equal(serverStore.list('memories').length, 1);
  assert.equal(uploaded.content, 'LOCAL_SELECTED'); assert.equal(uploaded.summary, '只上传这一条');
  assert.deepEqual(readFileSync(join(root, 'assets', uploaded.attachment!.id)), png);
  assert.ok(!JSON.stringify(serverStore.list('memories')).includes('NEVER_UPLOAD'));
  await desktop.dispatch('memory/save', { id: first.id, revision: first.revision, memory: { ...memory, content: 'LOCAL_EDIT_ONLY' } });
  assert.equal(requests, 1);
  assert.equal(serverStore.need('memories', uploaded.id).content, 'LOCAL_SELECTED');
  const rows = await desktop.dispatch('memory/list', {}) as { id: string; storage: string }[];
  assert.equal(rows.find(row => row.id === first.id)?.storage, '本地有修改，未上传');
  const remoteAsset = await desktop.dispatch('server/attachment', { id: uploaded.id }) as { data: string };
  assert.deepEqual(Buffer.from(remoteAsset.data, 'base64'), png);
  await desktop.dispatch('server/delete', { id: uploaded.id, revision: uploaded.revision });
  assert.equal(serverStore.list('memories').length, 0);
  assert.equal(existsSync(join(root, 'assets', uploaded.attachment!.id)), false);
  assert.equal(desktop.store.list('memories').length, 2);
  await assert.rejects(desktop.dispatch('upload/prepare', { id: first.id, revision: 2 }), /请新建一条本地记忆再上传/);
});

test('a locally damaged preflight snapshot is rebuilt after restart and confirmed under a new request ID', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-damaged-snapshot-'));
  const local = new Store(join(root, 'local.sqlite'));
  const server = new Store(join(root, 'remote.sqlite'));
  const remoteService = new AssistantService(server);
  const calls: unknown[] = [];
  const remote: Remote = { identity: 'server', label: 'server', client: new AssistantClient({
    request: async (method, params) => {
      calls.push(params);
      return { ok: true, data: await remoteService.dispatch({ method, params }) };
    },
  }) };
  let publications = new Publications(join(root, 'uploads'), local);
  t.after(() => { publications.close(); local.close(); server.close(); rmSync(root, { recursive: true, force: true }); });
  const saved = await new AssistantService(local).dispatch({ method: 'memories.create', params: memory }) as Memory;
  const original = async () => ({ mimeType: 'image/png' as const, data: png });
  const preview = await publications.prepare(saved.id, saved.revision, remote, original);
  writeFileSync(preview.attachment!.path, 'corrupt');
  await assert.rejects(publications.commit(preview.id, remote), { code: 'INVALID_ASSET' });
  assert.equal(calls.length, 0);
  publications.close();
  publications = new Publications(join(root, 'uploads'), local);
  const replacement = await publications.prepare(saved.id, saved.revision, remote, original);
  assert.notEqual(replacement.id, preview.id);
  assert.equal(replacement.retry, false);
  assert.equal(existsSync(preview.attachment!.path), false);
  assert.deepEqual(readFileSync(replacement.attachment!.path), png);
  assert.equal(calls.length, 0);
  const uploaded = await publications.commit(replacement.id, remote);
  assert.deepEqual(readFileSync(join(root, 'assets', uploaded.attachment!.id)), png);
  assert.equal(calls.length, 1);
});

test('an uncertain upload is not retried on restart; explicit retry reuses exact content and request ID', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-retry-'));
  const local = new Store(join(root, 'local.sqlite'));
  const server = new Store(join(root, 'remote.sqlite'));
  const localService = new AssistantService(local), remoteService = new AssistantService(server);
  let calls = 0, loseReply = true;
  const remote: Remote = { identity: 'one-server', label: 'https://example.test', client: new AssistantClient({
    request: async (method, params) => {
      calls++;
      const data = await remoteService.dispatch({ method, params });
      if (loseReply) { loseReply = false; throw new Error('connection lost after commit'); }
      return { ok: true, data };
    },
  }) };
  let publications = new Publications(join(root, 'uploads'), local);
  t.after(() => { publications.close(); local.close(); server.close(); rmSync(root, { recursive: true, force: true }); });
  const saved = await localService.dispatch({ method: 'memories.create', params: memory }) as Memory;
  const preview = await publications.prepare(saved.id, saved.revision, remote, async () => ({ mimeType: 'image/png', data: png }));
  await assert.rejects(publications.commit(preview.id, remote), /connection lost/);
  await localService.dispatch({ method: 'memories.update', params: { ...memory, id: saved.id, revision: saved.revision, content: '未授权的新内容' } });
  publications.close(); publications = new Publications(join(root, 'uploads'), local);
  assert.equal(calls, 1);
  const retry = await publications.prepare(saved.id, 2, remote, async () => { throw new Error('must use frozen original'); });
  assert.equal(retry.id, preview.id); assert.equal(retry.retry, true);
  assert.equal(retry.memory.content, memory.content);
  rmSync(retry.attachment!.path);
  await assert.rejects(publications.commit(retry.id, remote), { code: 'INVALID_ASSET' });
  await assert.rejects(publications.prepare(saved.id, 2, remote,
    async () => ({ mimeType: 'image/png', data: Buffer.from('changed') })), /找不到校验一致的原件/);
  const restored = await publications.prepare(saved.id, 2, remote,
    async () => ({ mimeType: 'image/png', data: png }));
  assert.equal(restored.id, retry.id);
  assert.deepEqual(readFileSync(restored.attachment!.path), png);
  assert.equal(calls, 1);
  const result = await publications.commit(retry.id, remote);
  assert.equal(calls, 2); assert.equal(server.list('memories').length, 1);
  assert.deepEqual(readFileSync(join(root, 'assets', result.attachment!.id)), png);
  assert.equal(publications.status(local.need('memories', saved.id), remote.identity), '本地有修改，未上传');
});

test('local deletion reclaims disposable snapshots and links, while unresolved uploads and receipts survive restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-forget-snapshot-'));
  const picture = join(root, 'picture.png');
  writeFileSync(picture, png);
  const capture = new Capture(picture);
  const directory = join(root, 'desktop');
  let desktop = new DesktopController(directory, capture);
  const server = new Store(join(root, 'server.sqlite'));
  const service = new AssistantService(server);
  let mode = 'success';
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const remote: Remote = { identity: 'test', label: 'test', client: new AssistantClient({
    request: async (method, params) => {
      if (mode === 'hold') { await held; throw new Error('lost reply'); }
      return { ok: true, data: await service.dispatch({ method, params }) };
    },
  }) };
  t.after(() => { desktop.close(); server.close(); rmSync(root, { recursive: true, force: true }); });
  const create = () => desktop.dispatch('memory/save', { memory, sourceId: 'local-picture' }) as Promise<Memory>;
  const prepare = (saved: Memory) => desktop.publications.prepare(saved.id, saved.revision, remote,
    async () => ({ mimeType: 'image/png', data: png }));
  const remove = (saved: Memory) => desktop.dispatch('memory/delete', { id: saved.id, revision: saved.revision });
  const prepared = await create(), damaged = await create(), uploaded = await create(), unknown = await create();
  const preparedPreview = await prepare(prepared), damagedPreview = await prepare(damaged);
  const uploadedPreview = await prepare(uploaded), unknownPreview = await prepare(unknown);
  writeFileSync(damagedPreview.attachment!.path, 'corrupt');
  await assert.rejects(desktop.publications.commit(damagedPreview.id, remote), { code: 'INVALID_ASSET' });
  await desktop.publications.commit(uploadedPreview.id, remote);
  mode = 'hold';
  const pending = desktop.publications.commit(unknownPreview.id, remote);
  await assert.rejects(remove(unknown), { code: 'UPLOAD_BUSY' });
  release();
  await assert.rejects(pending, /lost reply/);
  await remove(prepared);
  // Simulate interruption after local SQLite committed deletion, before upload cleanup.
  await desktop.local.dispatch({ method: 'memories.delete', params: { id: damaged.id, revision: damaged.revision } });
  await remove(uploaded);
  await remove(unknown);
  desktop.close();
  desktop = new DesktopController(directory, capture);
  for (const saved of [prepared, damaged, uploaded, unknown]) assert.equal(desktop.publications.source(saved.id), undefined);
  assert.deepEqual(desktop.publications.list().map(value => value.id), [unknownPreview.id, uploadedPreview.id]);
  for (const preview of [preparedPreview, damagedPreview]) assert.equal(existsSync(preview.attachment!.path), false);
  for (const preview of [uploadedPreview, unknownPreview]) assert.equal(existsSync(preview.attachment!.path), true);
  assert.deepEqual(readFileSync(picture), png);
  desktop.publications.forgetMemory(prepared.id);
  mode = 'success';
  await desktop.publications.commit(unknownPreview.id, remote);
  assert.equal(server.list('memories').length, 2);
});

test('pending previews cannot create or replace snapshots after the memory is deleted or edited', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-preview-race-'));
  const path = join(root, 'source.png');
  writeFileSync(path, png);
  const desktop = new DesktopController(root, new Capture(path));
  t.after(() => { desktop.close(); rmSync(root, { recursive: true, force: true }); });
  const remote: Remote = { identity: 'server', label: 'server', client: new AssistantClient({
    request: async () => { throw new Error('unexpected remote call'); },
  }) };
  const original = { mimeType: 'image/png' as const, data: png };
  const create = () => desktop.dispatch('memory/save', { memory, sourceId: 'local-picture' }) as Promise<Memory>;
  const first = await create();
  let release!: (value: typeof original) => void;
  const delayed = () => new Promise<typeof original>(resolve => { release = resolve; });
  const preparing = desktop.publications.prepare(first.id, first.revision, remote, delayed);
  await assert.rejects(desktop.publications.prepare(first.id, first.revision, remote, delayed), { code: 'UPLOAD_BUSY' });
  await assert.rejects(desktop.dispatch('memory/delete', { id: first.id, revision: first.revision }), { code: 'UPLOAD_BUSY' });
  // A write directly against the local service bypasses the controller's in-process lock.
  await desktop.local.dispatch({ method: 'memories.delete', params: { id: first.id, revision: first.revision } });
  desktop.publications.forgetMemory(first.id);
  release(original);
  await assert.rejects(preparing, { code: 'NOT_FOUND' });
  assert.deepEqual(desktop.publications.list(), []);
  assert.deepEqual(readdirSync(join(root, 'uploads')).filter(file => file.endsWith('.asset')), []);

  const second = await create();
  const prior = await desktop.publications.prepare(second.id, second.revision, remote, async () => original);
  const replacing = desktop.publications.prepare(second.id, second.revision, remote, delayed);
  const next = await desktop.local.dispatch({
    method: 'memories.update', params: { ...memory, id: second.id, revision: second.revision, title: 'revised' },
  }) as Memory;
  release(original);
  await assert.rejects(replacing, { code: 'CONFLICT' });
  assert.deepEqual(desktop.publications.list().map(item => item.id), [prior.id]);
  assert.equal(existsSync(prior.attachment!.path), true);
  const updated = await desktop.publications.prepare(next.id, next.revision, remote, async () => original);
  assert.equal(updated.memory.title, 'revised');
  assert.deepEqual(desktop.publications.list().map(item => item.id), [updated.id]);
  assert.equal(existsSync(prior.attachment!.path), false);
});

test('memory list uses a fixed number of SQL queries and preserves target-specific status after reopening', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-desktop-list-'));
  const capture = new Capture(join(root, 'unused.png'));
  let desktop = new DesktopController(root, capture);
  const server = new Store(join(root, 'server.sqlite')), service = new AssistantService(server);
  let mode = 'success';
  t.after(() => { desktop.close(); server.close(); rmSync(root, { recursive: true, force: true }); });
  const connection = { url: 'https://qiyi.example.test', token };
  await desktop.dispatch('server/configure', connection);
  const remote: Remote = { ...desktop.connection.remote(), client: new AssistantClient({
    request: async (method, params) => {
      if (mode === 'fail') throw new Error('offline');
      return { ok: true, data: await service.dispatch({ method, params }) };
    },
  }) };
  const create = () => desktop.dispatch('memory/save', { memory }) as Promise<Memory>;
  const published = await create(), edited = await create(), failed = await create(), other = await create();
  for (const saved of [published, edited, failed, other]) {
    mode = saved === failed ? 'fail' : 'success';
    const destination = saved === other ? { ...remote, identity: 'another-target' } : remote;
    const preview = await desktop.publications.prepare(saved.id, saved.revision, destination, async () => undefined);
    const result = desktop.publications.commit(preview.id, destination);
    if (saved === failed) await assert.rejects(result, /offline/);
    else await result;
  }
  await desktop.dispatch('memory/save', { id: edited.id, revision: edited.revision, memory });
  const query = t.mock.method(DatabaseSync.prototype, 'prepare');
  const expected = new Map([[published.id, '已上传此版本'], [edited.id, '本地有修改，未上传'],
    [failed.id, '上传未完成，可手动重试'], [other.id, '仅本地']]);
  const list = async () => {
    query.mock.resetCalls();
    const rows = await desktop.dispatch('memory/list', {}) as { id: string; storage: string }[];
    for (const row of rows) assert.equal(row.storage, expected.get(row.id) ?? '仅本地');
    return query.mock.callCount();
  };
  assert.equal(await list(), 3);
  for (let i = 0; i < 20; i++) await create();
  assert.equal(await list(), 3);
  desktop.close();
  desktop = new DesktopController(root, capture);
  assert.equal(await list(), 3);
});

test('preview binds revision and destination; old previews and unconfirmed memories cannot upload', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-preview-'));
  const local = new Store(join(root, 'local.sqlite')); const service = new AssistantService(local);
  const publications = new Publications(join(root, 'uploads'), local);
  let calls = 0;
  const remote: Remote = { identity: 'first', label: 'https://one.test', client: new AssistantClient({ request: async () => { calls++; throw new Error('must not send'); } }) };
  t.after(() => { publications.close(); local.close(); rmSync(root, { recursive: true, force: true }); });
  const saved = await service.dispatch({ method: 'memories.create', params: memory }) as Memory;
  const first = await publications.prepare(saved.id, 1, remote, async () => undefined);
  const second = await publications.prepare(saved.id, 1, remote, async () => undefined);
  await assert.rejects(publications.commit(first.id, remote), { code: 'NOT_FOUND' });
  await assert.rejects(publications.commit(second.id, { ...remote, identity: 'other-server' }), { code: 'TARGET_CHANGED' });
  await service.dispatch({ method: 'memories.update', params: { ...memory, id: saved.id, revision: 1, status: 'proposed' } });
  await assert.rejects(publications.commit(second.id, remote), { code: 'CONFLICT' });
  await assert.rejects(publications.prepare(saved.id, 2, remote, async () => undefined), { code: 'UNCONFIRMED_MEMORY' });
  assert.equal(calls, 0);
});

test('server uploads preserve human edits, reject conflicts and invalid attachments, and never resurrect deleted copies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-upload-server-'));
  const store = new Store(join(root, 'server.sqlite')); const service = new AssistantService(store);
  const client = new AssistantClient({ request: async (method, params) => ({ ok: true, data: await service.dispatch({ method, params }) }) });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const input = { requestId: randomUUID(), memory, attachment: { mimeType: 'image/png' as const, data: png.toString('base64') } };
  const created = await client.call('memories.upload', input);
  const updated = await client.call('memories.update', { ...memory, id: created.id, revision: created.revision, content: '服务器人工修改' });
  assert.equal((await client.call('memories.upload', input)).content, updated.content);
  await assert.rejects(client.call('memories.upload', { ...input, memory: { ...memory, content: '改变重试内容' } }), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(client.call('memories.upload', { ...input, requestId: randomUUID(), previous: { id: created.id, revision: 1 } }), { code: 'CONFLICT' });
  await assert.rejects(client.call('memories.upload', { ...input, requestId: randomUUID(), attachment: { mimeType: 'image/png', data: Buffer.from('not a picture').toString('base64') } }), { code: 'INVALID_ASSET' });
  assert.equal(store.list('memories').length, 1);
  await client.call('memories.delete', { id: created.id, revision: updated.revision });
  await assert.rejects(client.call('memories.upload', input), { code: 'UPLOAD_DELETED' });
  assert.equal(store.list('memories').length, 0);
});

test('corrupt or missing server settings keep local storage available; credentials are not returned', t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'server-connection.json'), 'broken');
  const settings = new ServerConnection(root);
  assert.equal(settings.status().configured, false);
  assert.equal(readFileSync(settings.path, 'utf8'), 'broken');
  assert.throws(() => settings.save('地址没有协议', token), { code: 'INVALID_SERVER' });
  assert.throws(() => settings.save('http://example.com', token), { code: 'INVALID_SERVER' });
  settings.save('https://example.com', token);
  assert.ok(!JSON.stringify(settings.status()).includes(token));
  settings.clear(); assert.equal(existsSync(settings.path), false);
});

test('capture IPC reads a chunked 4 MiB frame and seals the connection on the first bad frame', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-capture-ipc-'));
  const fake = fakeCapture(root, `
    require('node:readline').createInterface({input: process.stdin}).on('line', async line => {
      const {id, method} = JSON.parse(line);
      if (method === 'bad') {
        process.stdout.write('bad JSON\\n{"event":"afterBad"}\\n');
        return;
      }
      process.stdout.write('{"id":"' + id + '","result":"');
      for (let n = 0; n < 512; n++)
        if (!process.stdout.write('a'.repeat(8192))) await require('node:events').once(process.stdout, 'drain');
      process.stdout.write('"}\\n');
    });
  `);
  const client = new CaptureClient(fake, root, false);
  t.after(async () => { await client.close(); rmSync(root, { recursive: true, force: true }); });
  let exits = 0, events = 0;
  client.onExit = () => exits++;
  client.onEvent = () => events++;
  assert.equal((await client.request('large') as string).length, 4 * 1024 * 1024);
  await assert.rejects(client.request('bad'), /无效 JSON/);
  await assert.rejects(client.request('afterBad'), /未连接/);
  await client.ended;
  assert.equal(exits, 1);
  assert.equal(events, 0);
});

test('desktop shutdown lets the API reader finish every batch of slow screen-file deletions', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-screen-cleanup-'));
  const picture = join(root, 'frame.png');
  const deleted = join(root, 'deleted.jsonl');
  const mock = join(root, 'mock-fetch.mjs');
  writeFileSync(picture, png);
  writeFileSync(mock, `
    import { appendFileSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    let uploads = 0;
    globalThis.fetch = async (url, { method, signal }) => {
      if (method === 'DELETE') {
        await setTimeout(1800, undefined, { signal });
        appendFileSync(${JSON.stringify(deleted)}, JSON.stringify(url.split('/').at(-1)) + '\\n');
        return Response.json({ deleted: true });
      }
      if (url.endsWith('/files')) return Response.json({ id: 'file-' + ++uploads });
      if (url.endsWith('/responses')) return Response.json({ status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: 'synthetic screen' }] },
      ] });
      throw new Error('Unexpected model request');
    };
  `);
  const fixture = join(root, 'capture.mjs');
  writeFileSync(fixture, `
    import { createInterface } from 'node:readline';
    import { WorkerApiConversation } from ${JSON.stringify(new URL('../apps/ai/src/worker-api-conversation.ts', import.meta.url).href)};
    process.env.QIYI_OPENAI_API_KEY = 'fixture';
    const emit = (record) => process.stdout.write(JSON.stringify(record) + '\\n');
    const session = new WorkerApiConversation('openai', '');
    createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id } = JSON.parse(line);
      await session.start();
      const image = { path: ${JSON.stringify(picture)}, mimeType: 'image/png' };
      for (const [screenFrame, count] of [['full', 1], ['regions', 6], ['regions', 6], ['regions', 6]]) {
        await session.respond({ text: 'synthetic screen', screenFrame, images: Array(count).fill(image) });
      }
      emit({ id, result: 'uploaded' });
    }).once('close', async () => {
      session.onScreenCleanupProgress = () => emit({ event: 'screenCleanupProgress', data: {} });
      await session.close();
    });
  `);
  const fake = join(root, 'capture');
  const command = [process.execPath, '--import', import.meta.resolve('tsx'), '--import', pathToFileURL(mock).href, fixture]
    .map(argument => "'" + argument.replaceAll("'", "'\\''") + "'").join(' ');
  writeFileSync(fake, `#!/bin/sh\nexec ${command}\n`, { mode: 0o700 });
  const client = new CaptureClient(fake, root, false);
  t.after(async () => { await client.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(await client.request('prepare'), 'uploaded');
  await client.close();
  const removed = readFileSync(deleted, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(removed.sort(), Array.from({ length: 19 }, (_, i) => `file-${i + 1}`).sort());
});

test('desktop shutdown cancels an in-flight RPC once and closes both temporary WAL databases', { timeout: 7000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'qiyi-desktop-shutdown-'));
  const fake = fakeCapture(root, `
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {id, method} = JSON.parse(line);
      if (method !== 'voice/status') process.stdout.write(JSON.stringify({id, result:{}}) + '\\n');
    });
  `);
  const child = spawn(process.execPath, ['--import', 'tsx', '--conditions=qiyi-source', 'apps/desktop/src/main.ts',
    '--directory', root, '--capture-backend', fake, '--no-hotkey']);
  t.after(() => { child.kill(); rmSync(root, { recursive: true, force: true }); });
  const closed = once(child, 'close');
  const records: { id?: string; event?: string; data?: {message: string}; error?: {message: string};
    result?: {id: string; revision: number} }[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => records.push(JSON.parse(line)));
  const send = (id: string, method: string, params = {}) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  send('save', 'memory/save', { memory });
  await once(lines, 'line');
  assert.equal(records[0]?.id, 'save');
  assert.equal(records[0]?.error, undefined);
  const server = createHttpServer();
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  send('configure', 'server/configure', { url: `http://127.0.0.1:${address.port}`, token });
  await once(lines, 'line');
  assert.equal(records[1]?.id, 'configure');
  const saved = records[0]!.result!;
  send('prepare', 'upload/prepare', { id: saved.id, revision: saved.revision });
  await once(lines, 'line');
  assert.equal(records[2]?.id, 'prepare');
  const preview = records[2]!.result!;
  const arrived = once(server, 'request');
  send('upload', 'upload/commit', { id: preview.id });
  const [uploadRequest] = await arrived;
  uploadRequest.resume(); // Leave the request unresolved until the child aborts it.
  const captureIds = Array.from({ length: 63 }, (_, i) => `pending-${i}`);
  for (const id of captureIds) send(id, 'voice/status');
  send(captureIds[0]!, 'shutdown');
  send('over-limit', 'voice/status');
  send('end', 'shutdown');
  const [code] = await closed;
  assert.equal(code, 0);
  assert.deepEqual(records.flatMap(record => record.id ? [record.id] : []).sort(),
    ['configure', 'end', 'over-limit', 'prepare', 'save', 'upload', ...captureIds].sort());
  assert.match(records.find(record => record.event === 'warning')?.data?.message ?? '', /重复请求 ID/);
  assert.match(records.find(record => record.id === 'over-limit')?.error?.message ?? '', /等待请求过多/);
  assert.equal(records.find(record => record.id === 'end')?.error, undefined);
  for (const id of captureIds) assert.match(records.find(record => record.id === id)?.error?.message ?? '', /正在关闭/);
  assert.match(records.find(record => record.id === 'upload')?.error?.message ?? '', /正在关闭/);
  for (const file of ['local.sqlite', 'uploads/publications.sqlite']) {
    const db = new DatabaseSync(join(root, 'personal-local', file));
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    db.close();
  }
  const store = new Store(join(root, 'personal-local', 'local.sqlite'));
  assert.equal(store.list('memories').length, 1);
  const uploads = new Publications(join(root, 'personal-local', 'uploads'), store);
  assert.deepEqual(uploads.list().map(({ id, state, code }) => ({ id, state, code })),
    [{ id: preview.id, state: 'failed', code: 'NETWORK_UNKNOWN' }]);
  uploads.close();
  store.close();
});
