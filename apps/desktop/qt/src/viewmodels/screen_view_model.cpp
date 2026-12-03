#include "screen_view_model.h"
#include <QJsonArray>

ScreenViewModel::ScreenViewModel(BackendGateway &backend, QObject *parent) : QObject(parent), backend_(backend) {
    connect(&backend, &BackendGateway::connected, this, [this](const QJsonObject &initial) {
        connected_ = true;
        update(initial.value("screen").toObject());
    });
    connect(&backend, &BackendGateway::disconnected, this, [this](const QString &reason) {
        connected_ = false;
        ++revision_;
        update({{"state", "stopped"}, {"reason", reason}});
    });
    connect(&backend, &BackendGateway::eventReceived, this, [this](const QString &name, const QJsonObject &data) {
        if (name == "screenState") update(data);
        if (name == "screenFrame" && data.value("sessionId").toString() == id_ &&
            (state_ == "starting" || state_ == "sharing"))
            emit frame(data);
        if (name == "screenVoiceTurn" && data.value("sessionId").toString() == id_ && state_ == "sharing") {
            const auto phase = data.value("state").toString();
            voiceAsking_ = phase == "asking";
            detail_ = data.value("message").toString();
            if (voiceAsking_) emit message("你 · 语音", data.value("question").toString());
            else if (phase == "answered") showAnswer(data);
            emit changed();
        }
    });
}

void ScreenViewModel::update(const QJsonObject &status) {
    id_ = status.value("id").toString();
    state_ = status.value("state").toString("stopped");
    detail_ = status.value("reason").toString();
    if (state_ == "stopped") { asking_ = false; voiceAsking_ = false; }
    emit changed();
}

void ScreenViewModel::start(int intervalMs, const QString &comparison, const QString &context) {
    if (!connected_ || state_ != "stopped") return;
    const auto revision = ++revision_;
    detail_.clear();
    state_ = "starting";
    emit newSession();
    emit changed();
    backend_.request("screen/start", {{"intervalMs", intervalMs}, {"comparison", comparison}, {"context", context}},
                     [this, revision](const QJsonValue &, const QString &error) {
        if (revision == revision_ && !error.isEmpty() && state_ != "stopping")
            update({{"state", "stopped"}, {"reason", error}});
    });
}

void ScreenViewModel::stop() {
    if (!connected_ || (state_ != "starting" && state_ != "sharing")) return;
    ++revision_;
    state_ = "stopping";
    emit changed();
    backend_.request("screen/stop", {}, [this](const QJsonValue &, const QString &error) {
        if (!error.isEmpty()) { detail_ = error; emit changed(); }
    });
}

void ScreenViewModel::ask(const QString &text) {
    if (!connected_ || state_ != "sharing" || asking() || text.trimmed().isEmpty()) return;
    const auto revision = revision_;
    asking_ = true;
    detail_.clear();
    emit message("你", text);
    emit changed();
    backend_.request("screen/ask", {{"text", text}, {"sessionId", id_}},
                     [this, revision, text](const QJsonValue &value, const QString &error) {
        if (revision != revision_ || state_ != "sharing") return;
        asking_ = false;
        if (error.isEmpty()) {
            emit accepted(text);
            showAnswer(value.toObject());
        } else {
            detail_ = error;
        }
        emit changed();
    });
}

void ScreenViewModel::showAnswer(const QJsonObject &answer) {
    QStringList frames;
    for (const auto &id : answer.value("frameIds").toArray())
        frames.append("#" + QString::number(id.toInt()));
    emit message("助手 · 本轮画面 " + frames.join("、"), answer.value("response").toString());
}
