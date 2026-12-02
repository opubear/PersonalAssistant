import assert from 'node:assert/strict';
import test from 'node:test';
import type { Memory, Profile } from '@qiyi/contracts';
import {
  beginContextGeneration,
  contextSource,
  finishContextGeneration,
  refreshContextSource,
  type ContextOutcome,
} from '../apps/web/src/models/context.js';

const time = '2026-11-22T00:00:00Z';
const profile: Profile = {
  name: '测试用户',
  bio: '',
  locale: 'zh-CN',
  timezone: 'Asia/Shanghai',
  revision: 1,
  updatedAt: time,
};
const memory: Memory = {
  id: 'writing',
  category: 'preference',
  title: '写作偏好',
  content: '使用简洁的段落',
  tags: ['写作'],
  confidence: 1,
  status: 'confirmed',
  origin: 'manual',
  evidenceIds: [],
  evidenceStale: false,
  revision: 1,
  createdAt: time,
  updatedAt: time,
};
const ready: ContextOutcome = {
  status: 'ready',
  context: { markdown: '使用简洁的段落', memories: [memory] },
};

test('an equivalent snapshot preserves the active request and generated context', () => {
  const source = contextSource({ profile, memories: [memory] });
  const snapshot = contextSource({
    profile: { ...profile },
    memories: [
      { ...memory, id: 'proposal', status: 'proposed', revision: 2 },
      { ...memory },
      { ...memory, id: 'stale', evidenceStale: true, revision: 2 },
    ],
  });
  assert.deepEqual(snapshot, source);
  const pending = beginContextGeneration('写作', source.version);
  assert.equal(refreshContextSource(pending, snapshot.version), pending);
  const generated = finishContextGeneration(pending, pending.request, ready);
  assert.equal(refreshContextSource(generated, snapshot.version), generated);
  assert.equal(generated.outcome, ready);
});

test('source changes invalidate generated context and reuse the submitted filter', () => {
  const snapshot = { profile, memories: [memory] };
  const source = contextSource(snapshot);
  const pending = beginContextGeneration('写作', source.version);
  const generated = finishContextGeneration(pending, pending.request, ready);
  const cases: Array<[string, Parameters<typeof contextSource>[0], number]> = [
    ['deleted', { profile, memories: [] }, 0],
    ['revoked', { profile, memories: [{ ...memory, status: 'rejected' }] }, 0],
    ['stale evidence', { profile, memories: [{ ...memory, evidenceStale: true }] }, 0],
    ['edited memory', { profile, memories: [{ ...memory, revision: 2 }] }, 1],
    ['new confirmation', { profile, memories: [memory, { ...memory, id: 'another' }] }, 2],
    ['edited profile', { ...snapshot, profile: { ...profile, revision: 2 } }, 1],
  ];
  for (const [change, snapshot, memoryCount] of cases) {
    const nextSource = contextSource(snapshot);
    assert.notEqual(nextSource.version, source.version, change);
    assert.equal(nextSource.memoryCount, memoryCount, change);
    const refreshed = refreshContextSource(generated, nextSource.version);
    assert.equal(refreshed.outcome, null, change);
    assert.equal(refreshed.request.query, '写作', change);
    assert.equal(refreshed.request.sourceVersion, nextSource.version, change);
    assert.notEqual(refreshed.request, pending.request, change);
  }
});

test('an older result cannot restore context after the latest request fails', async () => {
  const source = contextSource({ profile, memories: [memory] });
  const initial = beginContextGeneration('', source.version);
  let current = finishContextGeneration(initial, initial.request, ready);

  const generate = (query: string, sourceVersion: string) => {
    current = beginContextGeneration(query, sourceVersion);
    const { request } = current;
    let resolve!: (outcome: ContextOutcome) => void;
    const response = new Promise<ContextOutcome>((complete) => {
      resolve = complete;
    });
    const finished = response.then((outcome) => {
      current = finishContextGeneration(current, request, outcome);
    });
    return { resolve, finished };
  };

  const older = generate('写作', source.version);
  assert.equal(current.outcome, null);
  const afterDeletion = contextSource({ profile, memories: [] });
  const latest = generate('工作', afterDeletion.version);
  const failure = { status: 'failed', error: '请求失败' } as const;
  latest.resolve(failure);
  await latest.finished;
  assert.equal(current.outcome, failure);
  older.resolve(ready);
  await older.finished;
  assert.equal(current.request.query, '工作');
  assert.equal(current.outcome, failure);
});

test('revisiting a filter or retrying creates a fresh request even for the same source', () => {
  const source = contextSource({ profile, memories: [memory] });
  const first = beginContextGeneration('写作', source.version);
  const other = beginContextGeneration('工作', source.version);
  const latest = beginContextGeneration(first.request.query, source.version);
  const oldFailure = { status: 'failed', error: '请求超时' } as const;
  const generated = finishContextGeneration(latest, latest.request, ready);
  assert.equal(finishContextGeneration(generated, first.request, oldFailure), generated);
  assert.equal(finishContextGeneration(generated, other.request, oldFailure), generated);
  const retry = beginContextGeneration(latest.request.query, source.version);
  assert.equal(retry.outcome, null);
  assert.equal(finishContextGeneration(retry, latest.request, ready), retry);
});
