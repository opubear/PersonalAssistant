#include "screen_view_model.h"
#include <QJsonArray>

ScreenViewModel::ScreenViewModel(BackendGateway &backend, QObject *parent) : QObject(parent), backend_(backend) {
    connect(&backend, &BackendGateway::connected, this, [this](const QJsonObject &initial) {
        connected_ = true;
        const auto screen = initial.value("screen").toObject();
        supported_ = screen.value("supported").toBool(true);
        update(screen);
    });
    connect(&backend, &BackendGateway::disconnected, this, [this](const QString &reason) {
        connected_ = false;
        ++revision_;
        update({{"state", "stopped"}, {"reason", reason}});
    });
    connect(&backend, &BackendGateway::eventReceived, this, [this](const QString &name, const QJsonObject &data) {
        if (name == "screenState" && connected_) {
            const auto state = data.value("state").toString();
            if (!stateBeforeStop_.isEmpty() && (state == "sharing" || state == "starting")) {
                stateBeforeStop_ = data;
                return;
            }
            update(data);
        }
        if (name == "screenProgress" && data.value("sessionId").toString() == id_ &&
            state_ == "sharing" && asking())
            emit progress(data.value("text").toString());
        if (data.value("sessionId").toString() == id_ && (state_ == "starting" || state_ == "sharing")) {
            if (name == "screenInput") emit imageInput(data);
            else if (name == "screenInputResult") emit imageResult(data);
            else if (name == "screenTiming") emit timing(data);
        }
        if (name == "screenVoiceTurn" && data.value("sessionId").toString() == id_ && state_ == "sharing") {
            const auto phase = data.value("state").toString();
            voiceAsking_ = phase == "asking";
            detail_ = data.value("message").toString();
            if (voiceAsking_) emit message("你 · 语音", data.value("question").toString());
            else {
                emit progress({});
                if (phase == "answered") showAnswer(data);
            }
            emit changed();
        }
    });
}

void ScreenViewModel::update(const QJsonObject &status) {
    const auto id = status.value("id").toString();
    const auto state = status.value("state").toString("stopped");
    if (!id.isEmpty() && id_ != id && (state == "starting" || state == "sharing")) emit newSession();
    if ((id_ != id && state_ == "sharing") || (state == "stopped" && state_ != state))
        ++revision_;
    if (id_ != id || state == "stopped" || state == "stopping") {
        asking_ = voiceAsking_ = false;
        emit progress({});
    }
    id_ = id;
    state_ = state;
    detail_ = status.value("reason").toString();
    if (state_ == "sharing") resetContextOnStop_ = true;
    if (state_ == "stopped") {
        stateBeforeStop_ = {};
        if (resetContextOnStop_) emit sessionEnded();
        resetContextOnStop_ = false;
    }
    emit changed();
}

void ScreenViewModel::start(int intervalMs, const QString &comparison, const QString &context, int fullFrameInterval) {
    if (!connected_ || !supported_ || state_ != "stopped") return;
    const auto revision = ++revision_;
    detail_.clear();
    state_ = "starting";
    emit newSession();
    emit changed();
    backend_.request("screen/start", {{"intervalMs", intervalMs}, {"comparison", comparison},
                                      {"context", context}, {"fullFrameInterval", fullFrameInterval}},
                     [this, revision](const QJsonValue &value, const QString &error) {
        if (revision != revision_ || state_ != "starting") return;
        if (!error.isEmpty())
            update({{"state", "stopped"}, {"reason", error}});
        else if (value.toObject().contains("state")) update(value.toObject());
    });
}

void ScreenViewModel::stop() {
    if (!connected_ || (state_ != "starting" && state_ != "sharing")) return;
    const auto revision = ++revision_;
    stateBeforeStop_ = {{"id", id_}, {"state", state_}};
    const auto previousReset = resetContextOnStop_;
    resetContextOnStop_ = true;
    asking_ = voiceAsking_ = false;
    emit progress({});
    state_ = "stopping";
    emit changed();
    backend_.request("screen/stop", {}, [this, revision, previousReset](const QJsonValue &, const QString &error) {
        if (revision != revision_ || state_ != "stopping") return;
        if (error.isEmpty()) update({{"state", "stopped"}});
        else {
            resetContextOnStop_ = previousReset;
            auto restored = stateBeforeStop_;
            stateBeforeStop_ = {};
            restored.insert("reason", error);
            update(restored);
        }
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
                     [this, revision, sessionId = id_, text](const QJsonValue &value, const QString &error) {
        if (revision != revision_ || id_ != sessionId || state_ != "sharing") return;
        asking_ = false;
        emit progress({});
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
