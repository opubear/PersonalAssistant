import { type Memory } from '@qiyi/contracts';
import { useState } from 'react';
import { useAssistant } from '../state.js';

export function useMemoriesViewModel() {
  const { snapshot } = useAssistant();
  const [editor, setEditor] = useState<Memory | 'new' | null>(null);
  const [category, setCategory] = useState('all');
  const [status, setStatus] = useState('all');
  const [query, setQuery] = useState('');
  const items = snapshot.memories.filter(
    (memory) =>
      (category === 'all' || memory.category === category) &&
      (status === 'all' || memory.status === status) &&
      [memory.title, memory.content, ...memory.tags]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  return {
    snapshot,
    editor,
    setEditor,
    category,
    setCategory,
    status,
    setStatus,
    query,
    setQuery,
    items,
  };
}
