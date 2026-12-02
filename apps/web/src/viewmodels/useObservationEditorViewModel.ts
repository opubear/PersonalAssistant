import { type Observation, type ObservationInput } from '@qiyi/contracts';
import { useState, type FormEvent } from 'react';
import { client } from '../api.js';
import { useAssistant } from '../state.js';

export function useObservationEditorViewModel({
  observation,
  onClose,
}: {
  observation?: Observation;
  onClose: () => void;
}) {
  const { snapshot, mutate, busy, notify } = useAssistant();
  const [sourceId, setSourceId] = useState(
    observation?.sourceId ?? snapshot.sources.find((source) => source.enabled)?.id ?? '',
  );
  const [form, setForm] = useState<ObservationInput>(
    observation
      ? {
          externalId: observation.externalId,
          kind: observation.kind,
          role: observation.role,
          content: observation.content,
          occurredAt: observation.occurredAt,
          metadata: observation.metadata,
        }
      : {
          externalId: crypto.randomUUID(),
          kind: 'note',
          role: 'user',
          content: '',
          occurredAt: new Date().toISOString(),
          metadata: {},
        },
  );
  const [metadata, setMetadata] = useState(JSON.stringify(form.metadata, null, 2));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    let parsed: ObservationInput['metadata'];
    try {
      parsed = JSON.parse(metadata);
    } catch {
      notify('元数据必须是有效的 JSON 对象', true);
      return;
    }
    const { externalId, ...content } = { ...form, metadata: parsed };
    if (
      await mutate(
        () =>
          observation
            ? client.call('observations.update', {
                ...content,
                id: observation.id,
                revision: observation.revision,
              })
            : client.call('observations.import', {
                sourceId,
                observations: [{ ...content, externalId }],
              }),
        '原始记录已保存',
      )
    )
      onClose();
  };
  return { snapshot, busy, sourceId, setSourceId, form, setForm, metadata, setMetadata, submit };
}
