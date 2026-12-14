import { parentPort, workerData } from 'node:worker_threads';
import { ApiConversation } from './api-conversation.js';
import {
  serializeWorkerError,
  type ApiWorkerCommand,
  type ApiWorkerConfig,
  type ApiWorkerMessage,
} from './api-worker-protocol.js';

const port = parentPort;
if (!port) throw new Error('缺少 API 会话工作线程端口。');
const config = workerData as ApiWorkerConfig;
const session = new ApiConversation(config.provider, config.basePrompt, config.model);
const turns = new Map<number, AbortController>();
const send = (message: ApiWorkerMessage) => port.postMessage(message);
let closing = false;
port.on('message', async (command: ApiWorkerCommand) => {
  if (command.type === 'close') {
    if (closing) return;
    closing = true;
    try {
      await session.close(() => send({ type: 'screenCleanupProgress' }));
    } finally {
      port.close();
    }
    return;
  }
  if (command.type === 'cancel') {
    turns.get(command.id)?.abort();
    return;
  }
  const { id } = command;
  let ownsProgress = false;
  try {
    if (command.type === 'start') {
      await session.start(command.mcp);
      send({ type: 'result', id });
    } else {
      if (turns.size) throw new Error('Agent 正在处理上一条消息。');
      const turn = new AbortController();
      turns.set(id, turn);
      ownsProgress = true;
      session.onProgress = (text) => send({ type: 'progress', id, text });
      const text = await session.respond({
        ...command.prompt,
        signal: turn.signal,
        onImageInput: command.reportImages
          ? (input) => send({ type: 'imageInput', id, input })
          : undefined,
      });
      send({ type: 'result', id, text });
    }
  } catch (error) {
    send({ type: 'error', id, error: serializeWorkerError(error) });
  } finally {
    if (ownsProgress) {
      turns.delete(id);
      session.onProgress = undefined;
    }
  }
});
