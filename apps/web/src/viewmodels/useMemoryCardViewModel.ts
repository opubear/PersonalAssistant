import { type Memory } from '@qiyi/contracts';
import { client } from '../api.js';
import { memoryInput } from '../models/memory.js';
import { useAssistant } from '../state.js';

export function useMemoryCardViewModel({
  memory,
  onEdit,
  compact = false,
}: {
  memory: Memory;
  onEdit: (memory: Memory) => void;
  compact?: boolean;
}) {
  const { mutate, confirm, busy } = useAssistant();
  const confirmMemory = () =>
    void mutate(
      () =>
        client.call('memories.update', {
          ...memoryInput(memory),
          id: memory.id,
          revision: memory.revision,
          status: 'confirmed',
        }),
      '已加入个人资料',
    );

  const deleteMemory = () =>
    confirm('删除这条资料？', '这条资料将从个人上下文中移除，原始记录仍会保留。', () =>
      client.call('memories.delete', { id: memory.id, revision: memory.revision }),
    );
  return { confirmMemory, deleteMemory, busy };
}
