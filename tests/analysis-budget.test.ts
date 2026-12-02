import assert from 'node:assert/strict';
import test from 'node:test';
import type { Observation } from '@qiyi/contracts';
import { fixture, observation, source } from './helpers.js';

test('oversized evidence does not block later records and pauses automatic analysis when it is all that remains', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T08:00:00.000Z') });
  const batches: Observation[][] = [];
  const f = fixture({
    model: 'test',
    async extract(items) {
      batches.push(items);
      return { memories: [] };
    },
  });
  t.after(() => f.store.close());
  await f.client.call('sources.create', { ...source, autoAnalyze: true });
  await f.client.call('observations.import', {
    sourceId: source.id,
    observations: [observation('oversized', '\x07'.repeat(12_000))],
  });
  const oversized = f.store.list('observations')[0]!;
  assert.ok(JSON.stringify(oversized).length > 70_000);

  t.mock.timers.tick(1);
  await f.client.call('observations.import', {
    sourceId: source.id,
    observations: [observation('ordinary')],
  });
  assert.equal((await f.service.analysis.run(undefined, true)).count, 1);
  assert.deepEqual(
    batches.map((items) => items.map((item) => item.externalId)),
    [['ordinary']],
  );
  assert.equal(f.store.need('observations', oversized.id).analyzedHash, null);
  assert.equal(f.service.analysis.automaticPause, null);

  await assert.rejects(f.client.call('analysis.run', {}), {
    code: 'OBSERVATION_TOO_LARGE',
    message: new RegExp(`${oversized.id}.*缩短.*拆分`),
  });
  assert.equal(f.service.analysis.automaticPause, null);
  await assert.rejects(f.service.analysis.run(undefined, true), {
    code: 'OBSERVATION_TOO_LARGE',
  });
  assert.match(
    f.store.need('runtime', 'analysis').automaticAnalysisPause!,
    new RegExp(oversized.id),
  );
  await assert.rejects(f.service.analysis.run(undefined, true), {
    code: 'AUTOMATIC_ANALYSIS_PAUSED',
  });
  assert.equal(batches.length, 1);
  assert.equal(f.store.need('observations', oversized.id).analyzedHash, null);

  const { externalId: _, ...edited } = observation('oversized', '缩短后的内容');
  const updated = await f.client.call('observations.update', {
    ...edited,
    id: oversized.id,
    revision: oversized.revision,
  });
  await f.client.call('analysis.run', {});
  assert.equal(f.store.need('observations', oversized.id).analyzedHash, updated.contentHash);
  assert.equal(f.service.analysis.automaticPause, null);

  await f.client.call('observations.import', {
    sourceId: source.id,
    observations: [observation('next')],
  });
  await f.service.analysis.run(undefined, true);
  assert.deepEqual(
    batches.map((items) => items.map((item) => item.externalId)),
    [['ordinary'], ['oversized'], ['next']],
  );
});

test('analysis keeps both evidence count and serialized evidence size within the existing limits', async (t) => {
  const batches: Observation[][] = [];
  const f = fixture({
    model: 'test',
    async extract(items) {
      batches.push(items);
      return { memories: [] };
    },
  });
  t.after(() => f.store.close());
  await f.client.call('sources.create', source);
  await f.client.call('observations.import', {
    sourceId: source.id,
    observations: Array.from({ length: 4 }, (_, index) =>
      observation(`large-${index}`, '文'.repeat(18_000)),
    ),
  });
  assert.equal((await f.client.call('analysis.run', {})).count, 3);
  assert.equal((await f.client.call('analysis.run', {})).count, 1);

  await f.client.call('observations.import', {
    sourceId: source.id,
    observations: Array.from({ length: 26 }, (_, index) => observation(`short-${index}`)),
  });
  assert.equal((await f.client.call('analysis.run', {})).count, 25);
  assert.equal((await f.client.call('analysis.run', {})).count, 1);
  assert.ok(batches.every((batch) => JSON.stringify(batch).length <= 70_000));
});
