import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers.js';

async function claimJob(client: ReturnType<typeof fixture>['client']) {
  const tool = { id: 'notes.create', title: '笔记', description: '保存笔记', example: {} };
  await client.call('devices.register', { id: 'laptop', name: 'Laptop', tools: [tool] });
  const job = await client.call('jobs.create', {
    deviceId: 'laptop',
    toolId: tool.id,
    title: '测试笔记',
    input: {},
  });
  await client.call('jobs.decide', { id: job.id, revision: job.revision, decision: 'approve' });
  const claimed = await client.call('jobs.claim', { deviceId: 'laptop' });
  assert.ok(claimed);
  return claimed;
}

test('a late report persists the timeout before rejecting even without a poll or another claim', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T08:00:00.000Z') });
  const f = fixture();
  t.after(() => f.store.close());
  const claimed = await claimJob(f.client);
  const report = { id: claimed.id, claimToken: claimed.claimToken, success: true, output: 'ok' };
  t.mock.timers.tick(6 * 60_000);

  await assert.rejects(f.client.call('jobs.finish', { ...report, claimToken: 'wrong' }), {
    code: 'INVALID_CLAIM',
  });
  assert.deepEqual(f.store.need('jobs', claimed.id), claimed);

  await assert.rejects(f.client.call('jobs.finish', report), { code: 'INVALID_JOB_STATE' });
  const expired = f.store.need('jobs', claimed.id);
  assert.equal(expired.status, 'failed');
  assert.equal(expired.revision, claimed.revision + 1);
  assert.equal(expired.result, null);
  assert.match(expired.error!, /结果未知/);
  assert.equal(expired.updatedAt, new Date().toISOString());
  await assert.rejects(
    f.client.call('jobs.finish', { ...report, success: false, output: expired.error! }),
    { code: 'INVALID_JOB_STATE' },
  );
  assert.deepEqual(f.store.need('jobs', expired.id), expired);
  assert.equal('claimToken' in (await f.client.call('data.export', {})).jobs[0]!, false);
});

test('an exact retry of a timely completion remains idempotent after the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T08:00:00.000Z') });
  const f = fixture();
  t.after(() => f.store.close());
  const claimed = await claimJob(f.client);
  const report = { id: claimed.id, claimToken: claimed.claimToken, success: true, output: 'ok' };
  t.mock.timers.tick(5 * 60_000 - 1);
  const completed = await f.client.call('jobs.finish', report);
  assert.equal(completed.status, 'succeeded');
  assert.equal('claimToken' in completed, false);

  t.mock.timers.tick(60_001);
  await assert.rejects(f.client.call('jobs.finish', { ...report, claimToken: 'wrong' }), {
    code: 'INVALID_CLAIM',
  });
  await assert.rejects(f.client.call('jobs.finish', { ...report, output: 'other' }), {
    code: 'INVALID_JOB_STATE',
  });
  assert.deepEqual(await f.client.call('jobs.finish', report), completed);
  assert.equal(f.store.need('jobs', claimed.id).revision, completed.revision);
});
