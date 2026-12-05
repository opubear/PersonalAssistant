import assert from 'node:assert/strict';
import test from 'node:test';
import { RealtimeVoice } from '../apps/ai/src/realtime-voice.js';
import {
  type VoiceBackground,
  type VoiceLiveEvents,
  type VoiceTranscript,
} from '../apps/ai/src/voice-live.js';

class TestSocket extends EventTarget {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Record<string, any>[] = [];

  send(data: string) {
    assert.equal(this.readyState, WebSocket.OPEN);
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }

  receive(type: string, fields = {}) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, ...fields }) }));
  }
}

function session(socket: TestSocket) {
  return new RealtimeVoice({ apiKey: 'fixture' }, (url, key) => {
    assert.equal(url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    assert.equal(key, 'fixture');
    return socket;
  });
}

async function open(
  socket: TestSocket,
  live: RealtimeVoice,
  events: VoiceLiveEvents,
  background?: VoiceBackground,
) {
  const ready = live.start(
    events,
    [
      { role: 'user', text: '旧问题' },
      { role: 'assistant', text: '旧答复' },
    ],
    background,
  );
  socket.receive('session.created');
  socket.receive('session.updated');
  await ready;
}

test('Realtime negotiates audio, seeds context and stops unplayed audio on interruption', async () => {
  const socket = new TestSocket();
  const live = session(socket);
  const played: Buffer[] = [];
  const busy: boolean[] = [];
  let discarded = 0;
  try {
    const starting = open(
      socket,
      live,
      {
        audio: (data) => played.push(data),
        busy: (active) => busy.push(active),
        interruptAudio() {
          discarded++;
          return 60;
        },
        disconnected: assert.fail,
      },
      { instructions: '说中文', facts: '{"selected":"本地文档"}' },
    );
    await starting;
    const [configuration, background, user, assistant] = socket.sent;
    assert.equal(configuration?.type, 'session.update');
    assert.match(configuration?.session.instructions, /说中文/);
    assert.doesNotMatch(configuration?.session.instructions, /本地文档/);
    assert.equal(background?.item.role, 'user');
    assert.match(background?.item.content[0].text, /本地文档/);
    assert.deepEqual(configuration?.session.audio.input.format, {
      type: 'audio/pcm',
      rate: 24_000,
    });
    assert.equal(configuration?.session.tool_choice, undefined);
    assert.equal(configuration?.session.audio.input.turn_detection.interrupt_response, true);
    assert.deepEqual(user?.item.content, [{ type: 'input_text', text: '旧问题' }]);
    assert.deepEqual(assistant?.item.content, [{ type: 'output_text', text: '旧答复' }]);

    const pcm = Buffer.alloc(4800, 1); // 100 ms
    assert.equal(live.sendAudio(pcm), true);
    assert.deepEqual(socket.sent.at(-1), {
      type: 'input_audio_buffer.append',
      audio: pcm.toString('base64'),
    });
    socket.receive('response.created', { response: { id: 'resp' } });
    const chunk = {
      response_id: 'resp',
      item_id: 'item',
      content_index: 0,
      delta: pcm.toString('base64'),
    };
    socket.receive('response.output_audio.delta', chunk);
    assert.deepEqual(played, [pcm]);
    socket.bufferedAmount = 32 * 1024;
    assert.equal(live.sendAudio(pcm), false);
    socket.receive('input_audio_buffer.speech_started');
    assert.equal(discarded, 1);
    assert.deepEqual(
      { ...socket.sent.at(-1), event_id: undefined },
      {
        type: 'conversation.item.truncate',
        event_id: undefined,
        item_id: 'item',
        content_index: 0,
        audio_end_ms: 40,
      },
    );
    socket.receive('response.output_audio.delta', chunk);
    assert.equal(played.length, 1);
    socket.receive('response.done', { response: { id: 'resp', status: 'cancelled' } });
    assert.deepEqual(busy, [true, false]);
    socket.bufferedAmount = 0;
    assert.equal(live.sendAudio(pcm), true);
  } finally {
    await live.close();
  }
});

test('Realtime returns correlated Agent results and cancels stale work on new speech', async () => {
  const socket = new TestSocket();
  const live = session(socket);
  const first = Promise.withResolvers<string>(),
    second = Promise.withResolvers<string>();
  const pending = [first.promise, second.promise];
  const busy: boolean[] = [];
  const errors: (string | null)[] = [];
  const queries: string[] = [],
    signals: AbortSignal[] = [];
  const toolResponse = (id: string, question: string) =>
    socket.receive('response.done', {
      response: {
        id: 'resp_' + id,
        status: 'completed',
        output: [
          {
            type: 'function_call',
            call_id: id,
            name: 'ask_qiyi',
            arguments: JSON.stringify({ question }),
            status: 'completed',
          },
        ],
      },
    });
  try {
    await open(
      socket,
      live,
      {
        audio() {},
        busy: active => busy.push(active),
        providerError: (_category, code) => errors.push(code),
        async delegate(history, signal) {
          queries.push(history[0]!.text);
          signals.push(signal);
          return pending.shift()!;
        },
        disconnected: assert.fail,
      },
      { screen: true },
    );
    assert.equal(socket.sent[0]!.session.tool_choice, 'required');
    assert.match(socket.sent[0]!.session.instructions, /屏幕协作/);
    toolResponse('call_1', '屏幕上有哪些笔记？');
    assert.deepEqual(queries, ['屏幕上有哪些笔记？']);
    assert.equal(
      socket.sent.some((event) => event.type === 'response.create'),
      false,
    );
    first.resolve('有会议笔记');
    await new Promise((done) => setImmediate(done));
    const [toolOutput, followup] = socket.sent.slice(-2);
    assert.equal(toolOutput?.item.call_id, 'call_1');
    assert.deepEqual(JSON.parse(toolOutput?.item.output), { answer: '有会议笔记' });
    assert.equal(followup?.type, 'response.create');
    assert.equal(followup?.response.tool_choice, 'none');
    assert.equal(busy.at(-1), true);
    socket.receive('error', { error: { code: 'conversation_already_has_active_response' } });
    assert.equal(busy.at(-1), false);
    assert.deepEqual(errors, ['conversation_already_has_active_response']);

    socket.receive('response.created', { response: { id: 'resp_call_2' } });
    toolResponse('call_2', '查另一个文件');
    socket.receive('input_audio_buffer.speech_started');
    assert.equal(signals[1]?.aborted, true);
    assert.equal(socket.sent.at(-1)?.item.call_id, 'call_2');
    assert.match(socket.sent.at(-1)?.item.output, /新的语音输入/);
    const count = socket.sent.length;
    second.resolve('已经过期的结果');
    await new Promise((done) => setImmediate(done));
    assert.equal(socket.sent.length, count);
  } finally {
    first.resolve('');
    second.resolve('');
    await live.close();
  }
});

test('Realtime preserves the user/assistant order when input transcription completes late', async () => {
  const socket = new TestSocket();
  const live = session(socket);
  const transcript: VoiceTranscript[] = [];
  try {
    await open(socket, live, {
      audio() {},
      transcript: (entry) => transcript.push(entry),
      disconnected: assert.fail,
    });
    socket.receive('input_audio_buffer.committed', { item_id: 'input' });
    socket.receive('response.done', {
      response: {
        id: 'r',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_audio', transcript: '模型回答' }],
          },
        ],
      },
    });
    assert.deepEqual(transcript, []);
    socket.receive('conversation.item.input_audio_transcription.completed', {
      item_id: 'input',
      transcript: '用户问题',
    });
    assert.deepEqual(transcript, [
      { role: 'user', text: '用户问题' },
      { role: 'assistant', text: '模型回答' },
    ]);
  } finally {
    await live.close();
  }
});

test('Realtime rejects a delayed tool reply while allowing a new automatic reply', async () => {
  const socket = new TestSocket();
  const live = session(socket);
  const played: number[] = [];
  await open(socket, live, {
    audio: (pcm) => played.push(pcm[0]!),
    delegate: async () => '旧结果',
    disconnected: assert.fail,
  });
  try {
    socket.receive('response.done', {
      response: {
        id: 'tool',
        status: 'completed',
        output: [
          {
            type: 'function_call',
            call_id: 'question',
            name: 'ask_qiyi',
            arguments: JSON.stringify({ question: '旧问题' }),
          },
        ],
      },
    });
    await new Promise((done) => setImmediate(done));
    const followup = socket.sent.at(-1)!;
    assert.equal(followup.type, 'response.create');
    socket.receive('input_audio_buffer.speech_started');
    socket.receive('response.created', { response: { id: 'new' } });
    socket.receive('response.created', {
      response: { id: 'old', metadata: followup.response.metadata },
    });
    assert.equal(socket.sent.at(-1)?.type, 'response.cancel');
    assert.equal(socket.sent.at(-1)?.response_id, 'old');
    for (const [response_id, byte] of [
      ['old', 1],
      ['new', 2],
    ] as const) {
      socket.receive('response.output_audio.delta', {
        response_id,
        item_id: response_id,
        content_index: 0,
        delta: Buffer.alloc(960, byte).toString('base64'),
      });
    }
    assert.deepEqual(played, [2]);
  } finally {
    await live.close();
  }
});

test('Realtime releases a missing transcript on deadline and ignores it if it arrives late', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const socket = new TestSocket();
  const live = session(socket);
  const transcript: VoiceTranscript[] = [];
  const warnings: Error[] = [];
  const disconnects: Error[] = [];
  await open(socket, live, {
    audio() {},
    transcript: (fragment) => transcript.push(fragment),
    warning: (error) => warnings.push(error),
    disconnected: (error) => disconnects.push(error),
  });
  try {
    socket.receive('input_audio_buffer.committed', { item_id: 'missing' });
    socket.receive('input_audio_buffer.committed', { item_id: 'real' });
    socket.receive('conversation.item.input_audio_transcription.completed', {
      item_id: 'real',
      transcript: '用户',
    });
    for (const status of ['cancelled', 'incomplete']) {
      socket.receive('response.done', {
        response: {
          id: status,
          status,
          output: [{ type: 'message', role: 'assistant', content: [{ transcript: status }] }],
        },
      });
    }
    assert.deepEqual(transcript, []);
    now = 2000;
    t.mock.timers.tick(2000);
    socket.receive('conversation.item.input_audio_transcription.completed', {
      item_id: 'missing',
      transcript: '过期',
    });
    assert.deepEqual(transcript, [
      { role: 'user', text: '用户' },
      { role: 'assistant', text: 'cancelled' },
      { role: 'assistant', text: 'incomplete' },
    ]);
    socket.receive('error', { error: { code: 'input_audio_buffer_commit_empty' } });
    assert.equal(warnings.length, 1);
    assert.equal(live.sendAudio(Buffer.alloc(960)), true);
    socket.receive('error', { error: { code: 'invalid_api_key' } });
    assert.equal(disconnects.length, 1);
    assert.equal(live.sendAudio(Buffer.alloc(960)), false);
  } finally {
    await live.close();
  }
});

for (const { name, ids, pads, unplayedMs, heardMs } of [
  { name: 'leading silence', ids: ['current'], pads: [120], unplayedMs: 160, heardMs: 0 },
  {
    name: 'previous item tail',
    ids: ['previous', 'current'],
    pads: [120, 0],
    unplayedMs: 90,
    heardMs: 0,
  },
  {
    name: 'previous item drained',
    ids: ['previous', 'current'],
    pads: [120, 0],
    unplayedMs: 21,
    heardMs: 19,
  },
  {
    name: 'new preroll in the same item',
    ids: ['current', 'current'],
    pads: [120, 120],
    unplayedMs: 160,
    heardMs: 40,
  },
]) {
  test(`Realtime truncates at the current item offset with ${name}`, async () => {
    const socket = new TestSocket();
    const live = session(socket);
    await open(socket, live, {
      audio: (_pcm, queued) => queued?.(pads.shift()!),
      interruptAudio: () => unplayedMs,
      disconnected: assert.fail,
    });
    try {
      socket.receive('response.created', { response: { id: 'r' } });
      for (const item_id of ids) {
        socket.receive('response.output_audio.delta', {
          response_id: 'r',
          item_id,
          content_index: 0,
          delta: Buffer.alloc(1920, 1).toString('base64'), // 40 ms of PCM
        });
      }
      socket.receive('input_audio_buffer.speech_started');
      assert.equal(socket.sent.at(-1)?.type, 'conversation.item.truncate');
      assert.equal(socket.sent.at(-1)?.item_id, 'current');
      assert.equal(socket.sent.at(-1)?.audio_end_ms, heardMs);
    } finally {
      await live.close();
    }
  });
}
