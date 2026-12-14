import type { SessionMcpClient } from './session-mcp.js';
import { z } from 'zod';

export type ApiProvider = 'openai' | 'deepseek';
export function isApiProvider(provider: string): provider is ApiProvider {
  return provider === 'openai' || provider === 'deepseek';
}

export type ModelConfig = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  jsonMode?: boolean;
  provider?: ApiProvider;
};

export function providerModel(
  provider: ApiProvider,
  model?: string,
  env = process.env,
): ModelConfig {
  const openAI = provider === 'openai';
  const prefix = openAI ? 'OPENAI' : 'DEEPSEEK';
  const key = env[`QIYI_${prefix}_API_KEY`]?.trim() || env[`${prefix}_API_KEY`]?.trim();
  if (!key) throw new Error(`请为 ${provider} 配置 ${prefix}_API_KEY。`);
  return {
    provider,
    baseUrl: openAI ? 'https://api.openai.com/v1' : 'https://api.deepseek.com',
    model:
      model ?? (env[`QIYI_${prefix}_MODEL`]?.trim() || (openAI ? 'gpt-5-mini' : 'deepseek-flash')),
    apiKey: key,
  };
}

export type ChatContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
const toolCall = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string(), arguments: z.string() }),
});

export type ChatMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string | ChatContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls: z.infer<typeof toolCall>[] }
  | { role: 'tool'; content: string; tool_call_id: string };

const completion = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable(),
        message: z.object({
          content: z.string().nullable().default(null),
          refusal: z.string().nullable().optional(),
          tool_calls: z.array(toolCall).optional(),
        }),
      }),
    )
    .min(1),
});

export class ModelError extends Error {
  constructor(
    readonly code: 'MODEL_HTTP_ERROR' | 'MODEL_INCOMPLETE',
    message: string,
  ) {
    super(message);
  }
}

type ChatTools = Pick<SessionMcpClient, 'declarations' | 'call'>;

export class ChatCompletions {
  private readonly endpoint: string;
  readonly requestLimit?: number;

  constructor(
    private readonly config: ModelConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    const base = new URL(config.baseUrl.replace(/\/$/, '') + '/');
    if (!['http:', 'https:'].includes(base.protocol))
      throw new Error('MODEL_BASE_URL 必须是 HTTP(S) URL');
    if (base.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
      throw new Error('远端模型接口必须使用 HTTPS');
    this.endpoint = new URL('chat/completions', base).href;
    if (config.provider === 'deepseek') this.requestLimit = 48 * 1024 * 1024;
  }

  encode(messages: ChatMessage[], json: boolean, mcp?: ChatTools, toolsExhausted = false) {
    const providerOptions =
      this.config.provider === 'deepseek'
        ? { thinking: { type: 'disabled' } }
        : this.config.provider === 'openai'
          ? { store: false }
          : {};
    return JSON.stringify({
      model: this.config.model,
      ...providerOptions,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      ...(mcp
        ? { tools: mcp.declarations, ...(toolsExhausted ? { tool_choice: 'none' } : {}) }
        : {}),
      messages,
    });
  }

  async complete(
    messages: ChatMessage[],
    json: boolean,
    signal?: AbortSignal,
    mcp?: ChatTools,
    onToolImage?: (call: { name: string; arguments: string }) => void,
  ): Promise<string> {
    // One turn can contain one call per pinned frame. Then ask for the final answer.
    let calls = 0;
    while (true) {
      const available = calls < 4 ? mcp : undefined;
      const choice = await this.request(this.encode(messages, json, mcp, !available), signal);
      const { content, tool_calls } = choice.message;
      if (choice.finish_reason === 'stop' && content?.trim()) return content;
      if (!available || choice.finish_reason !== 'tool_calls' || !tool_calls?.length)
        throw new ModelError('MODEL_INCOMPLETE', '模型没有返回完整的文字回复。');
      messages.push({ role: 'assistant', content, tool_calls });
      const results: {
        message: Extract<ChatMessage, { role: 'tool' }>;
        images: ChatContentPart[];
        call: { name: string; arguments: string };
      }[] = [];
      for (const call of tool_calls) {
        signal?.throwIfAborted();
        const { text, images } =
          ++calls <= 4
            ? await available.call(call.function.name, call.function.arguments, signal)
            : { text: '已达到本轮原图读取上限。', images: [] };
        const message = { role: 'tool' as const, tool_call_id: call.id, content: text };
        messages.push(message);
        if (images.length) results.push({ message, images, call: call.function });
      }
      const attachments: ChatContentPart[] = [];
      let remaining = this.requestLimit
        ? this.requestLimit - Buffer.byteLength(this.encode(messages, json, mcp, calls >= 4)) - 2048
        : Infinity;
      for (const { message, images, call } of results) {
        const label = {
          type: 'text' as const,
          text: `工具调用 ${message.tool_call_id} 返回的原图`,
        };
        const parts = [label, ...images];
        if (Number.isFinite(remaining)) {
          const bytes = Buffer.byteLength(JSON.stringify(parts)) + 1;
          if (bytes > remaining) {
            message.content = '原图超过本轮模型请求的体积限制，请使用该帧的概述。';
            continue;
          }
          remaining -= bytes;
        }
        attachments.push(...parts);
        onToolImage?.(call);
      }
      if (attachments.length) messages.push({ role: 'user', content: attachments });
    }
  }

  private async request(body: string, signal?: AbortSignal) {
    if (this.requestLimit && Buffer.byteLength(body) > this.requestLimit)
      throw new Error('模型请求超过服务的体积限制，请缩小输入后重试。');
    const deadline = AbortSignal.timeout(85_000);
    const response = await this.fetcher(this.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      },
      body,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ModelError(
        'MODEL_HTTP_ERROR',
        `模型服务返回 HTTP ${response.status}，请检查模型配置`,
      );
    }
    const result = completion.safeParse(await response.json());
    const choice = result.success ? result.data.choices[0] : undefined;
    if (!choice || choice.message.refusal)
      throw new ModelError('MODEL_INCOMPLETE', '模型没有返回完整的文字回复。');
    return choice;
  }
}
