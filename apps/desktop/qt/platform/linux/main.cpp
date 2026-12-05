#include "portal.h"
#include "gnome_window_capture.h"
#include "x11_desktop.h"
#include <QGuiApplication>
#include <QScreen>
#include <QPixmap>
#include <QBuffer>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTimer>
#include <QSocketNotifier>
#include <cstdio>
#include <exception>
#include <memory>
#include <cerrno>
#include <unistd.h>

namespace {
void emitRecord(const QJsonObject &record) {
    auto bytes = QJsonDocument(record).toJson(QJsonDocument::Compact) + '\n';
    std::fwrite(bytes.constData(), 1, bytes.size(), stdout);
    std::fflush(stdout);
}
QJsonObject screenFrame(bool x11Available) {
    auto *screen = QGuiApplication::primaryScreen();
    if (!x11Available || !screen) throw std::runtime_error("无法连接 X11 屏幕。");
    const auto pixels = screen->grabWindow(0);
    QByteArray png;
    QBuffer buffer(&png);
    buffer.open(QIODevice::WriteOnly);
    if (pixels.isNull() || !pixels.save(&buffer, "PNG") || png.size() > 20 * 1024 * 1024)
        throw std::runtime_error("屏幕截图失败或超过 20 MB。");
    return {{"png", QString::fromLatin1(png.toBase64())}};
}
void serveX11Frames(X11Desktop &desktop, QCoreApplication &app) {
    auto *notifier = new QSocketNotifier(fileno(stdin), QSocketNotifier::Read, &app);
    QObject::connect(notifier, &QSocketNotifier::activated, &app, [&desktop, &app, pending = QByteArray{}]() mutable {
        char chunk[8192];
        const auto size = ::read(fileno(stdin), chunk, sizeof(chunk));
        if (size < 0 && (errno == EINTR || errno == EAGAIN)) return;
        if (size <= 0) {
            if (size == 0 && pending.isEmpty()) { app.quit(); return; }
            emitRecord({{"error", "读取屏幕共享命令失败或命令不完整。"}});
            app.exit(1);
            return;
        }
        pending.append(chunk, size);
        for (;;) {
            const auto end = pending.indexOf('\n');
            if ((end < 0 ? pending.size() : end) > 65536) {
                emitRecord({{"error", "屏幕共享命令过长。"}});
                app.exit(1);
                return;
            }
            if (end < 0) return;
            const auto request = QJsonDocument::fromJson(pending.first(end)).object();
            pending.remove(0, end + 1);
            const auto id = request.value("id");
            if (!id.isString()) {
                emitRecord({{"error", "屏幕共享命令缺少有效的请求 ID。"}});
                app.exit(1);
                return;
            }
            try {
                if (request.value("method").toString() != "frame") throw std::runtime_error("未知的屏幕共享命令。");
                emitRecord({{"id", id}, {"result", screenFrame(desktop.available())}});
            } catch (const std::exception &error) {
                emitRecord({{"id", id}, {"error", QJsonObject{{"message", QString::fromUtf8(error.what())}}}});
            }
        }
    });
}
bool waylandSession() {
    const auto session = qgetenv("XDG_SESSION_TYPE");
    return session == "wayland" || (session != "x11" && !qgetenv("WAYLAND_DISPLAY").isEmpty());
}
}

int main(int argc, char **argv) {
    if (qEnvironmentVariableIsEmpty("DISPLAY") && qEnvironmentVariableIsEmpty("WAYLAND_DISPLAY") && qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM"))
        qputenv("QT_QPA_PLATFORM", "offscreen");
    if (argc >= 2 && QByteArray(argv[1]) == "share-screen" && !waylandSession() &&
        qEnvironmentVariableIsEmpty("DISPLAY")) {
        emitRecord({{"error", "无法连接 X11 屏幕。请在图形桌面中启动栖忆。"}});
        return 1;
    }
    // D-Bus and X11 key events do not need a GUI connection. Only X11 image
    // capture loads a Qt platform plugin, so a headless service can still start.
    const bool needsGui = (argc >= 2 && QByteArray(argv[1]) == "share-screen" && !waylandSession()) ||
                          (argc >= 3 && QByteArray(argv[1]) == "capture" &&
                           (QByteArray(argv[2]) == "--window" || QByteArray(argv[2]) == "--screen"));
    std::unique_ptr<QCoreApplication> app;
    if (needsGui) {
        auto gui = std::make_unique<QGuiApplication>(argc, argv);
        gui->setDesktopFileName("local.qiyi.Assistant");
        gui->setQuitOnLastWindowClosed(false);
        app = std::move(gui);
    } else app = std::make_unique<QCoreApplication>(argc, argv);
    app->setApplicationName("Qiyi");
    PortalDesktop portal(emitRecord);
    std::unique_ptr<X11Desktop> x11;
    // Never use XWayland as a fallback for a Wayland desktop.
    if (!waylandSession()) x11 = std::make_unique<X11Desktop>();
    const auto args = app->arguments().mid(1);
    QTimer::singleShot(0, app.get(), [&] {
        try {
            if (args == QStringList{"status"}) {
                if (waylandSession()) {
                    const auto plugin = GnomeWindowCapture::status();
                    emitRecord(plugin.isEmpty() ? PortalDesktop::captureStatus() : plugin);
                }
                else {
                    const bool supported = x11->captureAvailable();
                    emitRecord({{"captureSupported", supported}, {"captureBackend", "x11"},
                        {"captureMode", supported ? "focusedWindow" : "unavailable"}, {"permissionMode", "none"},
                        {"message", supported ? "截取触发时的聚焦窗口；无需单独授予辅助功能权限。"
                                    : x11->available() ? "当前 X11 桌面缺少 Composite 0.2 或更新版本，无法安全截取窗口。" : "无法连接 X11 桌面。"}});
                }
                app->quit();
            } else if (args == QStringList{"capture", "--screen"} && x11) {
                emitRecord(screenFrame(x11->available()));
                app->quit();
            } else if (args == QStringList{"capture", "--portal"}) {
                portal.capture();
            } else if (args == QStringList{"capture", "--desktop"} && waylandSession()) {
                if (GnomeWindowCapture::status().isEmpty()) portal.capture();
                else { emitRecord(GnomeWindowCapture::capture()); app->quit(); }
            } else if (args == QStringList{"share-screen"}) {
                if (waylandSession()) portal.shareScreen(); else serveX11Frames(*x11, *app);
            } else if (args == QStringList{"watch-shortcut"}) {
                if (waylandSession()) portal.watchShortcut(); else x11->watchShortcut(emitRecord);
            } else if (args == QStringList{"focus"} && x11) {
                emitRecord(x11->focusedWindow()); app->quit();
            } else if (args.size() == 3 && args[0] == "capture" && args[1] == "--window" && x11) {
                emitRecord(x11->capture(args[2])); app->quit();
            } else {
                emitRecord({{"error", "未知的平台操作，或当前桌面不支持直接访问窗口。"}}); app->exit(1);
            }
        } catch (const std::exception &error) {
            emitRecord({{"error", QString::fromUtf8(error.what())}}); app->exit(1);
        }
    });
    return app->exec();
}
