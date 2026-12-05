#include "memory_view_model.h"
#include "models/local_resources.h"

MemoryViewModel::MemoryViewModel(BackendGateway &backend, QObject *parent) : QObject(parent), backend_(backend) {
    connect(&backend_, &BackendGateway::disconnected, this, [this] {
        ready_ = false;
        uploading_ = false;
        configuringServer_ = false;
        ++connectionRevision_;
        ++localRevision_;
        ++serverRevision_;
        ++selectionRevision_;
        emit stateChanged();
    });
}
void MemoryViewModel::initialize(const QJsonObject &state) {
    ready_ = true;
    directory_ = state.value("localDirectory").toString();
    serverSettings_ = state.value("server").toObject();
    emit stateChanged();
    refreshLocal();
}
bool MemoryViewModel::canUpload(const QJsonObject &memory, bool local) const {
    return ready_ && !uploading_ && !configuringServer_ && local && !memory.isEmpty() && memory.value("status").toString() == "confirmed" &&
           serverSettings_.value("configured").toBool();
}
void MemoryViewModel::refreshLocal() {
    if (!ready_)
        return;
    const auto revision = ++localRevision_;
    backend_.request("memory/list", {}, [this, revision](const QJsonValue &value, const QString &error) {
        if (revision != localRevision_)
            return;
        if (!error.isEmpty())
            emit message(error);
        else {
            local_ = value.toArray();
            emit localChanged();
        }
    });
}
void MemoryViewModel::refreshServer() {
    if (!ready_ || configuringServer_)
        return;
    const auto revision = ++serverRevision_;
    backend_.request("server/list", {}, [this, revision](const QJsonValue &value, const QString &error) {
        if (revision != serverRevision_)
            return;
        if (!error.isEmpty())
            emit message(error);
        else {
            server_ = value.toArray();
            emit serverChanged();
            emit serverLoaded();
        }
    });
}
QString MemoryViewModel::validationError(const QJsonObject &memory) {
    if (memory.value("title").toString().trimmed().isEmpty() ||
        memory.value("content").toString().trimmed().isEmpty() || memory.value("title").toString().size() > 160 ||
        memory.value("content").toString().size() > 4000 || memory.value("summary").toString().size() > 1200)
        return "标题和正文不能为空，标题最多 160 字，正文最多 4000 字，概述最多 1200 字。";
    return {};
}
void MemoryViewModel::save(QJsonObject memory, const QJsonObject &existing, const QString &sourceId,
                           BackendGateway::Reply reply) {
    const auto error = validationError(memory);
    if (!error.isEmpty()) {
        reply({}, error);
        return;
    }
    QJsonObject params{{"memory", memory}};
    if (existing.contains("id")) {
        params.insert("id", existing.value("id"));
        params.insert("revision", existing.value("revision"));
    }
    if (!sourceId.isEmpty())
        params.insert("sourceId", sourceId);
    backend_.request("memory/save", params, [this, reply](const QJsonValue &value, const QString &error) {
        if (error.isEmpty()) {
            refreshLocal();
            emit message("记忆已保存到本地，未上传服务器。");
        }
        reply(value, error);
    });
}
void MemoryViewModel::remove(const QJsonObject &memory, bool local) {
    if (!ready_ || memory.isEmpty())
        return;
    backend_.request(local ? "memory/delete" : "server/delete",
                     {{"id", memory.value("id")}, {"revision", memory.value("revision")}},
                     [this, local](const QJsonValue &, const QString &error) {
                         if (!error.isEmpty())
                             emit message(error);
                         else if (local)
                             refreshLocal();
                         else
                             refreshServer();
                     });
}
void MemoryViewModel::prepareUpload(const QJsonObject &memory) {
    if (!canUpload(memory, true))
        return;
    uploading_ = true;
    const auto revision = connectionRevision_;
    emit stateChanged();
    backend_.request("upload/prepare", {{"id", memory.value("id")}, {"revision", memory.value("revision")}},
                     [this, revision](const QJsonValue &value, const QString &error) {
                         if (revision != connectionRevision_) return;
                         uploading_ = false;
                         emit stateChanged();
                         if (!error.isEmpty())
                             emit message(error);
                         else {
                             auto preview = value.toObject();
                             const auto attachment = preview.value("attachment").toObject();
                             if (attachment.value("mimeType").toString() == "text/plain") {
                                 QString previewError;
                                 const auto text =
                                     LocalResources::readTextPreview(attachment.value("path").toString(), previewError);
                                 if (!previewError.isEmpty()) {
                                     emit message(previewError);
                                     return;
                                 }
                                 preview.insert("attachmentText", text);
                             }
                             emit uploadPrepared(preview);
                         }
                     });
}
void MemoryViewModel::commitUpload(const QString &id, BackendGateway::Reply reply) {
    if (!ready_ || uploading_ || configuringServer_) {
        if (reply) reply({}, ready_ ? "上传或服务器设置正在处理中，请稍后重试。" : "后端未连接。");
        return;
    }
    uploading_ = true;
    const auto revision = connectionRevision_;
    emit stateChanged();
    backend_.request("upload/commit", {{"id", id}}, [this, revision, reply](const QJsonValue &value, const QString &error) {
        if (revision != connectionRevision_) {
            if (reply) reply({}, "后端连接已改变，请重新预览。");
            return;
        }
        uploading_ = false;
        emit stateChanged();
        refreshLocal();
        if (!error.isEmpty())
            emit message("上传未完成：" + error + "。可再次选择上传以查看快照并手动重试。");
        else
            emit message("所选记忆及关联原件已上传。其他本地资料未上传。");
        if (reply) reply(value, error);
    });
}
void MemoryViewModel::configureServer(const QString &url, const QString &token, BackendGateway::Reply reply) {
    changeServer("server/configure", {{"url", url.trimmed()}, {"token", token.trimmed()}}, std::move(reply));
}
void MemoryViewModel::disconnectServer(BackendGateway::Reply reply) {
    changeServer("server/disconnect", {}, std::move(reply));
}
void MemoryViewModel::changeServer(const QString &method, const QJsonObject &params, BackendGateway::Reply reply) {
    if (!ready_ || uploading_ || configuringServer_) {
        if (reply) reply({}, ready_ ? "上传或服务器设置正在处理中，请稍后重试。" : "后端未连接。");
        return;
    }
    configuringServer_ = true;
    const auto revision = connectionRevision_;
    emit stateChanged();
    backend_.request(method, params, [this, revision, reply](const QJsonValue &value, const QString &error) {
        if (revision != connectionRevision_) {
            if (reply) reply({}, "后端连接已改变，请重试。");
            return;
        }
        configuringServer_ = false;
        if (error.isEmpty()) {
            ++serverRevision_;
            server_ = {};
            serverSettings_ = value.toObject();
            ++selectionRevision_;
            emit serverChanged();
            refreshLocal();
        }
        emit stateChanged();
        if (reply) reply(value, error);
    });
}
void MemoryViewModel::select(const QJsonObject &memory, bool local) {
    ++selectionRevision_;
    selection_ = memory;
    selectedLocal_ = local;
}
void MemoryViewModel::loadOriginal() {
    if (!ready_ || selection_.isEmpty())
        return;
    const auto revision = selectionRevision_;
    const bool local = selectedLocal_;
    backend_.request(local ? "library/content" : "server/attachment",
                     {{"id", selection_.value(local ? "sourceId" : "id")}},
                     [this, revision, local](const QJsonValue &value, const QString &error) {
                         if (revision != selectionRevision_)
                             return;
                         if (!error.isEmpty())
                             emit message(error);
                         else
                             emit originalLoaded(value.toObject(), local);
                     });
}
QJsonObject MemoryViewModel::draftFromSource(const QJsonObject &source) {
    const auto item = source.value("item").toObject();
    const auto summary = item.value("summary").toString();
    const auto text = source.value("text").toString();
    return {{"title", item.value("source").toString()},
            {"summary", summary},
            {"content", !summary.isEmpty()    ? summary
                        : text.size() <= 4000 ? text
                                              : QString{}},
            {"category", "background"},
            {"status", "proposed"}};
}
