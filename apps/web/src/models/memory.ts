import type { Memory, MemoryInput } from '@qiyi/contracts';
export function memoryInput(memory: Memory): MemoryInput {
  return {
    title: memory.title,
    content: memory.content,
    category: memory.category,
    tags: memory.tags,
    confidence: memory.confidence,
    status: memory.status,
  };
}
