import { copyFileSync, linkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentImage, AgentPrompt, ManagedConversation } from '../../ai/src/conversation.js';
import { messageOf } from './files.js';
import type { ScreenFrame, ScreenTurn } from './screen-conversation.js';
import type { ScreenRect } from './screen-regions.js';
import { screenTemporaryDirectory } from './screen-temporary.js';

export interface ScreenImageLocation {
  frame: { id: number; capturedAt: string };
  rect?: ScreenRect;
  change?: ScreenRect;
}

type InputSource = 'reader' | 'direct' | 'tool';
type InputResult = { description: string } | { error: string };

// Model attachments are short-lived. Keep the last four submissions available
// to the local desktop without decoding or sending PNG data through JSONL.
export class ScreenInputGallery {
  private readonly directories = new Map<number, string>();
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly emit: (event: string, data: Record<string, unknown>) => void,
    private readonly warn: (error: unknown) => void,
  ) {}

  show(
    source: InputSource,
    images: AgentImage[],
    locations: ScreenImageLocation[],
    question?: string,
  ) {
    if (this.closed || !images.length || images.length > locations.length) return undefined;
    const inputId = ++this.sequence;
    let temporary: string | undefined;
    try {
      const directory = screenTemporaryDirectory();
      temporary = directory;
      const attachments = images.map((image, index) => {
        const { frame, rect, change } = locations[index]!;
        const path = join(directory, `${index + 1}.png`);
        try {
          linkSync(image.path, path);
        } catch {
          copyFileSync(image.path, path);
        }
        return { path, frameId: frame.id, capturedAt: frame.capturedAt, rect, change };
      });
      this.directories.set(inputId, directory);
      if (this.directories.size > 4) this.remove(this.directories.keys().next().value!);
      this.emit('screenInput', { inputId, source, images: attachments, question });
      return inputId;
    } catch (error) {
      this.directories.delete(inputId);
      if (temporary) this.removeDirectory(temporary);
      this.warn(error);
      return undefined;
    }
  }

  finish(inputId: number | undefined, result: InputResult) {
    if (inputId !== undefined && this.directories.has(inputId))
      this.emit('screenInputResult', { inputId, ...result });
  }

  async showToolFrame(turn: ScreenTurn, frame: ScreenFrame) {
    try {
      const images = await turn.readScreenFrames([frame.id]);
      if (!turn.signal.aborted) return this.show('tool', images, [{ frame }], turn.question);
    } catch (error) {
      if (!turn.signal.aborted) this.warn(error);
    }
    return undefined;
  }

  private remove(id: number) {
    const directory = this.directories.get(id)!;
    this.directories.delete(id);
    this.removeDirectory(directory);
  }

  private removeDirectory(directory: string) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      this.warn(error);
    }
  }

  close() {
    this.closed = true;
    for (const id of this.directories.keys()) this.remove(id);
  }
}

export async function respondWithScreenImages(
  agent: ManagedConversation,
  prompt: AgentPrompt,
  gallery: ScreenInputGallery | undefined,
  source: 'reader' | 'direct',
  locations: ScreenImageLocation[],
  question?: string,
) {
  const images = prompt.images;
  if (!gallery || !images?.length) return agent.respond(prompt);
  let submitted = false;
  let inputId: number | undefined;
  const show = (count: number) => {
    if (submitted || prompt.signal?.aborted) return;
    submitted = true;
    inputId = gallery.show(source, images.slice(0, count), locations, question);
  };
  try {
    const description = await agent.respond({
      ...prompt,
      onImageInput(input) {
        prompt.onImageInput?.(input);
        if (input.type === 'attachments') show(input.count);
      },
    });
    prompt.signal?.throwIfAborted();
    // Custom adapters may acknowledge their attachments only by returning a reply.
    if (!submitted) show(images.length);
    gallery.finish(inputId, { description });
    return description;
  } catch (error) {
    gallery.finish(inputId, { error: messageOf(error) });
    throw error;
  }
}
