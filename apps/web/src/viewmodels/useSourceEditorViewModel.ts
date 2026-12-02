import { type Source, type SourceInput } from '@qiyi/contracts';
import { useState, type FormEvent } from 'react';
import { client } from '../api.js';
import { sourceInput, sourceKinds } from '../models/source.js';
import { useAssistant } from '../state.js';

export function useSourceEditorViewModel({
  source,
  onClose,
}: {
  source?: Source;
  onClose: () => void;
}) {
  const { mutate, busy } = useAssistant();
  const [form, setForm] = useState<SourceInput>(
    source ? sourceInput(source) : { name: '', kind: 'codex', enabled: true, autoAnalyze: false },
  );
  const [id, setId] = useState(source?.id ?? `source-${crypto.randomUUID().slice(0, 8)}`);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (
      await mutate(
        () =>
          source
            ? client.call('sources.update', { ...form, id, revision: source.revision })
            : client.call('sources.create', { ...form, id }),
        '信息来源已保存',
      )
    )
      onClose();
  };
  return { sourceKinds, busy, form, setForm, id, setId, submit };
}
