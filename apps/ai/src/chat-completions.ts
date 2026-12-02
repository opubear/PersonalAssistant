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

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content:
    string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
};

const completion = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable(),
        message: z.object({
          content: z.string().nullable(),
          refusal: z.string().nullable().optional(),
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

  encode(messages: ChatMessage[], json: boolean) {
    return JSON.stringify({
      model: this.config.model,
      ...(this.config.provider === 'deepseek'
        ? { thinking: { type: 'disabled' } }
        : { store: false }),
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      messages,
    });
  }

  async complete(messages: ChatMessage[], json: boolean, signal?: AbortSignal): Promise<string> {
    const body = this.encode(messages, json);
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
    if (
      choice?.finish_reason !== 'stop' ||
      !choice.message.content?.trim() ||
      choice.message.refusal
    )
      throw new ModelError('MODEL_INCOMPLETE', '模型没有返回完整的文字回复。');
    return choice.message.content;
  }
}
