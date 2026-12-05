import type { ApiProvider } from './chat-completions.js';

export function apiSupportsImages(provider: ApiProvider, model?: string, env = process.env) {
  const selected =
    model ?? env[provider === 'openai' ? 'QIYI_OPENAI_MODEL' : 'QIYI_DEEPSEEK_MODEL']?.trim();
  return (
    provider === 'openai' ||
    !selected ||
    ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(selected)
  );
}
