import { type Observation, type Source } from '@qiyi/contracts';
import { useEffect, useState } from 'react';
import { client, syncLocal } from '../api.js';
import { sourceInput, sourceKinds, supportsImport } from '../models/source.js';
import { useAssistant } from '../state.js';

export function useSourcesViewModel() {
  const { snapshot, local, mutate, busy, confirm, notify } = useAssistant();
  const [sourceEditor, setSourceEditor] = useState<Source | 'new' | null>(null);
  const [importSource, setImportSource] = useState<Source | null>(null);
  const [observationEditor, setObservationEditor] = useState<Observation | 'new' | null>(null);
  const [offset, setOffset] = useState(0);
  const [records, setRecords] = useState<{ items: Observation[]; total: number }>({
    items: snapshot.observations,
    total: snapshot.observationCount,
  });
  useEffect(() => {
    let active = true;
    void client
      .call('observations.list', { offset, limit: 20 })
      .then((value) => {
        if (active) setRecords(value);
      })
      .catch((error) => {
        if (active) notify(String(error), true);
      });
    return () => {
      active = false;
    };
  }, [offset, snapshot]);
  const syncSources = () => void mutate(syncLocal, '本机同步完成');

  const toggleSource = (source: import('@qiyi/contracts').Source) =>
    void mutate(
      () =>
        client.call('sources.update', {
          ...sourceInput(source),
          id: source.id,
          revision: source.revision,
          enabled: !source.enabled,
        }),
      source.enabled ? '来源已暂停' : '来源已启用',
    );

  const deleteSource = (source: import('@qiyi/contracts').Source) =>
    confirm(
      '删除此来源及其原始记录？',
      '关联的个人资料会标记为需要重新核对，原始记录将被删除且不会因再次同步自动恢复。',
      () =>
        client.call('sources.delete', {
          id: source.id,
          revision: source.revision,
        }),
    );

  const analyzePending = () =>
    void mutate(() => client.call('analysis.run', {}), '分析完成，候选资料已生成');

  const deleteObservation = (record: import('@qiyi/contracts').Observation) =>
    confirm('删除这条原始记录？', '关联资料会被标记为依据已变更，暂时不再用于个性化服务。', () =>
      client.call('observations.delete', {
        id: record.id,
        revision: record.revision,
      }),
    );
  return {
    sourceKinds,
    supportsImport,
    syncSources,
    toggleSource,
    deleteSource,
    analyzePending,
    deleteObservation,
    snapshot,
    local,
    busy,
    sourceEditor,
    setSourceEditor,
    importSource,
    setImportSource,
    observationEditor,
    setObservationEditor,
    offset,
    setOffset,
    records,
  };
}
