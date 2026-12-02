#include "gnome_window_capture.h"
#include <QDBusConnection>
#include <QDBusMessage>
#include <QFile>
#include <QRegularExpression>
#include <QStandardPaths>
#include <stdexcept>

namespace {
QDBusMessage request(const QString &method) {
    auto message = QDBusMessage::createMethodCall("local.qiyi.WindowCapture", "/local/qiyi/WindowCapture",
                                                 "local.qiyi.WindowCapture1", method);
    message.setAutoStartService(false);
    return message;
}
void fail(const QString &message) { throw std::runtime_error(message.toStdString()); }
}

QJsonObject GnomeWindowCapture::status() {
    const auto reply = QDBusConnection::sessionBus().call(request("GetVersion"), QDBus::Block, 1000);
    if (reply.type() != QDBusMessage::ReplyMessage || reply.signature() != "u" || reply.arguments()[0].toUInt() != 1)
        return {};
    return {{"captureSupported", true}, {"captureBackend", "gnome"}, {"captureMode", "focusedWindow"},
        {"permissionMode", "none"}, {"message", "GNOME 截图插件已启用，默认直接截取当前活动窗口。"}};
}

QJsonObject GnomeWindowCapture::capture() {
    QFile tokenFile(QStandardPaths::writableLocation(QStandardPaths::RuntimeLocation) + "/qiyi-window-capture.token");
    if (!tokenFile.open(QIODevice::ReadOnly) || tokenFile.size() != 64)
        fail("无法读取 GNOME 截图插件的会话凭据，请重新启用插件。");
    const auto token = QString::fromLatin1(tokenFile.readAll());
    if (!QRegularExpression("^[0-9a-f]{64}$").match(token).hasMatch()) fail("GNOME 截图插件的会话凭据无效。");
    auto message = request("CaptureActiveWindow");
    message.setArguments({token});
    const auto reply = QDBusConnection::sessionBus().call(message, QDBus::Block, 30000);
    if (reply.type() == QDBusMessage::ErrorMessage) fail("GNOME 窗口截图失败：" + reply.errorMessage());
    if (reply.signature() != "ss") fail("GNOME 截图插件返回了无效结果。");
    const auto encoded = reply.arguments()[0].toString().toLatin1();
    if (encoded.size() > ((20 * 1024 * 1024 + 2) / 3) * 4) fail("窗口截图超过 20 MB。");
    const auto decoded = QByteArray::fromBase64Encoding(encoded, QByteArray::AbortOnBase64DecodingErrors);
    if (!decoded || decoded.decoded.size() > 20 * 1024 * 1024 ||
        !decoded.decoded.startsWith(QByteArray::fromHex("89504e470d0a1a0a"))) fail("GNOME 截图插件没有返回有效的 PNG。");
    return {{"png", QString::fromLatin1(encoded)}, {"appName", reply.arguments()[1].toString()}};
}
