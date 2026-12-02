import { sourceKinds } from '../models/source.js';
import { parseImport, uploadObservations, type ParseResult } from '@qiyi/adapters';
import { type Source } from '@qiyi/contracts';
import { useRef, useState } from 'react';
import { client } from '../api.js';
import { useAssistant } from '../state.js';

export function useImportDialogViewModel({
  source,
  onClose,
}: {
  source: Source;
  onClose: () => void;
}) {
  const { mutate, busy, notify } = useAssistant();
  const [preview, setPreview] = useState<ParseResult | null>(null);
  const [filename, setFilename] = useState('');
  const [error, setError] = useState('');
  const selectionSequence = useRef(0);
  const choose = async (file?: File) => {
    if (!file) return;
    const sequence = ++selectionSequence.current;
    setPreview(null);
    setError('');
    setFilename(file.name);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('文件超过 20 MiB，请拆分后导入');
      const result = parseImport(source.kind, await file.text(), file.name.replace(/\.jsonl$/, ''));
      if (sequence !== selectionSequence.current) return;
      if (!result.observations.length) throw new Error('没有找到可导入的消息，请检查格式');
      setPreview(result);
    } catch (error) {
      if (sequence !== selectionSequence.current) return;
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  const uploadImport = async () => {
    if (!preview) return;
    let message = '';
    if (
      await mutate(async () => {
        const result = await uploadObservations(client, source.id, preview.observations);
        message = `已新增 ${result.created} 条，更新 ${result.updated} 条，跳过 ${result.skipped} 条`;
      }, '导入完成')
    ) {
      notify(message);
      onClose();
    }
  };
  return { sourceKinds, uploadImport, busy, preview, filename, error, choose };
}
