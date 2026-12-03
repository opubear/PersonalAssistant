import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ManagedConversation } from '../../ai/src/conversation.js';
import {
  frameComparisons,
  sampleScreen,
  screenThumbnail,
  type ScreenSample,
} from './screen-comparison.js';
import {
  ScreenConversationHarness,
  ScreenTurn,
  type ScreenContextStrategy,
  type ScreenFrame,
} from './screen-conversation.js';
import { ScreenMcpScope } from './screen-mcp.js';
import { messageOf } from './files.js';

export interface ScreenSource {
  capture(signal: AbortSignal): Promise<Buffer>;
  close(): Promise<void>;
}

export const screenOptions = z.object({
  intervalMs: z.number().int().min(250).max(60_000).default(1000),
  comparison: z
    .enum(Object.keys(frameComparisons) as (keyof typeof frameComparisons)[])
    .default('balanced'),
  context: z.enum(['direct', 'summary']).default('summary'),
});

export class ScreenSession {
  private readonly lifetime = new AbortController();
  private frames: ScreenFrame[] = [];
  private sequence = 0;
  private sampling?: Promise<void>;
  private preparingContext?: Promise<void>;
  private turn?: Promise<{ response: string; frameIds: number[] }>;
  private stopping?: Promise<void>;
  private state: 'starting' | 'sharing' | 'stopping' | 'stopped' = 'starting';
  private mcp?: ScreenMcpScope;
  private readonly harness: ScreenConversationHarness;
  constructor(
    readonly id: string,
    private readonly options: z.infer<typeof screenOptions>,
    private readonly source: ScreenSource,
    private readonly chat: ManagedConversation,
    private readonly context: ScreenContextStrategy,
    private readonly emit: (event: string, data: Record<string, unknown>) => void,
  ) {
    this.harness = new ScreenConversationHarness(chat, context);
    this.chat.onDisconnect = (error) => void this.stop(messageOf(error));
  }
  status() {
    return { id: this.id, state: this.state, ...this.options };
  }
  get signal() {
    return this.lifetime.signal;
  }

  async start() {
    this.emit('screenState', this.status());
    try {
      if (this.options.context === 'summary') this.mcp = new ScreenMcpScope();
      await this.chat.start(this.mcp?.server);
      this.lifetime.signal.throwIfAborted();
      if (this.options.context === 'direct' && !this.chat.supportsImages)
        throw new Error('问答模型不支持图片，请选择「概述优先」或更换模型。');
      // Require one usable frame before accepting questions.
      const first = await this.sample();
      this.lifetime.signal.throwIfAborted();
      this.state = 'sharing';
      this.emit('screenState', this.status());
      this.sampling = this.observe(first).catch((error) => {
        if (!this.lifetime.signal.aborted) void this.stop(messageOf(error));
      });
      return this.status();
    } catch (error) {
      await this.stop(messageOf(error));
      throw error;
    }
  }
  private async sample(previous?: ScreenSample) {
    const png = await this.source.capture(this.lifetime.signal);
    this.lifetime.signal.throwIfAborted();
    const current = sampleScreen(png);
    if (!previous || frameComparisons[this.options.comparison](previous, current)) {
      const frame = { id: ++this.sequence, capturedAt: new Date().toISOString(), png };
      this.frames.push(frame);
      if (this.frames.length > 4) this.frames.shift();
      this.preparingContext = this.context.observe?.(this.frames, this.lifetime.signal);
      this.emit('screenFrame', {
        sessionId: this.id,
        id: frame.id,
        capturedAt: frame.capturedAt,
        thumbnail: screenThumbnail(current),
      });
    }
    return current;
  }
  private async observe(previous: ScreenSample) {
    const signal = this.lifetime.signal;
    let wait = this.options.intervalMs;
    while (!signal.aborted) {
      await delay(wait, undefined, { signal });
      const started = performance.now();
      previous = await this.sample(previous);
      wait = Math.max(0, this.options.intervalMs - (performance.now() - started));
    }
  }
  ask(question: string, caller?: AbortSignal) {
    if (this.state !== 'sharing') throw new Error('请先开始屏幕协作。');
    if (this.turn) throw new Error('请等待上一条回复。');
    const frames = [...this.frames];
    const signal = caller ? AbortSignal.any([caller, this.signal]) : this.signal;
    signal.throwIfAborted();
    this.turn = this.answer(question, frames, signal).finally(() => {
      this.turn = undefined;
    });
    return this.turn;
  }
  private async answer(question: string, frames: ScreenFrame[], signal: AbortSignal) {
    const directory = await mkdtemp(join(this.mcp?.directory ?? tmpdir(), 'qiyi-screen-turn-'));
    try {
      const turn = new ScreenTurn(question, frames, directory, signal);
      const answer = await this.harness.answer(turn, this.mcp);
      signal.throwIfAborted();
      return { response: answer, frameIds: frames.map((frame) => frame.id) };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  stop(reason?: string): Promise<void> {
    if (this.stopping) return this.stopping;
    this.state = 'stopping';
    this.emit('screenState', this.status());
    this.lifetime.abort(new Error('屏幕协作已停止。'));
    this.chat.stop();
    this.frames = [];
    this.stopping = Promise.allSettled([
      this.source.close(),
      this.chat.close(),
      this.sampling,
      this.preparingContext,
      this.turn,
    ]).then(() => {
      this.mcp?.close();
      this.state = 'stopped';
      this.emit('screenState', { ...this.status(), reason });
    });
    return this.stopping;
  }
}
