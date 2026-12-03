import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { StdioMcpServer } from './conversation.js';
import type { ChatContentPart } from './chat-completions.js';

// Chat Completions exposes function tools. Discover their schemas over MCP
// and translate MCP image blocks back into model-visible vision content.
export class SessionMcpClient {
  private readonly client = new Client({ name: 'qiyi-screen-chat', version: '1.0.0' });
  private functions = new Map<string, { name: string; description?: string; parameters: object }>();

  async start(server: StdioMcpServer, signal: AbortSignal) {
    await this.client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        maxBufferSize: 32 * 1024 * 1024,
      }),
      { signal },
    );
    const { tools } = await this.client.listTools({}, { signal });
    for (const tool of tools) {
      this.functions.set(tool.name, {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      });
    }
  }

  get declarations() {
    return [...this.functions.values()].map((fn) => ({ type: 'function' as const, function: fn }));
  }

  async call(name: string, args: string, signal?: AbortSignal) {
    const images: ChatContentPart[] = [];
    if (!this.functions.has(name)) return { text: '未知工具。', images };
    let params: unknown;
    try {
      params = JSON.parse(args);
    } catch {
      return { text: '工具参数必须是 JSON 对象。', images };
    }
    if (!params || typeof params !== 'object' || Array.isArray(params))
      return { text: '工具参数必须是 JSON 对象。', images };
    const result = await this.client.callTool(
      { name, arguments: params as Record<string, unknown> },
      { signal },
    );
    const texts: string[] = [];
    for (const block of result.content) {
      if (block.type === 'text') texts.push(block.text);
      if (!result.isError && block.type === 'image') {
        images.push({
          type: 'image_url',
          image_url: { url: `data:${block.mimeType};base64,${block.data}` },
        });
      }
    }
    if (images.length) texts.push('原图见随后附上的工具结果图片。');
    return { text: texts.join('\n') || '没有返回图片。', images };
  }

  close() {
    return this.client.close();
  }
}
