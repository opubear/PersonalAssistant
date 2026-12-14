import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  type AgentAnswer,
  type AgentInteraction,
  type ManagedConversation,
} from '../../ai/src/conversation.js';
import { GptLive } from '../../ai/src/gpt-live.js';
import { RealtimeVoice } from '../../ai/src/realtime-voice.js';
import {
  type VoiceLive,
  type VoiceStrategy,
  type VoiceTranscript,
} from '../../ai/src/voice-live.js';
import { PipeWireAudioPlatform, type AudioPlatform } from './audio-platform.js';
import { createConversation } from '../../ai/src/provider.js';
import { agentProviders } from '../../ai/src/configuration.js';
import { ScreenSession, screenOptions } from './screen-session.js';
import { directScreenContext, SummaryScreenContext } from './screen-conversation.js';
import { ScreenInputGallery } from './screen-inputs.js';
import { IncrementalScreenContext, type ScreenUploadInfo } from './screen-incremental.js';
import { VoiceSession } from './voice-session.js';
import { VoiceLog } from './voice-log.js';
import { loadVoiceSettings } from './voice-settings.js';
import {
  configurationSchema,
  defaultConfiguration,
  defaultReaderConfiguration,
  readerConfiguration,
  loadConfiguration,
  saveConfiguration,
  type AgentConfiguration,
} from './configuration.js';
import { atomicWrite, messageOf } from './files.js';
import {
  KnowledgeAssistant,
  KnowledgeIndexer,
  imagePrompt,
  type ScreenTarget,
} from './knowledge.js';
import { KnowledgeStore, type KnowledgeItem, type AnalysisStatus } from './knowledge-store.js';
import { type CapturePlatform, type ScreenshotReceipt } from './platform.js';

interface PendingInteraction {
  session: ManagedConversation;
  group: string;
  request: AgentInteraction;
  answer(value: AgentAnswer): void;
}
class VoiceSourceUnavailable extends Error {}

export class CaptureService {
  private readonly store: KnowledgeStore;
  private readonly initialized: Promise<void>;
  private personalContext = '';
  private assistant?: KnowledgeAssistant;
  private agentStartup?: Promise<KnowledgeAssistant>;
  private selectedSourceId?: string;
  private primary?: ManagedConversation;
  private indexer?: KnowledgeIndexer;
  private readerFailures = new Set<string>();
  private generation = randomUUID();
  private readerGeneration = randomUUID();
  private sessions = new Set<ManagedConversation>();
  private interactions = new Map<string, PendingInteraction>();
  private closing = false;
  private closed?: Promise<void>;
  private screen?: ScreenSession;
  private screenStarting?: AbortController;
  private readonly voice: VoiceSession;
  private readonly voiceLog: VoiceLog;
  constructor(
    readonly directory: string,
    private readonly platform: CapturePlatform,
    private readonly emit: (event: string, data: Record<string, unknown>) => void,
    hotkey = true,
    audio: AudioPlatform = new PipeWireAudioPlatform(),
    createLive: (strategy: VoiceStrategy) => VoiceLive = (strategy) =>
      strategy === 'realtime' ? RealtimeVoice.fromEnv() : GptLive.fromEnv(),
    private readonly makeConversation = createConversation,
  ) {
    this.voiceLog = new VoiceLog(directory);
    this.voice = new VoiceSession(
      audio,
      createLive,
      emit,
      (transcript, signal) => this.answerVoice(transcript, signal),
      {
        loadSettings: () => loadVoiceSettings(directory),
        diagnostic: this.voiceLog.record,
        backgroundFacts: () => this.voiceBackground(),
      },
    );
    this.store = new KnowledgeStore(join(directory, 'library'));
    try {
      this.store.interruptAnalyses(
        '上次分析因应用退出或服务中断而停止。点击“重试资料概述”可重新分析。',
      );
    } catch (error) {
      this.warning(error);
    }
    platform.onShortcut = (receipt) => {
      if (!this.closing)
        void (receipt ? this.archiveCapture(receipt) : this.capture()).catch((error) =>
          this.warning(error),
        );
    };
    platform.onWarning = (message) => this.warning(new Error(message));
    platform.onStatusChanged = (status) => {
      if (!this.closing) emit('permissionsChanged', { ...status });
    };
    this.initialized = platform.initialize(hotkey);
    void this.initialized.catch(() => {});
  }
  async dispatch(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closing) throw new Error('服务正在退出。');
    switch (method) {
      case 'initialize': {
        await this.initialized;
        let configuration = defaultConfiguration();
        try {
          configuration = loadConfiguration(this.directory) ?? configuration;
        } catch (error) {
          this.warning(new Error(`无法读取 agent 设置，原文件未被覆盖：${messageOf(error)}`));
        }
        let reader: Record<string, unknown>;
        try {
          reader = this.readerState();
        } catch (error) {
          reader = {
            configured: false,
            configuration: defaultReaderConfiguration(),
            error: messageOf(error),
          };
          this.warning(error);
        }
        const permissions = await this.platform.status();
        return {
          protocolVersion: 1,
          directory: this.directory,
          permissions,
          configuration,
          agentProviders,
          readerDefaults: defaultReaderConfiguration(),
          reader,
          voice: this.voice.status(),
          screen: this.platform.openScreen
            ? { ...(this.screen?.status() ?? { state: 'stopped' }), supported: true }
            : {
                state: 'stopped',
                supported: false,
                reason: permissions.message || '当前平台不支持屏幕协作。',
              },
        };
      }
      case 'permissions/status':
        await this.initialized;
        return this.platform.status();
      case 'permissions/request':
        await this.initialized;
        return this.platform.requestPermission(
          z.enum(['accessibility', 'screenCapture']).parse(params.kind),
        );
      case 'context/set': {
        const context = z
          .string()
          .refine((text) => Buffer.byteLength(text) <= 1024 * 1024)
          .parse(params.text);
        if (context !== this.personalContext) {
          this.personalContext = context;
          await this.endVoiceForContextChange('个人记忆已更新，本次语音对话已结束。');
        }
        return {};
      }
      case 'capture':
        await this.initialized;
        return (await this.capture()).receipt;
      case 'library/list':
        return this.store.list().map((item) => this.describeItem(item));
      case 'library/content': {
        const id = z.string().parse(params.id),
          item = this.describeItem(this.store.item(id));
        if (item.state === 'ready') item.summary = this.store.summary(id);
        return {
          item,
          path: this.store.contentPath(id),
          summaryPath: this.store.summaryPath(id),
          ...(item.kind === 'text' ? { text: this.store.text(id) } : {}),
        };
      }
      case 'library/addText':
        return this.added(this.store.addText(z.string().parse(params.text)));
      case 'library/addImage':
        return this.added(this.store.addImage(z.string().parse(params.path)));
      case 'library/summarize':
        return this.summarize(
          z.string().parse(params.id),
          z.boolean().optional().parse(params.force) ?? false,
        );
      case 'reader/configure': {
        const configuration = readerConfiguration(
          configurationSchema.parse({
            ...z.record(z.string(), z.unknown()).parse(params.configuration),
            basePrompt: '',
          }),
        );
        saveConfiguration(this.directory, configuration, 'reader-settings.json');
        this.stopReader(
          '读图设置已更改，未完成的分析已中断。点击“重试资料概述”可使用新设置重新分析。',
        );
        this.emit('libraryChanged', {});
        for (const id of this.readerFailures) {
          void this.summarize(id, this.store.item(id).state === 'ready').catch((error) =>
            this.warning(error),
          );
        }
        return this.readerState();
      }
      case 'agent/start': {
        const configuration = configurationSchema.parse(params.configuration);
        saveConfiguration(this.directory, configuration);
        await Promise.all([
          this.endVoiceForContextChange('问答会话已更换，本次语音对话已结束。'),
          this.startAgent(configuration),
        ]);
        return { ready: true };
      }
      case 'agent/stop':
        this.stopAgent();
        return {};
      case 'screen/start':
        return this.startScreen(params);
      case 'screen/stop': {
        this.screenStarting?.abort(new Error('屏幕协作已停止。'));
        const screen = this.screen;
        if (screen) {
          const voice =
            this.voice.status().screenSessionId === screen.id ? this.voice.stop() : undefined;
          await Promise.all([voice, screen.stop()]);
        }
        return {};
      }
      case 'screen/ask': {
        const session = this.screen;
        if (!session || session.id !== params.sessionId) throw new Error('屏幕协作会话已结束。');
        return session.ask(z.string().trim().min(1).max(32_000).parse(params.text));
      }
      case 'voice/status':
        return this.voice.status();
      case 'voice/start': {
        if (params.screenSessionId !== undefined) {
          const screen = this.screen;
          if (
            !screen ||
            screen.id !== params.screenSessionId ||
            screen.status().state !== 'sharing'
          )
            throw new Error('请先开始屏幕协作。');
          return this.voice.start({
            id: screen.id,
            signal: screen.signal,
            delegate: (history, signal) => this.answerScreenVoice(screen, history, signal),
          });
        }
        if (this.voice.status().state === 'stopped')
          this.selectedSourceId = z.string().uuid().nullish().parse(params.selectedId) ?? undefined;
        return this.voice.start();
      }
      case 'voice/selectSource':
        this.selectedSourceId = z.string().uuid().nullable().parse(params.selectedId) ?? undefined;
        return {};
      case 'voice/stop':
        if (
          params.screenSessionId !== undefined &&
          params.screenSessionId !== this.voice.status().screenSessionId
        )
          return this.voice.status();
        return this.voice.stop();
      case 'chat/ask':
        if (!this.assistant) throw new Error('请先启动 agent 会话。');
        return this.assistant.ask(z.string().parse(params.text));
      case 'interaction/respond':
        this.respond(params);
        return {};
      default:
        throw new Error(`未知方法：${method}`);
    }
  }
  private async startScreen(params: Record<string, unknown>) {
    if (
      (this.screenStarting && !this.screenStarting.signal.aborted) ||
      (this.screen && this.screen.status().state !== 'stopped')
    )
      throw new Error('屏幕协作已经开始。');
    const starting = new AbortController();
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(starting.signal.reason);
    starting.signal.addEventListener('abort', cancel, { once: true });
    this.screenStarting = starting;
    try {
      await Promise.race([this.initialized, cancelled.promise]);
      starting.signal.throwIfAborted();
    } finally {
      starting.signal.removeEventListener('abort', cancel);
      if (this.screenStarting === starting) this.screenStarting = undefined;
    }
    if (!this.platform.openScreen)
      throw new Error((await this.platform.status()).message || '当前平台不支持屏幕共享。');
    const options = screenOptions.parse(params);
    const group = randomUUID();
    const configuration = loadConfiguration(this.directory) ?? defaultConfiguration();
    const gallery = new ScreenInputGallery(
      (event, data) => this.emit(event, { sessionId: group, ...data }),
      (error) => this.warning(new Error(`屏幕图片预览失败：${messageOf(error)}`)),
    );
    let context = directScreenContext;
    if (options.context !== 'direct') {
      const reader = this.readerConfiguration();
      const createReader = () => this.makeSession(reader, group, false);
      const reportFailure = (error: unknown) =>
        this.warning(new Error(`屏幕概述预取已暂停：${messageOf(error)}`));
      const reportRead = (frameId: number, readMs: number, upload?: ScreenUploadInfo) =>
        this.emit('screenTiming', {
          kind: 'summary',
          sessionId: group,
          at: new Date().toISOString(),
          frameId,
          reader: reader.model ?? reader.provider,
          readMs,
          ...upload,
        });
      context =
        options.context === 'incremental'
          ? new IncrementalScreenContext(
              createReader,
              options.fullFrameInterval,
              reportFailure,
              reportRead,
              gallery,
            )
          : new SummaryScreenContext(createReader, reportFailure, reportRead, gallery);
    }
    const source = this.platform.openScreen();
    let chat: ManagedConversation;
    try {
      chat = this.makeSession(configuration, group, false);
    } catch (error) {
      await source.close();
      throw error;
    }
    const session = new ScreenSession(group, options, source, chat, context, this.emit, gallery);
    this.screen = session;
    return session.start();
  }
  private voiceBackground(): string {
    let items: KnowledgeItem[] = [];
    try {
      items = this.store.list();
    } catch (error) {
      this.warning(error);
    }
    const describe = (item: KnowledgeItem) => {
      let summary: string | undefined;
      if (item.state === 'ready') {
        try {
          summary = this.store.readSummary(item).slice(0, 240);
        } catch (error) {
          this.warning(error);
        }
      }
      return {
        id: item.id,
        kind: item.kind,
        source: item.source.slice(0, 120),
        createdAt: item.createdAt,
        state: item.state,
        summary,
      };
    };
    const selected = items.find((item) => item.id === this.selectedSourceId);
    const latest = this.store.latestScreenshot(items);
    return JSON.stringify({
      personalMemory: this.personalContext.slice(0, 2400),
      libraryCount: items.length,
      selected: selected ? describe(selected) : null,
      latestScreenshot: latest ? describe(latest) : null,
      recent: items
        .filter((item) => item !== selected && item !== latest)
        .slice(-3)
        .reverse()
        .map(describe),
    });
  }
  private async answerVoice(transcript: readonly VoiceTranscript[], signal: AbortSignal) {
    signal.throwIfAborted();
    const utterance = transcript.findLast((item) => item.role === 'user')?.text.trim();
    if (!utterance) return '没有收到用户问题，请再说一遍。';
    const selectedId = this.selectedSourceId;
    const history = transcript
      .map(({ role, text }) => `${role === 'user' ? '用户' : '助手'}：${text}`)
      .join('\n')
      .slice(-12_000);
    try {
      const latestId = this.store.latestScreenshot()?.id;
      const assistant = await this.ensureVoiceAssistant();
      signal.throwIfAborted();
      const answer = await assistant.ask(
        '根据本次语音对话的转写，回答用户最新的请求；转写可能有误，必要时请澄清。\n' + history,
        signal,
        {
          utterance,
          resolve: (target, supportsImages) =>
            this.resolveVoiceSource(target, selectedId, latestId, supportsImages, signal),
        },
      );
      signal.throwIfAborted();
      this.emit('voiceAnswer', { response: answer.response });
      return answer.response;
    } catch (error) {
      if (!signal.aborted) this.warning(error);
      if (error instanceof VoiceSourceUnavailable) return error.message;
      throw error;
    }
  }
  private async answerScreenVoice(
    screen: ScreenSession,
    history: readonly VoiceTranscript[],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const question = history.findLast(({ role }) => role === 'user')?.text.trim();
    if (!question) return '请再说一遍问题。';
    const data = { sessionId: screen.id };
    let pending;
    try {
      pending = screen.ask(question, signal);
    } catch (error) {
      // Typed and spoken questions share the same turn lock.
      return messageOf(error);
    }
    this.emit('screenVoiceTurn', { ...data, state: 'asking', question });
    try {
      const result = await pending;
      signal.throwIfAborted();
      this.emit('screenVoiceTurn', { ...data, state: 'answered', ...result });
      return result.response;
    } catch (error) {
      this.emit('screenVoiceTurn', {
        ...data,
        state: 'ended',
        message: signal.aborted ? '语音提问已取消。' : messageOf(error),
      });
      throw error;
    }
  }
  private ensureVoiceAssistant() {
    if (this.assistant) return this.assistant;
    if (this.agentStartup) return this.agentStartup;
    return this.startAgent(loadConfiguration(this.directory) ?? defaultConfiguration());
  }
  private async resolveVoiceSource(
    target: ScreenTarget,
    selectedId: string | undefined,
    latestId: string | undefined,
    supportsImages: boolean,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    let item: KnowledgeItem;
    if (target === 'current') {
      await this.initialized;
      signal.throwIfAborted();
      const captured = await this.capture(signal);
      if (!captured.item)
        throw new VoiceSourceUnavailable('当前窗口已截图，但归档失败，请查看桌面提示。');
      item = captured.item;
    } else {
      const id = target === 'selected' ? selectedId : latestId;
      if (!id)
        throw new VoiceSourceUnavailable(
          target === 'selected'
            ? '请先在资料列表选中要看的资料。'
            : '资料库里还没有已保存的窗口截图。',
        );
      item = this.store.item(id);
    }
    signal.throwIfAborted();
    if (!supportsImages && item.kind === 'image' && item.state !== 'ready')
      return this.summarize(item.id);
    return item;
  }
  private async endVoiceForContextChange(message: string) {
    const voice = this.voice.status();
    if (voice.state === 'stopped' || voice.screenSessionId) return;
    await this.voice.stop();
    if (!this.closing) this.emit('status', { message });
  }

  private warning(error: unknown) {
    this.emit('warning', { message: messageOf(error) });
  }
  private readerConfiguration() {
    return readerConfiguration(loadConfiguration(this.directory, 'reader-settings.json'));
  }
  private readerState() {
    const configuration = this.readerConfiguration();
    return {
      configured: true,
      configuration,
      prompt: imagePrompt,
    };
  }
  private describeItem(item: KnowledgeItem): KnowledgeItem {
    const analysis = this.indexer?.analysis(item) ?? item.analysis;
    if (analysis) return { ...item, analysis };
    let stage: AnalysisStatus['stage'] =
      item.state === 'ready' ? 'completed' : item.state === 'failed' ? 'failed' : 'idle';
    let message = item.error;
    if (stage === 'idle') {
      try {
        this.readerConfiguration();
      } catch (error) {
        stage = 'unconfigured';
        message = `读图设置不可用：${messageOf(error)}`;
      }
    }
    return {
      ...item,
      analysis: { stage, updatedAt: item.createdAt, ...(message ? { message } : {}) },
    };
  }
  private added(item: KnowledgeItem) {
    this.emit('libraryChanged', {});
    void this.summarize(item.id).catch((error) =>
      this.warning(new Error(`资料已保存，概述未完成：${messageOf(error)}`)),
    );
    return this.describeItem(this.store.item(item.id));
  }
  private readerFailed(id: string, error: unknown) {
    const message = messageOf(error);
    this.readerFailures.add(id);
    if (this.store.item(id).analysis?.stage !== 'failed') {
      this.store.markFailed(id, message);
      this.emit('analysisChanged', { id, analysis: this.store.item(id).analysis });
      this.emit('libraryChanged', {});
    }
    this.emit('readerError', { id, message });
  }
  private async summarize(id: string, force = false) {
    this.store.item(id);
    const group = this.readerGeneration;
    try {
      const item = await this.ensureIndexer().summarize(id, force);
      if (group === this.readerGeneration) this.readerFailures.delete(id);
      return item;
    } catch (error) {
      if (!this.closing && group === this.readerGeneration) this.readerFailed(id, error);
      throw error;
    }
  }
  private ensureIndexer() {
    if (this.closing) throw new Error('服务正在退出，新的概述任务未启动。');
    if (this.indexer) return this.indexer;
    const config = this.readerConfiguration();
    const group = this.readerGeneration;
    this.indexer = new KnowledgeIndexer(
      this.store,
      config,
      () => this.makeSession(config, group, false),
      (event, data) => {
        if (group === this.readerGeneration) this.emit(event, data);
      },
    );
    return this.indexer;
  }
  private makeSession(config: AgentConfiguration, group: string, primary: boolean) {
    const session = this.makeConversation(config, this.directory);
    this.sessions.add(session);
    session.onClosed = () => {
      this.sessions.delete(session);
      this.cancelInteractions((value) => value.session === session);
    };
    session.onScreenCleanupProgress = () => {
      if (this.closing) this.emit('screenCleanupProgress', {});
    };
    session.onInteraction = (request, answer) => {
      if (
        this.closing ||
        ![this.screen?.id, this.generation, this.readerGeneration].includes(group)
      ) {
        answer({ kind: 'cancelled' });
        return;
      }
      const id = randomUUID();
      this.interactions.set(id, { session, group, request, answer });
      this.emit('interaction', { id, ...request, initialText: request.initialText ?? '' });
    };
    session.onDisconnect = (error) => {
      this.cancelInteractions((value) => value.session === session);
      if (primary && group === this.generation) {
        this.stopAgent();
        this.warning(error);
      }
    };
    session.onInteractionPending = (waiting) => {
      if (!waiting) this.cancelInteractions((value) => value.session === session);
    };
    if (primary) {
      session.onProgress = (text) => {
        if (group === this.generation) this.emit('progress', { text });
      };
    }
    return session;
  }
  private startAgent(config: AgentConfiguration) {
    this.stopAgent();
    const startup = this.openAgent(config, this.generation);
    this.agentStartup = startup;
    const clear = () => {
      if (this.agentStartup === startup) this.agentStartup = undefined;
    };
    void startup.then(clear, clear);
    return startup;
  }
  private async openAgent(config: AgentConfiguration, group: string) {
    const session = this.makeSession(config, group, true);
    this.primary = session;
    const assistant = new KnowledgeAssistant(
      this.store,
      session,
      () => this.makeSession(config, group, false),
      () => this.personalContext,
      (event, data) => {
        if (group === this.generation) this.emit(event, data);
      },
    );
    this.emit('agentState', { state: 'starting' });
    try {
      await session.start();
      if (group !== this.generation) throw new Error('启动已取消。');
      this.assistant = assistant;
      this.emit('agentState', { state: 'ready' });
      return assistant;
    } catch (error) {
      if (group === this.generation) this.stopAgent();
      throw error;
    }
  }
  private stopAgent() {
    this.agentStartup = undefined;
    const group = this.generation;
    this.generation = randomUUID();
    this.assistant?.stop();
    this.assistant = undefined;
    const session = this.primary;
    this.primary = undefined;
    if (session) {
      session.stop();
      void session
        .close()
        .catch(() => {})
        .finally(() => this.sessions.delete(session));
    }
    this.cancelInteractions((value) => value.group === group);
    this.emit('agentState', { state: 'stopped' });
  }
  private stopReader(message = '应用退出，分析已中断。点击“重试资料概述”可重新分析。') {
    const group = this.readerGeneration;
    this.indexer?.stop(message);
    this.readerGeneration = randomUUID();
    this.indexer = undefined;
    this.cancelInteractions((value) => value.group === group);
  }
  private respond(params: Record<string, unknown>) {
    const id = z.string().parse(params.id),
      pending = this.interactions.get(id);
    if (!pending) throw new Error('该交互已结束。');
    const kind = z.enum(['choice', 'text', 'cancelled']).parse(params.kind);
    let value: string | undefined;
    if (kind !== 'cancelled') value = z.string().parse(params.value);
    if (kind === 'choice' && !pending.request.choices.some((choice) => choice.id === value))
      throw new Error('无效选项。');
    if (kind === 'text' && !pending.request.acceptsText) throw new Error('该交互不接受文本。');
    this.interactions.delete(id);
    pending.answer({ kind, value });
  }
  private cancelInteractions(predicate: (value: PendingInteraction) => boolean) {
    for (const [id, value] of this.interactions) {
      if (!predicate(value)) continue;
      this.interactions.delete(id);
      value.answer({ kind: 'cancelled' });
      this.emit('interactionCancelled', { ids: [id] });
    }
  }
  private async capture(signal?: AbortSignal) {
    const receipt = await this.platform.capture(signal);
    return this.archiveCapture(receipt);
  }
  private async archiveCapture(
    receipt: ScreenshotReceipt,
  ): Promise<{ receipt: ScreenshotReceipt; item?: KnowledgeItem }> {
    if (this.closing) throw new Error('截图已取消。');
    const path = fileURLToPath(receipt.fileURL);
    let item: KnowledgeItem;
    try {
      item = this.store.addImage(path, receipt.appName, true);
      this.emit('libraryChanged', {});
    } catch (error) {
      this.warning(new Error(`截图已保存，但归档失败：${messageOf(error)}`));
      this.emit('captured', { ...receipt });
      return { receipt };
    }
    this.emit('captured', { ...receipt });
    try {
      const configuration = this.readerConfiguration();
      const result = {
        screenshot: receipt,
        provider: configuration.provider,
        session: this.readerGeneration,
        status: 'queued',
        response: '',
        error: undefined as string | undefined,
        finishedAt: undefined as string | undefined,
      };
      this.emit('screenshotResult', { ...result });
      const finish = async () => {
        try {
          const pending = this.summarize(item.id);
          result.status = 'running';
          try {
            this.emit('screenshotResult', { ...result });
          } catch (error) {
            this.reportArchiveFailure(error);
          }
          await pending;
          result.response = this.store.summary(item.id);
          result.status = 'completed';
        } catch (error) {
          result.status = 'failed';
          result.error = messageOf(error);
          this.reportArchiveFailure(error);
        }
        result.finishedAt = new Date().toISOString();
        try {
          atomicWrite(path.replace(/\.png$/i, '.agent.json'), JSON.stringify(result, null, 2));
        } catch (error) {
          this.reportArchiveFailure(error);
        }
        this.emit('screenshotResult', { ...result });
      };
      void finish().catch((error) => this.reportArchiveFailure(error));
    } catch (error) {
      this.readerFailed(item.id, error);
      this.warning(error);
    }
    return { receipt, item };
  }
  private reportArchiveFailure(error: unknown) {
    try {
      this.warning(error);
    } catch (notificationError) {
      console.error(`截图归档：${messageOf(error)}（通知失败：${messageOf(notificationError)}）`);
    }
  }
  close(): Promise<void> {
    if (this.closed) return this.closed;
    this.closing = true;
    this.screenStarting?.abort(new Error('服务正在退出。'));
    this.stopAgent();
    this.stopReader();
    this.closed = (async () => {
      await Promise.allSettled([
        this.initialized,
        this.platform.close(),
        this.voice.stop(),
        this.screen?.stop(),
        ...[...this.sessions].map((session) => session.close()),
      ]);
      await this.voiceLog.flush();
    })();
    return this.closed;
  }
}
