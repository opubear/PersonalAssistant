import type { Memory, MemoryInput } from '@qiyi/contracts';
export function memoryInput(memory: Memory): MemoryInput {
  return {
    title: memory.title,
    content: memory.content,
    ...(memory.summary === undefined ? {} : { summary: memory.summary }),
    category: memory.category,
    tags: memory.tags,
    confidence: memory.confidence,
    status: memory.status,
  };
}

export const attachmentFormats = {
  'image/png': { label: 'PNG', extension: 'png' },
  'image/jpeg': { label: 'JPEG', extension: 'jpg' },
  'text/plain': { label: '文本', extension: 'txt' },
} as const;

export function memoryAttachmentInfo(attachment: NonNullable<Memory['attachment']>) {
  const { label, extension } = attachmentFormats[attachment.mimeType];
  const size =
    attachment.size >= 1024 * 1024
      ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MiB`
      : attachment.size >= 1024
        ? `${(attachment.size / 1024).toFixed(1)} KiB`
        : `${attachment.size} 字节`;
  return { label, extension, size };
}
