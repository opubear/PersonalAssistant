import { type Observation, type ObservationInput, type Source } from '@qiyi/contracts';
import {
  AppWindow,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  FileText,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Waypoints,
} from 'lucide-react';
import { Empty, Modal, PageTitle } from '../components.js';
import { formatTime } from '../format.js';
import { useImportDialogViewModel } from '../viewmodels/useImportDialogViewModel.js';
import { useObservationEditorViewModel } from '../viewmodels/useObservationEditorViewModel.js';
import { useSourceEditorViewModel } from '../viewmodels/useSourceEditorViewModel.js';
import { useSourcesViewModel } from '../viewmodels/useSourcesViewModel.js';

const sourceIcons: Record<string, typeof Terminal> = {
  codex: Terminal,
  'chat-jsonl': FileText,
  'app-jsonl': AppWindow,
  manual: Pencil,
};
export function Sources() {
  const {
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
  } = useSourcesViewModel();
  return (
    <>
      <PageTitle
        eyebrow="CONNECTED TO YOUR EVERYDAY"
        title="信息来源"
        description="连接对话与应用记录，保留每条记忆的来处。"
        actions={
          <>
            <button className="button secondary" disabled={busy} onClick={syncSources}>
              <RefreshCw size={16} /> 同步本机
            </button>
            <button className="button primary" onClick={() => setSourceEditor('new')}>
              <Plus size={17} /> 添加来源
            </button>
          </>
        }
      />
      {local?.lastError && <div className="notice warning">本机采集：{local.lastError}</div>}
      {!!local?.reportConflicts?.length && (
        <div className="notice warning" role="status">
          有 {local.reportConflicts.length}{' '}
          个行动结果未被服务器接受，同步已恢复。请核对行动记录与本机输出目录中的 report-conflicts
          记录。
        </div>
      )}
      <div className="source-grid">
        {snapshot.sources.map((source) => {
          const Icon = sourceIcons[source.kind] ?? Waypoints;
          const attached = local?.collectors.some((collector) => collector.sourceId === source.id);
          return (
            <article className="panel source-card" key={source.id}>
              <div className="source-top">
                <span className={`source-icon ${source.kind}`}>
                  <Icon size={23} />
                </span>
                <span
                  className={`badge ${source.enabled ? 'status-confirmed' : 'status-cancelled'}`}
                >
                  <span />
                  {source.enabled ? '已启用' : '已暂停'}
                </span>
              </div>
              <h3>{source.name}</h3>
              <p>{sourceKinds[source.kind] ?? source.kind}</p>
              <dl>
                <div>
                  <dt>来源 ID</dt>
                  <dd>
                    <code>{source.id}</code>
                  </dd>
                </div>
                <div>
                  <dt>AI 分析</dt>
                  <dd>{source.autoAnalyze ? '上传后自动提取' : '手动触发'}</dd>
                </div>
                <div>
                  <dt>本机采集</dt>
                  <dd>{attached ? '已连接采集器' : '未连接采集器'}</dd>
                </div>
              </dl>
              <div className="source-footer">
                <button
                  className="text-button"
                  disabled={
                    !source.enabled || (source.kind !== 'manual' && !supportsImport(source.kind))
                  }
                  onClick={() =>
                    source.kind === 'manual' ? setObservationEditor('new') : setImportSource(source)
                  }
                >
                  <Upload size={15} />
                  {source.kind === 'manual'
                    ? '添加记录'
                    : supportsImport(source.kind)
                      ? '导入文件'
                      : '由适配器上传'}
                </button>
                <div className="card-tools">
                  <button
                    className="icon-button"
                    title={source.enabled ? '暂停采集' : '恢复采集'}
                    aria-label={`${source.enabled ? '暂停' : '启用'} ${source.name}`}
                    disabled={busy}
                    onClick={() => void toggleSource(source)}
                  >
                    {source.enabled ? <Pause size={15} /> : <Play size={15} />}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`编辑来源 ${source.name}`}
                    onClick={() => setSourceEditor(source)}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    className="icon-button danger-text"
                    aria-label={`删除来源 ${source.name}`}
                    onClick={() => void deleteSource(source)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            </article>
          );
        })}
        <button className="add-source-card" onClick={() => setSourceEditor('new')}>
          <span>
            <Plus size={25} strokeWidth={1.4} />
          </span>
          <strong>连接新的日常</strong>
          <small>对话、使用记录，或一条手记</small>
        </button>
      </div>
      <div className="section-heading records-heading">
        <h2>
          原始信息 <span>{records.total} 条记录</span>
        </h2>
        <div className="page-actions">
          <button
            className="button secondary small-button"
            disabled={!snapshot.sources.some((source) => source.enabled)}
            onClick={() => setObservationEditor('new')}
          >
            <Plus size={15} /> 手动添加
          </button>
          <button
            className="button primary small-button"
            disabled={busy || !snapshot.pendingAnalysis || !snapshot.system.aiConfigured}
            onClick={analyzePending}
          >
            <Sparkles size={15} /> {busy ? '处理中…' : `分析信息 (${snapshot.pendingAnalysis})`}
          </button>
        </div>
      </div>
      {snapshot.system.automaticAnalysisPause && (
        <div className="notice warning">
          自动分析已暂停：{snapshot.system.automaticAnalysisPause}
          。修复配置并手动分析成功后恢复，不会反复请求模型。
        </div>
      )}
      {!snapshot.system.aiConfigured && (
        <div className="notice">
          <Sparkles size={16} />
          <span>信息可正常上传和编辑。连接模型后，即可从中提取个人资料。</span>
        </div>
      )}
      <section className="panel records-panel">
        {records.items.length ? (
          <>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>内容与来源</th>
                    <th>类型</th>
                    <th>状态</th>
                    <th>发生时间</th>
                    <th>
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {records.items.map((record) => (
                    <tr key={record.id}>
                      <td>
                        <button
                          className="record-text"
                          onClick={() => setObservationEditor(record)}
                        >
                          {record.content}
                        </button>
                        <small className="record-source">
                          {snapshot.sources.find((source) => source.id === record.sourceId)?.name ??
                            record.sourceId}{' '}
                          ·{' '}
                          {record.role === 'user'
                            ? '用户'
                            : record.role === 'assistant'
                              ? '助手'
                              : '事件'}
                        </small>
                      </td>
                      <td>
                        <span className="subtle-chip">
                          {record.kind === 'chat'
                            ? '对话'
                            : record.kind === 'app'
                              ? '应用'
                              : '手记'}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`record-state ${record.analyzedHash === record.contentHash ? 'done' : ''}`}
                        >
                          {record.edited
                            ? '手动修正'
                            : record.role === 'assistant'
                              ? '上下文参考'
                              : record.analyzedHash === record.contentHash
                                ? '已分析'
                                : '待分析'}
                        </span>
                      </td>
                      <td className="nowrap">{formatTime(record.occurredAt)}</td>
                      <td>
                        <div className="card-tools">
                          <button
                            className="icon-button"
                            aria-label={`编辑记录 ${record.externalId}`}
                            onClick={() => setObservationEditor(record)}
                          >
                            <Pencil size={15} />
                          </button>
                          <button
                            className="icon-button danger-text"
                            aria-label={`删除记录 ${record.externalId}`}
                            onClick={() => void deleteObservation(record)}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pagination">
              <span>
                {offset + 1}–{Math.min(offset + records.items.length, records.total)} /{' '}
                {records.total}
              </span>
              <button
                className="icon-button"
                aria-label="上一页"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - 20))}
              >
                <ChevronLeft size={17} />
              </button>
              <button
                className="icon-button"
                aria-label="下一页"
                disabled={offset + 20 >= records.total}
                onClick={() => setOffset(offset + 20)}
              >
                <ChevronRight size={17} />
              </button>
            </div>
          </>
        ) : (
          <Empty
            title="日常的小细节，会在这里汇集"
            description="先添加一个信息来源，再导入聊天文件或手动记录。"
          />
        )}
      </section>
      {sourceEditor && (
        <SourceEditor
          source={sourceEditor === 'new' ? undefined : sourceEditor}
          onClose={() => setSourceEditor(null)}
        />
      )}
      {importSource && <ImportDialog source={importSource} onClose={() => setImportSource(null)} />}
      {observationEditor && (
        <ObservationEditor
          observation={observationEditor === 'new' ? undefined : observationEditor}
          onClose={() => setObservationEditor(null)}
        />
      )}
    </>
  );
}

function SourceEditor({ source, onClose }: { source?: Source; onClose: () => void }) {
  const { sourceKinds, busy, form, setForm, id, setId, submit } = useSourceEditorViewModel({
    source,
    onClose,
  });
  return (
    <Modal
      title={source ? '编辑信息来源' : '添加一个信息来源'}
      description="选择数据格式，决定什么时候开始收集与分析。"
      onClose={onClose}
    >
      <form className="editor-form" onSubmit={(event) => void submit(event)}>
        <label>
          名称
          <input
            value={form.name}
            required
            maxLength={80}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            placeholder="例如：我的 Codex 对话"
            autoFocus
          />
        </label>
        <div className="form-row">
          <label>
            格式
            <input
              list="source-formats"
              value={form.kind}
              required
              maxLength={80}
              onChange={(event) => setForm({ ...form, kind: event.target.value })}
            />
            <datalist id="source-formats">
              {Object.entries(sourceKinds).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </datalist>
            <small>可选择内置格式，或填写适配器提供的格式标识。</small>
          </label>
          <label>
            来源 ID
            <input
              required
              disabled={!!source}
              maxLength={160}
              value={id}
              onChange={(event) => setId(event.target.value)}
            />
          </label>
        </div>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
          />
          <span>
            启用此来源<small>暂停后不再接受新数据或参与分析。</small>
          </span>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.autoAnalyze}
            onChange={(event) => setForm({ ...form, autoAnalyze: event.target.checked })}
          />
          <span>
            上传后自动分析<small>允许服务器把该来源的待分析信息发送到你配置的模型。</small>
          </span>
        </label>
        <div className="notice">
          <Waypoints size={16} />
          <span>后台采集目录在本机 adapter.config.json 配置。仅添加来源不会读取本机文件。</span>
        </div>
        <div className="form-actions">
          <button className="button secondary" type="button" onClick={onClose}>
            取消
          </button>
          <button className="button primary" disabled={busy}>
            保存来源
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ImportDialog({ source, onClose }: { source: Source; onClose: () => void }) {
  const { sourceKinds, uploadImport, busy, preview, filename, error, choose } =
    useImportDialogViewModel({
      source,
      onClose,
    });
  return (
    <Modal
      title={`导入到「${source.name}」`}
      description="先在本机预览，再由你决定上传。"
      onClose={onClose}
      wide
    >
      <div className="editor-form">
        <label className="upload-zone">
          <Upload size={26} />
          <strong>{filename || '选择一个 JSONL 文件'}</strong>
          <span>{sourceKinds[source.kind] ?? source.kind} · 最大 20 MiB</span>
          <input
            aria-label="选择导入文件"
            type="file"
            accept=".jsonl,.ndjson,.json"
            onChange={(event) => void choose(event.target.files?.[0])}
          />
        </label>
        {error && (
          <div className="notice warning" role="alert">
            {error}
          </div>
        )}
        {preview && (
          <>
            <div className="import-summary">
              <strong>{preview.observations.length} 条可导入信息</strong>
              <span>跳过 {preview.ignored} 条非消息记录</span>
            </div>
            <div className="import-preview">
              {preview.observations.slice(0, 5).map((record, index) => (
                <div key={index}>
                  <span className="subtle-chip">{record.role}</span>
                  <p>{record.content}</p>
                </div>
              ))}
            </div>
            <p className="small muted">
              预览前 5 条。上传会保存原始内容，重复记录自动跳过。
              {source.autoAnalyze ? '此来源已启用自动分析。' : '此来源需手动触发分析。'}
            </p>
          </>
        )}
        <div className="form-actions">
          <button className="button secondary" onClick={onClose}>
            取消
          </button>
          <button className="button primary" disabled={!preview || busy} onClick={uploadImport}>
            {busy ? '正在上传…' : '确认上传'}
            <ArrowRight size={15} />
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ObservationEditor({
  observation,
  onClose,
}: {
  observation?: Observation;
  onClose: () => void;
}) {
  const { snapshot, busy, sourceId, setSourceId, form, setForm, metadata, setMetadata, submit } =
    useObservationEditorViewModel({ observation, onClose });
  return (
    <Modal
      title={observation ? '编辑原始记录' : '添加一条手记'}
      description={
        observation ? '手工修正会保留，之后的同步不会覆盖它。' : '记下一个需求、想法或日常观察。'
      }
      onClose={onClose}
      wide
    >
      <form className="editor-form" onSubmit={(event) => void submit(event)}>
        <label>
          信息来源
          <select
            value={sourceId}
            disabled={!!observation}
            onChange={(event) => setSourceId(event.target.value)}
          >
            {snapshot.sources
              .filter((source) => source.enabled || source.id === sourceId)
              .map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name}
                </option>
              ))}
          </select>
        </label>
        <div className="form-row">
          <label>
            类型
            <select
              value={form.kind}
              onChange={(event) =>
                setForm({ ...form, kind: event.target.value as ObservationInput['kind'] })
              }
            >
              <option value="chat">聊天</option>
              <option value="app">应用事件</option>
              <option value="note">手记</option>
            </select>
          </label>
          <label>
            发言角色
            <select
              value={form.role}
              onChange={(event) =>
                setForm({ ...form, role: event.target.value as ObservationInput['role'] })
              }
            >
              <option value="user">用户</option>
              <option value="assistant">助手</option>
              <option value="event">事件</option>
            </select>
          </label>
        </div>
        <label>
          内容
          <textarea
            required
            maxLength={20000}
            rows={7}
            value={form.content}
            onChange={(event) => setForm({ ...form, content: event.target.value })}
            autoFocus
          />
        </label>
        <label>
          发生时间（ISO 8601）
          <input
            required
            value={form.occurredAt}
            onChange={(event) => setForm({ ...form, occurredAt: event.target.value })}
          />
        </label>
        <details>
          <summary>编辑元数据</summary>
          <textarea
            className="code-input"
            aria-label="元数据 JSON"
            rows={4}
            value={metadata}
            onChange={(event) => setMetadata(event.target.value)}
          />
        </details>
        <div className="form-actions">
          <button className="button secondary" type="button" onClick={onClose}>
            取消
          </button>
          <button className="button primary" disabled={busy || !sourceId}>
            保存记录
          </button>
        </div>
      </form>
    </Modal>
  );
}
