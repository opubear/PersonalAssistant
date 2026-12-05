import { config } from 'dotenv';
import { ZodError } from 'zod';
import { AppError, maxRpcBodyBytes, parseRpcRequest, rpcReplySchema } from '@qiyi/contracts';
import { HttpTransport } from '@qiyi/client';
import { required } from '@qiyi/client/node';

// A single JSON request per SSH process. stdout is exclusively the JSON response.
config({ path: process.env.ENV_FILE ?? '.env', quiet: true });
async function readRequest() {
  const chunks: Buffer[] = [];
  let size = 0;
  const expire = () => process.stdin.destroy(new AppError('SSH_TIMEOUT', 'SSH 网关接收请求超时'));
  const idle = setTimeout(expire, 15_000);
  const deadline = setTimeout(expire, 110_000);
  try {
    for await (const chunk of process.stdin) {
      idle.refresh();
      size += Buffer.byteLength(chunk);
      // Allow one trailing newline used by the JSON process transport.
      if (size > maxRpcBodyBytes + 1)
        throw new AppError('BODY_TOO_LARGE', 'SSH 网关请求超过 32 MiB，请缩小附件或拆分批次', 413);
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(idle);
    clearTimeout(deadline);
  }
  const input = Buffer.concat(chunks);
  if (input.length > maxRpcBodyBytes && input.at(-1) !== 10)
    throw new AppError('BODY_TOO_LARGE', 'SSH 网关请求超过 32 MiB，请缩小附件或拆分批次', 413);
  try {
    return parseRpcRequest(JSON.parse(input.toString('utf8')));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new AppError('VALIDATION_ERROR', '请求不是有效 JSON', 400);
    if (error instanceof ZodError)
      throw new AppError(
        'VALIDATION_ERROR',
        error.issues
          .map((issue) => `${issue.path.join('.') || '请求'}: ${issue.message}`)
          .join('; '),
        400,
      );
    throw error;
  }
}

try {
  const request = await readRequest();
  const port = Number(process.env.SERVER_PORT ?? 4310);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SERVER_PORT 无效');
  const transport = new HttpTransport(
    `http://127.0.0.1:${port}/rpc`,
    required(process.env, 'API_TOKEN'),
  );
  const reply = rpcReplySchema.parse(await transport.request(request.method, request.params));
  const output = JSON.stringify(reply);
  if (Buffer.byteLength(output) > maxRpcBodyBytes)
    throw new AppError('RESPONSE_TOO_LARGE', 'SSH 网关响应超过 32 MiB，请分批读取');
  process.stdout.write(output + '\n');
} catch (error) {
  if (error instanceof AppError) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }) + '\n',
    );
  } else {
    console.error(error instanceof Error ? error.message : 'Gateway failed');
    process.exitCode = 1;
  }
}
