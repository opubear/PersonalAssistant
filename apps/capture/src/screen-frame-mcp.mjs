// One stdio server per client. The capture session publishes "active" only
// while its main model is answering, after the entire snapshot is available.
import { readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const directory = process.argv[2];
if (!directory) throw new Error('缺少屏幕协作会话目录。');
const active = join(directory, 'active');

serveStdio(() => {
  const server = new McpServer({ name: 'qiyi-screen', version: '1.0.0' });
  server.registerTool(
    'read_screen_frame',
    {
      description: '按主对话概述中的画面编号读取该帧的 PNG 原图。需要核对细节时调用。',
      inputSchema: z.object({ id: z.number().int().positive() }).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const turn = await readlink(active);
        const data = await readFile(join(directory, turn, `frame-${id}.png`));
        if ((await readlink(active)) === turn)
          return {
            content: [{ type: 'image', mimeType: 'image/png', data: data.toString('base64') }],
          };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return {
        isError: true,
        content: [{ type: 'text', text: '本轮没有这个画面编号，或本轮对话已结束。' }],
      };
    },
  );
  return server;
});
