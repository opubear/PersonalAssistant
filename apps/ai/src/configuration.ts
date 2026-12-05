import { z } from 'zod';
import { isApiProvider } from './chat-completions.js';

export const agentProviders = ['codex', 'openai', 'deepseek', 'pi', 'dsh'] as const;

export const configurationSchema = z
  .object({
    provider: z.enum(agentProviders),
    executable: z.string().trim().default(''),
    arguments: z.array(z.string()).default([]),
    basePrompt: z.string(),
    model: z.string().trim().min(1).optional(),
    reasoningEffort: z.string().trim().min(1).optional(),
  })
  .refine(
    (value) => isApiProvider(value.provider) || value.executable.length > 0,
    '请选择 agent 的可执行文件或填写命令名称。',
  )
  .refine(
    (value) => !value.model || isApiProvider(value.provider) || value.provider === 'codex',
    '此提供方在自己的设置中配置模型。',
  )
  .refine(
    (value) => !value.reasoningEffort || value.provider === 'codex',
    '思考深度参数仅支持 Codex。',
  );
export type AgentConfiguration = z.infer<typeof configurationSchema>;
