import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  rememberVoiceId,
  voiceInput,
  voiceInstructions,
  type VoiceBackground,
  type VoiceLive,
  type VoiceLiveEvents,
  type VoiceTranscript,
} from './voice-live.js';
import {
  connectVoiceSocket,
  voiceAudioBackpressureBytes,
  voiceApiKey,
  voiceSocketClosing,
  voiceTransportClosed,
  type ConnectVoiceSocket,
  type VoiceSocket,
} from './voice-websocket.js';

const endpoint = 'wss://api.openai.com/v1/realtime';
const typeSchema = z.object({ type: z.string() }).passthrough();
const responseSchema = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  metadata: z.object({ qiyi_followup: z.string().optional() }).nullish(),
  output: z.array(z.object({ type: z.string() }).passthrough()).optional(),
});
const audioSchema = z.object({
  response_id: z.string(),
  item_id: z.string(),
  content_index: z.number().int().nonnegative(),
  delta: z.base64(),
});
const toolSchema = z.object({
  type: z.literal('function_call'),
  call_id: z.string().min(1).max(512),
  name: z.string(),
  arguments: z.string(),
  status: z.literal('completed').optional(),
});
const questionSchema = z.strictObject({ question: z.string().trim().min(1).max(4000) });
const toolName = 'ask_qiyi';
const transcriptWaitMs = 2000;
const recoverableErrors = new Set([
  'input_audio_buffer_commit_empty',
  'response_cancel_not_active',
  'conversation_already_has_active_response',
]);
const instructions =
  '需要个人资料、截图、核实或详细推理时调用 ask_qiyi，传达用户当次请求，再根据工具结果给出简短语音答复。';
const askQiyiTool = {
  type: 'function',
  name: toolName,
  description: '通过用户选定的问答 Agent 查阅资料或回答需要核实的问题。',
  parameters: {
    type: 'object',
    properties: { question: { type: 'string', description: '包含必要上下文的用户问题。' } },
    required: ['question'],
    additionalProperties: false,
  },
};

type ToolCall = z.infer<typeof toolSchema>;
interface ToolBatch {
  abort: AbortController;
  calls: ToolCall[];
}
interface AudioItem {
  itemId: string;
  contentIndex: number;
  bytes: number;
  playedBeforePreroll: number;
}

export class RealtimeVoice implements VoiceLive {
  readonly sampleRate = 24_000;
  private socket?: VoiceSocket;
  private events?: VoiceLiveEvents;
  private phase: 'idle' | 'starting' | 'ready' | 'closed' = 'idle';
  private timer?: NodeJS.Timeout;
  private ready?: PromiseWithResolvers<void>;
  private configured = false;
  private busy = false;
  private screen = false;
  private activeResponses = new Set<string>();
  private interruptedResponses = new Set<string>();
  private handledCalls = new Set<string>();
  private truncateEvents = new Set<string>();
  private batch?: ToolBatch;
  private followupEventId?: string;
  private transcriptQueue: {
    itemId?: string;
    role: VoiceTranscript['role'];
    text?: string;
    deadline?: number;
  }[] = [];
  private transcriptTimer?: NodeJS.Timeout;
  private readonly retiredTranscriptIds = new Set<string>();
  private readonly cancelEvents = new Set<string>();
  private latestAudio?: AudioItem;

  constructor(
    private readonly config: { apiKey: string; model?: string; voice?: string },
    private readonly openSocket: ConnectVoiceSocket = connectVoiceSocket,
  ) {}

  static fromEnv(env = process.env) {
    return new RealtimeVoice({
      apiKey: voiceApiKey(env),
      model: env.QIYI_REALTIME_MODEL?.trim() || undefined,
      voice: env.QIYI_REALTIME_VOICE?.trim() || undefined,
    });
  }

  async start(
    events: VoiceLiveEvents,
    history: readonly VoiceTranscript[] = [],
    background?: VoiceBackground,
  ) {
    if (this.phase !== 'idle') throw new Error('此 Realtime 会话已启动或关闭。');
    const prior = voiceInput(history, background);
    const url = new URL(endpoint);
    url.searchParams.set('model', this.config.model ?? 'gpt-realtime-2.1-mini');
    const socket = this.openSocket(url.href, this.config.apiKey);
    this.socket = socket;
    this.events = events;
    this.phase = 'starting';
    const ready = Promise.withResolvers<void>();
    this.ready = ready;
    this.timer = setTimeout(() => this.finish(new Error('连接 OpenAI Realtime 超时。')), 15_000);
    socket.addEventListener('message', (event) => {
      try {
        if (this.phase === 'closed') return;
        if (typeof event.data !== 'string' || event.data.length > 2 * 1024 * 1024)
          throw new Error('无效的 Realtime 事件。');
        this.receive(typeSchema.parse(JSON.parse(event.data)), prior, background);
      } catch (error) {
        const kind =
          error instanceof SyntaxError ? 'json' : error instanceof z.ZodError ? 'schema' : 'event';
        this.events?.protocolError?.(kind);
        this.finish(new Error('处理 OpenAI Realtime 事件失败。', { cause: error }));
      }
    });
    socket.addEventListener('error', () => {
      if (this.phase === 'starting')
        this.finish(new Error('OpenAI Realtime 连接失败，请检查网络、API 密钥和模型权限。'));
    });
    socket.addEventListener('close', (event) =>
      this.finish(voiceTransportClosed(event, 'OpenAI Realtime 连接已断开。')),
    );
    return ready.promise;
  }

  private configure(background?: VoiceBackground) {
    this.configured = true;
    this.screen = background?.screen === true;
    const format = { type: 'audio/pcm', rate: this.sampleRate };
    this.send({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: voiceInstructions(instructions, background),
        output_modalities: ['audio'],
        audio: {
          input: {
            format,
            transcription: { model: 'gpt-transcribe' },
            turn_detection: {
              type: 'server_vad',
              create_response: true,
              interrupt_response: true,
              prefix_padding_ms: 300,
              silence_duration_ms: 550,
            },
          },
          output: { format, voice: this.config.voice ?? 'marin' },
        },
        tools: [
          this.screen
            ? { ...askQiyiTool, description: '把用户当次问题交给正在共享的屏幕问答会话。' }
            : askQiyiTool,
        ],
        ...(this.screen ? { tool_choice: 'required' } : {}),
      },
    });
  }

  sendAudio(pcm: Buffer) {
    if (this.phase !== 'ready' || !pcm.length) return false;
    if (pcm.length % 2 || pcm.length > this.sampleRate * 2)
      throw new Error('麦克风音频必须为完整的 PCM16 样本，单帧不超过一秒。');
    if (this.socket && this.socket.bufferedAmount >= voiceAudioBackpressureBytes) return false;
    return this.send({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') });
  }

  async close() {
    // Realtime WebSocket sessions end when their transport closes.
    this.finish();
  }

  private send(event: Record<string, unknown>) {
    const socket = this.socket;
    if (this.phase === 'closed') return false;
    if (this.phase === 'ready' && voiceSocketClosing(socket)) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      this.finish(new Error('OpenAI Realtime 连接已断开。'));
      return false;
    }
    if (socket.bufferedAmount > 128 * 1024) {
      this.finish(new Error('语音上传积压，请检查网络后重新连接。'));
      return false;
    }
    try {
      socket.send(JSON.stringify(event));
      return true;
    } catch {
      this.finish(new Error('无法向 OpenAI Realtime 发送数据。'));
      return false;
    }
  }

  private receive(
    event: z.infer<typeof typeSchema>,
    prior: readonly VoiceTranscript[],
    background?: VoiceBackground,
  ) {
    if (event.type === 'error') {
      this.reportError(event.error);
      return;
    }
    if (this.phase === 'starting') {
      if (event.type === 'session.created' && !this.configured) this.configure(background);
      if (event.type === 'session.updated' && this.configured) this.becomeReady(prior);
      return;
    }
    if (this.phase !== 'ready') return;
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        this.interrupt();
        break;
      case 'response.created':
        this.responseCreated(responseSchema.parse(event.response));
        break;
      case 'response.done':
        this.responseDone(responseSchema.parse(event.response));
        break;
      case 'response.output_audio.delta':
        this.outputAudio(audioSchema.parse(event));
        break;
      case 'input_audio_buffer.committed':
        if (typeof event.item_id === 'string')
          this.queueTranscript({ itemId: event.item_id, role: 'user' });
        break;
      case 'conversation.item.input_audio_transcription.completed':
      case 'conversation.item.input_audio_transcription.failed':
        if (typeof event.item_id === 'string')
          this.completeTranscript(
            event.item_id,
            typeof event.transcript === 'string' ? event.transcript : '',
          );
        break;
      case 'conversation.item.truncated':
        if (typeof event.client_event_id === 'string')
          this.truncateEvents.delete(event.client_event_id);
        break;
    }
  }

  private becomeReady(prior: readonly VoiceTranscript[]) {
    for (const { role, text } of prior) {
      if (!text.trim()) continue;
      this.send({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role,
          content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
        },
      });
    }
    if (this.phase !== 'starting') return;
    clearTimeout(this.timer);
    this.phase = 'ready';
    this.ready?.resolve();
    this.ready = undefined;
  }

  private outputAudio(event: z.infer<typeof audioSchema>) {
    if (
      !this.activeResponses.has(event.response_id) ||
      this.interruptedResponses.has(event.response_id)
    )
      return;
    const pcm = Buffer.from(event.delta, 'base64');
    if (pcm.length % 2) throw new Error('无效的 Realtime 音频。');
    if (
      this.latestAudio?.itemId !== event.item_id ||
      this.latestAudio?.contentIndex !== event.content_index
    )
      this.latestAudio = {
        itemId: event.item_id,
        contentIndex: event.content_index,
        bytes: 0,
        playedBeforePreroll: 0,
      };
    const audio = this.latestAudio;
    this.events?.audio(pcm, (prerollMs) => {
      // A restart pad is inserted only after the earlier PCM has drained.
      if (prerollMs > 0) audio.playedBeforePreroll = audio.bytes;
    });
    audio.bytes += pcm.length;
  }

  private interrupt() {
    for (const id of this.activeResponses) rememberVoiceId(this.interruptedResponses, id);
    this.followupEventId = undefined;
    this.cancelBatch(true);
    this.updateBusy();
    const remaining = this.events?.interruptAudio?.() ?? 0;
    const audio = this.latestAudio;
    this.latestAudio = undefined;
    if (!audio || !(remaining > 0)) return;
    const eventId = randomUUID();
    rememberVoiceId(this.truncateEvents, eventId, 32);
    this.send({
      type: 'conversation.item.truncate',
      event_id: eventId,
      item_id: audio.itemId,
      content_index: audio.contentIndex,
      audio_end_ms: Math.floor(
        Math.max(
          (audio.playedBeforePreroll * 500) / this.sampleRate,
          (audio.bytes * 500) / this.sampleRate - remaining,
        ),
      ),
    });
  }

  private responseCreated(response: z.infer<typeof responseSchema>) {
    const token = response.metadata?.qiyi_followup;
    if (token && token !== this.followupEventId) {
      rememberVoiceId(this.interruptedResponses, response.id);
      const eventId = randomUUID();
      rememberVoiceId(this.cancelEvents, eventId, 32);
      this.send({ type: 'response.cancel', event_id: eventId, response_id: response.id });
      return;
    }
    if (token) this.followupEventId = undefined;
    rememberVoiceId(this.activeResponses, response.id);
    this.updateBusy();
  }

  private responseDone(response: z.infer<typeof responseSchema>) {
    this.activeResponses.delete(response.id);
    const interrupted = this.interruptedResponses.delete(response.id);
    if (!interrupted) {
      const calls: ToolCall[] = [];
      for (const item of response.output ?? []) {
        if (
          response.status !== 'failed' &&
          item.type === 'message' &&
          item.role === 'assistant' &&
          Array.isArray(item.content)
        ) {
          for (const part of item.content) {
            const text = z.object({ transcript: z.string() }).safeParse(part);
            if (text.success)
              this.queueTranscript({ role: 'assistant', text: text.data.transcript });
          }
        }
        if (response.status !== 'completed') continue;
        const call = toolSchema.safeParse(item);
        if (call.success && rememberVoiceId(this.handledCalls, call.data.call_id)) {
          calls.push(call.data);
        }
      }
      if (calls.length) void this.runTools(calls);
      if (response.status === 'failed')
        this.events?.warning?.(new Error('OpenAI Realtime 未能完成本轮回复。'));
    }
    this.updateBusy();
  }

  private async runTools(calls: ToolCall[]) {
    this.cancelBatch(true);
    const batch = { abort: new AbortController(), calls };
    this.batch = batch;
    const results = await Promise.all(
      calls.map((call) => this.answerTool(call, batch.abort.signal)),
    );
    if (this.phase !== 'ready' || this.batch !== batch) return;
    this.batch = undefined;
    for (const [index, call] of calls.entries()) this.toolOutput(call.call_id, results[index]!);
    if (this.phase === 'ready') {
      const id = randomUUID();
      const sent = this.send({
        type: 'response.create',
        event_id: id,
        response: {
          metadata: { qiyi_followup: id },
          ...(this.screen ? { tool_choice: 'none' } : {}),
        },
      });
      this.followupEventId = sent ? id : undefined;
      this.updateBusy();
    }
  }

  private async answerTool(call: ToolCall, signal: AbortSignal) {
    try {
      if (call.name !== toolName || !this.events?.delegate)
        return { error: '当前无法使用该工具。' };
      const { question } = questionSchema.parse(JSON.parse(call.arguments));
      const answer = await this.events.delegate([{ role: 'user', text: question }], signal);
      return {
        answer: answer.slice(0, 1800),
        ...(answer.length > 1800 ? { detail: '完整结果见应用。' } : {}),
      };
    } catch {
      return { error: '后台问答未完成。' };
    }
  }

  private cancelBatch(notify: boolean) {
    const batch = this.batch;
    if (!batch) return;
    this.batch = undefined;
    batch.abort.abort();
    if (notify)
      for (const call of batch.calls)
        this.toolOutput(call.call_id, { error: '用户已开始新的语音输入。' });
    this.updateBusy();
  }

  private toolOutput(id: string, result: { answer?: string; error?: string; detail?: string }) {
    this.send({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: id, output: JSON.stringify(result) },
    });
  }

  private updateBusy() {
    if (this.phase !== 'ready') return;
    const busy =
      [...this.activeResponses].some((id) => !this.interruptedResponses.has(id)) ||
      !!this.batch ||
      !!this.followupEventId;
    if (busy === this.busy) return;
    this.busy = busy;
    this.events?.busy?.(busy);
  }

  private queueTranscript(entry: (typeof this.transcriptQueue)[number]) {
    // ASR runs separately and can complete after the model has replied.
    if (entry.itemId) {
      if (
        this.retiredTranscriptIds.has(entry.itemId) ||
        this.transcriptQueue.some((item) => item.itemId === entry.itemId)
      )
        return;
      entry.deadline = performance.now() + transcriptWaitMs;
    }
    this.transcriptQueue.push(entry);
    this.flushTranscripts();
  }

  private completeTranscript(itemId: string, text: string) {
    if (this.retiredTranscriptIds.has(itemId)) return;
    const entry = this.transcriptQueue.find((item) => item.itemId === itemId);
    if (entry) entry.text = text;
    else this.transcriptQueue.push({ itemId, role: 'user', text });
    this.flushTranscripts();
  }

  private flushTranscripts() {
    clearTimeout(this.transcriptTimer);
    while (this.transcriptQueue.length) {
      const entry = this.transcriptQueue[0]!;
      const waitMs = (entry.deadline ?? 0) - performance.now();
      if (entry.text === undefined && waitMs > 0 && this.transcriptQueue.length <= 16) {
        this.transcriptTimer = setTimeout(() => this.flushTranscripts(), Math.ceil(waitMs));
        return;
      }
      this.transcriptQueue.shift();
      if (entry.itemId) rememberVoiceId(this.retiredTranscriptIds, entry.itemId);
      if (entry.text?.trim()) this.events?.transcript?.({ role: entry.role, text: entry.text });
    }
  }

  private reportError(value: unknown) {
    const parsed = z
      .object({ code: z.string().nullish(), type: z.string().nullish(), event_id: z.string().nullish() })
      .safeParse(value);
    const raw = parsed.success ? parsed.data : undefined;
    const code = raw?.code && /^[\w-]{1,80}$/.test(raw.code) ? raw.code : null;
    const category = raw?.type && /^[\w-]{1,80}$/.test(raw.type) ? raw.type : 'unknown';
    this.events?.providerError?.(category, code);
    const detail = code ? `（${code}）` : '';
    const id = parsed.success ? parsed.data.event_id : undefined;
    if (this.followupEventId && (id === this.followupEventId ||
        (!id && code === 'conversation_already_has_active_response'))) {
      this.followupEventId = undefined;
      this.events?.warning?.(
        new Error(`OpenAI Realtime 未能继续播报问答结果${detail}，可在界面查看。`),
      );
      this.updateBusy();
      return;
    }
    if (id && this.truncateEvents.delete(id)) {
      this.events?.warning?.(new Error(`OpenAI Realtime 未能更新被打断的回复${detail}。`));
      return;
    }
    if (
      this.phase === 'ready' &&
      ((id && this.cancelEvents.delete(id)) || (code && recoverableErrors.has(code)))
    ) {
      this.events?.warning?.(new Error(`OpenAI Realtime 未完成一项语音操作${detail}。`));
      return;
    }
    this.finish(new Error(`OpenAI Realtime 拒绝了请求${detail}。`));
  }

  private finish(error?: Error) {
    if (this.phase === 'closed') return;
    const wasReady = this.phase === 'ready';
    this.phase = 'closed';
    clearTimeout(this.timer);
    this.cancelBatch(false);
    clearTimeout(this.transcriptTimer);
    this.transcriptQueue = [];
    this.ready?.reject(error ?? new Error('Realtime 连接已取消。'));
    this.ready = undefined;
    this.socket?.close();
    const events = this.events;
    this.events = undefined;
    if (wasReady && error) events?.disconnected(error);
  }
}
