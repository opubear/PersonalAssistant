import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { StdioMcpServer } from '../../ai/src/conversation.js';
import type { ScreenTurn } from './screen-conversation.js';

export class ScreenMcpScope {
  readonly directory = mkdtempSync(join(tmpdir(), 'qiyi-screen-mcp-'));
  readonly server: StdioMcpServer = {
    name: 'qiyi_screen',
    command: process.execPath,
    args: [fileURLToPath(new URL('./screen-frame-mcp.mjs', import.meta.url)), this.directory],
  };

  async withFrames(turn: ScreenTurn, answer: () => Promise<string>) {
    await turn.readScreenFrames(turn.frames.map(({ id }) => id));
    turn.signal.throwIfAborted();
    const link = join(this.directory, 'active');
    symlinkSync(basename(turn.directory), link, 'dir');
    const revoke = () => rmSync(link, { force: true });
    turn.signal.addEventListener('abort', revoke, { once: true });
    try {
      const response = await answer();
      turn.signal.throwIfAborted();
      return response;
    } finally {
      turn.signal.removeEventListener('abort', revoke);
      revoke();
    }
  }
  close() {
    rmSync(this.directory, { recursive: true, force: true });
  }
}
