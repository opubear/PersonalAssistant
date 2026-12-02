import { audioFrameMs, speechDetectionMs } from './speech-detector.js';

const maxAudioDelayMs = 1000;
const maxFrames = maxAudioDelayMs / audioFrameMs;

/** Pending microphone time slices. Empty PCM slots are sent as generated silence. */
export class RealtimeAudioBuffer {
  private readonly frames: { capturedAt: number; pcm?: Buffer }[] = [];

  get hasAudio() {
    return this.frames.some((frame) => frame.pcm !== undefined);
  }

  push(audio: readonly (Buffer | undefined)[], now: number) {
    this.discardExpired(now);
    if (this.frames.length === maxFrames) this.frames.shift();
    this.frames.push({ capturedAt: now });

    // The gate can recognize the start of speech a few frames later. Fill
    // corresponding silence slots without replaying time already sent.
    const retained = Math.min(audio.length, this.frames.length);
    for (let offset = 1; offset <= retained; offset++) {
      this.frames[this.frames.length - offset]!.pcm = audio[audio.length - offset];
    }
  }

  take(now: number) {
    this.discardExpired(now);
    // Leave time for the detector to confirm speech before sending silence.
    if (this.frames[0] && now - this.frames[0].capturedAt >= speechDetectionMs)
      return this.frames.shift()!.pcm;
    return undefined;
  }

  discardLeadingSilence(now: number) {
    this.discardExpired(now);
    const first = this.frames.findIndex((frame) => frame.pcm !== undefined);
    // When speech expired during the handshake, keep only the slots the
    // detector may still fill with an utterance starting around this time.
    const detectionFrames = speechDetectionMs / audioFrameMs;
    const leadingSilence = first < 0 ? Math.max(0, this.frames.length - detectionFrames) : first;
    this.frames.splice(0, leadingSilence);
  }

  clear() {
    this.frames.length = 0;
  }

  private discardExpired(now: number) {
    while (this.frames[0] && now - this.frames[0].capturedAt >= maxAudioDelayMs) {
      this.frames.shift();
    }
  }
}
