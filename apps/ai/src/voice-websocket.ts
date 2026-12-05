/** The subset of the Node WebSocket used by the voice providers. */
export type VoiceSocket = Pick<
  WebSocket,
  'readyState' | 'bufferedAmount' | 'send' | 'close' | 'addEventListener'
>;
export type ConnectVoiceSocket = (url: string, apiKey: string) => VoiceSocket;

// About 250 ms of base64-encoded 24 kHz mono PCM16, including event overhead.
export const voiceAudioBackpressureBytes = 16 * 1024;

export const connectVoiceSocket: ConnectVoiceSocket = (url, apiKey) => {
  // Node accepts headers in its WebSocket constructor. DOM typings expose only protocols.
  const NodeWebSocket = WebSocket as unknown as new (
    url: string,
    options: WebSocketInit,
  ) => VoiceSocket;
  return new NodeWebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
};

export class VoiceTransportInterrupted extends Error {}

// Once a session is ready, its close event supplies the code that decides whether to retry.
export function voiceSocketClosing(socket: VoiceSocket | undefined) {
  return socket?.readyState === WebSocket.CLOSING || socket?.readyState === WebSocket.CLOSED;
}

export function voiceTransportClosed(event: CloseEvent, message: string): Error {
  return [1006, 1011, 1012, 1013].includes(event.code)
    ? new VoiceTransportInterrupted(message)
    : new Error(message);
}

export function voiceApiKey(env: NodeJS.ProcessEnv) {
  const key = env.QIYI_OPENAI_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error('开启语音需要配置 OPENAI_API_KEY。');
  return key;
}
