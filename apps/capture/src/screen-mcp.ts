import { rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { StdioMcpServer } from '../../ai/src/conversation.js';
import type { ScreenTurn } from './screen-conversation.js';
import { screenTemporaryDirectory } from './screen-temporary.js';

export class ScreenMcpScope {
  // A Unix socket path must fit in sockaddr_un.sun_path even when TMPDIR is long.
  readonly directory = screenTemporaryDirectory(
    Buffer.byteLength(tmpdir()) > 75 ? '/tmp' : tmpdir(),
  );
  private readonly socket = join(this.directory, 'm');
  readonly server: StdioMcpServer = {
    name: 'qiyi_screen',
    command: process.execPath,
    args: [fileURLToPath(new URL('./screen-frame-mcp.mjs', import.meta.url)), this.socket],
  };
  private active?: ScreenTurn;
  private onFrameRead?: (id: number) => void;
  private readonly responses = new Set<ServerResponse>();
  private closed = false;
  private readonly http = createServer((request, response) => {
    const turn = this.active;
    const id = /^\/(\d+)$/.exec(request.url ?? '')?.[1];
    const frame =
      !turn?.signal.aborted && request.method === 'GET'
        ? turn?.frames.find((frame) => String(frame.id) === id)
        : undefined;
    if (!frame || !turn) {
      response.writeHead(404).end();
      return;
    }
    this.responses.add(response);
    const cancel = () => response.destroy();
    turn.signal.addEventListener('abort', cancel, { once: true });
    response.once('close', () => {
      this.responses.delete(response);
      turn.signal.removeEventListener('abort', cancel);
    });
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': frame.png.length });
    const read = this.onFrameRead;
    if (read)
      response.once('finish', () => {
        if (!turn.signal.aborted) read(frame.id);
      });
    response.end(frame.png);
  });
  private readonly ready = new Promise<void>((resolve, reject) => {
    this.http.once('error', reject);
    this.http.listen(this.socket, resolve);
  });

  constructor() {
    void this.ready.catch(() => {});
  }

  async withFrames(
    turn: ScreenTurn,
    answer: () => Promise<string>,
    onFrameRead?: (id: number) => void,
  ) {
    await this.ready;
    turn.signal.throwIfAborted();
    this.active = turn;
    this.onFrameRead = onFrameRead;
    try {
      const response = await answer();
      turn.signal.throwIfAborted();
      return response;
    } finally {
      this.active = undefined;
      this.onFrameRead = undefined;
      for (const response of this.responses) {
        if (!response.writableFinished) response.destroy();
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.active = undefined;
    this.http.close();
    this.http.closeAllConnections();
    rmSync(this.directory, { recursive: true, force: true });
  }
}
