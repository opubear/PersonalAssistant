# 截图与资料组件

这是个人助手内部组件。统一入口是项目根目录的 `Qiyi.app` 或 `start-desktop.command`，不再单独构建菜单栏产品。

## 源码与职责

```text
apps/capture/
  src/
    service.ts           共用 Node JSONL 服务、设置和会话生命周期
    knowledge-store.ts   兼容既有索引与文件的资料存储
    knowledge.ts         独立概述队列、概述检索与持久问答
    audio-platform.ts   AudioPlatform 接口、Linux PipeWire 录音和播放
    speech-detector.ts   本地 WebRTC 人声检测和短时音频缓冲
    voice-session.ts     本地监听、云端按需连接和空闲断开
    platform.ts          CapturePlatform 接口、Linux 与 macOS 适配
  Package.swift
  Sources/
    QiyiCaptureCore/      截图调度、文件命名和保存
    QiyiMacOS/            聚焦窗口识别、权限、截图与全局快捷键
    QiyiPlatform/         macOS 原生实现与应用事件循环
    QiyiNativeService/    仅提供系统接口的 macOS Swift helper
    QiyiAgents/           旧 Swift Agent 库，保留兼容性测试
    QiyiKnowledge/        旧 Swift 资料库，保留兼容性测试
    QiyiCaptureService/   旧 Swift 服务，桌面产品不再依赖
    QiyiCaptureCLI/       macOS 单次截图和权限查询工具
  Tests/
  Resources/Info.plist
apps/ai/src/             Conversation、VoiceLive 接口及提供方适配
  agent-session.ts       Codex、Pi、dsh 的进程协议及用户交互
  api-conversation.ts    OpenAI API 与 DeepSeek 的 HTTP 会话
  gpt-live.ts            GPT-Live 双向音频及后台委派
  realtime-voice.ts      OpenAI Realtime 音频、问答工具和插话处理
apps/desktop/
  src/                   本地记忆、明确上传和服务生命周期
  qt/                    Qt 窗口、JSONL 客户端和交互测试
```

两端共用 Node 服务，通过 `CapturePlatform` 查询能力、申请权限、发起截图、注册快捷键和停止平台资源。Linux 适配直接调用 Qt/X11/D-Bus 辅助程序；macOS 适配调用仅包含系统接口的 Swift helper。Linux 的构建、测试和运行均不需要 Swift。资料库索引、原件、概述和配置沿用原格式，不需要迁移数据。Windows 原生平台尚未适配。

| 平台 | 截图 | 权限 | 全局快捷键 |
| --- | --- | --- | --- |
| macOS | 固定触发时的聚焦窗口，使用 ScreenCaptureKit | 辅助功能、屏幕录制的系统授权入口 | Control + Option + S |
| Linux / X11 | 固定触发时的窗口 ID，再捕获该窗口；窗口消失时明确失败 | 使用当前用户的 X11 会话，无单独的 macOS 权限项 | XGrabKey，默认 Ctrl + Alt + S；冲突会显示错误 |
| Linux / Wayland | 优先使用独立 GNOME 插件直接截取活动窗口，其次使用 portal 的活动窗口目标；均不可用时使用系统选择器 | 插件使用当前用户会话凭据；portal 可能要求确认 | GlobalShortcuts portal，由用户确认或更改按键 |

Linux 原生接口在 `apps/desktop/qt/platform/linux` 的 `qiyi-linux-platform` 中实现，使用 Qt D-Bus、Xlib 和 XComposite。X11 快捷键在原生回调中固定窗口 ID，再发送给 Node；图片读取桌面合成器已有的窗口 pixmap，遮挡窗口不进入截图。若窗口由外框承载，则从外框的独立存储中裁剪客户区；缺少可靠的独立内容时明确失败，不读取屏幕像素作为替代。Node 通过固定参数调用辅助程序，不经过 shell。构建后该程序与 Node 服务启动器 `qiyi-capture-service` 同在 `.local/qt`；后者运行 `dist/desktop/capture-service.js`。单独调试 Node 服务时，可用 `--platform-helper` 或 `QIYI_LINUX_PLATFORM_HELPER` 指定辅助程序的绝对路径。

GNOME Shell 50 / Wayland 可额外安装 [独立截图插件](../plugins/gnome-window-capture/README.md)。插件位于仓库根目录 `plugins/`，独立版本、打包和管理，不属于 `apps/`，也不随应用构建自动安装。应用仅通过 `local.qiyi.WindowCapture1` 协议调用它；插件直接生成活动窗口 PNG，因此当前只有 Screenshot portal v2 的 GNOME 也能免选区域。首次安装需重新登录后启用，再刷新应用的截图状态。停用或卸载插件后自动使用 portal；锁屏、无窗口等截图错误会直接报告，不打开其他选择器。

Wayland 不读取 XWayland 窗口作为替代。Screenshot portal 版本 3 的 `AvailableTargets` 包含 `8`（Active Window）时，默认请求 `target=8`、`interactive=false`，无需再次选择截图对象；系统仍可要求授权。`target=2` 是由用户选择的窗口，并不表示当前活动窗口。未提供活动窗口目标时，版本 3 优先使用窗口选择器，其次使用区域选择器；版本 2 使用桌面提供的交互选择器，具体可选范围由桌面决定。只支持全屏或接口版本低于 2 时报告不可用，不自动回退全屏。目标含义见 [Screenshot portal 接口定义](https://github.com/flatpak/xdg-desktop-portal/blob/main/data/org.freedesktop.portal.Screenshot.xml)。GlobalShortcuts portal 或对应桌面后端缺失、授权被取消时会报告快捷键不可用，界面截图按钮仍独立可用。无桌面会话时仍可使用资料导入、记忆和 Agent。

Wayland 首次截图或注册快捷键时，会在用户 XDG 应用目录创建 `local.qiyi.Assistant.desktop` 作为栖忆的系统身份，并通过 host Registry 登记 D-Bus 连接，以兼容要求应用身份的新版本 GNOME/portal。登记文件不显示在应用菜单，不覆盖已有同名文件；只查询状态不会创建文件。对应规则见 [host Registry](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.host.portal.Registry.html)。

能力字段包括 `captureMode`（`focusedWindow` / `interactive` / `unavailable`）、`permissionMode`（`systemSettings` / `onCapture` / `none`）、`shortcutLabel` 与诊断信息。Linux helper 另提供 `captureBackend`（`x11` / `gnome` / `portal`）；不能仅根据 `focusedWindow` 判断是否调用 X11。`capture --desktop` 每次检测可用的 GNOME 插件再选择 portal，`capture --portal` 可用于显式调试 portal。刷新状态会重新检测插件能力，保留已注册快捷键状态。异步快捷键注册或断连通过 `permissionsChanged` 事件通知界面。状态查询不申请权限、不截图。

## 截图与文件

macOS 按 Control + Option + S、X11 按 Ctrl + Alt + S 捕获触发时的聚焦窗口。Wayland 在接口支持时也直接截取活动窗口，快捷键以系统确认的绑定为准；接口不支持时保留系统选择器，并在设置中说明原因。直接截图时也可以点击界面的三秒延迟截图按钮，再切换到目标窗口。无聚焦窗口、缺少权限或系统保护内容时报告错误，不会退回截取整个屏幕。

截图保存为 `data/capture/<时间>_<应用>_<ID>.png`，归档副本位于 `library/content/`。临时读图 Agent 的原始文字输出直接写入 `data/capture/library/summaries/<资料 UUID>.md`，之后提交 `library/index.json` 索引并发送 `libraryChanged` 通知界面刷新。原有 `*.agent.json` 截图处理回执继续保留；持久问答记录位于 `library/conversations/`。这里的手动截图由用户触发。侧栏的「屏幕协作」拥有独立的定时采样会话。

macOS 第一次截图需要为栖忆或栖忆截图服务授予辅助功能与屏幕录制权限。服务标识更新后，可能需要重新授权。界面提供权限入口和状态刷新；Linux 按对应会话的权限模式显示状态。

## Agent 配置

| Agent | 默认程序 | 参数 |
| --- | --- | --- |
| Codex | `codex` | `["app-server"]` |
| Pi | `pi` | `["--mode", "rpc"]` |
| dsh | `dsh` | `["--profile", "acp"]` |

先在 Agent 自己的程序中完成登录和模型配置。Qt 设置分为「临时读图 Agent」与「持久问答 Agent」，各自选择程序和参数；参数直接传入子进程，不经过 shell。读图使用支持图片的模型；Agent 未声明图片能力时，图片操作明确失败，原件仍保留。

栖忆调用 Codex 识图、生成概述或问答时，均使用临时会话，避免在 Codex 聊天历史中生成记录。连续问答在当前会话内复用上下文，概述和问答结果保存在栖忆资料库。

首次使用时，读图模型默认为 Codex 的 `gpt-6-luna`，思考强度为 `low`，无需先保存设置或启动持久 Agent。每份截图、导入图片或文本保存后会自动排队，分别启动一个临时会话，发送代码中固定的整理提示词与该份原件，输出落盘后结束。读图不接收持久对话、个人记忆或问答基础提示词；每张截图不会自动触发持久 Agent。单次读图失败会保留原件并标记失败，不结束持久会话，也不丢弃下一张截图。读图与问答各自排队，持久 Agent 正在回答或已停止时仍可生成概述。

读图设置单独保存到 `reader-settings.json`，持久问答设置保留在 `agent-settings.json`。没有独立读图设置时直接使用上述默认值，不从问答设置继承。已有的读图工具、模型和思考强度选择继续保留；旧 Codex 读图设置缺少模型或思考强度时补用默认值。Codex 的 `model` 传入临时会话与本轮请求，`reasoningEffort` 通过 `turn/start.effort` 传入，不修改全局 Codex 配置。缺少本地程序、未登录或模型不可用时，界面显示原因并展开设置。修正并保存后会自动重试本次失败的资料；没有失败资料时，单独保存设置不会启动模型。

「启动 Agent」只启动持久问答会话，「停止」也只停止问答。保存新的读图设置会取消尚未完成的读图任务，原件保留，后续新增任务使用新配置。关闭应用会停止问答、正在执行的临时 Agent 与排队任务；下次启动不自动处理旧的待概述资料。历史资料与对话文件不删除。

Agent 的权限请求显示为独立对话框，必须由用户明确提交。关闭表示取消，连接失败不视为允许。

## 检索与回答

原始内容先落盘，再由临时 Agent 生成概述。用户提问时，软件从概述文件读取内容，每批最多 30 条交给持久 Agent 规划阅读，最终最多保留 4 条相关资料。持久 Agent 默认依据概述回答；只有概述不足以回答问题，或用户明确要求核对原件时，才请求相应原文或图片。阅读规划中的原件 ID 必须是已选资料 ID 的子集，软件验证后才加载，回答区分概述与原始证据并标注资料 ID。

新概述文件缺失或损坏会明确报错，不以索引缓存冒充文件内容。旧版仅保存在 `index.json` 中的概述仍可读取；点击「重新生成概述」会通过新的临时 Agent 写入独立文件。

未整理的资料不参与检索；格式错误的 ID、缺失原件或模型失败会明确报告。原文不会被静默截断。单条文本最大 64 KiB，图片最大 20 MiB，当前接收 PNG/JPEG。

当前已确认的本地个人记忆由桌面后端提供给持久回答会话，不发送给临时读图会话。资料和记忆不会因此自动上传个人助手服务器；模型推理仍遵循各自 Agent 的服务配置。

## 构建和验证

从项目根目录执行：

```sh
./build-desktop.sh
./test-desktop.sh
```

公共构建参数在 `scripts/native-common.sh`。Linux 只执行 Node 构建与 CMake，输出进入 `.local/qt`。macOS 额外编译 `qiyi-native-service`，Swift 产物进入 `.local/native`，应用内部 helper 位于 `Contents/Helpers/QiyiCaptureService.app`。macOS 的 Node 服务和启动器打包在 `Contents/Resources/desktop`，资料和 Agent 逻辑与 Linux 相同。

两端需要 Node.js 24 或受支持的更新版本、Qt 6、CMake 与 C++17 编译器。Linux 额外需要 Qt DBus、X11/XComposite 开发库和可提供窗口独立存储的桌面合成器；测试使用 Qt Test/Network、Python 与 `dbus-run-session`。Ubuntu 可安装 `qt6-base-dev libx11-dev libxcomposite-dev libxext-dev cmake g++ dbus-x11`；安装 `xvfb libxtst6` 后，测试还会在虚拟 X11 桌面验证实际截图和快捷键。只有 macOS 需要 Swift 6 或更新版本，其非 PATH 工具链可通过 `QIYI_SWIFT_EXECUTABLE=/绝对路径/swift` 指定。

平台验证包括 Node 的存储兼容性、Agent 协议、固定截图目标和取消清理测试，隔离 D-Bus 上的 portal 授权/取消/快捷键测试，以及 Xvfb 上的窗口目标变化与消失测试。运行 `./test-desktop.sh` 执行所有层的回归；macOS 还执行保留的 Swift 兼容性测试。Linux CI 使用会报错的 Swift 命令桩，防止重新引入 Swift 依赖。真实桌面的系统权限和用户交互需在对应系统手动验证。

接口依据：[Screenshot portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Screenshot.html)、[GlobalShortcuts portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.GlobalShortcuts.html)、[portal 请求生命周期](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Request.html)。

单独调试服务时，执行构建产物 `qiyi-capture-service --directory <绝对资料目录> --no-hotkey`。stdin/stdout 为 JSONL，stderr 为诊断；关闭 stdin 会停止服务和 Agent。macOS 辅助 CLI `qiyi-capture-cli status` 只查询权限，`capture --output <目录>` 单次截图。

## 屏幕协作的扩展接口

`screen/start` 创建独立的问答模型会话和采样任务，`screen/ask` 按会话 ID 提问，`screen/stop` 取消采样和正在进行的模型请求。`screenFrame` 事件报告采样编号和缩略图。原图在服务内按最近四张变化画面滚动保留。每次提问固定一份快照，可在采样继续滚动时稳定读取原图。

Qt 的图片预览订阅 `screenInput` 和 `screenInputResult`。两类事件使用相同的 `sessionId` 和 `inputId` 关联。前者按模型附件顺序提供本机 PNG 路径、画面编号、采集时间，局部附件还携带裁图范围 `rect` 和变化范围 `change`。来源 `reader` 对应读图模型，`direct` 和 `tool` 分别对应直接提问和按需读取原图。后者携带该次读图描述、问答回复或错误。预览路径在最近四次图片上传的窗口内有效，结束共享时清理。

`screen/start` 的 `context` 可选 `summary`（默认）、`direct` 或 `incremental`。局部上传使用 `incremental`，`fullFrameInterval` 指定两次完整帧之间的成功上传间隔，取值 1–100，默认 5。连续读图会话顺序接收完整帧和裁图，位置使用全屏左上角为原点的像素坐标。调试事件 `screenTiming` 在读图成功后返回 `uploadKind`（`full` 或 `regions`）以及各变化区域的 `x`、`y`、`width` 和 `height`。主问答仍可按编号读取本轮完整画面。

- 在 `apps/capture/src/screen-comparison.ts` 实现 `FrameComparison` 并加入 `frameComparisons`，即可通过 `screen/start.comparison` 选择新算法。比较器可读取相邻采样的原始 PNG、尺寸和归一化像素。桌面的选项在 `screen_panel.cpp`。
- 在 `apps/capture/src/screen-conversation.ts` 实现 `ScreenContextStrategy.prepare`，把本轮画面转换为文字和图片附件。由 `ScreenConversationHarness` 交给同一个问答会话。策略可实现 `observe`，在采集到变化画面时提前准备上下文。默认策略会后台生成概述，提问时复用已完成和正在处理的结果。主对话通过标准 stdio MCP 发现并调用 `read_screen_frame({"id":2})`，返回 MCP 的 PNG 图片内容块。Codex 与 dsh 使用会话级服务器配置，Pi 通过会话扩展注册，Chat Completions 适配器将模型的函数调用转发给 MCP 客户端。本机临时目录只在本轮主对话执行期间公开固定的画面编号。
