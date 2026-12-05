#include "portal.h"
#include <QCoreApplication>
#include <QDBusArgument>
#include <QDBusMessage>
#include <QDBusMetaType>
#include <QDBusPendingCallWatcher>
#include <QDBusPendingReply>
#include <QDBusReply>
#include <QDBusServiceWatcher>
#include <QDBusVariant>
#include <QDBusUnixFileDescriptor>
#include <QProcess>
#include <cstdio>
#include <memory>
#include <fcntl.h>
#include <unistd.h>
#include <QFile>
#include <QDir>
#include <QJsonObject>
#include <QSaveFile>
#include <QStandardPaths>
#include <QTimer>
#include <QUrl>
#include <QUuid>

namespace {
const QString service = "org.freedesktop.portal.Desktop";
const QString desktop = "/org/freedesktop/portal/desktop";
const QString screenshot = "org.freedesktop.portal.Screenshot";
const QString screencast = "org.freedesktop.portal.ScreenCast";
const QString shortcuts = "org.freedesktop.portal.GlobalShortcuts";
const QString request = "org.freedesktop.portal.Request";
const QString applicationID = "local.qiyi.Assistant";
constexpr uint windowTarget = 2;
constexpr uint areaTarget = 4;
constexpr uint activeWindowTarget = 8;

struct ScreenshotCapabilities {
    uint version;
    uint targets;
    bool activeWindow() const { return version >= 3 && (targets & activeWindowTarget); }
    bool supported() const { return version >= 2 && (version < 3 || (targets & (windowTarget | areaTarget | activeWindowTarget))); }
};
ScreenshotCapabilities screenshotCapabilities() {
    const auto version = PortalDesktop::property(screenshot, "version");
    return {version, version >= 3 ? PortalDesktop::property(screenshot, "AvailableTargets") : 0};
}

struct Shortcut { QString id; QVariantMap options; };
using Shortcuts = QList<Shortcut>;
QDBusArgument &operator<<(QDBusArgument &argument, const Shortcut &value) {
    argument.beginStructure(); argument << value.id << value.options; argument.endStructure(); return argument;
}
const QDBusArgument &operator>>(const QDBusArgument &argument, Shortcut &value) {
    argument.beginStructure(); argument >> value.id >> value.options; argument.endStructure(); return argument;
}
QString token() { return "qiyi_" + QUuid::createUuid().toString(QUuid::Id128); }
}
Q_DECLARE_METATYPE(Shortcut)
Q_DECLARE_METATYPE(Shortcuts)

PortalRequest::PortalRequest(const QString &interface, const QString &method, const QVariantList &arguments,
                             QVariantMap options, PortalResult completion, QObject *parent)
    : QObject(parent), completion_(std::move(completion)) {
    const auto handle = token();
    options.insert("handle_token", handle);
    auto sender = bus_.baseService().mid(1);
    sender.replace('.', '_');
    path_ = desktop + "/request/" + sender + "/" + handle;
    // Subscribe before issuing the method: a portal may emit Response before
    // the asynchronous method reply reaches this client.
    bus_.connect(service, path_, request, "Response", this, SLOT(response(uint,QVariantMap)));
    auto message = QDBusMessage::createMethodCall(service, desktop, interface, method);
    auto values = arguments;
    values.append(options);
    message.setArguments(values);
    auto watcher = new QDBusPendingCallWatcher(bus_.asyncCall(message, 5000), this);
    connect(watcher, &QDBusPendingCallWatcher::finished, this, [this, watcher] {
        QDBusPendingReply<QDBusObjectPath> reply = *watcher;
        watcher->deleteLater();
        if (reply.isError()) { finish({}, reply.error().message()); return; }
        if (finished_) return;
        const auto actual = reply.value().path();
        if (actual != path_) {
            bus_.disconnect(service, path_, request, "Response", this, SLOT(response(uint,QVariantMap)));
            path_ = actual;
            bus_.connect(service, path_, request, "Response", this, SLOT(response(uint,QVariantMap)));
        }
    });
    QTimer::singleShot(120000, this, [this] {
        close(); finish({}, "等待系统授权超时，请重试。");
    });
}

PortalRequest::~PortalRequest() { if (!finished_) close(); }
void PortalRequest::close() {
    bus_.asyncCall(QDBusMessage::createMethodCall(service, path_, request, "Close"));
}
void PortalRequest::response(uint code, const QVariantMap &results) {
    finish(results, code == 0 ? QString() : code == 1 ? "用户取消了系统授权或截图。" : "系统未允许此操作。");
}
void PortalRequest::finish(const QVariantMap &results, const QString &error) {
    if (finished_) return;
    finished_ = true;
    completion_(results, error);
    deleteLater();
}

PortalDesktop::PortalDesktop(Emit emitRecord, QObject *parent) : QObject(parent), emit_(std::move(emitRecord)) {
    qDBusRegisterMetaType<Shortcut>();
    qDBusRegisterMetaType<Shortcuts>();
}
uint PortalDesktop::property(const QString &interface, const QString &name) {
    auto message = QDBusMessage::createMethodCall(service, desktop, "org.freedesktop.DBus.Properties", "Get");
    message.setArguments({interface, name});
    QDBusReply<QDBusVariant> reply = QDBusConnection::sessionBus().call(message, QDBus::Block, 2000);
    return reply.isValid() ? reply.value().variant().toUInt() : 0;
}
QJsonObject PortalDesktop::captureStatus() {
    const auto capabilities = screenshotCapabilities();
    const bool supported = capabilities.supported();
    return {{"captureSupported", supported}, {"captureBackend", "portal"},
        {"captureMode", !supported ? "unavailable" : capabilities.activeWindow() ? "focusedWindow" : "interactive"},
        {"permissionMode", "onCapture"},
        {"message", !supported ? "当前桌面未提供可用的窗口截图 portal。"
                    : capabilities.activeWindow() ? "默认直接截取当前活动窗口；系统可能要求确认截图权限。"
                    : "当前桌面的截图接口不支持直接截取活动窗口，使用系统选择器选择窗口或区域。"}};
}
void PortalDesktop::capture() {
    watchPortalService();
    if (!registerApplication()) return;
    const auto capabilities = screenshotCapabilities();
    if (!capabilities.supported()) {
        fail("当前桌面未提供可用的窗口截图 portal，请安装并启用对应桌面的 xdg-desktop-portal 后端。"); return;
    }
    QVariantMap options{{"interactive", !capabilities.activeWindow()}, {"modal", false}};
    if (capabilities.version >= 3) {
        // Target 2 still opens a window chooser. Only target 8 captures the
        // active window directly; never substitute a full-screen capture.
        if (capabilities.activeWindow()) options.insert("target", activeWindowTarget);
        else if (capabilities.targets & windowTarget) options.insert("target", windowTarget);
        else options.insert("target", areaTarget);
    }
    new PortalRequest(screenshot, "Screenshot", {QString()}, options,
        [this](const QVariantMap &results, const QString &error) {
            if (!error.isEmpty()) { fail(error); return; }
            const QUrl uri(results.value("uri").toString());
            if (!uri.isLocalFile()) { fail("系统没有返回本地截图文件。"); return; }
            QFile file(uri.toLocalFile());
            if (!file.open(QIODevice::ReadOnly) || file.size() > 20 * 1024 * 1024) {
                fail("无法读取系统截图，或图片超过 20 MB。"); return;
            }
            const auto png = file.readAll();
            if (!png.startsWith(QByteArray::fromHex("89504e470d0a1a0a"))) { fail("系统截图不是 PNG 文件。"); return; }
            emit_({{"png", QString::fromLatin1(png.toBase64())}});
            QCoreApplication::quit();
        }, this);
}

void PortalDesktop::shareScreen() {
    if (property(screencast, "version") == 0) {
        fail("当前 Wayland 桌面未提供 ScreenCast portal，请安装并启用对应桌面的 portal 后端。");
        return;
    }
    watchPortalService();
    if (!registerApplication()) return;
    new PortalRequest(screencast, "CreateSession", {}, {{"session_handle_token", token()}},
        [this](const QVariantMap &result, const QString &error) {
            if (!error.isEmpty()) { fail(error); return; }
            session_ = result.value("session_handle").toString();
            if (!session_.startsWith(desktop + "/session/")) { fail("系统没有返回有效的屏幕共享会话。"); return; }
            bus_.connect(service, session_, "org.freedesktop.portal.Session", "Closed", this, SLOT(screenClosed(QVariantMap)));
            const auto session = QVariant::fromValue(QDBusObjectPath(session_));
            new PortalRequest(screencast, "SelectSources", {session}, {{"types", 1u}, {"multiple", false}},
                [this, session](const QVariantMap &, const QString &error) {
                    if (!error.isEmpty()) { fail(error); return; }
                    new PortalRequest(screencast, "Start", {session, QString()}, {},
                        [this](const QVariantMap &result, const QString &error) {
                            if (!error.isEmpty()) fail(error);
                            else openScreenStream(result);
                        }, this);
                }, this);
        }, this);
}

void PortalDesktop::screenClosed(const QVariantMap &) { fail("系统已结束屏幕共享。"); }

void PortalDesktop::openScreenStream(const QVariantMap &result) {
    if (failed_) return;
    const auto streams = result.value("streams").value<QDBusArgument>();
    uint node = 0;
    QVariantMap properties;
    streams.beginArray();
    if (!streams.atEnd()) {
        streams.beginStructure(); streams >> node >> properties; streams.endStructure();
    }
    streams.endArray();
    if (!node) { fail("系统没有返回所选显示器。"); return; }

    auto message = QDBusMessage::createMethodCall(service, desktop, screencast, "OpenPipeWireRemote");
    message.setArguments({QVariant::fromValue(QDBusObjectPath(session_)), QVariantMap{}});
    QDBusReply<QDBusUnixFileDescriptor> remote = bus_.call(message, QDBus::Block, 5000);
    if (!remote.isValid() || !remote.value().isValid()) { fail("无法连接 PipeWire：" + remote.error().message()); return; }

    // Keep the portal owner's bus connection alive. The child receives only the
    // selected PipeWire remote and serves frame requests on the original pipes.
    auto *reader = new QProcess(this);
    reader_ = reader;
    reader->setProcessChannelMode(QProcess::ForwardedErrorChannel);
    auto pending = std::make_shared<QByteArray>();
    auto scanned = std::make_shared<qsizetype>(0);
    const auto forward = [this, reader, pending, scanned] {
        if (failed_) return;
        pending->append(reader->readAllStandardOutput());
        qsizetype start = 0;
        for (qsizetype end; (end = pending->indexOf('\n', *scanned)) >= 0; ) {
            if (end - start > 32 * 1024 * 1024) { fail("屏幕流响应过大。"); return; }
            std::fwrite(pending->constData() + start, 1, end + 1 - start, stdout);
            *scanned = start = end + 1;
        }
        std::fflush(stdout);
        pending->remove(0, start);
        *scanned = pending->size();
        if (pending->size() > 32 * 1024 * 1024) fail("屏幕流响应过大。");
    };
    connect(reader, &QProcess::readyReadStandardOutput, this, forward);
    reader->setInputChannelMode(QProcess::ForwardedInputChannel);
    reader->setChildProcessModifier([remoteFd = remote.value()] {
        if (dup2(remoteFd.fileDescriptor(), 3) < 0 || fcntl(3, F_SETFD, 0) < 0) _exit(126);
    });
    connect(reader, &QProcess::errorOccurred, this, [this, reader](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) fail("无法启动屏幕流读取程序：" + reader->errorString());
    });
    connect(reader, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this,
            [this, forward](int code, QProcess::ExitStatus) {
                forward();
                if (!failed_) QCoreApplication::exit(code);
            });
    reader->start("/usr/bin/python3", {QCoreApplication::applicationDirPath() + "/wayland-screen.py",
                                       QString::number(node), properties.value("pipewire-serial").toString()});
}

void PortalDesktop::watchShortcut() {
    watchPortalService();
    if (!registerApplication()) return;
    if (property(shortcuts, "version") == 0) {
        fail("当前桌面不支持 GlobalShortcuts portal；仍可使用界面的截图按钮。"); return;
    }
    new PortalRequest(shortcuts, "CreateSession", {}, {{"session_handle_token", token()}},
        [this](const QVariantMap &results, const QString &error) {
            if (!error.isEmpty()) { fail(error); return; }
            session_ = results.value("session_handle").toString();
            if (!session_.startsWith(desktop + "/session/")) { fail("系统没有返回有效的快捷键会话。"); return; }
            bus_.connect(service, desktop, shortcuts, "Activated", this,
                         SLOT(activated(QDBusObjectPath,QString,qulonglong,QVariantMap)));
            bus_.connect(service, session_, "org.freedesktop.portal.Session", "Closed", this, SLOT(sessionClosed()));
            bindShortcut();
        }, this);
}

void PortalDesktop::bindShortcut() {
    Shortcuts entries{{"capture", {{"description", "栖忆：截图并保存为资料"}, {"preferred_trigger", "CTRL+ALT+s"}}}};
    new PortalRequest(shortcuts, "BindShortcuts", {QVariant::fromValue(QDBusObjectPath(session_)),
        QVariant::fromValue(entries), QString()}, {},
        [this](const QVariantMap &results, const QString &error) {
            if (!error.isEmpty()) { fail(error); return; }
            const auto bound = qdbus_cast<Shortcuts>(results.value("shortcuts"));
            for (const auto &entry : bound) {
                if (entry.id == "capture") {
                    emit_({{"event", "ready"}, {"label", entry.options.value("trigger_description", "Ctrl+Alt+S").toString()}});
                    return;
                }
            }
            fail("用户未绑定截图快捷键；仍可使用界面的截图按钮。");
        }, this);
}

void PortalDesktop::activated(const QDBusObjectPath &session, const QString &shortcut, qulonglong, const QVariantMap &) {
    if (session.path() == session_ && shortcut == "capture") emit_({{"event", "shortcut"}});
}
void PortalDesktop::sessionClosed() { fail("系统已关闭全局快捷键会话。"); }
bool PortalDesktop::registerApplication() {
    // Modern host portals require a reverse-DNS identity backed by a desktop
    // entry. Keep this separate from status queries, which must be read-only.
    const auto applications = QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation) + "/applications";
    const auto filename = applications + "/" + applicationID + ".desktop";
    if (!QFile::exists(filename)) {
        auto executable = QCoreApplication::applicationDirPath() + "/Qiyi";
        if (executable.contains('\n') || executable.contains('\r')) { fail("应用程序路径包含无效换行符。"); return false; }
        executable.replace('\\', "\\\\\\\\").replace('"', "\\\\\"").replace('`', "\\\\`").replace('$', "\\\\$").replace('%', "%%");
        QSaveFile entry(filename);
        const auto contents = QString("[Desktop Entry]\nType=Application\nName=栖忆\nExec=\"%1\"\nNoDisplay=true\nTerminal=false\nStartupWMClass=Qiyi\n").arg(executable).toUtf8();
        if (!QDir().mkpath(applications) || !entry.open(QIODevice::WriteOnly) || entry.write(contents) != contents.size() || !entry.commit()) {
            fail("无法创建系统应用身份文件：" + filename); return false;
        }
    }
    auto message = QDBusMessage::createMethodCall(service, desktop, "org.freedesktop.host.portal.Registry", "Register");
    message.setArguments({applicationID, QVariantMap{}});
    const auto reply = bus_.call(message, QDBus::Block, 2000);
    if (reply.type() == QDBusMessage::ErrorMessage &&
        reply.errorName() != "org.freedesktop.DBus.Error.UnknownMethod" &&
        reply.errorName() != "org.freedesktop.DBus.Error.UnknownInterface") {
        fail("无法登记系统应用身份：" + reply.errorMessage()); return false;
    }
    return true;
}
void PortalDesktop::watchPortalService() {
    auto watcher = new QDBusServiceWatcher(service, bus_, QDBusServiceWatcher::WatchForUnregistration, this);
    connect(watcher, &QDBusServiceWatcher::serviceUnregistered, this, [this] {
        fail("系统桌面服务已断开，请重新连接后端以恢复截图和快捷键。");
    });
}
void PortalDesktop::fail(const QString &message) {
    if (failed_) return;
    failed_ = true;
    if (reader_) {
        reader_->disconnect(this);
        if (reader_->state() != QProcess::NotRunning) {
            reader_->kill();
            reader_->waitForFinished(1000);
        }
    }
    emit_({{"error", message}});
    QCoreApplication::exit(1);
}
