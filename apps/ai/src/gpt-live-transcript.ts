import type { VoiceTranscript } from './voice-live.js';

type Fragment = VoiceTranscript & { start: number; end: number };
type ReceivedFragment = Fragment & { receivedAt: number };
type Entry = ReceivedFragment | { role: 'boundary'; start: number };

const historyBudget = 12_000;
const recentSpeechMs = 5000;
const initialObservationMs = 1000;
const minGraceMs = 250;
const settleMs = 400;
const maxWaitMs = 2000;

// Each marker costs one unit so even a session with no speech stays bounded.
function size(entry: Entry) {
  return entry.role === 'boundary' ? 1 : entry.text.length;
}

function isUserInputAfter(entry: Entry, boundary: number): entry is ReceivedFragment {
  return entry.role === 'user' && entry.start > boundary && !!entry.text.trim();
}

class Timeline {
  private entries: Entry[] = [];
  private used = 0;
  private discardedBoundary = -Infinity;
  latestBoundary = -Infinity;

  add(entry: Entry) {
    if (entry.start <= this.discardedBoundary) return;
    // A delta starting exactly at the delegation offset belongs to that request,
    // even when ASR delivers it after the boundary event.
    const index = this.entries.findLastIndex(
      (other) =>
        other.start < entry.start ||
        (other.start === entry.start && (entry.role === 'boundary' || other.role !== 'boundary')),
    );
    if (entry.role === 'boundary') {
      const previous = this.entries[index];
      if (previous?.role === 'boundary' && previous.start === entry.start) return;
      this.latestBoundary = Math.max(this.latestBoundary, entry.start);
    }
    this.entries.splice(index + 1, 0, entry);
    this.used += size(entry);
    let removed = 0;
    while (this.used > historyBudget) {
      const oldest = this.entries[removed]!;
      const excess = this.used - historyBudget;
      if (oldest.role !== 'boundary' && oldest.text.length > excess) {
        this.entries[removed] = { ...oldest, text: oldest.text.slice(excess) };
        this.used -= excess;
        break;
      }
      this.used -= size(oldest);
      if (oldest.role === 'boundary') this.discardedBoundary = oldest.start;
      removed++;
    }
    if (removed) this.entries.splice(0, removed);
  }

  through(offset: number) {
    const copy = new Timeline();
    copy.discardedBoundary = this.discardedBoundary;
    const last = this.entries.findLastIndex((entry) => entry.start <= offset);
    copy.entries = this.entries.slice(0, last + 1);
    copy.used = copy.entries.reduce((sum, entry) => sum + size(entry), 0);
    copy.latestBoundary =
      copy.entries.findLast((entry) => entry.role === 'boundary')?.start ?? copy.discardedBoundary;
    return copy;
  }

  lastInputAtIfCovered(offset: number) {
    let latest = -Infinity;
    let covered = false;
    for (const entry of this.entries) {
      if (!isUserInputAfter(entry, this.latestBoundary)) continue;
      latest = Math.max(latest, entry.receivedAt);
      if (entry.end >= offset) covered = true;
    }
    return covered ? latest : undefined;
  }

  dialogue(offset: number): VoiceTranscript[] {
    const turns: VoiceTranscript[] = [];
    let previous: VoiceTranscript | undefined;
    let previousEnd = -Infinity;
    let userEnd = -Infinity;
    for (const entry of this.entries) {
      if (entry.role === 'boundary') {
        previous = undefined;
        userEnd = -Infinity;
        continue;
      }
      const hasText = !!entry.text.trim();
      if (previous?.role === entry.role && entry.start <= previousEnd + 1000) {
        previous.text += entry.text;
        previousEnd = Math.max(previousEnd, entry.end);
      } else if (hasText) {
        previous = { role: entry.role, text: entry.text };
        turns.push(previous);
        previousEnd = entry.end;
      }
      if (entry.role === 'user' && hasText) userEnd = Math.max(userEnd, entry.end);
    }
    return userEnd >= offset - recentSpeechMs ? turns : [];
  }
}

export class GptLiveTranscript {
  private timeline = new Timeline();
  private readonly waiting = new Set<{
    offset: number;
    timeline: Timeline;
    inputReceived(at: number): void;
  }>();

  append(fragment: Fragment) {
    if (!fragment.text) return;
    this.record({
      ...fragment,
      text: fragment.text.slice(-historyBudget),
      receivedAt: performance.now(),
    });
  }

  markBoundary(offset: number) {
    this.record({ role: 'boundary', start: offset });
  }

  private record(entry: Entry) {
    this.timeline.add(entry);
    for (const request of this.waiting) {
      if (entry.start > request.offset) continue;
      if (entry.role === 'boundary' && entry.start === request.offset) continue;
      request.timeline.add(entry);
      if (isUserInputAfter(entry, request.timeline.latestBoundary))
        request.inputReceived(entry.receivedAt);
    }
  }

  async collect(offset: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const start = performance.now();
    const deadline = start + maxWaitMs;
    const timeline = this.timeline.through(offset);
    // A gap before the offset can still contain an untranscribed follow-up.
    // Credit prior quiet time only if user text already reaches the cutoff.
    const priorInput = timeline.lastInputAtIfCovered(offset);
    const firstCheck = Math.max(start + minGraceMs, (priorInput ?? start) + initialObservationMs);
    const ready = Promise.withResolvers<VoiceTranscript[]>();
    let timer: NodeJS.Timeout | undefined;
    let scheduledAt: number;
    const schedule = (at: number) => {
      if (at === scheduledAt) return;
      scheduledAt = at;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          const history = timeline.dialogue(offset);
          if (history.length || at === deadline || performance.now() >= deadline)
            ready.resolve(history);
          else schedule(deadline);
        },
        Math.max(0, Math.ceil(at - performance.now())),
      );
    };
    const request = {
      offset,
      timeline,
      inputReceived(at: number) {
        schedule(Math.min(deadline, Math.max(firstCheck, at + settleMs)));
      },
    };
    this.markBoundary(offset);
    this.waiting.add(request);
    const abort = () => ready.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      schedule(firstCheck);
      return await ready.promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.waiting.delete(request);
    }
  }

  clear() {
    this.timeline = new Timeline();
    this.waiting.clear();
  }
}
