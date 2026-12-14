import { ModelError, type ApiProvider } from './chat-completions.js';
import type { AgentImageInput, AgentPrompt, StdioMcpServer } from './conversation.js';

export interface ApiWorkerConfig {
  provider: ApiProvider;
  model?: string;
  basePrompt: string;
}

export type ApiWorkerCommand =
  | { type: 'start'; id: number; mcp?: StdioMcpServer }
  | {
      type: 'respond';
      id: number;
      prompt: Omit<AgentPrompt, 'signal' | 'onImageInput'>;
      reportImages: boolean;
    }
  | { type: 'cancel'; id: number }
  | { type: 'close' };

type WorkerError = { message: string; name: string; code?: string };

export function serializeWorkerError(error: unknown): WorkerError {
  const cause = error instanceof Error ? error : new Error(String(error));
  return {
    message: String(cause.message),
    name: cause instanceof ModelError ? 'ModelError' : String(cause.name),
    code: 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined,
  };
}

export function restoreWorkerError({ name, code, message }: WorkerError) {
  if (name === 'ModelError' && (code === 'MODEL_HTTP_ERROR' || code === 'MODEL_INCOMPLETE'))
    return new ModelError(code, message);
  return Object.assign(new Error(message), { name, code });
}

export type ApiWorkerMessage =
  | { type: 'screenCleanupProgress' }
  | { type: 'imageInput'; id: number; input: AgentImageInput }
  | { type: 'progress'; id: number; text: string }
  | { type: 'result'; id: number; text?: string }
  | { type: 'error'; id: number; error: WorkerError };
