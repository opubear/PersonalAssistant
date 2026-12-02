import { type Memory } from '@qiyi/contracts';
import { useState } from 'react';
import { client } from '../api.js';
import { useAssistant } from '../state.js';

export function useOverviewViewModel() {
  const { snapshot, navigate, mutate, busy } = useAssistant();
  const [editor, setEditor] = useState<Memory | 'new' | null>(null);
  const confirmed = snapshot.memories.filter((memory) => memory.status === 'confirmed');
  const pending = snapshot.memories.filter((memory) => memory.status === 'proposed');
  const recent = snapshot.memories.filter((memory) => memory.status !== 'rejected').slice(0, 4);
  const stats = [
    {
      label: '已确认的记忆',
      value: confirmed.length,
      note: '逐渐清晰的你',
      kind: 'fingerprint' as const,
      page: 'memories' as const,
    },
    {
      label: '等待你的确认',
      value: pending.length,
      note: '每个判断都由你决定',
      kind: 'sparkles' as const,
      page: 'memories' as const,
    },
    {
      label: '收集的原始信息',
      value: snapshot.observationCount,
      note: `${snapshot.pendingAnalysis} 条等待分析`,
      kind: 'database' as const,
      page: 'sources' as const,
    },
    {
      label: '已启用的信息源',
      value: snapshot.sources.filter((source) => source.enabled).length,
      note: `${snapshot.devices.length} 个已注册设备`,
      kind: 'waypoints' as const,
      page: 'sources' as const,
    },
  ];
  const analyzePending = () =>
    void mutate(() => client.call('analysis.run', {}), '分析完成，请确认新资料');
  return {
    analyzePending,
    snapshot,
    navigate,
    busy,
    editor,
    setEditor,
    confirmed,
    pending,
    recent,
    stats,
  };
}
