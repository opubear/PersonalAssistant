# 栖忆个人助手（实时屏幕记录 + AI 语音协作）项目问题分析报告

- **分析日期**：2026-12-02
- **目标仓库**：`PersonalAssistant`（栖忆 · 个人助手）
- **分析视角**：代码实现、系统架构与工程结构、产品功能与交互体验、测试与跨平台可维护性
- **静态与测试基线**：
  - `npm run typecheck`（`tsc --noEmit`）：**通过**
  - `npm test`：共 160 项测试，**159 项通过，1 项失败**（[tests/mcp.test.ts](tests/mcp.test.ts#L300-L312) 中 `badHost` 测试收到 HTTP `503` 而非预期的 `403`）
  - 工作区状态：实时屏幕协作与语音升级代码目前处于未提交改动状态（含 `screen-session.ts`、`screen-comparison.ts`、`screen-conversation.ts`、`screen-mcp.ts`、`wayland-screen.py`、`DisplayCapture.swift`、`screen_panel.*` 等）

---

## 核心结论摘要

项目在**本地优先的数据安全边界、多 AI Provider 适配（Codex / Pi / dsh / OpenAI / DeepSeek / GPT-Live / Realtime）以及核心模块单元测试覆盖**方面已有扎实基础。但围绕**「实时记录屏幕内容 + AI 语音协作」**的核心目标，目前存在以下最突出的短板：

1. **语音与屏幕共用单线程 Node 事件循环，且存在多处同步重操作与音频缓冲缺陷**：正常长语音回复可能触发 `pw-play` 10 秒缓冲溢出导致中断；外放场景无回声消除易自打断死循环；每帧屏幕采样在主线程同步执行纯 JS `PNG.sync.read` 阻塞 20 ms 实时音频流。
2. **屏幕变化检测存在“温水煮青蛙”式漏采 Bug，且仅保留 4 帧纯内存缓冲**：逐秒对比上一采样帧（而非上一采纳帧）会导致缓慢打字/滚动/刷日志完全漏采；4 帧上限 + 无持久化/无语义上下文，与“实时记录屏幕内容”的预期仍有较大距离。
3. **进程拓扑过深、双套架构并存、核心类职责过重**：活跃协作时串联 7~8 个子进程，原始全分辨率 PNG 经多跳 Base64 序列化后再回主线程解码；仓库同时维护 Web/Server/MCP 与 Desktop/Capture/Voice 两套松耦合体系，且遗留大量未打包的旧 Swift 代码。
4. **交互延迟高、无故障自恢复、缺少语音配置界面与跨平台能力**：屏幕语音首字延迟高且缺少流式进度/占位语音反馈；网络波动或蓝牙耳机切换直接中断会话；语音目前仅支持 Linux PipeWire，macOS/Windows 缺失。

---

## 一、代码与实现层面问题

### 1.1 实时语音链路缺陷

| 优先级 | 问题 | 代码位置 | 根因与影响 |
| --- | --- | --- | --- |
| **P0** | **`pw-play` 10 秒写缓冲溢出误杀正常语音回复** | [audio-platform.ts](apps/capture/src/audio-platform.ts#L207-L217) | 写缓冲上限写死为 `rate * 2 * 10`（24 kHz PCM16 下为 480 KB）。OpenAI Realtime 常以 2x~5x 实时速度下发音频，15~20 秒的正常回答极易填满 480 KB，误触发 `playback_overflow` 直接终止通话。 |
| **P0** | **无回声消除（AEC）或播音门控，外放形成自打断死循环** | [audio-platform.ts](apps/capture/src/audio-platform.ts#L95-L103)、[realtime-voice.ts](apps/ai/src/realtime-voice.ts#L144-L150) | `--media-role=Communication` 不会在 PipeWire 自动启用 AEC。扬声器播音被麦克风回录后，`RealtimeVoice`（`interrupt_response: true`）误判为人声插话，立刻 `SIGKILL` 杀掉 `pw-play` 并截断自身回复。 |
| **P0** | **句首补录（180 ms 前导帧）在已连接状态被静默截断** | [speech-detector.ts](apps/capture/src/speech-detector.ts#L4-L7)、[realtime-audio-buffer.ts](apps/capture/src/realtime-audio-buffer.ts#L14-L33) | `SpeechGate` 设计了 9 帧（180 ms）前导缓冲，但 `RealtimeAudioBuffer.take()` 只留存 `speechDetectionMs`（60 ms / 3 帧），导致 `Math.min(audio.length, this.frames.length)` 丢弃前 6 帧（120 ms），易出现句首吞字。 |
| **P0** | **固定 20 ms `setInterval` 每次只发 1 帧，握手延迟不可追平且时钟漂移丢帧** | [voice-session.ts](apps/capture/src/voice-session.ts#L242)、[voice-session.ts](apps/capture/src/voice-session.ts#L356-L361)、[realtime-audio-buffer.ts](apps/capture/src/realtime-audio-buffer.ts#L3-L4) | 握手期间（如 600 ms）缓存的语音在连上后永远只能 1x 排出，延迟永久叠加；在事件循环负载下定时器漂移 >20 ms，队列累积超过 `maxAudioDelayMs = 1000` 后直接过期丢弃用户语音。 |
| **P1** | **默认策略 `GptLive` 缺失 `interruptAudio()` 与 `busy()`** | [gpt-live.ts](apps/ai/src/gpt-live.ts)、[voice-settings.ts](apps/capture/src/voice-settings.ts#L17) | 用户插话无法中断本地已缓冲播音；`cloud.responding` 恒为 `false`，导致模型推理稍慢（>5s）就可能触发空闲断连或回复超时。 |
| **P1** | **`GptLive` 按角色合并转写破坏时间顺序** | [gpt-live.ts](apps/ai/src/gpt-live.ts#L259-L271) | `byRole` 按 `role` 而非相邻话轮合并，用户在助手回复后 1 秒内追问会被拼接到**上一轮**助手回复之前的用户语句中，导致委派拿到的最后一句被污染。 |
| **P1** | **`GptLive` 委派宽限期竞态与历史条数上限过小** | [gpt-live.ts](apps/ai/src/gpt-live.ts#L28)、[gpt-live.ts](apps/ai/src/gpt-live.ts#L216)、[gpt-live.ts](apps/ai/src/gpt-live.ts#L248-L279) | ASR 增量晚于 `transcriptGraceMs`（250 ms）会发半截句或让用户重说；并发委派共享 `dispatchedUserEnd` 易相互误杀；`history` 限制的是 120 条原始转写 delta 而非话轮，流式模式下仅能容纳 1~2 句话。 |
| **P1** | **`RealtimeVoice` 插话竞态、转写队头阻塞与错误全杀** | [realtime-voice.ts](apps/ai/src/realtime-voice.ts#L213-L238)、[realtime-voice.ts](apps/ai/src/realtime-voice.ts#L278-L296)、[realtime-voice.ts](apps/ai/src/realtime-voice.ts#L383-L424) | `followupEventId` 发出到 `response.created` 返回之间插话无法取消旧工具回复；单条 `itemId` 缺失转写会阻塞后续最多 16 条转写输出；任何非追踪错误码（如 `input_audio_buffer_commit_empty`）都会调用 `finish()` 终止整通语音；`incomplete`/`cancelled` 回复的助手文本丢失。 |
| **P1** | **`RealtimeVoice` 打断截断 `audio_end_ms` 偏小** | [realtime-voice.ts](apps/ai/src/realtime-voice.ts#L294)、[voice-session.ts](apps/capture/src/voice-session.ts#L285-L288) | `remaining` 包含 PipeWire 的 120 ms 静音 preroll 及前一音频段尾差，但 `audio.bytes` 仅算当前 item，导致上报给云端的已播时长至少少算 120 ms。 |
| **P1** | **空闲关闭云端期间丢失 1~3 秒内新语音** | [voice-session.ts](apps/capture/src/voice-session.ts#L206)、[voice-session.ts](apps/capture/src/voice-session.ts#L433-L462) | 等待 `GptLive.close()`（最长 3 秒）期间 `run.cloud` 仍为真值，新说话被 `if (run.cloud) return` 拦住，同时音频缓冲在 1 秒后过期丢弃。 |
| **P2** | **状态进度单调卡死、尾帧裁切过严与内存/日志细节** | [voice-session.ts](apps/capture/src/voice-session.ts#L280)、[voice-session.ts](apps/capture/src/voice-session.ts#L412-L431)、[speech-detector.ts](apps/capture/src/speech-detector.ts#L6) | `cloud.progress` 在单次连接内单调递增，第二轮起永远停在 `replyAudioReceived`；`trailingFrames = 6`（120 ms）容易切碎自然停顿与轻辅音；`delegationIds`/`handledCalls` 集合无界增长；`GptLive`/`RealtimeVoice` 大量裸 `catch` 吞掉原始解析/协议错误；`pipewire-diagnostics.ts` 每 3 秒拉起 `pw-dump` 全量转储且关闭时无 `AbortSignal` 阻塞最多 1.65 秒。 |

### 1.2 实时屏幕捕获、事件循环阻塞与 Agent 调用缺陷

| 优先级 | 问题 | 代码位置 | 根因与影响 |
| --- | --- | --- | --- |
| **P0** | **“温水煮青蛙”式变化检测漂移 Bug** | [screen-session.ts](apps/capture/src/screen-session.ts#L86-L112) | `sample(previous)` 无论是否判定变化都返回 `current`，`observe()` 无条件覆盖 `previous = await this.sample(previous)`。每次只与上一秒对比而非与**上一张已采纳帧**对比，打字、滚动、终端缓慢刷屏（每秒变化 <4%）会永远漏采。 |
| **P0** | **主事件循环重度同步阻塞（直接冲击 20 ms 实时音频）** | [screen-comparison.ts](apps/capture/src/screen-comparison.ts#L19-L30)、[screen-comparison.ts](apps/capture/src/screen-comparison.ts#L71-L73)、[platform.ts](apps/capture/src/platform.ts#L187-L192)、[agent-session.ts](apps/ai/src/agent-session.ts#L266-L272)、[knowledge-store.ts](apps/capture/src/knowledge-store.ts#L71-L82) | 1) 每 tick 同步 `PNG.sync.read`（纯 JS `pngjs`，4K 屏耗百毫秒级）+ 24,576 次 `Buffer.copy` + `PNG.sync.write`；<br>2) X11 截屏调用同步 `execFileSync(..., { timeout: 5000 })`；<br>3) `AgentSession.inlineImages()` 同步 `readFileSync` 读取最多 4 张 20 MB 图片；<br>4) `KnowledgeStore` 完全无内存缓存，每次状态更新同步反复 `readFileSync` + `JSON.parse` + Zod 校验整份 `index.json`（队列入队循环可单次触发 20 次整表解析）。 |
| **P0** | **`screen/start` 未等待 `this.initialized`** | [service.ts](apps/capture/src/service.ts#L219-L220)、[platform.ts](apps/capture/src/platform.ts#L316-L324) | 其余平台方法均 `await this.initialized`，唯独 `screen/start` 遗漏；macOS 下若早期调用会直接访问未初始化的 `this.connection!` 抛 `TypeError`。 |
| **P0** | **`ScreenSession` 覆盖 `chat.onDisconnect` 且丢失进度/交互通道** | [screen-session.ts](apps/capture/src/screen-session.ts#L55)、[service.ts](apps/capture/src/service.ts#L292)、[service.ts](apps/capture/src/service.ts#L539-L553) | 构造函数直接覆盖 `CaptureService.makeSession()` 注册的 `onDisconnect`，导致断连时未清理待确认交互；同时 `startScreen()` 传 `primary = false` 跳过了 `onProgress` 与 `onInteractionPending` 绑定，屏幕协作既无流式输出也无法弹出权限确认框。 |
| **P0** | **`archiveCapture()` 存在未捕获 Promise 拒绝风险** | [service.ts](apps/capture/src/service.ts#L669-L688) | `.then(onFulfilled, onRejected).finally(...)` 后无 `.catch()`；若 `this.store.summary(item.id)` 或 `this.emit()` 抛错，Node 24 默认因 Unhandled Rejection 直接退出整个 capture 服务进程。 |
| **P1** | **平台采集效率低下与协议脆弱点** | [platform.ts](apps/capture/src/platform.ts#L137-L157)、[main.cpp](apps/desktop/qt/platform/linux/main.cpp#L32-L72)、[wayland-screen.py](apps/desktop/qt/platform/linux/wayland-screen.py#L15-L55)、[portal.cpp](apps/desktop/qt/platform/linux/portal.cpp#L180-L212)、[DisplayCapture.swift](apps/capture/Sources/QiyiNativeService/DisplayCapture.swift#L8-L31) | - **X11**：每帧采样都新启/销毁一次完整的 `QGuiApplication` 进程（250 ms 间隔 = 4 次/秒）；<br>- **Wayland**：画面完全静止时仍每 tick 全分辨率 `pngenc` + Base64 + IPC + JS 解码；`PortalDesktop::screenClosed` 与 Python `ForwardedChannels` 并发写 stdout 有 JSONL 帧穿插损坏风险；<br>- **macOS**：每帧用 `SCScreenshotManager` 重查 `SCShareableContent` 而非 `SCStream`，且 `openScreen().close()` 为空实现导致停止时需干等 30 秒超时；单次超时会杀掉共享 `QiyiNativeService` 且无重启。 |
| **P1** | **单帧错误零容忍 & 满载紧循环** | [screen-session.ts](apps/capture/src/screen-session.ts#L77-L79)、[screen-session.ts](apps/capture/src/screen-session.ts#L104-L113) | 任意单帧偶发失败直接 `stop()` 终止共享，无重试/退避；单帧耗时超过 `intervalMs` 时 `wait = 0` 连续空转抢占 CPU。 |
| **P1** | **预取被中止后永久暂停 & 临时文件泄漏** | [screen-conversation.ts](apps/capture/src/screen-conversation.ts#L98-L102)、[screen-conversation.ts](apps/capture/src/screen-conversation.ts#L134-L140)、[screen-mcp.ts](apps/capture/src/screen-mcp.ts#L9-L21) | 语音打断正在 `start()` 中的临时读图器会收到普通 `Error` 而非 `AbortError`，把 `prefetchPaused` 永久设为 `true`；每轮 `withFrames()` 即使模型不看图也全量写 4 张原图到 `/tmp`，崩溃后无启动清理，残留敏感截屏。 |
| **P1** | **LLM 会话与工具调用细节 Bug** | [chat-completions.ts](apps/ai/src/chat-completions.ts#L92-L176)、[knowledge.ts](apps/capture/src/knowledge.ts#L152-L263)、[agent-session.ts](apps/ai/src/agent-session.ts#L185-L468) | - `ChatCompletions` 达 4 次工具上限后移除 `tools` 字段却保留历史 `tool_calls`/`tool` 消息，易被严格 API 拒收；非 DeepSeek 默认传 `store: false` 易破坏第三方兼容接口；<br>- `KnowledgeAssistant.planReading()` 将 O(N/30) 次 JSON 检索规划直接打入持久 CLI 线程，持续污染对话上下文；<br>- `AgentSession` 单轮错误直接 `connection.fail` 杀掉整个 CLI 子进程；Codex 空 `agentMessage` 会覆盖已有 `finalText`；多问题交互取消第 1 题后仍继续弹后续题。 |

### 1.3 Qt 桌面前端与 Desktop Node 后端缺陷

| 优先级 | 问题 | 代码位置 | 根因与影响 |
| --- | --- | --- | --- |
| **P0** | **`ScreenViewModel::stop()` 失败后按钮永久锁死** | [screen_view_model.cpp](apps/desktop/qt/src/viewmodels/screen_view_model.cpp#L52-L60)、[screen_panel.cpp](apps/desktop/qt/src/screen_panel.cpp#L137) | 若 `screen/stop` RPC 失败，`state_` 停留在 `"stopping"` 不恢复，开始/停止按钮持续禁用直到后端断开。 |
| **P1** | **`ScreenPanel` 静默重置策略下拉框** | [screen_panel.cpp](apps/desktop/qt/src/screen_panel.cpp#L131-L148) | 每次在停止状态触发 `changed`（含启动失败、连接更新）都会执行 `context->setCurrentIndex(0)`，将用户选好的“直接发送原图”重置回“概述优先”，且该选项未存入 `QSettings`。 |
| **P1** | **`DesktopViewModel` 异步回调缺 revision 校验 & 隐藏窗口未恢复** | [desktop_view_model.cpp](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp#L152-L180)、[desktop_view_model.cpp](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp#L358-L417) | `startAgent()`、`toggleVoice()` 等迟到回调会覆写更新后的状态；`disconnect()` 遗漏重置 `state_.capturing` 与恢复延迟截图隐藏的主窗口，3 秒定时回调仍可能触发陈旧截图。 |
| **P1** | **`MemoryPanel` 弹窗按钮死锁 & 缺少防连点** | [memory_view_model.cpp](apps/desktop/qt/src/viewmodels/memory_view_model.cpp#L126-L128)、[memory_panel.cpp](apps/desktop/qt/src/memory_panel.cpp#L380-L435) | `uploading_` 为 true 时 `commitUpload()` 提前返回不触发回调，弹窗按钮永久置灰；`configureServer()` 未禁用保存/断开按钮允许并发提交。 |
| **P1** | **Desktop 后端 `memory/list` O(N×M) 扫描、远端删后死锁与 `.asset` 磁盘泄漏** | [controller.ts](apps/desktop/src/controller.ts#L40-L59)、[publications.ts](apps/desktop/src/publications.ts#L32-L116) | `memory/list` 对每条记忆全表查询并解析 `publications`；远端删除某条记忆后，本地再点上传查旧 `remoteId` 报 404 导致永久无法重新上传；`prepareSnapshot()` 复制的最高 20 MiB `.asset` 文件在上传成功/失败或删除本地记忆后从未清理。 |
| **P1** | **退出跳过 SQLite 关闭 & IPC 异常处理瑕疵** | [main.ts](apps/desktop/src/main.ts#L53-L54)、[capture-client.ts](apps/desktop/src/capture-client.ts#L40-L56)、[backend_client.cpp](apps/desktop/qt/src/backend_client.cpp#L70-L120) | 关停时若有在途请求则跳过 `controller.close()` 直接 `process.exit()`，未妥善关闭 WAL 库；`CaptureClient::consume()` 解析失败调用 `kill()` 后未 `return`，且仍按块 `Buffer.concat`（O(N²)）；`BackendClient` 在 `QProcess::Starting` 阶段关闭易触发主线程阻塞 `waitForFinished(3500)`。 |
| **P2** | **UI 线程同步解码大图 & 永久 1 Hz 定时器 & 无界富文本** | [main_window.cpp](apps/desktop/qt/src/main_window.cpp#L481-L484)、[main_window.cpp](apps/desktop/qt/src/main_window.cpp#L879-L887)、[memory_panel.cpp](apps/desktop/qt/src/memory_panel.cpp#L167-L184) | 主线程同步解码最大 20 MiB 图片；`analysisTimer` 即使无任务或最小化也永久每秒触发；对话 `QTextBrowser` 无限追加 HTML 无上限；存在几处未判空解引用隐患（`ui_theme.cpp:166`、`main_window.cpp:68,824`）。 |

### 1.4 Server / Bridge / Client 其余代码隐患

- **传输层体积上限前后矛盾**：合约与 Server 支持 `28 MiB` Base64（`32 MiB` HTTP body，[http.ts](apps/server/src/http.ts#L25)），但 SSH 网关限 `4 MiB`（[gateway.ts](apps/server/src/gateway.ts#L17)）、Bridge 限 `4 MiB`（[http.ts](apps/bridge/src/http.ts#L20)）、SSH 客户端 stdout 限 `16 MiB`（[node.ts](packages/client/src/node.ts#L85)），413 错误文案硬编码 `"超过 4 MiB"`（[http-support/src/index.ts](packages/http-support/src/index.ts#L30)）。
- **Bridge 安全与校验偏弱**：生产模式仍无条件信任 `http://127.0.0.1:5173` 与 `http://localhost:5173`（[apps/bridge/src/http.ts](apps/bridge/src/http.ts#L28)），`Host`/`Content-Type` 检查区分大小写且未放行 `[::1]`，`/api/rpc` 无会话令牌。
- **未包装原始异常**：`MemoryUploads.attachment` 缺失磁盘文件时 `lstatSync` 抛原始 `ENOENT`（500，[memory-uploads.ts](apps/server/src/memory-uploads.ts#L62)）；`HttpTransport` 在检查 `response.ok` 前调用 `response.json()` 导致代理 502/504 抛原始 `SyntaxError`（[packages/client/src/index.ts](packages/client/src/index.ts#L43-L45)）；`ServerConnection.save` 在校验前调 `new URL()` 抛原始 `TypeError`（[server-connection.ts](apps/desktop/src/server-connection.ts#L35)）。
- **SQLite 全集合内存扫描**：[store.ts](apps/server/src/store.ts#L101-L133) 将所有集合存入单表 `records(kind, id, body)` JSON blob，`observations.list` 分页等操作均整表加载后再内存 `.slice()`，且 `transaction()` 不支持嵌套 savepoint。

---

## 二、结构与架构层面问题

### 2.1 进程拓扑过深与重复数据搬运
Linux Wayland 下同时开启「屏幕协作 + 语音」涉及 **7~8 个并行进程**：
```text
Qt GUI (C++)
  └─ JSONL ─▶ desktop Node (local.sqlite + RPC 转发)
                └─ JSONL ─▶ capture Node (知识库 + 语音状态机 + 屏幕采样)
                              ├─ qiyi-linux-platform watch-shortcut
                              ├─ qiyi-linux-platform share-screen ─▶ python3 wayland-screen.py (GStreamer)
                              ├─ pw-record / pw-play / 定时 pw-dump
                              ├─ 主对话 CLI (codex / pi / dsh)
                              ├─ 每帧临时冷启动的读图 CLI
                              └─ node screen-frame-mcp.mjs (stdio MCP)
```
- **双 Node 进程拆分收益为负**：`apps/desktop` 与 `apps/capture` 同为本机 Node 服务，拆成两个进程走 JSONL 仅增加了双层序列化、18 个透传路由（[controller.ts](apps/desktop/src/controller.ts#L82-L86)）、不对称行缓冲上限（64 MiB vs 2 MiB）和关停竞争。
- **变化检测位置倒置**：应直接在原生采集端对低分辨率原始像素做帧差分，只在画面真正变化时编码输出；当前却每 tick 走完“全分辨率 PNG 编码 → Base64 膨胀 33% → 管道传输 → Node 主线程纯 JS 解码 → 降采样”全流程后再丢弃未变化帧。
- **`ApiConversation` 走子进程 MCP 绕远路**：父 Node 进程内存中已有 PNG `Buffer`，却写入 `/tmp`、建符号链接、起子进程 `screen-frame-mcp.mjs` 再读盘 Base64 传回父进程（[session-mcp.ts](apps/ai/src/session-mcp.ts#L13-L59)）。

### 2.2 仓库双产品割裂、Workspace 边界失效与契约断层
- **两套松耦合体系并存**：`apps/{server,bridge,daemon,web}` + `packages/*` 是强契约的“个人记忆云端/网页管理”体系；`apps/{desktop,capture,ai}` + `plugins/` 是本地优先的“桌面录屏与语音助手”体系。两者通过相对路径直接互引，Web 端甚至未支持渲染桌面端上传的 `summary` 与 `attachment`（[apps/web/src/models/memory.ts](apps/web/src/models/memory.ts#L2-L11)），版本号也已分叉（`0.1.0` vs Qt `0.3.0`）。
- **Workspace 声明不完整**：根 [package.json](package.json#L9-L12) 声明 `"workspaces": ["packages/*", "apps/*"]`，但 `apps/` 下只有 `apps/web` 有 `package.json`，其余 7 个子目录无独立 manifest，所有依赖堆积在根 `package.json`，跨模块充斥 `../../server/src/...`、`../../ai/src/...` 相对路径穿透。
- **Desktop/Capture 缺乏协议契约层**：相比 `packages/contracts` 对 Server RPC 的严格双端 Zod 校验，Desktop ↔ Capture ↔ Qt 通信大量依赖 `Record<string, any>`（[jsonl-process.ts](apps/shared/src/jsonl-process.ts#L8)），Provider 枚举和默认模型在 TS 与 C++ 中各自手写维护。

### 2.3 上帝类膨胀、抽象重复与遗留死代码
- **上帝类 / 上帝视图**：
  - [apps/capture/src/service.ts](apps/capture/src/service.ts)（712 行，混合 RPC 路由、系统截屏、资料库、读图队列、主对话、语音、屏幕协作 7 项职责）。
  - [apps/desktop/qt/src/main_window.cpp](apps/desktop/qt/src/main_window.cpp)（1078 行）与 [desktop_view_model.cpp](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp)（570 行）；[screen_panel.cpp](apps/desktop/qt/src/screen_panel.cpp#L30-L39) 直接在 View 层读写 `QSettings` 并绑定两个 ViewModel，破坏 MVVM 边界。
- **高度重复且行为漂移的并行实现**：
  - `GptLive` 与 `RealtimeVoice` 重复编写 WebSocket 连接/超时/背压/清理逻辑，但在插话、忙态、委派历史长度、回复截断上限（480 字节 vs 1800 字符）上行为分叉。
  - `KnowledgeIndexer`/`KnowledgeAssistant` 与 `SummaryScreenContext`/`ScreenConversationHarness` 各自实现一套“读图摘要 + 按需读原图”流水线。
  - `AgentSession` 在单文件内用 `if/else` 交织维护 Codex、Pi、dsh 三种异构协议。
- **遗留未打包的旧 Swift 代码**：[apps/capture/Package.swift](apps/capture/Package.swift#L4-L40) 仍保留已被 Node 重写的 `QiyiAgents`、`QiyiKnowledge`、`QiyiCaptureService`、`QiyiCaptureCLI` 及空目录 `QiyiLinux/`、`QiyiLinuxTests/`，实际 [build-desktop.sh](build-desktop.sh#L8) 仅构建 `qiyi-native-service`。

### 2.4 多语言工具链与测试覆盖盲区
- **8 套运行时/构建链混居**：Node24/TS、React/Vite、C++17/Qt6/CMake、X11、Python3/GStreamer/PipeWire、Swift6、GNOME Shell JS、Bash。[build-desktop.sh](build-desktop.sh#L47-L50) 手动复制 3 个 npm 目录到 `Qiyi.app`，无传递依赖保障；[scripts/build.mjs](scripts/build.mjs#L38-L61) 将完整 `@modelcontextprotocol/*` 重复打进两个 bundle。
- **核心实时链路在 CI 中缺失实测**：
  - [wayland-screen.py](apps/desktop/qt/platform/linux/wayland-screen.py)（CI 强制 X11 且未装 GStreamer）、`PipeWireAudioPlatform` 真实进程交互、[DisplayCapture.swift](apps/capture/Sources/QiyiNativeService/DisplayCapture.swift)、[pi-screen-mcp.mjs](apps/ai/src/pi-screen-mcp.mjs)、`test_service.py` 中的 `voice/*` 与 `screen/*` RPC、以及 `plugins/gnome-window-capture` 均未被主 CI 覆盖。
  - `tests/mcp.test.ts:312` 在当前环境（受代理或网络配置影响时）出现 503 脆弱性，未与宿主代理环境变量隔离。

---

## 三、功能与产品体验层面问题

### 3.1 实时屏幕记录能力单薄
1. **仅保留最近 4 帧的纯内存环形缓冲**（[screen-session.ts](apps/capture/src/screen-session.ts#L93)）：活跃操作时仅覆盖约 4~10 秒，连轻量级文字摘要都随滑窗丢弃；停止共享或断连后历史帧与对话全部销毁，**没有时间线、没有持久化、没有搜索回溯、不能将有价值的画面或结论一键保存到资料库/个人记忆**。
2. **屏幕协作与个人记忆/资料库完全割裂**（[voice-session.ts](apps/capture/src/voice-session.ts#L228)、[service.ts](apps/capture/src/service.ts#L276-L298)）：开启屏幕语音后跳过 `voiceBackground()`，且 `ScreenSession` 不接收 `personalContext`，无法结合个人长期偏好与已存资料回答当前屏幕问题。
3. **缺少关键桌面语义信息**：
   - 未采集**当前活动应用名、窗口标题、浏览器 URL、鼠标光标位置**（macOS 显式隐藏光标 `showsCursor = false`），用户口头指代“这个按钮/这行报错”时定位困难。
   - 缺少**变化区域（Diff ROI）裁剪与轻量本地 OCR**；后台读图复用归档用的静态 `imagePrompt` 且每帧独立冷启动，无法输出带时间连贯性的增量变化描述（如“第 42 行报错从 X 变为 Y”）。
4. **共享目标不可选且有“自拍循环”风险**：X11/macOS 写死主显示器，Wayland 写死显示器模式不支持单窗口（[portal.cpp](apps/desktop/qt/platform/linux/portal.cpp#L168)），不支持区域框选、暂停/恢复、隐私窗口黑名单，且未排除栖忆自身窗口（界面渲染新缩略图和回复本身可能触发下一帧变化采样）。

### 3.2 AI 语音协作延迟、鲁棒性与交互体验缺口
1. **首字延迟过高且等待过程无反馈**：
   - 语音模型自身拿不到滚动屏幕摘要，且 `RealtimeVoice` 强制 `tool_choice: 'required'`（[realtime-voice.ts](apps/ai/src/realtime-voice.ts#L159)），每次提问都要串行经历：VAD 静音等待 → 工具调用 → **串行冷启动最多 4 个读图 CLI**（[screen-conversation.ts](apps/capture/src/screen-conversation.ts#L157)）→ 磁盘写 4 张 PNG → 主对话非流式等待（+ 可能再经 MCP 读原图）→ 语音合成。
   - 因未绑定 `onProgress`，界面不展示增量文字；无语音过渡短语（如“我看一下屏幕”），用户常面对 15~45 秒死寂。
2. **零自动恢复与热插拔容错**：任意 WebSocket 断连、云端超时、蓝牙耳机切换 A2DP/HFP 或插拔麦克风，都会直接终止语音会话并丢失上下文（[voice-session.ts](apps/capture/src/voice-session.ts#L464-L470)）。默认 `activeIdleSeconds: 5` 过短，思考停顿 5 秒即断开重连。
3. **仅支持被动问答，缺少实时协作感**：后台摘要既不在界面展示，也不推送给语音会话上下文，无法在屏幕出现异常/报错时主动提示，也无法直接基于滚动摘要低延迟应答简单问题。
4. **桌面 UI 交互缺失**：
   - **无语音设置界面和 RPC**：`voice-settings.json` 中的策略（`gpt-live`/`realtime`）、静音阈值、系统指令、超时参数只能手改文件，API Key 只能通过终端环境变量注入。
   - **缺音频设备选择器、实时音量表（VU/dBFS）、静音开关与按键说话（PTT）**。
   - **直接云端语音对话（非委派回合）不在界面展示文字转写**；`ScreenPanel` 缺少云端连接状态、回复音频统计及系统静音告警（主窗口有，屏幕协作页漏做）。
   - 屏幕协作缩略图固定 `128×76` 不可点击放大查看；缺少悬浮条/屏幕边框等共享状态提示（许多 GNOME Wayland 环境默认不显示系统托盘）。

### 3.3 跨平台与配置硬编码限制
- **跨平台严重不均**：语音仅支持 Linux PipeWire，macOS 无音频后端；Windows 无截图/音频实现且入口错误回退到 `LinuxPlatform` + POSIX `#!/bin/sh` 启动器；GNOME 插件 `metadata.json` 锁死仅支持 Shell 50，不兼容 GNOME 45~49。
- **模型名与接口地址硬编码分散**：`gpt-6-luna` 同时硬编码在 TS 与 C++ Qt 中；`gpt-transcribe`、OpenAI/DeepSeek Base URL、以及仅含 3 个模型的 DeepSeek 视觉白名单（[api-conversation.ts](apps/ai/src/api-conversation.ts#L45)）均难以通过配置灵活扩展。

---

## 四、分阶段改进优先级建议

### P0：稳定性与正确性止血（建议立即优先）
1. **修复屏幕变化检测漂移**：`ScreenSession.observe()` 仅在判定变化并采纳新帧时更新基准 `previous`，避免慢速变化漏采。
2. **解除主事件循环阻塞**：将 PNG 编解码/降采样迁入 Worker Thread 或直接下沉到原生采集层做轻量像素差分；替换 X11 同步 `execFileSync` 与 `AgentSession` 同步 `readFileSync`；为 `KnowledgeStore` 增加内存索引缓存。
3. **修复语音播放/采集关键 Bug**：放宽或流控 `pw-play` 缓冲（改为背压队列而非 10 秒直接杀会话）；实现播音期间回声门控或接入 PipeWire AEC；修复 `RealtimeAudioBuffer` 9 帧前导缓冲截断与握手积压追帧逻辑。
4. **修补高危生命周期 Bug**：`screen/start` 补 `await this.initialized`；链式保留 `ScreenSession` 的 `onDisconnect` 并接入 `onProgress`/`onInteractionPending`；为 `archiveCapture()` 补尾部 `.catch()`；修复 `ScreenViewModel::stop()` 失败卡死与 `ScreenPanel` 重置下拉框。

### P1：核心协作体验升级（降低延迟、提升鲁棒性与可用性）
1. **统一并加固语音云端层**：抽象共享 `VoiceWebSocketTransport`，补齐 `GptLive` 的 `interruptAudio`/`busy` 与正确话轮排序；修复 `RealtimeVoice` 的 `followupEventId` 插话竞态与转写队头阻塞；增加断线自动退回 `waiting` 与音频设备热插拔重连。
2. **优化实时屏幕记录与问答延迟**：
   - X11 改为常驻采集子进程；Wayland 静态帧跳过 PNG 编码；在采样元数据中附带活动窗口标题、应用名与光标坐标；提供窗口/区域选择与自身窗口排除。
   - 保留较长的**纯文字屏幕时间线**（如最近 50~100 条摘要，而非 4 帧），并支持可选持久化与“一键存入资料库”；将滚动屏幕摘要和个人记忆一并注入语音会话上下文，减少强制工具调用与串行冷启动开销。
3. **补齐桌面语音与共享 UI**：在设置页增加语音配置表单与音频设备/音量表/PTT；在主窗口和屏幕协作页统一显示实时双向语音转写、连接状态与静音告警；支持点击放大历史帧缩略图与共享状态提示。

### P2：架构收敛与长期可维护性
1. **收敛进程与模块边界**：合并 `apps/desktop` 与 `apps/capture` 为单本地 Node 服务进程；为 Qt ↔ Node JSONL 引入共享 Schema 契约；拆分 `CaptureService`（712 行）与 `MainWindow`（1078 行）上帝类，并统一 `Knowledge` 与 `ScreenConversation` 的读图流水线。
2. **清理仓库债务与补齐测试**：移除未打包的旧 Swift 目标（`QiyiAgents`/`QiyiKnowledge`/`QiyiCaptureService`）与空目录；补全 `apps/*` 的 workspace `package.json`；对齐 Server/Gateway/Bridge 的 28~32 MiB 体积限制并修复 Bridge 生产 CORS；将 Wayland/GStreamer、PipeWire、macOS `DisplayCapture` 与 GNOME 插件纳入自动化测试。
3. **扩展跨平台能力**：补齐 macOS CoreAudio/AVAudioEngine 语音采集播放实现、放宽 GNOME 插件支持版本范围，并按需规划 Windows 平台适配。
