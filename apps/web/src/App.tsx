import {
  ArrowUpRight,
  BookOpenText,
  Check,
  CircleHelp,
  Fingerprint,
  LayoutDashboard,
  Leaf,
  LockKeyhole,
  Menu,
  PanelLeftClose,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Waypoints,
  X,
} from 'lucide-react';
import { Modal } from './components.js';
import { Actions } from './pages/Actions.js';
import { Memories, Overview } from './pages/Memories.js';
import { ContextPage, Settings } from './pages/Settings.js';
import { Sources } from './pages/Sources.js';
import { AssistantContext } from './state.js';
import { ThemePicker } from './ThemePicker.js';
import { useAppViewModel } from './viewmodels/useAppViewModel.js';

const navigation = [
  { id: 'overview', label: '工作台', icon: LayoutDashboard },
  { id: 'memories', label: '个人记忆', icon: Fingerprint },
  { id: 'sources', label: '信息来源', icon: Waypoints },
  { id: 'actions', label: '行动任务', icon: Sparkles },
  { id: 'context', label: '共享上下文', icon: BookOpenText },
] as const;

export function App() {
  const {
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
  } = useAppViewModel();
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        跳到主要内容
      </a>
      <aside className={`sidebar ${menu ? 'mobile-open' : ''}`}>
        <button className="brand" onClick={() => navigate('overview')} aria-label="栖忆首页">
          <span className="brand-mark">
            <Leaf size={25} strokeWidth={1.7} />
          </span>
          <span>
            <strong>
              栖忆<span className="brand-period">.</span>
            </strong>
            <small>个人记忆工作台</small>
          </span>
        </button>
        <div className="workspace-switch">
          <span className="avatar">{snapshot?.profile.name.slice(0, 1) ?? '我'}</span>
          <span>
            <strong>个人空间</strong>
            <small>收集 · 确认 · 使用</small>
          </span>
          <LockKeyhole size={13} />
        </div>
        <div className="nav-heading">我的工作台</div>
        <nav aria-label="主导航">
          {navigation.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={`nav-item ${page === id ? 'active' : ''}`}
              aria-current={page === id ? 'page' : undefined}
              onClick={() => navigate(id)}
            >
              <Icon size={18} strokeWidth={1.7} />
              <span>{label}</span>
              {id === 'memories' && pending > 0 && <span className="nav-count">{pending}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="privacy-card">
            <span>
              <LockKeyhole size={16} /> 你的记忆，由你掌握
            </span>
            <p>每条信息都可查看、编辑与删除。只保留你认可的自己。</p>
          </div>
          <button
            className={`nav-item ${page === 'settings' ? 'active' : ''}`}
            onClick={() => navigate('settings')}
          >
            <SlidersHorizontal size={18} />
            <span>偏好与设置</span>
          </button>
          <ThemePicker />
          <div className="sidebar-foot">
            <span>栖忆 · 0.1</span>
            <PanelLeftClose size={15} />
          </div>
        </div>
      </aside>
      {menu && (
        <button className="sidebar-backdrop" onClick={() => setMenu(false)} aria-label="收起导航" />
      )}
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button
              className="icon-button mobile-menu"
              aria-expanded={menu}
              aria-label="打开导航"
              onClick={() => setMenu(!menu)}
            >
              <Menu size={20} />
            </button>
            <span>个人空间</span>
            <span className="slash">/</span>
            <strong>{activeLabel}</strong>
          </div>
          <div className="topbar-right">
            <span className={`connection ${error || (snapshot && !local) ? 'offline' : ''}`}>
              <i />
              {error
                ? '服务器连接中断'
                : !snapshot
                  ? '正在连接…'
                  : !local
                    ? '本机桥接未连接'
                    : local.transport === 'ssh'
                      ? 'SSH 已连接'
                      : '本机已连接'}
            </span>
            <button className="icon-button" aria-label="刷新数据" onClick={refreshData}>
              <RefreshCw size={16} className={busy ? 'spin' : ''} />
            </button>
            <button
              className="user-avatar"
              aria-label="编辑个人信息"
              onClick={() => navigate('settings')}
            >
              {snapshot?.profile.name.slice(0, 1) ?? '我'}
            </button>
          </div>
        </header>
        <main id="main-content" tabIndex={-1}>
          {error && (
            <div className="connection-error">
              <CircleHelp size={18} />
              <span>{error}</span>
              <button onClick={retryConnection}>
                重试 <ArrowUpRight size={14} />
              </button>
            </div>
          )}
          {snapshot ? (
            <AssistantContext.Provider
              value={{
                snapshot,
                local,
                busy,
                navigate,
                mutate,
                notify,
                refresh,
                confirm: (title, description, work) =>
                  setConfirmation({ title, description, work }),
              }}
            >
              {page === 'overview' && <Overview />}
              {page === 'memories' && <Memories />}
              {page === 'sources' && <Sources />}
              {page === 'actions' && <Actions />}
              {page === 'context' && <ContextPage />}
              {page === 'settings' && <Settings />}
            </AssistantContext.Provider>
          ) : (
            <div className="loading">
              <Leaf size={35} />
              <h2>{error ? '暂时无法连接个人空间' : '正在打开你的个人空间…'}</h2>
              <p>{error ? '请确认后端和本机桥接服务已经启动。' : '让记忆慢慢生长。'}</p>
            </div>
          )}
          <footer className="main-footer">
            <span>
              <Leaf size={13} /> 留下重要的，让日常更轻盈。
            </span>
            <span>PRIVATE BY DESIGN</span>
          </footer>
        </main>
      </div>
      {toast && (
        <div
          role={toast.error ? 'alert' : 'status'}
          className={`toast ${toast.error ? 'error' : ''}`}
        >
          {toast.error ? <CircleHelp size={18} /> : <Check size={18} />}
          <span>{toast.message}</span>
          <button className="icon-button" onClick={() => setToast(null)} aria-label="关闭提示">
            <X size={16} />
          </button>
        </div>
      )}
      {confirmation && (
        <Modal
          title={confirmation.title}
          description={confirmation.description}
          onClose={() => setConfirmation(null)}
        >
          <div className="form-actions">
            <button className="button secondary" onClick={() => setConfirmation(null)}>
              取消
            </button>
            <button className="button danger" disabled={busy} onClick={confirmDeletion}>
              确认删除
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
