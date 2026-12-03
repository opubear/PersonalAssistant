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
#include <cstdio>
#include <exception>
#include <memory>

namespace {
void emitRecord(const QJsonObject &record) {
    auto bytes = QJsonDocument(record).toJson(QJsonDocument::Compact) + '\n';
    std::fwrite(bytes.constData(), 1, bytes.size(), stdout);
    std::fflush(stdout);
}
bool waylandSession() {
    const auto session = qgetenv("XDG_SESSION_TYPE");
    return session == "wayland" || (session != "x11" && !qgetenv("WAYLAND_DISPLAY").isEmpty());
}
}

int main(int argc, char **argv) {
    if (qEnvironmentVariableIsEmpty("DISPLAY") && qEnvironmentVariableIsEmpty("WAYLAND_DISPLAY") && qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM"))
        qputenv("QT_QPA_PLATFORM", "offscreen");
    // D-Bus and X11 key events do not need a GUI connection. Only X11 image
    // capture loads a Qt platform plugin, so a headless service can still start.
    const bool needsGui = argc >= 3 && QByteArray(argv[1]) == "capture" &&
                          (QByteArray(argv[2]) == "--window" || QByteArray(argv[2]) == "--screen");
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
                auto *screen = QGuiApplication::primaryScreen();
                if (!x11->available() || !screen) throw std::runtime_error("无法连接 X11 屏幕。");
                const auto pixels = screen->grabWindow(0);
                QByteArray png;
                QBuffer buffer(&png);
                buffer.open(QIODevice::WriteOnly);
                if (pixels.isNull() || !pixels.save(&buffer, "PNG") || png.size() > 20 * 1024 * 1024)
                    throw std::runtime_error("屏幕截图失败或超过 20 MB。");
                emitRecord({{"png", QString::fromLatin1(png.toBase64())}});
                app->quit();
            } else if (args == QStringList{"capture", "--portal"}) {
                portal.capture();
            } else if (args == QStringList{"capture", "--desktop"} && waylandSession()) {
                if (GnomeWindowCapture::status().isEmpty()) portal.capture();
                else { emitRecord(GnomeWindowCapture::capture()); app->quit(); }
            } else if (args == QStringList{"share-screen"} && waylandSession()) {
                portal.shareScreen();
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
