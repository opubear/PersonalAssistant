# 《项目问题分析报告》误判与勘误

2026-12-03，依据当前工作区（含未提交的屏幕协作代码）复核。原报告中最影响修复方向的三处误判，是把屏幕问答的进度回调当成权限通道、把 X11 单次窗口截图的同步调用归到连续共享，以及把 5 秒空闲阈值当成等待模型回复的时限。下文沿用原报告章节号，便于对照。[原报告](PROJECT_ANALYSIS.md)

## 调用路径与界面行为

| 原报告判断 | 核验结果 |
| --- | --- |
| §1.2 屏幕问答无法弹出权限确认，断连后也不会清理 | 模拟 Codex 在屏幕问答中发起权限确认，服务发出了 `interaction` 事件，并成功将「拒绝」传回模型。Qt 主窗口已订阅该事件。屏幕会话确实覆盖了 `onDisconnect`，但子进程关闭时 `onClosed` 仍会清理待确认项。真正缺失的是屏幕问答的增量进度，以及交互在会话仍存活时被取消后的即时清理。[会话回调](apps/capture/src/service.ts#L520) · [Qt 弹窗入口](apps/desktop/qt/src/main_window.cpp#L117) |
| §1.2 macOS 提早调用 `screen/start` 会因空连接抛出 `TypeError` | 该路由确实没有等待初始化完成。不过 macOS 在第一个 `await` 之前就给 `connection` 赋值，Qt 也在初始化成功后才开放共享操作。源码支持补充初始化顺序保障，不能据此认定正常桌面入口会发生空指针错误。[macOS 初始化](apps/capture/src/platform.ts#L291) · [Qt 连接流程](apps/desktop/qt/src/backend_client.cpp#L12) |
| §1.2 X11 连续采样每帧同步执行截图命令 | 连续共享每帧启动一次 helper，通过异步 `execFile` 等待结果。报告引用的 `execFileSync` 用于单次窗口截图获取焦点。每帧启动进程的成本仍在，能直接阻塞语音时钟的是 capture 主线程的同步 PNG 解码。缩略图也只在采纳画面时编码。[连续共享](apps/capture/src/platform.ts#L133) · [窗口焦点](apps/capture/src/platform.ts#L180) · [进程调用](apps/capture/src/platform.ts#L226) · [采样与缩略图](apps/capture/src/screen-session.ts#L86) |
| §1.2、§3.2 预取中止后永久暂停，每个问题都要冷启动最多四个读图 CLI | 部分错误会暂停后台预取，下一次成功备齐提问所需的摘要就会恢复。已有摘要直接复用，正在生成的摘要也可以等待同一项任务。只有尚缺的摘要需要补算，读图是否启动 CLI 还取决于提供方。「经常等待 15–45 秒」仍缺少端到端计时。[摘要复用与恢复](apps/capture/src/screen-conversation.ts#L107) · [提供方选择](apps/ai/src/provider.ts#L7) |
| §1.3、§3.2 语音启停回调缺少版本校验，屏幕页也不显示连接状态 | `toggleVoice()` 已校验请求版本、后端就绪状态和关闭状态。`startAgent()` 的完成回调才缺少同等保护。屏幕页会显示「正在连接语音服务」和「语音已连接」，缺少的是主窗口已有的回复音频统计和输出静音提示。[语音启停](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp#L392) · [Agent 启动](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp#L362) · [屏幕页](apps/desktop/qt/src/screen_panel.cpp#L85) · [主窗口](apps/desktop/qt/src/main_window.cpp#L785) |

## 语音风险的触发条件

- **§1.1、§3.2 的 5 秒指空闲时间。** 已提交语音、正在等待回复时，默认等待窗口是 15 秒。后台委派期间会暂停这项超时判断。正常空闲关闭和等待回复超时都会让本地麦克风回到等待状态，下一句可重新连接。意外 WebSocket 断开或音频设备上报致命错误才会结束整个语音会话。蓝牙切换是否触发该错误仍需真机验证。[默认配置](apps/capture/src/voice-settings.ts#L14) · [超时判断](apps/capture/src/voice-session.ts#L356) · [关闭与故障处理](apps/capture/src/voice-session.ts#L433)
- **§1.1 的 10 秒指播放端积压量。** 24 kHz 单声道 PCM16 下，写入端已排队的字节和本次写入量合计超过 480,000 字节，才会触发溢出。15–20 秒的回复可以在接收时同步播放，仅凭回复总时长无法判断触发概率。应用也确实没有显式回声消除，外放是否造成反复自打断还取决于设备回录和云端人声检测。两项均缺少真实设备和服务的发生率数据。[播放队列](apps/capture/src/audio-platform.ts#L199) · [录音参数](apps/capture/src/audio-platform.ts#L94) · [Realtime 插话配置](apps/ai/src/realtime-voice.ts#L144)
- **§1.1 的两处丢帧结论需要限定。** 句首补录缺失已经复现。同样是检测器释放 9 帧，两种采集与发送顺序分别保住 3 帧和 4 帧，损失为 100–120 ms。空闲关闭云连接期间也会继续缓冲新语音，关闭完成后会检查是否重连。较早的语音只有在超出约 1 秒保留窗口或缓冲容量时才会被淘汰。[句首回填与过期策略](apps/capture/src/realtime-audio-buffer.ts#L14) · [关闭期间的语音测试](tests/voice-ai.test.ts#L541)

## 产品约定与架构判断

- **§1.2、§3.1 的慢速漏采属实，四帧没有固定的时间跨度。** 默认策略下，11 张合成画面每次新增 1% 的变化，首尾相差 10%，实际只发布首帧。文档和测试明确采用相邻采样比较。保留最近四张变化画面、协作截图独立于资料库，也是当前约定。停止共享会清除预览，Qt 中已显示的问答文字到开始下一次共享时才清空。长期记录和可搜索时间线属于额外的产品能力。[采样约定](docs/desktop.md#L68) · [采样测试](tests/screen-session.test.ts#L65) · [会话清理](apps/desktop/qt/src/screen_panel.cpp#L116)
- **§1.3 的策略重置要区分新会话和本次重试。** 每次开始共享默认使用「概述优先」符合文档。体验问题出在启动失败也会触发同一段重置逻辑，用户重试前得重新选一次「直接发送原图」。[默认策略](docs/desktop.md#L70) · [下拉框重置](apps/desktop/qt/src/screen_panel.cpp#L146)
- **§1.3 的远端删除与上传快照有明确语义。** 删除远端副本后，从同一条本地记忆重新预览，连续两次均得到 404。产品规定重新发布需新建本地记忆，界面缺少这条恢复提示。成功上传后本地确实保留了 `.asset` 快照，失败快照支持重试，被新预览替代的旧预览附件则会清理。已完成快照长期占用多少磁盘，仍是可单独评估的容量问题。[重新发布约定](docs/desktop.md#L135) · [本地快照说明](docs/desktop.md#L32) · [预览替换与清理](apps/desktop/src/publications.ts#L59)
- **§2.1、§2.3 的进程合并和 Swift 清理属于架构提案。** IPC 和序列化确有成本，实际活跃的子进程取决于采集平台、快捷键、模型提供方和当前任务。报告未测量合并前后的成本，无法据此断定双 Node 进程收益为负。旧 Swift 目标中，`QiyiAgents` 和 `QiyiKnowledge` 仍承担兼容性测试，macOS 测试脚本会执行它们。[桌面进程职责](docs/desktop.md#L144) · [Swift 目标用途](docs/capture.md#L23) · [macOS 测试入口](test-desktop.sh#L22)

**测试记录。** 上次复核使用 Node 24.18.0，类型检查通过。保留本机代理配置运行 `npm test` 时，160 项中 159 项通过，`badHost` 得到 503，预期为 403。仅设置 `NODE_USE_ENV_PROXY=0` 后，同一套测试 160 项全部通过。原报告的失败记录可复现，转述时应保留代理环境这一条件。[测试断言](tests/mcp.test.ts#L312)

---

## 二次复核与补充分析

2026-12-03，对照当前工作区源码逐条复核上述勘误。**结论：本勘误整体准确、依据扎实**，有效纠正了原报告中的主要误判（屏幕问答权限弹窗通道、macOS 空连接 `TypeError`、X11 连续采样同步调用）与若干过度概括（空闲关闭期间缓冲机制、5 秒空闲与 15 秒回复等待区分、`ScreenPanel` 状态显示、产品约定与架构提案边界等），且实测 `NODE_USE_ENV_PROXY=0` 下 `tests/mcp.test.ts` 13/13 全部通过。

在此基础上，补充勘误中遗漏或需要细化的 **5 处技术细节**，以及双方交叉核验后**依然成立的核心待修项**：

### 对勘误的 5 处补充

1. **`toggleVoice()` 虽有版本校验，但错误分支仍存在状态覆写竞态。**
   `toggleVoice()` 确实校验了 `revision != voiceRevision_`，但 `handleEvent("voiceState")` 更新状态时并不递增 `voiceRevision_`。成功分支通过 `state_.voice.value("state") == pendingState` 防止迟到响应覆盖服务端新推送的状态，而错误分支缺少同一判断——若 `voice/stop` 失败或先收到新 `voiceState` 再收到延迟错误，界面仍会被无条件重置为 `"stopped"` 并移除 `screenSessionId`。[错误分支](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp#L407) · [事件更新](apps/desktop/qt/src/viewmodels/desktop_view_model.cpp#L532)

2. **区分 5 秒空闲与 15 秒等待后，`GptLive` 缺少 `busy(true)` 仍有两处边界隐患。**
   已提交语音后等待窗口确实是 15 秒且委派期间暂停计时；但由于 `GptLive` 从未调用 `events.busy?.(true)`（`cloud.responding` 恒为 `false`），① 非委派场景下若首包生成超过 15 秒会误触发超时断开；② 收到第一帧非零音频后 `pendingReply` 即被清空，若流式音频中途停顿超过 5 秒，仍会被空闲计时器误断。[清空等待标记](apps/capture/src/voice-session.ts#L280) · [超时条件](apps/capture/src/voice-session.ts#L364)

3. **`pw-play` 10 秒积压上限对长回复的风险依然实质存在。**
   480,000 字节确指写入端净积压量而非回复总时长，真机发生率也需结合云端下发速率实测。但按排队速度估算，若 Realtime 以 2x–3x 实时速率下发音频，15–20 秒的回复即可在播放完成前累积满 10 秒积压；源码注释本身亦明确该上限仅为短回复预留（`Leave space for short replies`）。[播放队列注释](apps/capture/src/audio-platform.ts#L208)

4. **`SummaryScreenContext` 预取暂停并非“永久”，但误暂停 Bug 与串行补算仍成立。**
   下一次 `prepare()` 完成后确实会重置 `prefetchPaused = false`，且已有或在途摘要可复用。但中止 `reader.start()` 时因 `AgentSession` 抛出普通 `Error` 而非 `AbortError` 误置 `prefetchPaused = true` 仍是代码缺陷（在用户下次提问前后台预取持续停摆）；同时 `prepare()` 补算多张缺失帧仍为逐帧串行 `await`。[预取异常处理](apps/capture/src/screen-conversation.ts#L98) · [串行补算](apps/capture/src/screen-conversation.ts#L157)

5. **`publications.ts` 除产品约定外，仍有两处未提及的代码缺陷（另附一处文档行号修正）。**
   勘误中引用的“远端删除后需新建本地记忆”规则实际位于 [重新发布约定](docs/desktop.md#L139)（原标注为 `#L135`）。在该约定与快照保留语义之外，还存在两处真实代码问题：① `memory/delete` 删除本地记忆时未清理 `publications` 表中对应记录及未完成 `.asset` 文件；② `commit()` 因 `INVALID_ASSET` 失败后，`prepareSnapshot()` 的跳过重试列表未包含 `INVALID_ASSET`，再次预览会反复返回已损坏的旧快照而无法重建预览。[本地删除](apps/desktop/src/controller.ts#L53) · [重试跳过条件](apps/desktop/src/publications.ts#L63) · [原件校验失败](apps/desktop/src/publications.ts#L108)

### 交叉核验后无争议的优先待修项

- **语音链路**：句首补录丢 5–6 帧（100–120 ms，已复现）；缺少回声消除 / 播音门控；`pw-play` 10 秒积压硬杀机制；20 ms 定时器单帧排出导致握手延迟无法追平；`GptLive` 缺少 `interruptAudio`/`busy` 及 `byRole` 错乱；`RealtimeVoice` `followupEventId` 插话竞态、转写队头阻塞与非追踪错误全杀。
- **屏幕采集与主循环**：慢速变化相邻比较漏采（已复现）；capture 主线程同步 `PNG.sync.read` 阻塞 20 ms 实时音频；X11 连续共享每帧启停 Qt 进程；Wayland 静止帧重复全分辨率 PNG 编解码；`archiveCapture()` 缺少尾部 `.catch()`；屏幕问答缺少增量 `onProgress` 与存活期取消清理。
- **桌面端与本地存储**：`ScreenViewModel::stop()` 失败卡死在 `"stopping"`；`ScreenPanel` 启动失败误重置上下文策略；`DesktopViewModel::startAgent()` 缺少版本保护、`toggleVoice()` 错误分支竞态、`disconnect()` 遗漏恢复截屏隐藏状态；`memory/list` O(N×M) 全表查询；退场有在途请求时跳过 SQLite `close()`；`INVALID_ASSET` 重试卡死。

