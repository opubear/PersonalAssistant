import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { type VoiceStrategy } from '../../ai/src/voice-live.js';

export interface VoiceSettings {
  instructions?: string;
  activeIdleSeconds: number;
  responseWaitSeconds: number;
  strategy: VoiceStrategy;
  minInputDbfs: number | null;
}

export const defaultVoiceSettings: VoiceSettings = {
  activeIdleSeconds: 5,
  responseWaitSeconds: 15,
  strategy: 'gpt-live',
  minInputDbfs: -60,
};
const filename = 'voice-settings.json';
const seconds = z
  .number()
  .positive()
  .max(Number.MAX_SAFE_INTEGER / 1000);
const schema = z.strictObject({
  instructions: z.string().trim().max(2000).optional(),
  strategy: z.enum(['gpt-live', 'realtime']).default(defaultVoiceSettings.strategy),
  activeIdleSeconds: seconds,
  responseWaitSeconds: seconds.default(defaultVoiceSettings.responseWaitSeconds),
  minInputDbfs: z.number().max(0).nullable().default(defaultVoiceSettings.minInputDbfs),
});

export function loadVoiceSettings(directory: string): VoiceSettings {
  const path = join(directory, filename);
  function read() {
    return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  }

  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error(
        `请检查 ${filename}，activeIdleSeconds 和 responseWaitSeconds 必须是正数秒，strategy 可选 gpt-live 或 realtime，minInputDbfs 必须小于等于 0 或为 null，instructions 最长 2000 字符。`,
        { cause: error },
      );
  }

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(defaultVoiceSettings, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    return { ...defaultVoiceSettings };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
      throw new Error(`无法创建 ${filename}，请检查资料目录权限。`, { cause: error });
    return read();
  }
}
