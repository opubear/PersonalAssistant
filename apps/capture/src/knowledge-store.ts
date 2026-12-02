import { z } from 'zod';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite } from './files.js';

const analysisSchema = z.object({
  stage: z.enum([
    'unconfigured',
    'idle',
    'queued',
    'starting',
    'analyzing',
    'waiting_input',
    'saving',
    'completed',
    'failed',
    'interrupted',
  ]),
  updatedAt: z.string(),
  message: z.string().optional(),
  queuePosition: z.number().int().positive().optional(),
});
export type AnalysisStatus = z.infer<typeof analysisSchema>;
export const analysisIsActive = (status?: AnalysisStatus) =>
  !!status && ['queued', 'starting', 'analyzing', 'waiting_input', 'saving'].includes(status.stage);

const itemSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['text', 'image']),
  source: z.string(),
  sourceLocator: z.string().optional(),
  createdAt: z.string(),
  contentFile: z.string(),
  mimeType: z.enum(['text/plain', 'image/png', 'image/jpeg']),
  state: z.enum(['pending', 'ready', 'failed']),
  summary: z.string().optional(),
  summaryFile: z.string().optional(),
  summarizedBy: z.string().optional(),
  error: z.string().optional(),
  analysis: analysisSchema.optional(),
});
const indexSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string().uuid(), itemSchema),
});
export type KnowledgeItem = z.infer<typeof itemSchema>;
export type KnowledgeSource = Pick<KnowledgeItem, 'id' | 'summary' | 'kind'>;
export type KnowledgeSummaryReader = Pick<
  KnowledgeItem,
  'id' | 'kind' | 'mimeType' | 'source' | 'createdAt'
> & {
  readSummary: () => string;
};
export interface KnowledgeAnswer {
  id: string;
  question: string;
  response: string;
  sources: KnowledgeSource[];
  provider: string;
  createdAt: string;
}
export const maximumTextBytes = 64 * 1024;
export const maximumImageBytes = 20 * 1024 * 1024;
export const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Synchronous commits keep index updates serialized on Node's event loop and
 * preserve the existing Swift version-1 files without a data migration. */
export class KnowledgeStore {
  constructor(readonly directory: string) {}
  private index() {
    const file = join(this.directory, 'index.json');
    if (!existsSync(file))
      return { version: 1 as const, entries: {} as Record<string, KnowledgeItem> };
    try {
      const index = indexSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      if (Object.entries(index.entries).some(([id, item]) => id !== item.id)) throw new Error();
      return index;
    } catch {
      throw new Error('资料索引格式无效，原文件未被覆盖。');
    }
  }
  list(): KnowledgeItem[] {
    return Object.values(this.index().entries).sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
    );
  }
  latestScreenshot(items = this.list()) {
    // Native captures carry a source locator; manually imported images do not.
    return items.findLast((item) => item.kind === 'image' && !!item.sourceLocator);
  }
  summaryCandidates() {
    const items = this.list();
    return {
      pendingCount: items.filter((item) => item.state !== 'ready').length,
      // Bind each reader to the validated index entry while deferring the actual file read.
      candidates: items
        .filter((item) => item.state === 'ready' && item.summary)
        .map((item): KnowledgeSummaryReader => ({
          id: item.id,
          kind: item.kind,
          mimeType: item.mimeType,
          source: item.source,
          createdAt: item.createdAt,
          readSummary: () => this.readSummary(item),
        })),
    };
  }
  item(id: string): KnowledgeItem {
    if (!z.string().uuid().safeParse(id).success) throw new Error(`资料 ID 无效：${id}`);
    const item = this.index().entries[id];
    if (!item) throw new Error(`资料不存在：${id}`);
    return item;
  }
  addText(text: string) {
    if (!text.trim()) throw new Error('请输入要保存的文本。');
    if (Buffer.byteLength(text) > maximumTextBytes)
      throw new Error('单条文本最多 64 KB，请拆分后保存。');
    return this.insert(Buffer.from(text), 'text', 'text/plain', 'txt', '用户文本');
  }
  addImage(path: string, source = basename(path), deduplicate = false) {
    const locator = deduplicate ? resolve(path) : undefined;
    if (locator) {
      const existing = this.list().find((item) => item.sourceLocator === locator);
      if (existing) return existing;
    }
    if (statSync(path).size > maximumImageBytes)
      throw new Error('单张图片最多 20 MB。原始图片仍保留。');
    const data = readFileSync(path);
    if (data.length > maximumImageBytes) throw new Error('单张图片最多 20 MB。');
    if (data.subarray(0, 8).equals(pngSignature))
      return this.insert(data, 'image', 'image/png', 'png', source, locator);
    if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
      return this.insert(data, 'image', 'image/jpeg', 'jpg', source, locator);
    throw new Error('资料库目前接受 PNG 和 JPEG 图片。');
  }
  private checkedPath(folder: string, filename: string) {
    if (filename !== basename(filename) || filename === '.' || filename === '..')
      throw new Error('资料路径无效。');
    const root = realpathSync(join(this.directory, folder));
    const path = realpathSync(join(root, filename));
    if (dirname(path) !== root) throw new Error('资料路径无效。');
    return path;
  }
  contentPath(id: string) {
    return this.checkedPath('content', this.item(id).contentFile);
  }
  text(id: string) {
    if (this.item(id).kind !== 'text') throw new Error('该资料不是文本。');
    return this.readText(this.contentPath(id));
  }
  private readText(path: string) {
    const data = readFileSync(path);
    if (data.length > maximumTextBytes) throw new Error('资料文本超过 64 KB。');
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  }
  summaryPath(id: string) {
    return this.checkedSummaryPath(this.item(id));
  }
  private checkedSummaryPath(item: KnowledgeItem) {
    if (!item.summaryFile) return undefined;
    if (item.summaryFile !== `${item.id}.md`) throw new Error('概述路径无效。');
    return this.checkedPath('summaries', item.summaryFile);
  }
  summary(id: string) {
    return this.readSummary(this.item(id));
  }
  readSummary(item: KnowledgeItem) {
    if (item.state !== 'ready' || !item.summary)
      throw new Error(`资料尚未生成可用概述：${item.id}`);
    const path = this.checkedSummaryPath(item);
    const text = path ? this.readText(path) : item.summary;
    if (!text.trim()) throw new Error(`概述文件为空：${item.id}`);
    return text;
  }
  setSummary(id: string, summary: string, provider: string) {
    if (!summary.trim() || Array.from(summary.trim()).length > 1200)
      throw new Error('Agent 概述为空或超过 1200 字，请重试生成。');
    this.contentPath(id);
    const index = this.index();
    const item = this.item(id);
    const summaryFile = `${id}.md`;
    atomicWrite(join(this.directory, 'summaries', summaryFile), summary);
    const updated: KnowledgeItem = {
      ...item,
      summary: summary.trim(),
      summaryFile,
      state: 'ready',
      summarizedBy: provider,
      analysis: { stage: 'completed', updatedAt: new Date().toISOString() },
    };
    delete updated.error;
    index.entries[id] = updated;
    atomicWrite(join(this.directory, 'index.json'), JSON.stringify(index, null, 2));
    return updated;
  }
  markFailed(id: string, error: string) {
    const index = this.index();
    const item = this.item(id);
    index.entries[id] = {
      ...item,
      state: item.summary ? item.state : 'failed',
      error,
      analysis: { stage: 'failed', updatedAt: new Date().toISOString(), message: error },
    };
    atomicWrite(join(this.directory, 'index.json'), JSON.stringify(index, null, 2));
  }
  setAnalysis(id: string, stage: AnalysisStatus['stage'], message?: string) {
    const index = this.index();
    const item = this.item(id);
    index.entries[id] = {
      ...item,
      analysis: { stage, updatedAt: new Date().toISOString(), ...(message ? { message } : {}) },
    };
    atomicWrite(join(this.directory, 'index.json'), JSON.stringify(index, null, 2));
  }
  interruptAnalyses(message: string) {
    const index = this.index();
    let changed = false;
    for (const item of Object.values(index.entries)) {
      if (!analysisIsActive(item.analysis)) continue;
      item.analysis = { stage: 'interrupted', updatedAt: new Date().toISOString(), message };
      changed = true;
    }
    if (changed) atomicWrite(join(this.directory, 'index.json'), JSON.stringify(index, null, 2));
  }
  saveAnswer(answer: KnowledgeAnswer) {
    atomicWrite(
      join(this.directory, 'conversations', `${answer.id}.json`),
      JSON.stringify(answer, null, 2),
    );
  }
  private insert(
    data: Buffer,
    kind: KnowledgeItem['kind'],
    mimeType: KnowledgeItem['mimeType'],
    suffix: string,
    source: string,
    sourceLocator?: string,
  ) {
    const index = this.index();
    const id = randomUUID();
    const item: KnowledgeItem = {
      id,
      kind,
      mimeType,
      source,
      createdAt: new Date().toISOString(),
      contentFile: `${id}.${suffix}`,
      state: 'pending',
      ...(sourceLocator ? { sourceLocator } : {}),
    };
    atomicWrite(join(this.directory, 'content', item.contentFile), data);
    index.entries[id] = item;
    atomicWrite(join(this.directory, 'index.json'), JSON.stringify(index, null, 2));
    return item;
  }
}
