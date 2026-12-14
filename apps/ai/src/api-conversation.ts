import { readFile, stat } from 'node:fs/promises';
import { apiSupportsImages } from './api-image-support.js';
import { ApiScreenHistory } from './api-screen-history.js';
import {
  ChatCompletions,
  providerModel,
  type ApiProvider,
  type ChatMessage,
  type ChatContentPart,
} from './chat-completions.js';
import {
  type AgentImage,
  type AgentPrompt,
  type ManagedConversation,
  type StdioMcpServer,
} from './conversation.js';

import { SessionMcpClient } from './session-mcp.js';

const historyBudget = 128 * 1024;

export class ApiConversation implements ManagedConversation {
  readonly supportsImages: boolean;
  onClosed?: () => void;
  private closing?: Promise<void>;
  onProgress?: (text: string) => void;
  private readonly lifetime = new AbortController();
  private client?: ChatCompletions;
  private mcp?: SessionMcpClient;
  private screenHistory?: ApiScreenHistory;
  private turn?: Promise<string>;
  private history: { question: string; answer: string; size: number }[] = [];
  private historySize = 0;
  private contextVersion?: string;

  constructor(
    readonly provider: ApiProvider,
    private readonly basePrompt: string,
    private readonly model?: string,
    private readonly env = process.env,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.supportsImages = apiSupportsImages(provider, model, env);
  }

  async start(mcp?: StdioMcpServer) {
    this.lifetime.signal.throwIfAborted();
    if (this.client || this.mcp) throw new Error('此 Agent 会话已经启动。');
    const client = new ChatCompletions(
      providerModel(this.provider, this.model, this.env),
      this.fetcher,
    );
    if (mcp && this.supportsImages) {
      this.mcp = new SessionMcpClient();
      try {
        await this.mcp.start(mcp, this.lifetime.signal);
        this.lifetime.signal.throwIfAborted();
      } catch (error) {
        await this.close();
        throw error;
      }
    }
    this.client = client;
  }

  async respond(prompt: AgentPrompt) {
    this.lifetime.signal.throwIfAborted();
    prompt.signal?.throwIfAborted();
    if (!this.client) throw new Error('Agent 尚未就绪，请先启动会话。');
    if (this.turn) throw new Error('Agent 正在处理上一条消息。');
    this.turn = this.complete(this.client, prompt);
    try {
      return await this.turn;
    } finally {
      this.turn = undefined;
    }
  }

  private async complete(client: ChatCompletions, prompt: AgentPrompt) {
    const signal = prompt.signal
      ? AbortSignal.any([this.lifetime.signal, prompt.signal])
      : this.lifetime.signal;
    const images = prompt.images ?? [];
    if (images.length && !this.supportsImages) throw new Error('当前模型不支持图片输入。');
    if (prompt.screenFrame) {
      this.screenHistory ??= new ApiScreenHistory(
        providerModel(this.provider, this.model, this.env),
        this.fetcher,
      );
      return this.screenHistory.respond(prompt.screenFrame, prompt.text, images, signal, () =>
        prompt.onImageInput?.({ type: 'attachments', count: images.length }),
      );
    }
    const messages: ChatMessage[] = [];
    if (prompt.includeBasePrompt !== false && this.basePrompt)
      messages.push({ role: 'system', content: this.basePrompt });
    // Only dialogue is retained. A changed memory snapshot also invalidates
    // answers that may have quoted the old snapshot.
    const keepHistory = !prompt.responseFormat && prompt.includeBasePrompt !== false;
    if (keepHistory) {
      const contextVersion = prompt.history?.contextVersion;
      if (this.contextVersion !== contextVersion) this.clearHistory();
      this.contextVersion = contextVersion;
      for (const { question, answer } of this.history)
        messages.push({ role: 'user', content: question }, { role: 'assistant', content: answer });
    }
    const json = prompt.responseFormat === 'json';
    const omitted = images.length
      ? await this.attachImages(client, messages, json, prompt.text, images, signal)
      : 0;
    if (!images.length) messages.push({ role: 'user', content: prompt.text });
    signal.throwIfAborted();
    if (images.length)
      prompt.onImageInput?.({ type: 'attachments', count: images.length - omitted });
    const result = await client.complete(
      messages,
      json,
      signal,
      json ? undefined : this.mcp,
      (call) => prompt.onImageInput?.({ type: 'tool', ...call }),
    );
    const answer = omitted
      ? `${result}\n\n本轮有 ${omitted} 张图片因模型请求体积限制仅使用概述。`
      : result;
    signal.throwIfAborted();
    if (keepHistory) {
      this.remember(prompt.history?.question ?? prompt.text, answer);
      if (prompt.reportsProgress !== false) this.onProgress?.(answer);
    }
    return answer;
  }

  private async attachImages(
    client: ChatCompletions,
    messages: ChatMessage[],
    json: boolean,
    text: string,
    images: AgentImage[],
    signal: AbortSignal,
  ) {
    const prompt = { type: 'text' as const, text };
    const content: ChatContentPart[] = [prompt];
    messages.push({ role: 'user', content });
    // Keep attachment numbering stable by sending a prefix. Reserve space for
    // the note that tells the model which indexed originals were omitted.
    let budget = client.requestLimit
      ? client.requestLimit - Buffer.byteLength(client.encode(messages, json)) - 1024
      : Infinity;
    for (const image of images) {
      const block = {
        type: 'image_url' as const,
        image_url: { url: `data:${image.mimeType};base64,` },
      };
      const overhead = Buffer.byteLength(JSON.stringify(block)) + 1;
      if (Number.isFinite(budget)) {
        const { size } = await stat(image.path);
        if (Math.ceil(size / 3) * 4 + overhead > budget) break;
      }
      const data = await readFile(image.path, { signal });
      const encoded = data.toString('base64');
      if (encoded.length + overhead > budget) break;
      block.image_url.url += encoded;
      content.push(block);
      budget -= encoded.length + overhead;
    }
    const sent = content.length - 1;
    if (sent < images.length) {
      if (!sent) throw new Error('图片超出模型请求的体积限制，请缩小图片后重试。');
      prompt.text += `\n实际只收到编号 1 至 ${sent} 的附件图片。其余图片原件因请求体积限制未提供，只能引用对应概述，并说明未核对这些图片。`;
    }
    return images.length - sent;
  }

  private remember(question: string, answer: string) {
    const size = Buffer.byteLength(question) + Buffer.byteLength(answer);
    if (size > historyBudget) return;
    while (this.history.length >= 16 || this.historySize + size > historyBudget)
      this.historySize -= this.history.shift()!.size;
    this.history.push({ question, answer, size });
    this.historySize += size;
  }

  private clearHistory() {
    this.history = [];
    this.historySize = 0;
  }

  stop() {
    this.lifetime.abort(new Error('Agent 会话已停止。'));
    this.clearHistory();
  }

  close(onScreenCleanupProgress?: () => void) {
    if (this.closing) return this.closing;
    this.stop();
    this.closing = (async () => {
      await Promise.allSettled([this.turn, this.mcp?.close()]);
      await this.screenHistory?.close(onScreenCleanupProgress);
      this.onClosed?.();
    })();
    return this.closing;
  }
}
