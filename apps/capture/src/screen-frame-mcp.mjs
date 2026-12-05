import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { get } from 'node:http';

const socketPath = process.argv[2];
if (!socketPath) throw new Error('缺少屏幕协作会话通道。');

function readFrame(id, signal) {
  return new Promise((resolve, reject) => {
    const request = get({ socketPath, path: '/' + id, signal }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve(response.statusCode === 200 ? Buffer.concat(chunks) : undefined);
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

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
    async ({ id }, { signal }) => {
      const data = await readFrame(id, signal);
      if (data)
        return {
          content: [{ type: 'image', mimeType: 'image/png', data: data.toString('base64') }],
        };
      return {
        isError: true,
        content: [{ type: 'text', text: '本轮没有这个画面编号，或本轮对话已结束。' }],
      };
    },
  );
  return server;
});
