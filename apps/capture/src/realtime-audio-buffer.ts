import { audioFrameMs, speechLeadFrames } from './speech-detector.js';

const maxAudioDelayMs = 1000;
const maxFrames = maxAudioDelayMs / audioFrameMs;
const maxFramesPerTick = 3;
const endpointSilenceFrames = 800 / audioFrameMs;
// Allow for the previous socket closing (3 s), the handshake (15 s) and the VAD lead-in.
const connectionBufferMs = 20_000;

/** Pending microphone time slices. Empty PCM slots are sent as generated silence. */
export class RealtimeAudioBuffer {
  private readonly frames: { capturedAt: number; finalized: boolean; pcm?: Buffer }[] = [];
  private uploadedUntil = -Infinity;
  private retentionMs = maxAudioDelayMs;
  private sentSilenceFrames = 0;

  retainForConnection() {
    this.retentionMs = connectionBufferMs;
  }

  hasAudio(now: number) {
    this.discardExpired(now);
    return this.frames.some((frame) => frame.pcm !== undefined);
  }

  push(audio: readonly (Buffer | undefined)[], now: number) {
    this.discardExpired(now);
    if (this.frames.length >= this.retentionMs / audioFrameMs) this.frames.shift();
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
    if (this.retentionMs > maxAudioDelayMs && this.sentSilenceFrames >= endpointSilenceFrames) {
      // The provider has heard the pause. Skip queued silence, protecting the
      // lead slots that speech detection may still fill on the next capture.
      let skip = 0;
      while (skip < this.frames.length - speechLeadFrames && !this.frames[skip]!.pcm) skip++;
      if (skip) this.frames.splice(0, skip);
    }
    if (
      this.frames.length <= maxFrames &&
      now - (this.frames[0]?.capturedAt ?? now) < maxAudioDelayMs
    )
      this.retentionMs = maxAudioDelayMs;
    // Allow one queue's worth of catch-up after a handshake or stall. Both
    // generated silence and captured PCM spend the same wall-clock budget.
    this.uploadedUntil = Math.max(this.uploadedUntil, now - maxAudioDelayMs);
    for (let sent = 0; sent < maxFramesPerTick; sent++) {
      if (this.uploadedUntil + audioFrameMs > now) return;
      const head = this.frames[0];
      // An unfinalized lead slot can still become the start of speech.
      const ready = head?.finalized || this.frames.length >= speechLeadFrames ? head : undefined;
      if (!send(ready?.pcm ?? silence)) return;
      this.sentSilenceFrames = ready?.pcm ? 0 : this.sentSilenceFrames + 1;
      this.uploadedUntil += audioFrameMs;
      if (ready) this.frames.shift();
      // PipeWire may deliver several frames together. Pace them one per tick
      // unless there is still more than a full lead window queued.
      if (this.frames.length <= speechLeadFrames) return;
    }
  }

  prepareUpload(now: number) {
    this.sentSilenceFrames = 0;
    this.uploadedUntil = now - maxAudioDelayMs;
    this.discardExpired(now);
    const first = this.frames.findIndex((frame) => frame.pcm !== undefined);
    // When speech expired during the handshake, keep only the slots the
    // detector may still fill with an utterance starting around this time.
    const leadingSilence =
      first < 0 ? Math.max(0, this.frames.length - (speechLeadFrames - 1)) : first;
    this.frames.splice(0, leadingSilence);
    // When the caller finished before the handshake, keep their entire phrase
    // and the lead slots the gate can still backfill. Skip the wait after it.
    const lastAudio = this.frames.findLastIndex((frame) => frame.pcm !== undefined);
    if (lastAudio >= 0 && this.frames.length - lastAudio > speechLeadFrames)
      this.frames.splice(lastAudio + 1, this.frames.length - lastAudio - speechLeadFrames);
  }

  clear() {
    this.frames.length = 0;
    this.retentionMs = maxAudioDelayMs;
  }

  private discardExpired(now: number) {
    while (this.frames[0] && now - this.frames[0].capturedAt >= this.retentionMs) {
      this.frames.shift();
    }
  }
}
