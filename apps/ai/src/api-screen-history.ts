import { openAsBlob } from 'node:fs';
import { z } from 'zod';
import type { AgentImage } from './conversation.js';
import { ModelError, type ModelConfig } from './chat-completions.js';

type ScreenMessage =
  | {
      role: 'user';
      content: (
        | { type: 'input_text'; text: string }
        | { type: 'input_image'; file_id: string; detail: 'auto' }
      )[];
    }
  | { role: 'assistant'; content: string };

const uploaded = z.object({ id: z.string().regex(/^file-[\w-]+$/) });
const completed = z.object({
  status: z.literal('completed'),
  output: z.array(
    z.object({
      type: z.string(),
      content: z.array(z.object({ type: z.string(), text: z.string().nullish() })).nullish(),
    }),
  ),
});

/** Keep actual screen images in the visual dialogue without resending their
 * bytes to stateless APIs. Each full screen supersedes the previous file IDs. */
export class ApiScreenHistory {
  private history: ScreenMessage[] = [];
  private imageIds: string[] = [];
  private owned = new Set<string>();
  private cleanup = Promise.resolve();
  private onCloseProgress?: () => void;

  constructor(
    private readonly config: ModelConfig,
    private readonly fetcher: typeof fetch,
  ) {}

  private async request(path: string, init: RequestInit, timeout: number) {
    const deadline = AbortSignal.timeout(timeout);
    const response = await this.fetcher(`${this.config.baseUrl}/${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${this.config.apiKey}` },
      redirect: 'error',
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ModelError('MODEL_HTTP_ERROR', `屏幕读图接口返回 HTTP ${response.status}。`);
    }
    return response;
  }

  private async upload(image: AgentImage, signal: AbortSignal) {
    const body = new FormData();
    body.set('purpose', this.config.provider === 'openai' ? 'vision' : 'user_data');
    body.set('expires_after[anchor]', 'created_at');
    body.set('expires_after[seconds]', '3600');
    body.set('file', await openAsBlob(image.path, { type: image.mimeType }), 'screen.png');
    const result = await this.request('files', { method: 'POST', body, signal }, 85_000);
    const { id } = uploaded.parse(await result.json());
    this.owned.add(id);
    return id;
  }

  async respond(
    kind: 'full' | 'regions',
    text: string,
    images: AgentImage[],
    signal: AbortSignal,
    onSubmitted?: () => void,
  ) {
    if (!images.length || (kind === 'regions' && !this.imageIds.length))
      throw new Error('局部读图需要先发送完整屏幕。');
    const ids: string[] = [];
    try {
      const uploads = await Promise.allSettled(images.map((image) => this.upload(image, signal)));
      for (const upload of uploads) if (upload.status === 'fulfilled') ids.push(upload.value);
      const failed = uploads.find((upload) => upload.status === 'rejected');
      if (failed) throw failed.reason;
      const last = this.history.at(-1);
      const previous =
        kind === 'full' && last?.role === 'assistant' ? `上一张画面概述：${last.content}\n` : '';
      const user: ScreenMessage = {
        role: 'user',
        content: [
          { type: 'input_text', text: previous + text },
          ...ids.map((file_id) => ({
            type: 'input_image' as const,
            file_id,
            detail: 'auto' as const,
          })),
        ],
      };
      const input = kind === 'full' ? [user] : [...this.history, user];
      signal.throwIfAborted();
      onSubmitted?.();
      const response = await this.request(
        'responses',
        {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.config.model,
            input,
            ...(this.config.provider === 'openai' ? { store: false } : {}),
          }),
        },
        85_000,
      );
      const result = completed.safeParse(await response.json());
      const parts = result.success
        ? result.data.output
            .filter((item) => item.type === 'message')
            .flatMap((item) => item.content ?? [])
        : [];
      const answer = parts
        .filter((part) => part.type === 'output_text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!answer || parts.some((part) => part.type === 'refusal'))
        throw new ModelError('MODEL_INCOMPLETE', '模型没有返回完整的画面概述。');
      signal.throwIfAborted();
      const superseded = kind === 'full' ? this.imageIds : [];
      this.history = [...input, { role: 'assistant', content: answer }];
      this.imageIds = kind === 'full' ? ids : [...this.imageIds, ...ids];
      this.scheduleRelease(superseded);
      return answer;
    } catch (error) {
      this.scheduleRelease(ids);
      throw error;
    }
  }

  private scheduleRelease(ids: string[]) {
    if (ids.length) this.cleanup = this.cleanup.then(() => this.release(ids));
  }

  private async release(ids: string[]) {
    // Failed deletions are retried at close. The upload TTL also covers a
    // process exit between a successful upload and receipt of its ID.
    for (let offset = 0; offset < ids.length; offset += 6) {
      this.onCloseProgress?.();
      await Promise.allSettled(
        ids.slice(offset, offset + 6).map(async (id) => {
          const response = await this.request(
            'files/' + encodeURIComponent(id),
            { method: 'DELETE' },
            2500,
          );
          this.owned.delete(id);
          void response.body?.cancel().catch(() => {});
        }),
      );
    }
  }

  async close(onProgress?: () => void) {
    this.history = [];
    this.imageIds = [];
    this.onCloseProgress = onProgress;
    if (this.owned.size) this.onCloseProgress?.();
    await this.cleanup;
    await this.release([...this.owned]);
  }
}
