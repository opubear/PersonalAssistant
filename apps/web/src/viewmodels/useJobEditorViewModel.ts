import type { Job, JobInput } from '@qiyi/contracts';
import { useState, type FormEvent } from 'react';
import { client } from '../api.js';
import { useAssistant } from '../state.js';

export function useJobEditorViewModel({ job, onClose }: { job?: Job; onClose: () => void }) {
  const { snapshot, mutate, busy, notify } = useAssistant();
  const [form, setForm] = useState<JobInput>(() => {
    // Keep an existing target even when it is unavailable. Only the user may replace it.
    if (job)
      return { deviceId: job.deviceId, toolId: job.toolId, title: job.title, input: job.input };

    const device = snapshot.devices.find((item) => item.tools.length);
    const tool = device?.tools[0];
    return {
      deviceId: device?.id ?? '',
      toolId: tool?.id ?? '',
      title: tool?.title ?? '',
      input: tool?.example ?? {},
    };
  });
  const [input, setInput] = useState(JSON.stringify(form.input, null, 2));
  // Derive availability from every snapshot, including updates while the editor is open.
  const device = snapshot.devices.find((item) => item.id === form.deviceId);
  const tools = device?.tools ?? [];
  const targetAvailable = tools.some((tool) => tool.id === form.toolId);
  const availableDevices = snapshot.devices.filter((item) => item.tools.length);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!targetAvailable) {
      notify('所选工具已不可用，请先选择可用设备和工具。', true);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      notify('参数必须是有效的 JSON 对象', true);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      notify('参数必须是有效的 JSON 对象', true);
      return;
    }
    const params = { ...form, input: parsed as Record<string, unknown> };
    if (
      await mutate(
        () =>
          job
            ? client.call('jobs.update', { ...params, id: job.id, revision: job.revision })
            : client.call('jobs.create', params),
        job ? '任务已保存' : '任务已创建，请检查参数后批准执行',
      )
    )
      onClose();
  };

  const cancelJob = async () => {
    if (!job) return;
    if (
      await mutate(
        () =>
          client.call('jobs.decide', { id: job.id, revision: job.revision, decision: 'cancel' }),
        '任务已取消',
      )
    )
      onClose();
  };

  const selectDevice = (id: string) => {
    const next = snapshot.devices.find((item) => item.id === id);
    const tool = next?.tools[0];
    if (!next || !tool) {
      notify('此设备已没有可用工具，请重新选择。', true);
      return;
    }
    setForm({ ...form, deviceId: next.id, toolId: tool.id });
    setInput(JSON.stringify(tool.example, null, 2));
  };
  const selectTool = (id: string) => {
    const tool = tools.find((item) => item.id === id);
    if (!tool) {
      notify('此工具已不可用，请重新选择。', true);
      return;
    }
    setForm({ ...form, toolId: tool.id, title: tool.title });
    setInput(JSON.stringify(tool.example, null, 2));
  };
  return {
    selectDevice,
    selectTool,
    busy,
    form,
    setForm,
    input,
    setInput,
    device,
    tools,
    targetAvailable,
    availableDevices,
    submit,
    cancelJob,
  };
}
