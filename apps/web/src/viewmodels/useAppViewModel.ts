import type { Snapshot } from '@qiyi/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { client, localStatus, type LocalStatus } from '../api.js';

import type { Page } from '../state.js';

export function useAppViewModel() {
  const [page, setPage] = useState<Page>('overview');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [local, setLocal] = useState<LocalStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshSequence = useRef(0);
  const mutationPending = useRef(false);
  const [confirmation, setConfirmation] = useState<{
    title: string;
    description: string;
    work: () => Promise<unknown>;
  } | null>(null);
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    const [remote, localResult] = await Promise.allSettled([
      client.call('snapshot.get', {}),
      localStatus(),
    ]);
    if (sequence !== refreshSequence.current) return;
    if (remote.status === 'rejected') throw remote.reason;
    setSnapshot(remote.value);
    setError(null);
    setLocal(localResult.status === 'fulfilled' ? localResult.value : null);
  }, []);

  useEffect(() => {
    const load = () => {
      void refresh().catch((error) =>
        setError(error instanceof Error ? error.message : String(error)),
      );
    };
    load();
    const interval = setInterval(load, 15000);
    return () => {
      ++refreshSequence.current;
      clearInterval(interval);
      clearTimeout(toastTimer.current);
    };
  }, [refresh]);

  const notify = (message: string, error = false) => {
    clearTimeout(toastTimer.current);
    setToast({ message, error });
    toastTimer.current = setTimeout(() => setToast(null), error ? 10000 : 4500);
  };
  const mutate = async (work: () => Promise<unknown>, message = '操作已完成') => {
    if (mutationPending.current) return false;
    mutationPending.current = true;
    setBusy(true);
    try {
      await work();
      try {
        await refresh();
        notify(message);
      } catch {
        notify('操作已保存，但刷新失败。请恢复连接后刷新页面。', true);
      }
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), true);
      return false;
    } finally {
      mutationPending.current = false;
      setBusy(false);
    }
  };
  const navigate = (next: Page) => {
    setPage(next);
    setMenu(false);
    window.scrollTo({ top: 0 });
  };
  const retryConnection = () => void refresh().catch((error) => setError(String(error)));
  const refreshData = () => void refresh().catch((error) => notify(String(error), true));
  const pending = snapshot?.memories.filter((memory) => memory.status === 'proposed').length ?? 0;
  const activeLabel = {
    overview: '工作台',
    memories: '个人记忆',
    sources: '信息来源',
    actions: '行动任务',
    context: '共享上下文',
    settings: '偏好与设置',
  }[page];

  const confirmDeletion = async () => {
    if (confirmation && (await mutate(confirmation.work))) setConfirmation(null);
  };
  return {
    retryConnection,
    refreshData,
    confirmDeletion,
    page,
    snapshot,
    local,
    error,
    busy,
    menu,
    setMenu,
    toast,
    setToast,
    confirmation,
    setConfirmation,
    refresh,
    notify,
    mutate,
    navigate,
    pending,
    activeLabel,
  };
}
