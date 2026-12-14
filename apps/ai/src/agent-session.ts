import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { type AgentConfiguration } from './configuration.js';
import { JsonlProcess, type JsonRecord } from '../../shared/src/jsonl-process.js';

import {
  type AgentAnswer,
  type AgentImage,
  type AgentInteraction,
  type AgentPrompt,
  type ManagedConversation,
  type StdioMcpServer,
} from './conversation.js';

interface Turn {
  text: string;
  id?: string;
  settled: boolean;
  signal?: AbortSignal;
  finalText?: string;
  codexDelta?: string;
  sent?: boolean;
  error?: Error;
  resolve(value: string): void;
  reject(error: Error): void;
}

export class AgentSession implements ManagedConversation {
  onInteractionPending?: (waiting: boolean) => void;
  onInteraction?: (interaction: AgentInteraction, answer: (value: AgentAnswer) => void) => void;
  onProgress?: (text: string) => void;
  onDisconnect?: (error: Error) => void;
  onClosed?: () => void;
  private connection?: JsonlProcess;
  private readonly lifetime = new AbortController();
  private sessionID?: string;
  private ready = false;
  private stopped = false;
  private needsBasePrompt = true;
  private acceptsImages = true;
  get supportsImages() {
    return this.acceptsImages;
  }
  get provider() {
    return this.configuration.provider;
  }
  private reportsProgress = true;
  private turn?: Turn;
  private toolDetails = new Map<string, JsonRecord>();
  private interactions = new Set<(value: AgentAnswer) => void>();
  constructor(
    readonly configuration: AgentConfiguration,
    readonly directory: string,
  ) {}

  async start(mcp?: StdioMcpServer) {
    if (this.stopped) throw new Error('启动已取消。');
    if (this.connection) throw new Error('此 Agent 会话已经启动。');
    const config = this.configuration;
    // Desktop API credentials are independent of CLI authentication.
    const {
      QIYI_OPENAI_API_KEY: _openAI,
      QIYI_DEEPSEEK_API_KEY: _deepSeek,
      ...environment
    } = process.env;
    const args = [...config.arguments];
    if (mcp && config.provider === 'pi') {
      args.push('--extension', fileURLToPath(new URL('./pi-screen-mcp.mjs', import.meta.url)));
      environment.QIYI_SESSION_MCP_SERVER = JSON.stringify(mcp);
    }
    const connection = new JsonlProcess(config.executable, args, this.directory, environment);
    this.connection = connection;
    void connection.ended.then(() => this.onClosed?.());
    connection.onEvent = (record) => {
      void this.receive(record).catch((error) => connection.fail(error));
    };
    connection.onFailure = (error) => {
      this.ready = false;
      this.turn?.reject(error);
      if (!this.stopped) this.onDisconnect?.(error);
    };
    try {
      if (config.provider === 'pi') {
        const state = await connection.request({ type: 'get_state' });
        this.acceptsImages =
          Array.isArray(state.model?.input) && state.model.input.includes('image');
      } else if (config.provider === 'codex') {
        await connection.rpc('initialize', {
          clientInfo: { name: 'qiyi', title: 'Qiyi', version: '1.0.0' },
        });
        await connection.send({ jsonrpc: '2.0', method: 'initialized' });
        const { thread } = await connection.rpc('thread/start', {
          ...(config.model ? { model: config.model } : {}),
          cwd: this.directory,
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          sandbox: 'read-only',
          ephemeral: true,
          ...(mcp
            ? {
                config: {
                  mcp_servers: {
                    [mcp.name]: { command: mcp.command, args: mcp.args, required: true },
                  },
                },
              }
            : {}),
        });
        if (typeof thread?.id !== 'string' || !thread.id || thread.ephemeral !== true)
          throw new Error('Codex 未确认使用临时会话。请更新 Codex 后重试。');
        this.sessionID = thread.id;
      } else {
        const capabilities = await connection.rpc('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'qiyi-capture', version: '1.0.0' },
        });
        this.acceptsImages = capabilities.agentCapabilities?.promptCapabilities?.image === true;
        const session = await connection.rpc('session/new', {
          cwd: this.directory,
          mcpServers: mcp && this.supportsImages ? [{ ...mcp, env: [] }] : [],
        });
        if (typeof session.sessionId !== 'string' || !session.sessionId)
          throw new Error('dsh 没有返回会话 ID。');
        this.sessionID = session.sessionId;
      }
      if (this.stopped) throw new Error('启动已取消。');
      this.ready = true;
    } catch (error) {
      connection.fail(error);
      throw error;
    }
  }

  async respond(request: AgentPrompt): Promise<string> {
    const { signal } = request;
    signal?.throwIfAborted();
    const connection = this.connection;
    if (!this.ready || !connection) throw new Error('Agent 尚未就绪，请先启动会话。');
    if (this.turn) throw new Error('Agent 正在处理上一条消息。');
    const images = request.images ?? [];
    if (images.length && !this.supportsImages)
      throw new Error(
        `此 ${this.configuration.provider} 配置不支持图片，请检查模型是否声明图片能力。`,
      );
    const finished = Promise.withResolvers<string>();
    void finished.promise.catch(() => {});
    const turn: Turn = {
      text: '',
      settled: false,
      signal,
      resolve: finished.resolve,
      reject: finished.reject,
    };
    this.turn = turn;
    this.reportsProgress = request.reportsProgress !== false;
    this.toolDetails.clear();
    const deadline = setTimeout(
      () => connection.fail(new Error('Agent 回复超过 10 分钟，已停止会话。')),
      600_000,
    );
    deadline.unref();
    const submitted = this.submitTurn(connection, request, images, turn);
    let cancellationDeadline: NodeJS.Timeout | undefined;
    let interrupting: Promise<void> | undefined;
    const cancel = () => {
      this.cancelInteractions();
      if (turn.settled) return;
      cancellationDeadline = setTimeout(
        () => connection.fail(new Error('Agent 未及时确认取消，已停止会话。')),
        5000,
      );
      cancellationDeadline.unref();
      interrupting = this.interruptTurn(connection, submitted, turn).catch((error) => {
        if (!turn.settled) connection.fail(error);
      });
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await submitted;
      if (this.provider !== 'dsh' && images.length && !signal?.aborted)
        request.onImageInput?.({ type: 'attachments', count: images.length });
      const text = await finished.promise;
      signal?.throwIfAborted();
      if (!text.trim()) throw new Error('Agent 结束了本轮，但没有返回文字回复。');
      if (request.includeBasePrompt !== false) this.needsBasePrompt = false;
      return text;
    } catch (error) {
      throw signal?.aborted ? signal.reason : error;
    } finally {
      await interrupting;
      this.cancelInteractions();
      signal?.removeEventListener('abort', cancel);
      clearTimeout(deadline);
      clearTimeout(cancellationDeadline);
      this.turn = undefined;
      this.reportsProgress = true;
    }
  }

  private async submitTurn(
    connection: JsonlProcess,
    request: AgentPrompt,
    images: AgentImage[],
    turn: Turn,
  ) {
    const config = this.configuration;
    const prompt =
      this.needsBasePrompt && request.includeBasePrompt !== false && config.basePrompt
        ? config.basePrompt + '\n\n' + request.text
        : request.text;
    if (config.provider === 'pi') {
      const result = await this.sendPrompt(
        connection,
        { type: 'prompt', message: prompt, images: [] },
        images,
        turn,
      );
      if (result.disposition === 'handled') {
        turn.settled = true;
        throw new Error('Pi 扩展接管了提示词，没有启动本轮回复。');
      }
    } else if (config.provider === 'codex') {
      const result = await connection.rpc('turn/start', {
        threadId: this.sessionID,
        ...(config.model ? { model: config.model } : {}),
        input: [
          { type: 'text', text: prompt },
          ...images.map((image) => ({ type: 'localImage', path: image.path })),
        ],
        ...(config.reasoningEffort ? { effort: config.reasoningEffort } : {}),
      });
      if (typeof result.turn?.id === 'string') turn.id = result.turn.id;
    } else {
      const result = await this.sendPrompt(
        connection,
        {
          jsonrpc: '2.0',
          method: 'session/prompt',
          params: {
            sessionId: this.sessionID,
            prompt: [{ type: 'text', text: prompt }],
          },
        },
        images,
        turn,
        600_000,
        () => {
          if (!request.signal?.aborted)
            request.onImageInput?.({ type: 'attachments', count: images.length });
        },
      );
      turn.settled = true;
      if (result.stopReason !== 'end_turn') throw new Error(`dsh 未完成本轮：${result.stopReason}`);
      turn.resolve(turn.text);
    }
  }

  private async interruptTurn(connection: JsonlProcess, submitted: Promise<void>, turn: Turn) {
    const provider = this.configuration.provider;
    if (provider === 'dsh') {
      if (!turn.sent) return;
      // ACP cancellation is a notification sent while session/prompt is in flight.
      await connection.send({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: this.sessionID },
      });
      return;
    }
    // Wait for prompt acceptance to avoid cancelling an idle or previous turn.
    try {
      await submitted;
    } catch {
      // A rejected submission has no accepted turn to interrupt.
      return;
    }
    if (turn.settled) return;
    if (provider === 'pi') {
      await connection.request({ type: 'abort' });
      return;
    }
    if (!turn.id) throw new Error('Codex 未返回本轮 ID，无法取消，已停止会话。');
    await connection.rpc('turn/interrupt', { threadId: this.sessionID, turnId: turn.id });
  }

  private async sendPrompt(
    connection: JsonlProcess,
    record: JsonRecord,
    images: AgentImage[],
    turn: Turn,
    timeout?: number,
    onWritten?: () => void,
  ) {
    const signal = turn.signal
      ? AbortSignal.any([turn.signal, this.lifetime.signal])
      : this.lifetime.signal;
    signal.throwIfAborted();
    if (!images.length) {
      turn.sent = true;
      return connection.request(record, timeout);
    }

    // Pi and dsh require inline Base64. Prepare the entire wire message off
    // the audio event loop, including JSON encoding of the large strings.
    const id = randomUUID();
    const worker = new Worker(new URL('./inline-agent-images.mjs', import.meta.url), {
      workerData: { record: { ...record, id }, images },
    });
    const encoded = Promise.withResolvers<Uint8Array>();
    const cancel = () => encoded.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    worker.once('message', encoded.resolve);
    worker.once('error', encoded.reject);
    worker.once('exit', () => encoded.reject(new Error('图片附件准备未完成。')));
    let payload: Uint8Array;
    try {
      payload = await encoded.promise;
    } finally {
      signal.removeEventListener('abort', cancel);
      await worker.terminate();
    }
    signal.throwIfAborted();
    turn.sent = true;
    return connection.requestWire(id, payload, timeout, onWritten);
  }
  stop() {
    this.stopped = true;
    this.ready = false;
    this.lifetime.abort(new Error('Agent 会话已停止。'));
    this.cancelInteractions();
    this.connection?.fail(new Error('Agent 会话已停止。'));
  }
  private cancelInteractions() {
    for (const answer of this.interactions) answer({ kind: 'cancelled' });
  }
  async close() {
    this.stop();
    await this.connection?.ended;
  }
  private async receive(record: JsonRecord) {
    const params = record.params ?? {};
    if (
      record.method === 'session/update' &&
      params.sessionId === this.sessionID &&
      params.update?.toolCallId
    ) {
      const id = params.update.toolCallId;
      this.toolDetails.set(id, { ...this.toolDetails.get(id), ...params.update });
    }
    if (
      ['item/started', 'item/updated', 'item/completed'].includes(record.method) &&
      params.threadId === this.sessionID &&
      params.item?.id
    ) {
      this.toolDetails.set(params.item.id, {
        ...this.toolDetails.get(params.item.id),
        ...params.item,
      });
    }
    if (record.type === 'extension_ui_request') {
      await this.piInteraction(record);
      return;
    }
    if (record.method && record.id !== undefined) {
      await this.serverRequest(record);
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    if (this.configuration.provider === 'pi') {
      const message = record.message;
      if (record.type === 'message_end' && message?.role === 'assistant') {
        turn.error = message.errorMessage
          ? new Error(message.errorMessage)
          : ['error', 'aborted'].includes(message.stopReason)
            ? new Error('Pi 本轮失败或已取消。')
            : undefined;
        const text = (message.content ?? [])
          .filter((block: JsonRecord) => block.type === 'text')
          .map((block: JsonRecord) => block.text ?? '')
          .join('\n');
        this.append(text);
        if (text) turn.finalText = text;
      }
      if (record.type === 'agent_settled') {
        turn.settled = true;
        if (record.aborted) turn.error = new Error('Pi 已取消本轮。');
        if (turn.error) turn.reject(turn.error);
        else turn.resolve(turn.finalText ?? turn.text);
      }
    } else if (this.configuration.provider === 'codex' && params.threadId === this.sessionID) {
      const id = params.turn?.id ?? params.turnId;
      if (turn.id && id && turn.id !== id) return;
      if (record.method === 'turn/started' && typeof id === 'string') turn.id = id;
      if (
        record.method === 'item/agentMessage/delta' &&
        !turn.signal?.aborted &&
        typeof params.delta === 'string'
      ) {
        turn.codexDelta = (turn.codexDelta ?? '') + params.delta;
        if (this.reportsProgress)
          this.onProgress?.(turn.text ? turn.text + '\n\n' + turn.codexDelta : turn.codexDelta);
      }
      if (record.method === 'item/completed' && params.item?.type === 'agentMessage') {
        const text =
          typeof params.item.text === 'string' && params.item.text.trim()
            ? params.item.text
            : turn.codexDelta;
        if (text?.trim()) {
          this.append(text);
          turn.finalText = text;
        }
        turn.codexDelta = undefined;
      }
      if (record.method === 'turn/completed') {
        turn.settled = true;
        if (params.turn?.status === 'completed') {
          const text = turn.codexDelta?.trim() ? turn.codexDelta : (turn.finalText ?? turn.text);
          turn.resolve(text);
        } else turn.reject(new Error(params.turn?.error?.message ?? 'Codex 本轮已中断。'));
      }
    } else if (
      this.configuration.provider === 'dsh' &&
      record.method === 'session/update' &&
      params.sessionId === this.sessionID
    ) {
      const update = params.update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
        this.append(update.content.text ?? '', false);
    }
  }
  private append(text: string, separated = true) {
    if (!this.turn || this.turn.signal?.aborted || !text) return;
    this.turn.text += (separated && this.turn.text ? '\n\n' : '') + text;
    if (this.reportsProgress) this.onProgress?.(this.turn.text);
  }
  private ask(interaction: AgentInteraction): Promise<AgentAnswer> {
    if (this.stopped || this.turn?.signal?.aborted) return Promise.resolve({ kind: 'cancelled' });
    if (!this.onInteraction)
      return Promise.reject(new Error('Agent 需要用户回应，但当前没有交互界面。'));
    return new Promise((resolve) => {
      const answer = (value: AgentAnswer) => {
        if (!this.interactions.delete(answer)) return;
        if (!this.interactions.size) this.onInteractionPending?.(false);
        resolve(value);
      };
      this.interactions.add(answer);
      this.onInteractionPending?.(true);
      this.onInteraction!(interaction, answer);
    });
  }
  private async send(record: JsonRecord) {
    if (!this.stopped) await this.connection?.send(record);
  }
  private async piInteraction(record: JsonRecord) {
    if (
      !['confirm', 'select', 'input', 'editor'].includes(record.method) ||
      typeof record.id !== 'string'
    )
      return;
    const choices =
      record.method === 'confirm'
        ? [
            { id: 'yes', title: '是' },
            { id: 'no', title: '否' },
          ]
        : (record.options ?? []).map((value: string) => ({ id: value, title: value }));
    const answer = await this.ask({
      title: record.title ?? 'Pi 需要回应',
      detail: record.message ?? '',
      choices,
      acceptsText: ['input', 'editor'].includes(record.method),
      initialText: record.prefill ?? '',
    });
    await this.send({
      type: 'extension_ui_response',
      id: record.id,
      ...(answer.kind === 'cancelled'
        ? { cancelled: true }
        : record.method === 'confirm'
          ? { confirmed: answer.value === 'yes' }
          : { value: answer.value }),
    });
  }
  private async serverRequest(record: JsonRecord) {
    const params = record.params ?? {};
    const known = this.toolDetails.get(params.toolCall?.toolCallId ?? params.itemId ?? '');
    const detail = JSON.stringify({ ...params, ...(known ? { operation: known } : {}) }, null, 2);
    let result: JsonRecord;
    if (record.method === 'session/request_permission') {
      const choices = (params.options ?? []).map((option: JsonRecord) => ({
        id: option.optionId,
        title: option.name,
      }));
      const answer = await this.ask({
        title: 'dsh 请求操作权限',
        detail,
        choices,
        acceptsText: false,
      });
      result = {
        outcome:
          answer.kind === 'choice' &&
          choices.some((choice: { id: string }) => choice.id === answer.value)
            ? { outcome: 'selected', optionId: answer.value }
            : { outcome: 'cancelled' },
      };
    } else if (
      ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(
        record.method,
      )
    ) {
      const answer = await this.ask({
        title: 'Codex 请求操作权限',
        detail,
        choices: [
          { id: 'accept', title: '允许本次' },
          { id: 'decline', title: '拒绝本次' },
        ],
        acceptsText: false,
      });
      result = {
        decision:
          answer.kind === 'choice' && ['accept', 'decline'].includes(answer.value ?? '')
            ? answer.value
            : 'cancel',
      };
    } else if (record.method === 'item/tool/requestUserInput') {
      const answers: JsonRecord = {};
      for (const question of params.questions ?? []) {
        const answer = await this.ask({
          title: 'Codex 需要回应',
          detail: question.question ?? '',
          acceptsText: true,
          choices: (question.options ?? []).map((option: JsonRecord) => ({
            id: option.label,
            title: `${option.label} — ${option.description ?? ''}`,
          })),
        });
        if (answer.kind === 'cancelled') {
          answers[question.id] = { answers: [] };
          break;
        }
        answers[question.id] = { answers: [answer.value] };
      }
      result = { answers };
    } else {
      await this.send({
        jsonrpc: '2.0',
        id: record.id,
        error: { code: -32601, message: `Qiyi does not support ${record.method}` },
      });
      return;
    }
    await this.send({ jsonrpc: '2.0', id: record.id, result });
  }
}
