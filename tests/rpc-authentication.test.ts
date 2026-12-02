import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from '../apps/server/src/http.js';
import { fixture } from './helpers.js';

const adminToken = 'synthetic-admin-token-at-least-32-characters';
const mcpToken = 'synthetic-mcp-token-at-least-32-characters';

test('management RPC authenticates before JSON parsing and keeps health and MCP independent', async () => {
  const { store, service } = fixture();
  const app = createServer(service, adminToken, false, {
    token: mcpToken,
    url: 'http://localhost/mcp',
  });
  try {
    const invalidJson = {
      method: 'POST',
      url: '/rpc',
      headers: { 'content-type': 'application/json' },
      payload: '{',
    } as const;
    const denied = await app.inject(invalidJson);
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.json().error.code, 'UNAUTHORIZED');

    const invalid = await app.inject({
      ...invalidJson,
      headers: { ...invalidJson.headers, authorization: `Bearer ${adminToken}` },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'REQUEST_FAILED');

    const mcpDeniedByRpc = await app.inject({
      ...invalidJson,
      headers: { ...invalidJson.headers, authorization: `Bearer ${mcpToken}` },
    });
    assert.equal(mcpDeniedByRpc.statusCode, 401);

    const health = await app.inject({ url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { status: 'ok' });

    const listTools = {
      method: 'POST',
      url: '/mcp',
      headers: {
        host: 'localhost',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    } as const;
    const adminDeniedByMcp = await app.inject({
      ...listTools,
      headers: { ...listTools.headers, authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminDeniedByMcp.statusCode, 401);
    const mcp = await app.inject({
      ...listTools,
      headers: { ...listTools.headers, authorization: `Bearer ${mcpToken}` },
    });
    assert.equal(mcp.statusCode, 200);
    assert.match(mcp.body, /get_personal_context/);
  } finally {
    await app.close();
    store.close();
  }
});
