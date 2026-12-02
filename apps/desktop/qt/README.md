# 栖忆 Qt 桌面前端

本目录是个人助手的 C++17 / Qt 6 Widgets 前端，包含截图与资料问答、本地记忆、服务器记忆和显式上传预览。界面通过独立桌面后端管理数据，不直接写资料库。

## 构建和启动

从个人助手根目录运行 `./build-desktop.sh` 和 `./start-desktop.command`；Linux 使用 `./start-desktop.sh`。构建产物位于项目 `.local/`，macOS 主应用为根目录 `Qiyi.app`。不依赖其他工程目录。

源码使用 CMake 和 Qt 6 Widgets；Linux 原生辅助程序额外使用 Qt DBus、X11 和 XComposite。测试使用 Qt Test、Network、Python 和 Linux 的 `dbus-run-session`，安装 Xvfb、libXtst 后还验证虚拟 X11 窗口截图与快捷键。Linux 无需 Swift。共用 Node 资料服务位于 `apps/capture/src`，个人记忆后端位于 `apps/desktop/src`；macOS 原生 Swift helper 位于 `apps/capture/Sources/QiyiNativeService`。

默认截图与资料目录是 `data/capture`，个人记忆目录是 `data/desktop`。`--data-dir`、`--local-dir` 可覆盖这两个位置；`--backend` 与重复的 `--backend-arg` 用于调试替代后端；`--no-hotkey` 禁用快捷键注册。

完整使用说明见 [桌面前端](../../../docs/desktop.md)。

界面采用 MVVM：`src/viewmodels/` 编译为仅依赖 Qt Core 的 `qiyi_presentation`，窗口通过状态与命令绑定，不直接调用后端。外观支持跟随系统（默认）、浅色与深色，并保存本机选择。分层约束和更换界面的入口见 [界面架构](../../../docs/ui-architecture.md)。

## 后端接口

Qt 使用 `QProcess` 启动本项目的 Node 桌面后端；后端再管理共用 Node 资料服务，由平台接口调用 Linux 原生程序或 macOS Swift helper。以下为资料服务协议，桌面后端同时提供本地记忆与手动上传接口。
stdout 只用于 JSONL，stderr 用于诊断。每行一个 UTF-8 JSON 对象，用 LF 分隔。
输入输出中的资料、模型回复和路径都是数据，前端按纯文本显示；不会把模型回复作为 HTML 执行。

请求与响应示例：

```json
{"id":"1","method":"library/addText","params":{"text":"需要整理的原文"}}
{"id":"1","result":{"id":"资料编号","state":"pending"}}
{"event":"libraryChanged","data":{}}
```

响应为 `{"id":...,"result":...}` 或 `{"id":...,"error":{"message":...}}`。
响应不保证顺序，按 id 配对。事件为 `{"event":...,"data":...}`。

| 方法 | 参数 | 作用 |
| --- | --- | --- |
| `initialize` | 无 | 协议版本、目录、设置和权限状态 |
| `permissions/status` | 无 | 读取截图权限和快捷键状态 |
| `permissions/request` | `kind: accessibility / screenCapture` | macOS 授权入口 |
| `capture` | 无 | 截取调用时聚焦窗口、归档并排队分析 |
| `library/list` | 无 | 列出资料元数据 |
| `library/content` | `id` | 获取校验后的原文或图片路径 |
| `library/addText` | `text` | 原文落盘，读图已配置时自动排队生成概述 |
| `library/addImage` | `path` | 导入 PNG/JPEG，后续同上 |
| `library/summarize` | `id`、可选 `force` | 临时 Agent 生成概述，`force` 允许重新生成 |
| `reader/configure` | `configuration` | 独立保存读图设置，自动重试本次失败资料；无失败资料时不启动模型 |
| `agent/start` | `configuration` | 保存问答设置并启动持久会话 |
| `agent/stop` | 无 | 仅停止持久问答，保留读图任务与资料 |
| `chat/ask` | `text` | 检索、阅读原文后回复，返回来源列表 |
| `voice/status` | 无 | 查询语音硬件支持和会话状态 |
| `voice/start` | 可选 `selectedId` | 记录当前选择并开启本地人声检测，检测到说话才连接配置的 GPT-Live 或 Realtime |
| `voice/selectSource` | `selectedId` 或 `null` | 同步资料列表的当前选择，供语音指代使用 |
| `voice/stop` | 无 | 停止音频采集与播放，结束语音会话 |
| `interaction/respond` | `id`, `kind`, 可选 `value` | 转交用户的明确回应 |
| `shutdown` | 无 | 停止会话并退出；关闭 stdin 同样触发退出 |

`configuration` 包含 `provider`、`executable`、`arguments` 字符串数组、`basePrompt` 与可选的 `model`、`reasoningEffort`（Codex）。持久问答保存在 `agent-settings.json`；读图单独保存在 `reader-settings.json`，其 `basePrompt` 固定为空，实际使用内置整理提示词。读图未保存独立设置时默认使用 `codex app-server`、`gpt-6-luna`、`medium`；截图和导入直接自动排队。初始化返回独立的 `reader` 状态与配置。`openai` 和 `deepseek` 无需提供 `executable` 或 `arguments`，从环境读取 API 凭据。`library/content` 在有独立概述文件时返回 `summaryPath`。
`library/list` 与 `library/content` 返回的资料包含独立的 `analysis` 状态：`stage`、阶段开始时间 `updatedAt`、可选原因 `message` 和排队位置 `queuePosition`（1 表示下一份处理的资料）。`stage` 为 `unconfigured`、`idle`、`queued`、`starting`、`analyzing`、`waiting_input`、`saving`、`completed`、`failed` 或 `interrupted`；原有 `state` 继续表示概述是否可用于检索，重新分析失败或中断不会使旧概述失效。

事件包括 `agentState`、`readerStatus`、`readerError`、`analysisChanged`、`status`、`progress`、`warning`、`libraryChanged`、`captured`、`screenshotResult`、`interaction` 和 `interactionCancelled`。`readerError` 携带失败资料 `id` 和 `message`，客户端展示原因并展开读图设置，保留用户正在编辑的配置。`analysisChanged` 携带资料 `id` 与最新 `analysis`，客户端只更新对应资料的状态；阶段耗时由客户端根据 `updatedAt` 计算。截图只通过临时 Agent 写入概述文件并通知刷新，不自动进入持久会话。

语音接口和 `voiceState` 事件返回 `supported`、本地语音状态 `state`（`stopped`、`starting`、`waiting`、`connecting`、`listening`、`stopping`）和云端连接状态 `cloudState`。初始化也包含 `voice`，语音启用时返回所选 `strategy`。`waiting` 表示麦克风在本机检测。当前两种策略在云端会话建立后报告 `active`，等待说话、连接尚未建立或云端会话结束时报告 `disconnect`。界面也支持渲染云端待机状态 `standby`。成功委派给问答 Agent 后通过 `voiceAnswer` 提供完整文字结果。

`cloudState` 为 `active` 时，`progress` 表示本次连接已确认的语音进度（`waitingForSpeech`、`audioSubmitted`、`inputRecognized`、`replyTranscribed`、`replyAudioReceived`）。收到非全静音的回复音频后，`replyAudio` 提供本次连接累计的 `durationMs` 和 `peakDbfs`。

交互事件提供原始选项 ID。客户端应等待用户选择，然后回复 `kind: choice` / `text` 和对应 `value`，
或 `kind: cancelled`。客户端不得把连接失败、关闭窗口或尚未选择当成允许/拒绝决定。
后端验证选项 ID，并在所属会话结束时通知前端关闭过期交互框。

## 验证

从个人助手项目根目录运行 `./test-desktop.sh`：

- macOS 额外运行已有 Swift 兼容性测试；Linux 不调用 Swift。
- 启动真实 Node 资料服务，用临时资料目录验证持久性、索引、对话和权限交互。
- Qt Test 实际点击保存、选择资料、筛选和 agent 权限对话框，并验证界面与后端通信。
- 状态栏测试覆盖后端与 Agent 状态、恢复最小化或隐藏的窗口、启动失败提示，以及从菜单退出时的服务清理。
- agent 使用测试专用的本地 Pi 协议模拟器；不上传截图、不调用模型服务，也不修改用户账号配置。

Linux 测试使用模拟 portal 和虚拟 X11 桌面，不采集真实屏幕。真实系统截图授权、桌面快捷键交互和在线模型效果需手动验证；Windows 原生截图仍未实现。
