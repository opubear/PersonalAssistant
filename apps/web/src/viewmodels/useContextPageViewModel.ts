import { useEffect, useMemo, useState } from 'react';
import { client, download } from '../api.js';
import {
  beginContextGeneration,
  contextSource,
  finishContextGeneration,
  refreshContextSource,
  type ContextGeneration,
  type ContextOutcome,
} from '../models/context.js';
import { useAssistant } from '../state.js';

export function useContextPageViewModel() {
  const {
    snapshot: { profile, memories },
    notify,
  } = useAssistant();
  const { version, memoryCount } = useMemo(
    () => contextSource({ profile, memories }),
    [profile, memories],
  );
  const [query, setQuery] = useState('');
  const [generation, setGeneration] = useState(() => beginContextGeneration('', version));
  const [copyConfirmation, setCopyConfirmation] = useState<{
    request: ContextGeneration['request'];
  } | null>(null);

  // Invalidate in the render that sees the new snapshot, before the request effect runs.
  const currentGeneration = refreshContextSource(generation, version);
  if (currentGeneration !== generation) setGeneration(currentGeneration);
  const { request, outcome } = currentGeneration;
  const context = outcome?.status === 'ready' ? outcome.context : null;
  const canGenerate = outcome !== null || query !== request.query;

  useEffect(() => {
    let active = true;
    const finish = (result: ContextOutcome) => {
      if (active) setGeneration((current) => finishContextGeneration(current, request, result));
    };
    void client.call('context.get', { query: request.query, limit: 50 }).then(
      (context) => finish({ status: 'ready', context }),
      (error) =>
        finish({ status: 'failed', error: error instanceof Error ? error.message : String(error) }),
    );
    return () => {
      active = false;
    };
  }, [request]);

  useEffect(() => {
    if (!copyConfirmation) return;
    const timeout = setTimeout(() => setCopyConfirmation(null), 2000);
    return () => clearTimeout(timeout);
  }, [copyConfirmation]);

  const generate = () => {
    if (canGenerate) setGeneration(beginContextGeneration(query, version));
  };
  const exportContext = () =>
    context && download('personal-context.md', context.markdown, 'text/markdown');

  const copyContext = async () => {
    if (!context) return;
    try {
      await navigator.clipboard.writeText(context.markdown);
      setCopyConfirmation({ request });
    } catch {
      notify('无法访问剪贴板，请选择文本复制或导出文件', true);
    }
  };
  return {
    exportContext,
    copyContext,
    memoryCount,
    query,
    setQuery,
    context,
    canGenerate,
    loading: outcome === null,
    error: outcome?.status === 'failed' ? outcome.error : null,
    copied: context !== null && copyConfirmation?.request === request,
    generate,
  };
}
