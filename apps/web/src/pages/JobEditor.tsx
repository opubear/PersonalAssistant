import type { Job } from '@qiyi/contracts';
import { Modal } from '../components.js';
import { useJobEditorViewModel } from '../viewmodels/useJobEditorViewModel.js';

export function JobEditor({ job, onClose }: { job?: Job; onClose: () => void }) {
  const {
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
  } = useJobEditorViewModel({ job, onClose });
  return (
    <Modal
      title={job ? '编辑行动' : '创建一个行动'}
      description="先保存任务，再明确批准。执行端只调用已注册的工具。"
      onClose={onClose}
    >
      <form className="editor-form" onSubmit={(event) => void submit(event)}>
        {!targetAvailable && (
          <div className="notice warning" role="status">
            {job
              ? '所选工具已不可用。请选择可用设备和工具，或取消此任务。'
              : '当前没有选中可用工具，请等待设备连接或选择其他设备。'}
          </div>
        )}
        <label>
          任务名称
          <input
            required
            maxLength={160}
            value={form.title}
            onChange={(event) => setForm({ ...form, title: event.target.value })}
            autoFocus
          />
        </label>
        <div className="form-row">
          <label>
            执行设备
            <select value={form.deviceId} onChange={(event) => selectDevice(event.target.value)}>
              {!availableDevices.some((item) => item.id === form.deviceId) && (
                <option value={form.deviceId} disabled>
                  {form.deviceId
                    ? `${device?.name ?? form.deviceId}（暂无可用工具）`
                    : '暂无可用设备'}
                </option>
              )}
              {availableDevices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.id})
                </option>
              ))}
            </select>
          </label>
          <label>
            工具
            <select
              value={form.toolId}
              disabled={!tools.length}
              onChange={(event) => selectTool(event.target.value)}
            >
              {!targetAvailable && (
                <option value={form.toolId} disabled>
                  {form.toolId ? `已下线：${form.toolId}` : '暂无可用工具'}
                </option>
              )}
              {tools.map((tool) => (
                <option key={tool.id} value={tool.id}>
                  {tool.title}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          工具参数
          <textarea
            aria-label="工具参数 JSON"
            className="code-input"
            rows={7}
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
        </label>
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={onClose}>
            关闭
          </button>
          {job && ['pending', 'approved'].includes(job.status) && (
            <button
              type="button"
              className="text-button danger-text"
              disabled={busy}
              onClick={() => void cancelJob()}
            >
              取消任务
            </button>
          )}
          <button className="button primary" disabled={busy || !targetAvailable}>
            {job ? '保存修改' : '创建待批准任务'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
