import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configurationSchema, type AgentConfiguration } from '../../ai/src/configuration.js';
import { atomicWrite } from './files.js';

export { configurationSchema, type AgentConfiguration };

export const defaultConfiguration = (): AgentConfiguration => ({
  provider: 'codex',
  executable: 'codex',
  arguments: ['app-server'],
  basePrompt:
    '你是栖忆个人助手。请用中文回答，优先使用本地概述文件，必要时核对原文或图片，清楚区分概述与原始证据。',
});
export const defaultReaderConfiguration = (): AgentConfiguration => ({
  provider: 'codex',
  executable: 'codex',
  arguments: ['app-server'],
  basePrompt: '',
  model: 'gpt-6-luna',
  reasoningEffort: 'medium',
});
export function readerConfiguration(config = defaultReaderConfiguration()): AgentConfiguration {
  return config.provider === 'codex'
    ? { ...defaultReaderConfiguration(), ...config, basePrompt: '' }
    : { ...config, basePrompt: '' };
}
export function loadConfiguration(
  directory: string,
  filename = 'agent-settings.json',
): AgentConfiguration | undefined {
  const path = join(directory, filename);
  if (!existsSync(path)) return undefined;
  const config = configurationSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (
    config.basePrompt ===
    '请用中文分析我发送的窗口截图，先说明看到的内容，再回答其中的问题或给出建议。后续截图属于同一个会话，请结合上下文。'
  ) {
    config.basePrompt = defaultConfiguration().basePrompt;
  }
  return config;
}
export function saveConfiguration(
  directory: string,
  config: AgentConfiguration,
  filename = 'agent-settings.json',
) {
  atomicWrite(
    join(directory, filename),
    JSON.stringify(configurationSchema.parse(config), null, 2),
  );
}
