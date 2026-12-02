import { categoryLabels } from '@qiyi/contracts';
import {
  ArrowRight,
  CircleCheck,
  Database,
  Clock3,
  Fingerprint,
  Leaf,
  Plus,
  Search,
  Sparkles,
  Waypoints,
} from 'lucide-react';
import { Empty, MemoryCard, MemoryEditor, PageTitle } from '../components.js';
import { formatTime } from '../format.js';
import { useMemoriesViewModel } from '../viewmodels/useMemoriesViewModel.js';
import { useOverviewViewModel } from '../viewmodels/useOverviewViewModel.js';

export function Overview() {
  const {
    analyzePending,
    snapshot,
    navigate,
    busy,
    editor,
    setEditor,
    confirmed,
    pending,
    recent,
    stats,
  } = useOverviewViewModel();
  return (
    <>
      <PageTitle
        eyebrow="YOUR PERSONAL SPACE"
        title="记忆工作台"
        description="收集日常线索，确认关于你的理解，在需要时随手使用。"
        actions={
          <button className="button primary" onClick={() => setEditor('new')}>
            <Plus size={17} /> 添加记忆
          </button>
        }
      />
      <section className="hero">
        <div className="hero-copy">
          <span className="hero-label">
            <Leaf size={16} /> 属于你的记忆，持续积累
          </span>
          <h2>
            少一点重复介绍，
            <br />
            多一点心有灵犀。
          </h2>
          <p>
            从一段对话、一条手记开始。
            <br />
            把你确认过的理解，带进每一次新的对话。
          </p>
          <button className="button primary" onClick={() => setEditor('new')}>
            <Plus size={17} /> 记下一件关于你的事
          </button>
        </div>
        <div className="workflow" aria-label="记忆使用流程">
          <button onClick={() => navigate('sources')}>
            <span className="workflow-icon">
              <Waypoints size={21} />
            </span>
            <span>
              <strong>收集线索</strong>
              <small>
                {snapshot.sources.length
                  ? `${snapshot.sources.length} 个信息来源`
                  : '导入对话，或添加一条手记'}
              </small>
            </span>
          </button>
          <button onClick={() => navigate('memories')}>
            <span className="workflow-icon">
              <CircleCheck size={21} />
            </span>
            <span>
              <strong>确认记忆</strong>
              <small>
                {pending.length ? `${pending.length} 条新线索等你确认` : '让每一条理解准确、可信'}
              </small>
            </span>
          </button>
          <button onClick={() => navigate('context')}>
            <span className="workflow-icon">
              <Fingerprint size={21} />
            </span>
            <span>
              <strong>带入新对话</strong>
              <small>{confirmed.length} 条已确认记忆可供使用</small>
            </span>
          </button>
        </div>
      </section>
      <div className="stats-grid">
        {stats.map(({ label, value, note, kind, page }) => (
          <button className="stat" key={label} onClick={() => navigate(page)}>
            <div>
              <span>{label}</span>
              <StatIcon kind={kind} />
            </div>
            <strong>{value}</strong>
            <small>{note}</small>
          </button>
        ))}
      </div>
      {pending.length > 0 && (
        <div className="review-banner">
          <span className="banner-icon">
            <Sparkles size={20} />
          </span>
          <div>
            <strong>发现了 {pending.length} 条关于你的新线索</strong>
            <p>确认之后，它们才会成为个性化服务的依据。</p>
          </div>
          <button className="button secondary" onClick={() => navigate('memories')}>
            去看看 <ArrowRight size={15} />
          </button>
        </div>
      )}
      <div className="overview-grid">
        <section>
          <div className="section-heading">
            <h2>
              最近的记忆 <span>RECENT MEMORIES</span>
            </h2>
            <button className="text-button" onClick={() => navigate('memories')}>
              查看全部 <ArrowRight size={15} />
            </button>
          </div>
          {recent.length ? (
            <div className="memory-grid overview-memories">
              {recent.map((memory) => (
                <MemoryCard key={memory.id} memory={memory} onEdit={setEditor} compact />
              ))}
            </div>
          ) : (
            <div className="panel">
              <Empty
                title="从一件小事开始认识你"
                description="写下你偏爱的沟通方式、正在坚持的习惯，或想实现的小目标。"
                action={
                  <button className="button secondary" onClick={() => setEditor('new')}>
                    <Plus size={16} /> 添加第一条记忆
                  </button>
                }
              />
            </div>
          )}
        </section>
        <aside className="overview-aside">
          <section className="panel coverage">
            <div className="section-heading">
              <h2>关于你的拼图</h2>
              <Fingerprint size={18} />
            </div>
            <p className="muted">六个维度，逐渐完整。</p>
            <div className="coverage-list">
              {Object.entries(categoryLabels).map(([category, label]) => {
                const count = confirmed.filter((memory) => memory.category === category).length;
                return (
                  <div className="coverage-row" key={category}>
                    <span className={`category-dot category-${category}`} />
                    <span>{label}</span>
                    <div className="progress-track">
                      <i style={{ width: `${Math.min(100, count * 14)}%` }} />
                    </div>
                    <strong>{count}</strong>
                  </div>
                );
              })}
            </div>
            <div className="coverage-foot">
              <CircleCheck size={14} /> 仅统计已确认的资料
            </div>
          </section>
          <section className="panel activity">
            <div className="section-heading">
              <h2>分析动态</h2>
              <Clock3 size={17} />
            </div>
            {snapshot.analysisRuns.length ? (
              snapshot.analysisRuns.slice(0, 3).map((run) => (
                <div className="activity-row" key={run.id}>
                  <span className={`activity-dot ${run.status}`} />
                  <div>
                    <strong>
                      {run.status === 'succeeded'
                        ? `生成了 ${run.proposed} 条候选资料`
                        : run.status === 'running'
                          ? '正在梳理原始信息'
                          : '分析未完成'}
                    </strong>
                    <small>
                      {formatTime(run.updatedAt)} · {run.count} 条信息
                    </small>
                  </div>
                </div>
              ))
            ) : (
              <p className="small muted">还没有分析记录。上传一些日常对话，开始发现你的偏好。</p>
            )}
            <button
              className="text-button"
              disabled={busy || !snapshot.system.aiConfigured || !snapshot.pendingAnalysis}
              onClick={analyzePending}
            >
              <Sparkles size={14} />{' '}
              {snapshot.system.aiConfigured ? '分析待处理信息' : '配置模型后开启分析'}{' '}
              <ArrowRight size={14} />
            </button>
          </section>
        </aside>
      </div>
      {editor && (
        <MemoryEditor
          memory={editor === 'new' ? undefined : editor}
          onClose={() => setEditor(null)}
        />
      )}
    </>
  );
}

export function Memories() {
  const {
    snapshot,
    editor,
    setEditor,
    category,
    setCategory,
    status,
    setStatus,
    query,
    setQuery,
    items,
  } = useMemoriesViewModel();
  return (
    <>
      <PageTitle
        eyebrow="YOUR MEMORY LIBRARY"
        title="个人记忆"
        description="确认、修正或放下。你的个人资料始终由你决定。"
        actions={
          <button className="button primary" onClick={() => setEditor('new')}>
            <Plus size={17} /> 添加记忆
          </button>
        }
      />
      <div className="filter-bar">
        <div className="tabs">
          {[
            ['all', '全部资料'],
            ['confirmed', '已确认'],
            ['proposed', '待确认'],
            ['rejected', '已忽略'],
          ].map(([value, label]) => (
            <button
              key={value}
              className={status === value ? 'selected' : ''}
              onClick={() => setStatus(value!)}
            >
              {label}
              <span>
                {
                  snapshot.memories.filter((memory) => value === 'all' || memory.status === value)
                    .length
                }
              </span>
            </button>
          ))}
        </div>
        <div className="search">
          <Search size={16} />
          <input
            aria-label="搜索资料"
            placeholder="搜索记忆、标签…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>
      <div className="category-filters">
        <button className={category === 'all' ? 'selected' : ''} onClick={() => setCategory('all')}>
          全部维度
        </button>
        {Object.entries(categoryLabels).map(([key, label]) => (
          <button
            key={key}
            className={category === key ? 'selected' : ''}
            onClick={() => setCategory(key)}
          >
            <span className={`category-dot category-${key}`} />
            {label}
          </button>
        ))}
        <span className="result-count">{items.length} 条记忆</span>
      </div>
      {items.length ? (
        <div className="memory-grid library-grid">
          {items.map((memory) => (
            <MemoryCard key={memory.id} memory={memory} onEdit={setEditor} />
          ))}
        </div>
      ) : (
        <div className="panel">
          <Empty
            title="这里还没有记忆"
            description="添加一条个人资料，或从信息来源中提取新的线索。"
            action={
              <button className="button secondary" onClick={() => setEditor('new')}>
                <Plus size={15} /> 添加记忆
              </button>
            }
          />
        </div>
      )}
      {editor && (
        <MemoryEditor
          memory={editor === 'new' ? undefined : editor}
          onClose={() => setEditor(null)}
        />
      )}
    </>
  );
}

function StatIcon({ kind }: { kind: 'fingerprint' | 'sparkles' | 'database' | 'waypoints' }) {
  const Icon = {
    fingerprint: Fingerprint,
    sparkles: Sparkles,
    database: Database,
    waypoints: Waypoints,
  }[kind];
  return <Icon size={18} strokeWidth={1.6} />;
}
