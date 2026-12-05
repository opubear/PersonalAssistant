import { type Memory } from '@qiyi/contracts';
import { useRef, useState } from 'react';
import { client, download } from '../api.js';
import { attachmentFormats, memoryAttachmentInfo, memoryInput } from '../models/memory.js';
import { useAssistant } from '../state.js';

export function useMemoryCardViewModel({ memory }: { memory: Memory }) {
  const { mutate, confirm, busy, notify } = useAssistant();
  const [downloading, setDownloading] = useState(false);
  const inFlight = useRef(false);
  const attachment = memory.attachment ? memoryAttachmentInfo(memory.attachment) : undefined;
  const downloadAttachment = async () => {
    if (!attachment || inFlight.current) return;
    inFlight.current = true;
    setDownloading(true);
    try {
      const { mimeType, data } = await client.call('memories.attachment', { id: memory.id });
      const content = atob(data);
      const bytes = new Uint8Array(content.length);
      for (let i = 0; i < content.length; i++) bytes[i] = content.charCodeAt(i);
      download(`栖忆原件-${memory.id}.${attachmentFormats[mimeType].extension}`, bytes, mimeType);
    } catch (error) {
      notify(error instanceof Error ? error.message : '无法读取此记忆的原件。', true);
    } finally {
      inFlight.current = false;
      setDownloading(false);
    }
  };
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
  return { attachment, downloading, downloadAttachment, confirmMemory, deleteMemory, busy };
}
