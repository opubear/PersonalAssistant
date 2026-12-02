# GNOME Window Capture 插件

独立的 GNOME Shell 扩展，为栖忆或其他兼容客户端提供活动窗口截图。源码、版本、安装包与管理命令均在本目录维护，可以将整个目录复制到应用仓库之外使用。运行时仅依赖 GNOME，自身不导入应用源码、不依赖 Node 服务。

当前版本 **0.1.0**，支持 **GNOME Shell 50**。只有实际支持的 Shell 版本会写入 `extension/metadata.json`；升级 GNOME 大版本后需重新验证，不关闭系统的扩展版本检查。代码采用 GPL-3.0-or-later，见 [COPYING](COPYING)。

## 安装与管理

管理命令需要 Python 3 和 GNOME 自带的 `gnome-extensions`。在本目录运行：

```bash
python3 manage.py install
```

安装会生成独立的 `dist/qiyi-window-capture@local.qiyi.shell-extension.zip`，并把运行副本安装到当前用户的 GNOME 扩展目录，通常为 `~/.local/share/gnome-shell/extensions/qiyi-window-capture@local.qiyi/`（遵循 `XDG_DATA_HOME`）。无需管理员权限。

**首次安装后，保存工作并注销、重新登录，再启用插件：**

```bash
python3 manage.py enable
python3 manage.py status
```

首次接入或升级应用后，请重启栖忆以加载新的平台适配。之后日常启停插件，在截图设置中刷新权限/状态即可。按钮应显示“截取窗口 · 3 秒”；快捷键直接截取触发时的活动窗口，按钮给出三秒时间切换到目标窗口。已加载扩展代码的更新也需要重新登录才能生效。

其他管理命令：

```bash
python3 manage.py disable
python3 manage.py uninstall
python3 manage.py pack --output /tmp/qiyi-plugins
```

停用会撤销接口与会话密钥，应用下次截图自动使用系统选择器。卸载只删除安装副本，保留本目录源码和应用资料。单独构建或启动应用不会安装、启用插件。

## 运行行为

- 仅收到有效请求时截图，目标为 GNOME 处理请求时的活动窗口，包含窗框、不含鼠标指针。
- 调用 `Shell.Screenshot.screenshot_window()`；GNOME 50 在异步编码前获取窗口快照，之后切换焦点不会改截其他窗口。
- PNG 在内存生成，通过 D-Bus 返回，最多 20 MB；插件不保存图片，客户端负责归档。
- 锁屏、登录界面、应用概览、无活动窗口、系统禁止保存截图或正在处理另一请求时返回错误。
- 截图期间停用插件或进入锁屏会丢弃待返回结果；错误不会改截全屏或打开另一个选择器。
- 插件不注册快捷键，不添加顶栏控件，不修改系统截图服务或 GNOME 的全局安全模式；客户端沿用现有快捷键服务。

扩展运行在 GNOME Shell 进程内，依赖内部截图 API。安装前应理解其权限与兼容性，见 [GNOME 扩展架构](https://gjs.guide/extensions/overview/architecture.html) 和 [GNOME 50 截图实现](https://github.com/GNOME/gnome-shell/blob/50.1/src/shell-screenshot.c)。

## D-Bus 协议 v1

使用当前用户的 session bus，不提供网络服务或 D-Bus 自动激活文件。

| 项目 | 值 |
| --- | --- |
| Bus name | `local.qiyi.WindowCapture` |
| Object path | `/local/qiyi/WindowCapture` |
| Interface | `local.qiyi.WindowCapture1` |
| `GetVersion() → u` | 返回 `1`；只查询，不截图 |
| `CaptureActiveWindow(s token) → (s png, s appName)` | 返回 Base64 PNG 和应用名称 |

插件每次启用时生成新的随机密钥，保存到 `$XDG_RUNTIME_DIR/qiyi-window-capture.token`，权限为 `0600`。客户端每次截图重新读取此文件，停用时插件删除它。密钥为 64 位小写十六进制字符，不写入源码、命令行、截图文件或日志。它用于验证持有当前用户会话密钥的客户端，不是对同一用户下恶意程序的沙箱隔离。

错误名为 `local.qiyi.WindowCapture.Error.<代码>`，代码包括 `AccessDenied`、`Unavailable`、`Busy`、`NoWindow`、`Failed`。调用方应展示错误；只有插件未安装、未启用或协议不兼容时才回退到 portal。

## 验证

请求生命周期与安装包测试只需 Node.js 24+、Python 3，不需要启动 GNOME，也不安装插件：

```bash
python3 manage.py test
```

实际 GNOME 50 接口测试使用 `gnome-shell-test-tool`、`dbus-run-session` 和可用的图形渲染驱动，在隔离的无头桌面中安装临时副本、创建测试窗口并截图，不采集真实桌面或改动当前扩展设置：

```bash
python3 tests/run-shell-smoke.py
```

也可以传入应用端的辅助程序，验证完整 D-Bus 链路（路径由调用方指定，插件没有应用源码依赖）：

```bash
python3 tests/run-shell-smoke.py --helper /绝对路径/qiyi-linux-platform
```
