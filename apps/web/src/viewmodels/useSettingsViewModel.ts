import type { ProfileInput } from '@qiyi/contracts';
import { useState, type FormEvent } from 'react';
import { client, download, syncLocal } from '../api.js';
import { useAssistant } from '../state.js';

export function useSettingsViewModel() {
  const { snapshot, local, mutate, busy, confirm } = useAssistant();
  const { profile } = snapshot;
  const [form, setForm] = useState<ProfileInput>({
    name: profile.name,
    bio: profile.bio,
    locale: profile.locale,
    timezone: profile.timezone,
  });
  const [revision, setRevision] = useState(profile.revision);
  const saveProfile = async (event: FormEvent) => {
    event.preventDefault();
    await mutate(async () => {
      const saved = await client.call('profile.update', { ...form, revision });
      setRevision(saved.revision);
    }, '个人信息已保存');
  };
  const syncAdapter = () => void mutate(syncLocal, '本机同步完成');

  const exportData = () =>
    void mutate(async () => {
      const data = await client.call('data.export', {});
      download('qiyi-personal-data.json', JSON.stringify(data, null, 2));
    }, '数据已导出');

  const deleteDevice = (device: import('@qiyi/contracts').Device) =>
    confirm(
      '移除设备记录？',
      '请先停止该设备上的后台服务，否则它会在下次连接时重新注册。未完成任务会阻止移除。',
      () => client.call('devices.delete', { id: device.id }),
    );

  const deleteAnalysis = (run: import('@qiyi/contracts').AnalysisRun) =>
    confirm('删除分析记录？', '仅删除本次分析的运行记录，原始信息和个人资料会保留。', () =>
      client.call('analysis.delete', { id: run.id }),
    );
  return {
    syncAdapter,
    exportData,
    deleteDevice,
    deleteAnalysis,
    snapshot,
    local,
    busy,
    form,
    setForm,
    saveProfile,
  };
}
