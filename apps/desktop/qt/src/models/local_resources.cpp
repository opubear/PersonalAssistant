#include "local_resources.h"
#include <QFile>

QString LocalResources::readTextPreview(const QString &path, QString &error) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        error = "无法预览关联文本原件：" + file.errorString();
        return {};
    }
    // The backend's text-attachment limit also bounds local preview work.
    const auto bytes = file.read(64 * 1024 + 1);
    if (file.error() != QFileDevice::NoError || bytes.size() > 64 * 1024) {
        error = "关联文本原件无法读取或超过 64 KiB，未打开上传确认。";
        return {};
    }
    return QString::fromUtf8(bytes);
}
