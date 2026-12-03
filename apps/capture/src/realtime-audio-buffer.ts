import { audioFrameMs, speechLeadFrames } from './speech-detector.js';

const maxAudioDelayMs = 1000;
const maxFrames = maxAudioDelayMs / audioFrameMs;
const maxFramesPerTick = 3;

/** Pending microphone time slices. Empty PCM slots are sent as generated silence. */
export class RealtimeAudioBuffer {
  private readonly frames: { capturedAt: number; finalized: boolean; pcm?: Buffer }[] = [];

  hasAudio(now: number) {
    this.discardExpired(now);
    return this.frames.some((frame) => frame.pcm !== undefined);
  }

  push(audio: readonly (Buffer | undefined)[], now: number) {
    this.discardExpired(now);
    if (this.frames.length === maxFrames) this.frames.shift();
    this.frames.push({ capturedAt: now, finalized: false });

    // The gate can recognize the start of speech a few frames later. Fill
    // corresponding silence slots without replaying time already sent.
    const retained = Math.min(audio.length, this.frames.length);
    for (let offset = 1; offset <= retained; offset++) {
      const frame = this.frames[this.frames.length - offset]!;
      frame.pcm = audio[audio.length - offset];
      frame.finalized = true;
    }
  }

  sendDue(now: number, silence: Buffer, send: (pcm: Buffer) => boolean) {
    this.discardExpired(now);
    const head = this.frames[0];
    // The gate can still backfill up to eight earlier slots on its next capture.
    if (!head || (!head.finalized && this.frames.length < speechLeadFrames)) {
      send(silence);
      return;
    }
    for (let sent = 0; sent < maxFramesPerTick; sent++) {
      if (!send(this.frames[0]!.pcm ?? silence)) return;
      this.frames.shift();
      // PipeWire may deliver several frames together. Pace them one per tick
      // unless there is still more than a full lead window queued.
      if (this.frames.length <= speechLeadFrames) return;
    }
  }

  discardLeadingSilence(now: number) {
    this.discardExpired(now);
    const first = this.frames.findIndex((frame) => frame.pcm !== undefined);
    // When speech expired during the handshake, keep only the slots the
    // detector may still fill with an utterance starting around this time.
    const leadingSilence =
      first < 0 ? Math.max(0, this.frames.length - (speechLeadFrames - 1)) : first;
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
