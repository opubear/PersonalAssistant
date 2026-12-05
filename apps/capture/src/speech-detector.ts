import type { FvadModule } from '@echogarden/fvad-wasm';

export const audioFrameMs = 20;
const startFrames = 3;
export const speechLeadFrames = 9;
const trailingFrames = 6;

export interface SpeechDetector {
  isSpeech(pcm: Buffer): boolean;
  close(): void;
}

let runtime: Promise<FvadModule> | undefined;

export async function createSpeechDetector(sampleRate: number): Promise<SpeechDetector> {
  // WebRTC accepts 16 kHz but not GPT-Live's 24 kHz. Resampling is only
  // for classification, so the audio sent over the wire keeps its quality.
  const detectionRate = sampleRate === 24_000 ? 16_000 : sampleRate;
  if (![8000, 16_000, 32_000, 48_000].includes(detectionRate))
    throw new Error('当前音频采样率不支持本地人声检测。');
  runtime ??= import('@echogarden/fvad-wasm')
    .then(({ default: load }) => load())
    .catch((error) => {
      runtime = undefined;
      throw new Error('无法加载本地人声检测。请安装项目依赖后重试。', { cause: error });
    });
  const module = await runtime;
  let handle = module._fvad_new();
  const sampleCount = detectionRate / 50;
  const pointer = module._malloc(sampleCount * 2);
  if (
    !handle ||
    !pointer ||
    module._fvad_set_sample_rate(handle, detectionRate) !== 0 ||
    module._fvad_set_mode(handle, 2) !== 0
  ) {
    if (handle) module._fvad_free(handle);
    if (pointer) module._free(pointer);
    throw new Error('无法初始化本地人声检测。');
  }

  return {
    isSpeech(pcm) {
      if (!handle || pcm.length !== sampleRate / 25)
        throw new Error('本地人声检测需要完整的 20 毫秒 PCM 帧。');
      const heap = module.HEAP16;
      const start = pointer >> 1;
      if (sampleRate === 24_000) {
        // Average overlapping sample intervals when converting three samples to two.
        for (let input = 0, output = start; input < pcm.length; input += 6, output += 2) {
          const a = pcm.readInt16LE(input);
          const b = pcm.readInt16LE(input + 2);
          const c = pcm.readInt16LE(input + 4);
          heap[output] = (2 * a + b) / 3;
          heap[output + 1] = (b + 2 * c) / 3;
        }
      } else {
        for (let i = 0; i < sampleCount; i++) heap[start + i] = pcm.readInt16LE(i * 2);
      }
      const result = module._fvad_process(handle, pointer, sampleCount);
      if (result < 0) throw new Error('本地人声检测无法分析这一帧。');
      return result === 1;
    },
    close() {
      if (!handle) return;
      module._free(pointer);
      module._fvad_free(handle);
      handle = 0;
    },
  };
}

/** Keeps a little audio on both sides of detected speech to preserve consonants. */
export class SpeechGate {
  private lead: (Buffer | undefined)[] = [];
  private hits = 0;
  private tail = 0;
  private readonly minMeanSquare: number;

  constructor(
    private readonly detector: SpeechDetector,
    private readonly silence: Buffer,
    minInputDbfs: number | null,
  ) {
    this.minMeanSquare = minInputDbfs === null ? 0 : 32768 ** 2 * 10 ** (minInputDbfs / 10);
  }

  push(pcm: Buffer): (Buffer | undefined)[] {
    const retained = this.hasMinimumLevel(pcm) ? pcm : undefined;
    const detected = this.detector.isSpeech(retained ?? this.silence);
    const speech = detected && retained !== undefined;
    if (this.tail) {
      this.tail = speech ? trailingFrames : this.tail - 1;
      return [retained];
    }
    this.lead.push(retained);
    if (this.lead.length > speechLeadFrames) this.lead.shift();
    this.hits = speech ? this.hits + 1 : 0;
    if (this.hits < startFrames) return [];
    const audio = this.lead;
    this.lead = [];
    this.hits = 0;
    this.tail = trailingFrames;
    return audio;
  }

  endUtterance() {
    this.tail = 0;
  }

  reset() {
    this.lead = [];
    this.hits = 0;
    this.tail = 0;
  }

  get speaking() {
    return this.tail > 0;
  }

  close() {
    this.lead = [];
    this.detector.close();
  }

  private hasMinimumLevel(pcm: Buffer) {
    if (this.minMeanSquare === 0) return true;
    let sumSquares = 0;
    for (let offset = 0; offset < pcm.length; offset += 2) {
      const sample = pcm.readInt16LE(offset);
      sumSquares += sample * sample;
    }
    return sumSquares >= this.minMeanSquare * (pcm.length / 2);
  }
}
