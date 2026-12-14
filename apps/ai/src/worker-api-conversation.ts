import { Worker } from 'node:worker_threads';
import { apiSupportsImages } from './api-image-support.js';
import type { ApiProvider } from './chat-completions.js';
import type { AgentPrompt, ManagedConversation, StdioMcpServer } from './conversation.js';
import {
  restoreWorkerError,
  type ApiWorkerCommand,
  type ApiWorkerConfig,
  type ApiWorkerMessage,
} from './api-worker-protocol.js';

interface ConversationRequest {
  reply: PromiseWithResolvers<string | undefined>;
  signal?: AbortSignal;
  onImageInput?: AgentPrompt['onImageInput'];
}

/** Keeps MCP parsing, image encoding and HTTP requests off the audio event loop. */
export class WorkerApiConversation implements ManagedConversation {
  readonly supportsImages: boolean;
  onProgress?: (text: string) => void;
  onScreenCleanupProgress?: () => void;
  onDisconnect?: (error: Error) => void;
  onClosed?: () => void;
  private worker?: Worker;
  private ended?: Promise<void>;
  private closing?: Promise<void>;
  private closeDeadline?: NodeJS.Timeout;
  private closed = false;
  private ready = false;
  private requests = new Map<number, ConversationRequest>();
  private sequence = 0;

  constructor(
    readonly provider: ApiProvider,
    private readonly basePrompt: string,
    private readonly model?: string,
  ) {
    this.supportsImages = apiSupportsImages(provider, model);
  }

  async start(mcp?: StdioMcpServer) {
    if (this.closed) throw new Error('Agent 会话已停止。');
    if (this.worker) throw new Error('此 Agent 会话已经启动。');
    const config: ApiWorkerConfig = {
      provider: this.provider,
      model: this.model,
      basePrompt: this.basePrompt,
    };
    const worker = new Worker(
      new URL(
        import.meta.url.endsWith('.ts')
          ? './api-conversation-worker-dev.mjs'
          : './api-conversation-worker.js',
        import.meta.url,
      ),
      { workerData: config },
    );
    this.worker = worker;
    this.ended = new Promise<void>((resolve) => {
      let failure: Error | undefined;
      worker.on('message', (message: ApiWorkerMessage) => this.receive(message));
      worker.on('error', (error) => {
        failure = error;
      });
      worker.once('exit', () => {
        resolve();
        const error = failure ?? new Error('API 会话工作线程已结束。');
        const unexpected = !this.closed;
        this.closed = true;
        this.rejectRequests(error);
        if (unexpected) this.onDisconnect?.(error);
        this.onClosed?.();
      });
    });
    try {
      await this.request({ type: 'start', id: ++this.sequence, mcp });
      this.ready = true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async respond({ signal, onImageInput, ...prompt }: AgentPrompt) {
    const text = await this.request(
      { type: 'respond', id: ++this.sequence, prompt, reportImages: !!onImageInput },
      signal,
      onImageInput,
    );
    return text!;
  }

  private async request(
    command: Extract<ApiWorkerCommand, { type: 'start' | 'respond' }>,
    signal?: AbortSignal,
    onImageInput?: AgentPrompt['onImageInput'],
  ) {
    if (this.closed) throw new Error('Agent 会话已停止。');
    const worker = this.worker;
    if (!worker || (command.type === 'respond' && !this.ready))
      throw new Error('Agent 尚未就绪，请先启动会话。');
    signal?.throwIfAborted();
    const reply = Promise.withResolvers<string | undefined>();
    this.requests.set(command.id, { reply, signal, onImageInput });
    const cancel = () => {
      if (!this.closed) worker.postMessage({ type: 'cancel', id: command.id });
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      worker.postMessage(command);
      const result = await reply.promise;
      signal?.throwIfAborted();
      if (this.closed) throw new Error('Agent 会话已停止。');
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.requests.delete(command.id);
    }
  }

  private receive(message: ApiWorkerMessage) {
    if (message.type === 'screenCleanupProgress') {
      // Each batch has its own request deadlines. Allow the worker to keep
      // closing while batches advance, with the same guard for a stalled worker.
      this.closeDeadline?.refresh();
      this.onScreenCleanupProgress?.();
      return;
    }
    const request = this.requests.get(message.id);
    if (!request) return;
    if (message.type === 'error') request.reply.reject(restoreWorkerError(message.error));
    else if (message.type === 'result') request.reply.resolve(message.text);
    else if (!this.closed && !request.signal?.aborted) {
      if (message.type === 'imageInput') request.onImageInput?.(message.input);
      else this.onProgress?.(message.text);
    }
  }

  stop() {
    void this.close().catch(() => {});
  }

  private rejectRequests(error: Error) {
    for (const { reply } of this.requests.values()) reply.reject(error);
    this.requests.clear();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.closed) return this.ended ?? Promise.resolve();
    this.closed = true;
    this.rejectRequests(new Error('Agent 会话已停止。'));
    const worker = this.worker;
    if (!worker) {
      this.onClosed?.();
      return Promise.resolve();
    }
    worker.postMessage({ type: 'close' } satisfies ApiWorkerCommand);
    const deadline = (this.closeDeadline = setTimeout(() => void worker.terminate(), 5000));
    deadline.unref();
    this.closing = this.ended!.finally(() => {
      clearTimeout(deadline);
      this.closeDeadline = undefined;
    });
    return this.closing;
  }
}
