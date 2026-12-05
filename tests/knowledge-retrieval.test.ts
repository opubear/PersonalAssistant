import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentSession } from '../apps/ai/src/agent-session.js';
import { type AgentPrompt } from '../apps/ai/src/conversation.js';
import { defaultReaderConfiguration } from '../apps/capture/src/configuration.js';
import {
  KnowledgeStore,
  maximumTextBytes,
  type KnowledgeItem,
  type KnowledgeSource,
} from '../apps/capture/src/knowledge-store.js';
import { KnowledgeAssistant } from '../apps/capture/src/knowledge.js';

function item(ordinal: number): KnowledgeItem {
  const id = `00000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`;
  return {
    id,
    kind: 'text',
    source: '合成测试资料',
    createdAt: '2026-11-21T12:00:00Z',
    contentFile: `${id}.txt`,
    mimeType: 'text/plain',
    state: 'ready',
    summary: '索引中的概述',
    summaryFile: `${id}.md`,
  };
}

function library(t: test.TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'qiyi-knowledge-retrieval-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const indexPath = join(directory, 'index.json');
  const summaries = join(directory, 'summaries');
  fs.mkdirSync(summaries);
  const writeIndex = (items: KnowledgeItem[]) =>
    fs.writeFileSync(
      indexPath,
      JSON.stringify({
        version: 1,
        entries: Object.fromEntries(items.map((item) => [item.id, item])),
      }),
    );
  return { store: new KnowledgeStore(directory), indexPath, summaries, writeIndex };
}

test('summary-only retrieval reads one index across pages and uses the summary files', async (t) => {
  const { store, indexPath, summaries, writeIndex } = library(t);
  const chosen = item(1);
  const legacy = { ...item(2), summary: '旧版内联概述', summaryFile: undefined };
  const candidates = [chosen, legacy, ...Array.from({ length: 63 }, (_, i) => item(i + 3))];
  const pending = { ...item(66), state: 'pending' as const, summaryFile: undefined };
  writeIndex([...candidates, pending]);
  const body = (id: string) => `文件中的概述 ${id}`;
  for (const candidate of candidates) {
    if (candidate.summaryFile)
      fs.writeFileSync(join(summaries, candidate.summaryFile), body(candidate.id));
  }

  const session = new AgentSession(defaultReaderConfiguration(), store.directory);
  const planner = new AgentSession(defaultReaderConfiguration(), store.directory);
  t.mock.method(planner, 'start', async () => {});
  const seen = new Set<string>();
  let pages = 0;
  const freshSummary = '阅读规划后更新的文件概述';
  const plan = t.mock.method(planner, 'respond', async (prompt: AgentPrompt) => {
    assert.equal(prompt.reportsProgress, false);
    {
      pages++;
      const catalog = JSON.parse(prompt.text.split('\n概述目录：\n')[1]!) as KnowledgeSource[];
      for (const { id, summary } of catalog) {
        seen.add(id);
        assert.equal(summary, id === legacy.id ? legacy.summary : body(id));
      }
      if (pages === 3) fs.writeFileSync(join(summaries, chosen.summaryFile!), freshSummary);
      return JSON.stringify({ ids: [chosen.id], readOriginalIds: [] });
    }
  });
  const respond = t.mock.method(session, 'respond', async (prompt: AgentPrompt) => {
    assert.equal(prompt.responseFormat, undefined);
    assert.ok(prompt.text.includes(freshSummary));
    assert.ok(!prompt.text.includes(body(chosen.id)));
    assert.deepEqual(prompt.images, []);
    return '合成回答';
  });
  const warnings: unknown[] = [];
  const assistant = new KnowledgeAssistant(
    store,
    session,
    () => planner,
    () => '',
    (event, data) => {
      if (event === 'warning') warnings.push(data.message);
    },
  );

  let indexReads = 0;
  const originalReadFile = fs.readFileSync;
  const readFile = t.mock.method(
    fs,
    'readFileSync',
    (...[path, options]: Parameters<typeof originalReadFile>) => {
      if (path === indexPath) indexReads++;
      return originalReadFile(path, options);
    },
  );
  syncBuiltinESMExports();
  try {
    const answer = await assistant.ask('资料里有什么？');
    assert.equal(indexReads, 1);
    assert.equal(pages, 3);
    assert.deepEqual(seen, new Set(candidates.map(({ id }) => id)));
    assert.equal(plan.mock.callCount(), 3);
    assert.equal(respond.mock.callCount(), 1);
    assert.deepEqual(answer.sources, [{ id: chosen.id, kind: 'text', summary: freshSummary }]);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0]), /还有 1 条资料未生成概述/);
  } finally {
    readFile.mock.restore();
    syncBuiltinESMExports();
  }
});

test('retrieval supplies the selected original image with its indexed MIME type', async (t) => {
  const { store, summaries, writeIndex } = library(t);
  const candidate: KnowledgeItem = {
    ...item(1),
    kind: 'image',
    mimeType: 'image/jpeg',
    contentFile: 'original.jpg',
  };
  writeIndex([candidate]);
  fs.writeFileSync(join(summaries, candidate.summaryFile!), '原件是一张图片');
  const content = join(store.directory, 'content');
  const original = join(content, candidate.contentFile);
  fs.mkdirSync(content);
  fs.writeFileSync(original, Buffer.from([0xff, 0xd8, 0xff]));

  const session = new AgentSession(defaultReaderConfiguration(), store.directory);
  const planner = new AgentSession(defaultReaderConfiguration(), store.directory);
  t.mock.method(planner, 'start', async () => {});
  t.mock.method(planner, 'respond', async (prompt: AgentPrompt) => {
    assert.equal(prompt.images, undefined);
    return JSON.stringify({ ids: [candidate.id], readOriginalIds: [candidate.id] });
  });
  t.mock.method(session, 'respond', async (prompt: AgentPrompt) => {
    assert.deepEqual(prompt.images, [{ path: fs.realpathSync(original), mimeType: 'image/jpeg' }]);
    return '核对了图片原件';
  });
  const assistant = new KnowledgeAssistant(
    store,
    session,
    () => planner,
    () => '',
    () => {},
  );
  const answer = await assistant.ask('核对图片原件');
  assert.deepEqual(answer.sources, [
    { id: candidate.id, kind: 'image', summary: '原件是一张图片' },
  ]);
});

test('retrieval rejects invalid summary files before passing any content to the agent', async (t) => {
  const { store, summaries, writeIndex } = library(t);
  const candidate = item(1);
  const path = join(summaries, candidate.summaryFile!);
  writeIndex([candidate]);
  const session = new AgentSession(defaultReaderConfiguration(), store.directory);
  const planner = new AgentSession(defaultReaderConfiguration(), store.directory);
  t.mock.method(planner, 'start', async () => {});
  const respond = t.mock.method(session, 'respond');
  const assistant = new KnowledgeAssistant(
    store,
    session,
    () => planner,
    () => '',
    () => {},
  );

  await assert.rejects(assistant.ask('读取概述'), { code: 'ENOENT' });
  fs.writeFileSync(path, Buffer.from([0xff]));
  await assert.rejects(assistant.ask('读取概述'), TypeError);
  fs.writeFileSync(path, '  \n');
  await assert.rejects(assistant.ask('读取概述'), /概述文件为空/);
  fs.writeFileSync(path, Buffer.alloc(maximumTextBytes + 1, 'x'));
  await assert.rejects(assistant.ask('读取概述'), /资料文本超过 64 KB/);

  fs.rmSync(path);
  const outside = join(store.directory, 'outside.md');
  fs.writeFileSync(outside, '概述目录外的合成资料');
  fs.symlinkSync(outside, path);
  await assert.rejects(assistant.ask('读取概述'), /资料路径无效/);
  writeIndex([{ ...candidate, summaryFile: '../outside.md' }]);
  await assert.rejects(assistant.ask('读取概述'), /概述路径无效/);
  assert.equal(respond.mock.callCount(), 0);
});

test('analysis updates reuse the index cache, reload external changes and survive a failed save', (t) => {
  const { store, indexPath, writeIndex } = library(t);
  const first = item(1);
  writeIndex([first]);
  let reads = 0;
  const originalReadFile = fs.readFileSync;
  const originalRename = fs.renameSync;
  let fail = false;
  const readFile = t.mock.method(
    fs,
    'readFileSync',
    (...[path, options]: Parameters<typeof originalReadFile>) => {
      if (path === indexPath) reads++;
      return originalReadFile(path, options);
    },
  );
  const rename = t.mock.method(
    fs,
    'renameSync',
    (...[from, to]: Parameters<typeof originalRename>) => {
      if (to === indexPath && fail) throw new Error('fixture commit failure');
      originalRename(from, to);
    },
  );
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 20; i++) store.setAnalysis(first.id, 'queued');
    assert.equal(reads, 1);
    fail = true;
    assert.throws(() => store.setAnalysis(first.id, 'saving'), /commit failure/);
    assert.equal(store.item(first.id).analysis?.stage, 'queued');
    assert.equal(new KnowledgeStore(store.directory).item(first.id).analysis?.stage, 'queued');
    assert.equal(reads, 2);
    const returned = store.item(first.id);
    returned.analysis!.stage = 'failed';
    assert.equal(store.item(first.id).analysis?.stage, 'queued');
    fail = false;
    writeIndex([item(2)]);
    assert.throws(() => store.item(first.id), /不存在/);
    assert.equal(store.list()[0]?.id, item(2).id);
    assert.equal(reads, 3);
  } finally {
    readFile.mock.restore();
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});
