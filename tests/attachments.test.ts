import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdapterRuntime } from '@qiyi/adapters/node';
import { AssistantClient, HttpTransport } from '@qiyi/client';
import { runJsonProcess, SshTransport } from '@qiyi/client/node';
import { maxMemoryAttachmentBytes, maxRpcBodyBytes } from '@qiyi/contracts';
import { createBridge } from '../apps/bridge/src/http.js';
import { createServer } from '../apps/server/src/http.js';
import { AssistantService } from '../apps/server/src/service.js';
import { Store } from '../apps/server/src/store.js';
import { MemoryCard, MemoryEditor } from '../apps/web/src/components.js';
import { memoryInput } from '../apps/web/src/models/memory.js';
import { AssistantContext, type AssistantState } from '../apps/web/src/state.js';
import { memory } from './helpers.js';

const token = 'fixture-for-attachment-tests-no-credentials';
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

test('an early SSH exit preserves its diagnostics or RPC error during a large stdin write', async () => {
  const payload = 'x'.repeat(4 * 1024 * 1024);
  await assert.rejects(runJsonProcess(process.execPath, ['-e',
    'process.stderr.write("authentication failed"); process.exitCode = 255',
  ], payload), { code: 'SSH_FAILED', message: /authentication failed/ });
  const reply = { ok: false, error: { code: 'BODY_TOO_LARGE', message: 'too large' } };
  const command = `console.log(${JSON.stringify(JSON.stringify(reply))}); process.exitCode = 1`;
  assert.deepEqual(await runJsonProcess(process.execPath, ['-e', command], payload, 5000, {
    request: Infinity, response: 1024, acceptRpcErrorOnExit: true,
  }), reply);
  await assert.rejects(runJsonProcess(process.execPath, ['-e', command], {}), { code: 'SSH_FAILED' });
});

test(
  'a maximum-sized attachment round trips through HTTP and Bridge backed by the SSH gateway',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'qiyi-rpc-attachment-'));
    const store = new Store(join(root, 'server.sqlite'));
    const backend = createServer(new AssistantService(store), token);
    try {
      await backend.listen({ host: '127.0.0.1', port: 0 });
      const address = backend.server.address();
      assert.ok(address && typeof address !== 'string');
      const direct = new AssistantClient(
        new HttpTransport(`http://127.0.0.1:${address.port}/rpc`, token),
      );
      const executable = join(root, 'test-ssh');
      const script = `#!/bin/sh
export ENV_FILE=/nonexistent/qiyi-test.env API_TOKEN=${token} SERVER_PORT=${address.port}
exec "${process.execPath}" --conditions=qiyi-source --import tsx apps/server/src/gateway.ts
`;
      await writeFile(executable, script, { mode: 0o700 });
      const ssh = new SshTransport({ host: 'fixture', command: 'fixture-command', executable });
      const bridge = await createBridge({
        port: 4311,
        mode: 'ssh',
        transport: ssh,
        runtime: new AdapterRuntime(direct, {
          deviceId: 'attachment-fixture',
          pollIntervalMs: 5000,
        }),
      });
      try {
        const bridged = new AssistantClient(
          new HttpTransport('http://127.0.0.1:4311/api/rpc', undefined, async (_url, init) => {
            const response = await bridge.inject({
              method: 'POST',
              url: '/api/rpc',
              payload: String(init?.body),
              headers: { host: '127.0.0.1:4311', 'content-type': 'application/json' },
            });
            return new Response(response.body, { status: response.statusCode });
          }),
        );
        for (const bytes of [
          maxMemoryAttachmentBytes - 1,
          maxMemoryAttachmentBytes,
          maxMemoryAttachmentBytes + 1,
          maxMemoryAttachmentBytes + 2,
        ]) {
          const sample = Buffer.alloc(bytes, 42);
          pngHeader.copy(sample);
          const upload = {
            requestId: randomUUID(),
            memory,
            attachment: {
              mimeType: 'image/png' as const,
              data: sample.toString('base64'),
            },
          };
          // The same request ID proves each entry point agrees about the bytes.
          if (bytes > maxMemoryAttachmentBytes) {
            if (bytes === maxMemoryAttachmentBytes + 2) {
              const reply = await ssh.request('memories.upload', upload);
              assert.equal((reply as { error: { code: string } }).error.code, 'VALIDATION_ERROR');
              continue;
            }
            for (const client of [direct, bridged])
              await assert.rejects(client.call('memories.upload', upload), {
                code: 'INVALID_ASSET',
              });
            continue;
          }
          const a = await direct.call('memories.upload', upload);
          const b = await bridged.call('memories.upload', upload);
          assert.equal(a.id, b.id);
          assert.equal(b.attachment?.size, bytes);
          const checksum = createHash('sha256').update(sample).digest('hex');
          for (const client of [direct, bridged]) {
            const result = await client.call('memories.attachment', { id: a.id });
            assert.equal(result.mimeType, 'image/png');
            assert.equal(
              createHash('sha256').update(result.data, 'base64').digest('hex'),
              checksum,
            );
          }
        }
        // Reject oversized JSON independently of the attachment's decoded length.
        const headers = {
          authorization: `Bearer ${token}`,
          host: '127.0.0.1:4311',
          'content-type': 'application/json',
        };
        for (const [server, url] of [
          [backend, '/rpc'],
          [bridge, '/api/rpc'],
        ] as const) {
          const reply = await server.inject({
            method: 'POST',
            url,
            headers,
            payload: ' '.repeat(maxRpcBodyBytes + 1),
          });
          assert.equal(reply.statusCode, 413);
          assert.match(reply.json().error.message, /32 MiB/);
        }
        await assert.rejects(ssh.request('snapshot.get', { excess: ' '.repeat(maxRpcBodyBytes) }), {
          code: 'BODY_TOO_LARGE',
          status: 413,
        });
      } finally {
        await bridge.close();
      }
    } finally {
      await backend.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('web memory cards display published summaries and provide explicit attachment access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qiyi-web-attachment-'));
  const store = new Store(join(root, 'server.sqlite'));
  const service = new AssistantService(store);
  const backend = createServer(service, token);
  const client = new AssistantClient({
    request: async (method, params) => ({
      ok: true,
      data: await service.dispatch({ method, params }),
    }),
  });
  try {
    const published = await client.call('memories.upload', {
      requestId: randomUUID(),
      memory: { ...memory, summary: '桌面发布的概述 <内容>' },
      attachment: { mimeType: 'text/plain', data: Buffer.from('sample text').toString('base64') },
    });
    const summaryOnly = await client.call('memories.upload', {
      requestId: randomUUID(),
      memory: { ...memory, summary: '仅发布概述' },
    });
    const old = await client.call('memories.create', memory);
    const snapshot = await client.call('snapshot.get', {});
    const state: AssistantState = {
      snapshot,
      local: null,
      busy: false,
      navigate() {},
      notify() {},
      confirm() {},
      mutate: async () => false,
      refresh: async () => {},
    };
    const render = (component: ReturnType<typeof createElement>) =>
      renderToStaticMarkup(createElement(AssistantContext.Provider, { value: state }, component));
    const card = (record: typeof published) =>
      render(createElement(MemoryCard, { memory: record, onEdit() {} }));
    assert.match(card(published), /桌面发布的概述 &lt;内容&gt;/);
    assert.match(card(published), /下载原件 · 文本 · 11 字节/);
    assert.match(card(summaryOnly), /仅发布概述/);
    assert.doesNotMatch(card(summaryOnly), /下载原件/);
    assert.doesNotMatch(card(old), /概述|下载原件/);
    assert.match(
      render(createElement(MemoryEditor, { memory: published, onClose() {} })),
      /编辑个人资料/,
    );
    for (const record of [published, summaryOnly, old]) {
      await client.call('memories.update', {
        ...memoryInput(record),
        id: record.id,
        revision: record.revision,
        title: '普通编辑',
      });
      const reopened = await client.call('memories.get', { id: record.id });
      assert.equal(reopened.title, '普通编辑');
      assert.equal(reopened.summary, record.summary);
      assert.deepEqual(reopened.attachment, record.attachment);
    }

    await unlink(join(store.assetDirectory!, published.attachment!.id));
    const missing = await backend.inject({
      method: 'POST',
      url: '/rpc',
      headers: { authorization: `Bearer ${token}` },
      payload: { method: 'memories.attachment', params: { id: published.id } },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'ATTACHMENT_NOT_FOUND');
    assert.match(missing.json().error.message, /原件文件已缺失/);
  } finally {
    await backend.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
