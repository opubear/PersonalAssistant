import { type Memory, type MemoryInput } from '@qiyi/contracts';
import { useState, type FormEvent } from 'react';
import { client } from '../api.js';
import { memoryInput } from '../models/memory.js';
import { useAssistant } from '../state.js';

export function useMemoryEditorViewModel({
  memory,
  onClose,
}: {
  memory?: Memory;
  onClose: () => void;
}) {
  const { mutate, busy, snapshot } = useAssistant();
  const [form, setForm] = useState<MemoryInput>(
    memory
      ? memoryInput(memory)
      : {
          category: 'preference',
          title: '',
          content: '',
          tags: [],
          confidence: 1,
          status: 'confirmed',
        },
  );
  const [tags, setTags] = useState(form.tags.join(', '));
  const [evidence, setEvidence] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const input = {
      ...form,
      tags: [
        ...new Set(
          tags
            .split(/[,，]/)
            .map((tag) => tag.trim())
            .filter(Boolean),
        ),
      ],
    };
    const success = await mutate(
      () =>
        memory
          ? client.call('memories.update', { ...input, id: memory.id, revision: memory.revision })
          : client.call('memories.create', input),
      '资料已保存',
    );
    if (success) onClose();
  };
  const loadEvidence = async (id: string) => {
    try {
      const record = await client.call('observations.get', { id });
      setEvidence(record.content);
    } catch {
      setEvidence('此条原始记录已删除。');
    }
  };
  return { loadEvidence, busy, snapshot, form, setForm, tags, setTags, evidence, submit };
}
