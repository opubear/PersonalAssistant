import { type Job } from '@qiyi/contracts';
import { useState } from 'react';
import { client, syncLocal } from '../api.js';
import { useAssistant } from '../state.js';

export function useActionsViewModel() {
  const { snapshot, local, busy, mutate, confirm } = useAssistant();
  const [editor, setEditor] = useState<Job | 'new' | null>(null);
  const devicesWithTools = snapshot.devices.filter((device) => device.tools.length);
  const syncTools = () => void mutate(syncLocal, '本机工具状态已更新');

  const approveJob = (job: import('@qiyi/contracts').Job) =>
    void mutate(
      () =>
        client.call('jobs.decide', {
          id: job.id,
          revision: job.revision,
          decision: 'approve',
        }),
      '已批准，指定设备将在下次同步时执行',
    );

  const cancelJob = (job: import('@qiyi/contracts').Job) =>
    void mutate(
      () =>
        client.call('jobs.decide', {
          id: job.id,
          revision: job.revision,
          decision: 'cancel',
        }),
      '任务已取消',
    );

  const deleteJob = (job: import('@qiyi/contracts').Job) =>
    confirm('删除这条行动记录？', '删除记录不会撤销已经完成的本机操作或移除输出文件。', () =>
      client.call('jobs.delete', { id: job.id, revision: job.revision }),
    );
  return {
    syncTools,
    approveJob,
    cancelJob,
    deleteJob,
    snapshot,
    local,
    busy,
    editor,
    setEditor,
    devicesWithTools,
  };
}
