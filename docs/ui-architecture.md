# 界面与 MVVM 分层

Qt 桌面端与 React 网页端各自维护 View / ViewModel，共用已有后端业务契约。更换布局、组件库或界面技术时，不需要改写资料、记忆、Agent、上传和服务器业务。

```mermaid
flowchart LR
  V[View：布局 / 控件 / 无障碍 / 原生对话框] -->|用户操作| VM[ViewModel：状态 / 命令 / 校验 / 异步协调]
  VM -->|调用| M[Model：客户端 / 存储 / 既有业务服务]
  M -->|结果 / 事件| VM
  VM -->|只读状态 / 通知| V
```

## Qt 桌面端

- **View**：`apps/desktop/qt/src/main_window.*`、`memory_panel.*`、`image_preview.*`。负责控件、图片绘制、文件选择、窗口 / 托盘生命周期与确认对话框；不发起 RPC、不启动后端进程。
- **ViewModel**：`src/viewmodels/desktop_view_model.*` 管理连接、资料列表、搜索、选择、分析进度、会话、截图延迟和 Agent 交互；`memory_view_model.*` 管理本地 / 服务器列表、编辑校验、原件读取、上传预览与显式提交；`theme_view_model.*` 管理主题偏好、系统变化和设置持久化。
- **Model 端口**：`src/backend_gateway.h` 描述启动、请求与服务事件。`backend_client.*` 是基于 QProcess / JSONL 的实际适配器。测试以 FakeBackend 替换端口，不启动应用、不依赖 QWidget。
- **主题呈现**：`ui_theme.*` 将系统配色通知交给主题 ViewModel，再把主题映射到 QPalette 和统一样式令牌。Qt 6.5+ 监听系统 `colorSchemeChanged`；Qt 6.4 使用平台调色板通知。

`qiyi_presentation` 是独立的 Qt Core 静态库，编译时不链接 Qt Widgets。`qiyi_qt_ui` 依赖该库。所有回调在窗口销毁前由 BackendClient 清理；资料选择、刷新、断线与会话切换使用版本标记抛弃过期响应。上传预览不会调用提交接口，只有用户点击确认后才提交原快照。

导航提供资料工作台、资料问答和个人记忆。设置侧栏保留编辑草稿；较窄窗口展开设置时暂时收起资料列表，关闭设置后恢复。资料选择不会被分析事件切换到别的记录。

## React 网页端

- **View**：`apps/web/src/App.tsx`、`pages/*.tsx`、`components.tsx`、`ThemePicker.tsx`。只组合 JSX、绑定字段 / 命令、处理焦点与对话框呈现，不导入 API 客户端或适配器。
- **ViewModel**：`src/viewmodels/use*ViewModel.ts`。每个页面和编辑器有各自的状态、派生数据、命令、加载 / 错误处理与副作用。`useAppViewModel` 管理刷新、连接、导航、提示和串行变更，页面通过 AssistantContext 共享这些能力。
- **Model / 适配器**：`src/api.ts` 使用已有 `@qiyi/client` 契约提供服务调用、本机同步和文件导出；`src/models/` 保存纯数据转换与导入格式信息。日期格式在独立的 `format.ts` 中，界面不必因此依赖网络模块。
- **主题**：主题状态机可通过注入的存储 / 系统事件环境独立测试。浏览器宿主监听 `prefers-color-scheme` 与跨标签页 storage 事件。`styles.css` 的语义令牌统一覆盖所有页面、表单、弹窗、提示和状态。入口的 `theme-init.js` 在应用渲染前应用手动选择，CSS 为默认系统主题提供首次绘制支持。

更换 UI 时保留 ViewModel 的公开状态 / 命令，替换 JSX、控件和样式。新增业务规则进入后端或 Model；新增页面交互进入对应 ViewModel；只与视觉、焦点、布局相关的内容留在 View。不要把 ViewModel 回调直接接到没有用户确认的上传或删除操作。

## 外观偏好

两端均有 **跟随系统 / 浅色 / 深色** 三项；未设置或无效设置都按跟随系统处理。手动选择后不受系统明暗变化影响；重新选跟随系统后立即采用当前系统外观并继续监听变化。

- 桌面：偏好与设置 → 外观，通过 QSettings 的 `appearance/theme` 保存，独立于资料目录和服务器。
- 网页：侧栏底部或偏好与设置 → 外观模式，通过浏览器 `qiyi.theme` 保存。浏览器禁止存储时仍可在当前会话切换。

## 验证入口

- `npm run check`：类型检查、业务与 UI 边界测试、生产构建、包消费验证。
- `./test-desktop.sh`：还包括 Qt ViewModel、真实 Qt 点击、桌面服务与 Linux 平台验证。
- `tests/ui-theme.test.ts`：系统主题变化、手动覆盖、重新跟随、偏好恢复、跨标签同步、存储不可用，以及 View 不依赖通信实现的结构约束。
- `apps/desktop/qt/tests/test_viewmodels.cpp`：不创建 QWidget，验证异步响应顺序、断线、会话切换、重复提交、输入校验和上传确认边界。

这些测试不调用在线模型或操作用户资料。浏览器视口排版、真实系统主题通知和 macOS 原生截图权限仍应在对应平台进行人工验收。
