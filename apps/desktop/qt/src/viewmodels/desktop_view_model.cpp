#include "desktop_view_model.h"
#include <QDateTime>
#include <QJsonDocument>
#include <QTimer>

DesktopViewModel::DesktopViewModel(BackendGateway &backend, QString executable, QString directory, bool hotkey,
                                   QStringList arguments, QObject *parent)
    : QObject(parent), backend_(backend), executable_(std::move(executable)), directory_(std::move(directory)),
      arguments_(std::move(arguments)), hotkey_(hotkey) {
    connect(&backend_, &BackendGateway::connected, this, &DesktopViewModel::initialize);
    connect(&backend_, &BackendGateway::eventReceived, this, &DesktopViewModel::handleEvent);
    connect(&backend_, &BackendGateway::disconnected, this, &DesktopViewModel::disconnect);
    connect(&backend_, &BackendGateway::stopped, this, &DesktopViewModel::stopped);
}
bool DesktopViewModel::usesApi(const QString &provider) {
    return provider == "openai" || provider == "deepseek";
}
QString DesktopViewModel::defaultArguments(const QString &provider) {
    if (usesApi(provider))
        return "[]";
    if (provider == "pi")
        return R"(["--mode","rpc"])";
    if (provider == "dsh")
        return R"(["--profile","acp"])";
    return R"(["app-server"])";
}
QJsonObject DesktopViewModel::configuration(const QJsonObject &draft, QString &error) {
    auto result = draft;
    if (result.value("model").toString().trimmed().isEmpty())
        result.remove("model");
    if (usesApi(result.value("provider").toString())) {
        result.remove("reasoningEffort");
        result.insert("executable", "");
        result.insert("arguments", QJsonArray{});
        return result;
    }
    QJsonParseError parse;
    const auto arguments = QJsonDocument::fromJson(draft.value("arguments").toString().toUtf8(), &parse);
    if (parse.error != QJsonParseError::NoError || !arguments.isArray()) {
        error = "启动参数必须是 JSON 字符串数组。";
        return {};
    }
    for (const auto &value : arguments.array())
        if (!value.isString()) {
            error = "启动参数中的每一项都必须是字符串。";
            return {};
        }
    if (draft.value("executable").toString().trimmed().isEmpty()) {
        error = "请填写启动程序。";
        return {};
    }
    result.insert("executable", draft.value("executable").toString().trimmed());
    result.insert("arguments", arguments.array());
    return result;
}
QString DesktopViewModel::stage(const QJsonObject &record) {
    const auto explicitStage = record.value("analysis").toObject().value("stage").toString();
    if (!explicitStage.isEmpty())
        return explicitStage;
    const auto state = record.value("state").toString();
    return state == "ready" ? "completed" : state == "failed" ? "failed" : "idle";
}
QString DesktopViewModel::stageTitle(const QString &stage) {
    static const QHash<QString, QString> titles{
        {"unconfigured", "待配置"}, {"idle", "待分析"},          {"queued", "排队中"}, {"starting", "启动中"},
        {"analyzing", "分析中"},    {"waiting_input", "待回应"}, {"saving", "保存中"}, {"completed", "已整理"},
        {"failed", "失败"},         {"interrupted", "已中断"}};
    return titles.value(stage, "待分析");
}
bool DesktopViewModel::analysisBusy(const QString &stage) {
    return QStringList{"queued", "starting", "analyzing", "waiting_input", "saving"}.contains(stage);
}
QString DesktopViewModel::voiceReplyHint(const QJsonObject &voice) {
    const auto progress = voice.value("progress").toString();
    QString hint;
    if (progress == "replyAudioReceived") hint = "已收到回复音频";
    else if (progress == "replyTranscribed") hint = "已收到回复转写";
    else if (progress == "inputRecognized") hint = "已收到你的语音转写";
    else if (progress == "audioSubmitted")
        hint = voice.value("continuousInput").toBool() ? "正在收音，等待转写" : "已提交语音，等待回复";
    if (progress == "replyAudioReceived") {
        const auto replyAudio = voice.value("replyAudio").toObject();
        if (!replyAudio.isEmpty())
            hint += QString(" · %1 秒 · 峰值 %2 dBFS")
                        .arg(replyAudio.value("durationMs").toDouble() / 1000, 0, 'f', 2)
                        .arg(replyAudio.value("peakDbfs").toInt());
    }
    if (voice.value("outputSilenced").toBool()) {
        if (!hint.isEmpty()) hint += " · ";
        hint += "输出音量为 0 或已静音，请在通话时调整系统输出音量";
    }
    return hint;
}
bool DesktopViewModel::matches(const QJsonObject &record) const {
    return (record.value("summary").toString() + record.value("source").toString())
        .contains(query_.trimmed(), Qt::CaseInsensitive);
}
QJsonArray DesktopViewModel::visibleRecords() const {
    QJsonArray result;
    for (const auto &value : records_)
        if (matches(value.toObject()))
            result.append(value);
    return result;
}
QJsonObject DesktopViewModel::selectedRecord() const {
    for (const auto &value : records_)
        if (value.toObject().value("id").toString() == selectedId_)
            return value.toObject();
    return {};
}
bool DesktopViewModel::canSummarize() const {
    return state_.ready && state_.readerConfigured && !selectedId_.isEmpty() && !analysisBusy(stage(selectedRecord()));
}
QString DesktopViewModel::summarizeLabel() const {
    const auto current = stage(selectedRecord());
    if (analysisBusy(current))
        return stageTitle(current) + "…";
    if (current == "failed" || current == "interrupted")
        return "重试资料概述";
    return selectedRecord().value("state").toString() == "ready" ? "重新生成概述" : "生成资料概述";
}
QString DesktopViewModel::analysisDescription() const {
    const auto analysis = selectedRecord().value("analysis").toObject();
    if (selectedId_.isEmpty())
        return {};
    const auto current = stage(selectedRecord());
    QString title = stageTitle(current);
    static const QHash<QString, QString> descriptions{
        {"unconfigured", "请在设置中配置读图工具，保存后会重试本次失败的资料。"},
        {"idle", "点击“生成资料概述”开始整理。"},
        {"queued", "前面的资料处理完后将自动开始。"},
        {"starting", "正在启动临时读图 Agent 并建立会话。"},
        {"analyzing", "正在分析原件并生成概述，单次回复最多等待 10 分钟。"},
        {"waiting_input", "请处理 Agent 的交互窗口。"},
        {"saving", "正在保存概述并更新资料库。"},
        {"completed", "概述已保存，可直接阅读。"},
        {"failed", "原件仍保留，可重新分析。"},
        {"interrupted", "原件仍保留，可重新分析。"}};
    if (current == "queued" && analysis.value("queuePosition").toInt() > 0)
        title += QString(" · 等待队列第 %1 位").arg(analysis.value("queuePosition").toInt());
    const auto updated = QDateTime::fromString(analysis.value("updatedAt").toString(), Qt::ISODateWithMs);
    if (analysisBusy(current) && updated.isValid()) {
        const auto elapsed = qMax<qint64>(0, updated.secsTo(QDateTime::currentDateTimeUtc()));
        title += elapsed < 60 ? QString(" · 当前阶段 %1 秒").arg(elapsed)
                              : QString(" · 当前阶段 %1 分 %2 秒").arg(elapsed / 60).arg(elapsed % 60);
    }
    const auto detail = analysis.value("message").toString(descriptions.value(current));
    return "分析状态：" + title + "\n" + detail +
           ((current == "failed" || current == "interrupted") ? "\n原件仍保留，点击“重试资料概述”可重新分析。" : "");
}
void DesktopViewModel::connectBackend() {
    if (state_.closing)
        return;
    state_.connection = "正在连接后端…";
    emit stateChanged();
    backend_.start(executable_, directory_, hotkey_, arguments_);
}
void DesktopViewModel::initialize(const QJsonObject &initial) {
    if (state_.closing) return;
    state_.ready = true;
    state_.connection = "后端已连接";
    state_.agent = "stopped";
    state_.hasAssistant = initial.contains("assistant");
    state_.assistant = initial.value("assistant").toObject();
    state_.configuration = initial.value("configuration").toObject();
    state_.readerDefaults = initial.value("readerDefaults").toObject();
    state_.agentProviders.clear();
    for (const auto &provider : initial.value("agentProviders").toArray()) {
        if (provider.isString()) state_.agentProviders.append(provider.toString());
    }
    state_.permissions = initial.value("permissions").toObject();
    state_.voice = initial.value("voice").toObject();
    directory_ = initial.value("directory").toString(directory_);
    updateReader(initial.value("reader").toObject());
    emit initialized();
    emit stateChanged();
    refreshLibrary();
}
void DesktopViewModel::disconnect(const QString &reason) {
    ++libraryRevision_;
    ++contentRevision_;
    ++selectionRevision_;
    ++sessionRevision_;
    ++voiceRevision_;
    state_.ready = false;
    state_.asking = state_.starting = state_.saving = state_.readerSaving = false;
    state_.connection = "后端未连接";
    state_.voice = {};
    state_.agent = "stopped";
    state_.progress.clear();
    finishCapture();
    const auto ids = interactions_;
    interactions_.clear();
    for (const auto &id : ids)
        emit interactionCancelled(id);
    for (qsizetype i = 0; i < records_.size(); ++i) {
        auto record = records_[i].toObject();
        if (analysisBusy(stage(record))) {
            record.insert("analysis", QJsonObject{{"stage", "interrupted"},
                                                  {"message", "后端连接已断开，请重新连接后查看或重试分析。"}});
            records_[i] = record;
        }
    }
    emit libraryChanged();
    emit stateChanged();
    if (!state_.closing)
        emit failure(reason);
}
void DesktopViewModel::refreshLibrary() {
    if (!state_.ready)
        return;
    const auto revision = ++libraryRevision_;
    backend_.request("library/list", {}, [this, revision](const QJsonValue &value, const QString &error) {
        if (revision != libraryRevision_)
            return;
        if (!error.isEmpty()) {
            emit failure(error);
            return;
        }
        records_ = {};
        const auto records = value.toArray();
        for (auto it = records.constEnd(); it != records.constBegin();)
            records_.append(*--it);
        if (!selectedId_.isEmpty() && selectedRecord().isEmpty())
            selectSource({});
        emit libraryChanged();
        if (!selectedId_.isEmpty())
            readSelected();
    });
}
void DesktopViewModel::setQuery(const QString &query) {
    query_ = query;
    bool visible = false;
    for (const auto &value : visibleRecords())
        if (value.toObject().value("id").toString() == selectedId_)
            visible = true;
    if (!visible && !selectedId_.isEmpty())
        selectSource({});
    emit libraryChanged();
    emit stateChanged();
}
void DesktopViewModel::selectSource(const QString &id) {
    if (selectedId_ == id)
        return;
    ++selectionRevision_;
    selectedId_ = id;
    if (state_.ready && !state_.voice.contains("screenSessionId") && state_.voice.value("state").toString("stopped") != "stopped")
        backend_.request("voice/selectSource", {{"selectedId", id.isEmpty() ? QJsonValue{} : QJsonValue(id)}});
    readSelected();
    emit stateChanged();
}
void DesktopViewModel::readSelected() {
    const auto revision = ++contentRevision_;
    content_ = {};
    emit contentChanged();
    if (selectedId_.isEmpty() || !state_.ready)
        return;
    backend_.request("library/content", {{"id", selectedId_}},
                     [this, revision](const QJsonValue &value, const QString &error) {
                         if (revision != contentRevision_)
                             return;
                         if (!error.isEmpty()) {
                             emit failure(error);
                             return;
                         }
                         content_ = value.toObject();
                         emit contentChanged();
                         emit stateChanged();
                     });
}
void DesktopViewModel::analysisChanged(const QJsonObject &data) {
    for (qsizetype i = 0; i < records_.size(); ++i) {
        auto record = records_[i].toObject();
        if (record.value("id") == data.value("id")) {
            record.insert("analysis", data.value("analysis"));
            records_[i] = record;
            break;
        }
    }
    emit libraryChanged();
    emit stateChanged();
}
bool DesktopViewModel::validText(const QString &text) {
    if (!state_.ready)
        return false;
    if (text.trimmed().isEmpty()) {
        emit failure("请先输入文本。");
        return false;
    }
    return true;
}
void DesktopViewModel::saveText(const QString &text) {
    if (!validText(text) || state_.saving)
        return;
    state_.saving = true;
    emit stateChanged();
    backend_.request("library/addText", {{"text", text}}, [this, text](const QJsonValue &, const QString &error) {
        state_.saving = false;
        emit stateChanged();
        if (!error.isEmpty()) {
            emit failure(error);
            return;
        }
        emit textAccepted(text);
        emit notice("文本已保存；临时 Agent 将独立生成概述。");
        refreshLibrary();
    });
}
void DesktopViewModel::ask(const QString &text) {
    if (!validText(text) || state_.agent != "ready" || state_.asking ||
        (!state_.voice.contains("screenSessionId") && state_.voice.value("state").toString("stopped") != "stopped"))
        return;
    state_.asking = true;
    const auto session = sessionRevision_;
    emit stateChanged();
    emit message("你", text);
    backend_.request(
        "chat/ask", {{"text", text}}, [this, text, session](const QJsonValue &value, const QString &error) {
            if (session != sessionRevision_)
                return;
            state_.asking = false;
            state_.progress.clear();
            emit stateChanged();
            if (!error.isEmpty()) {
                emit failure(error);
                return;
            }
            emit textAccepted(text);
            const auto answer = value.toObject();
            QStringList sources;
            for (const auto &source : answer.value("sources").toArray()) {
                const auto record = source.toObject();
                sources << "[资料 " + record.value("id").toString() + "] " + record.value("summary").toString();
            }
            emit message("Agent", answer.value("response").toString() + "\n\n本轮查阅：\n" +
                                      (sources.isEmpty() ? "没有选中资料" : sources.join('\n')));
        });
}
void DesktopViewModel::importImages(const QStringList &paths) {
    if (!state_.ready)
        return;
    pendingImages_.append(paths);
    importNextImage();
}
void DesktopViewModel::importNextImage() {
    if (importingImage_ || pendingImages_.isEmpty()) return;
    if (!state_.ready || state_.closing) {
        const auto remaining = pendingImages_;
        pendingImages_.clear();
        emit failure("以下图片尚未导入，请重新连接后重试：\n" + remaining.join('\n'));
        return;
    }
    importingImage_ = true;
    const auto path = pendingImages_.takeFirst();
    backend_.request("library/addImage", {{"path", path}}, [this, path](const QJsonValue &, const QString &error) {
        importingImage_ = false;
        if (!error.isEmpty()) emit failure("导入失败：" + path + "\n" + error);
        else emit notice("图片已保存：" + path);
        if (pendingImages_.isEmpty()) refreshLibrary();
        QTimer::singleShot(0, this, &DesktopViewModel::importNextImage);
    });
}
void DesktopViewModel::summarizeSelected() {
    if (!canSummarize())
        return;
    backend_.request("library/summarize",
                     {{"id", selectedId_}, {"force", selectedRecord().value("state").toString() == "ready"}},
                     [this](const QJsonValue &, const QString &error) {
                         if (!error.isEmpty())
                             emit failure(error);
                         else {
                             emit notice("概述已保存。");
                             refreshLibrary();
                         }
                     });
}
void DesktopViewModel::startAgent(const QJsonObject &draft) {
    if (!state_.ready || state_.closing || state_.starting || state_.asking || state_.agent == "stopping")
        return;
    QString error;
    const auto config = configuration(draft, error);
    if (!error.isEmpty()) {
        emit failure(error);
        return;
    }
    const auto revision = ++sessionRevision_;
    const auto eventRevision = agentEventRevision_;
    state_.starting = true;
    state_.agent = "starting";
    emit stateChanged();
    backend_.request("agent/start", {{"configuration", config}}, [this, revision, eventRevision](const QJsonValue &, const QString &error) {
        if (revision != sessionRevision_ || !state_.ready || state_.closing) return;
        state_.starting = false;
        if (eventRevision == agentEventRevision_ || state_.agent == "starting")
            state_.agent = error.isEmpty() ? "ready" : "stopped";
        emit stateChanged();
        if (!error.isEmpty())
            emit failure(error);
        else if (state_.agent == "ready")
            emit message("会话", "Agent 已就绪。提问时会查阅概述，并按需核对原件。");
    });
}
void DesktopViewModel::stopAgent() {
    if (!state_.ready || state_.closing || state_.agent == "stopping")
        return;
    const auto revision = ++sessionRevision_;
    const auto previous = state_.agent;
    const auto eventRevision = agentEventRevision_;
    state_.asking = false;
    state_.starting = false;
    state_.agent = "stopping";
    state_.progress.clear();
    emit stateChanged();
    backend_.request("agent/stop", {}, [this, revision, previous, eventRevision](const QJsonValue &, const QString &error) {
        if (revision != sessionRevision_ || !state_.ready || state_.closing) return;
        if (eventRevision == agentEventRevision_ || state_.agent == "stopping")
            state_.agent = error.isEmpty() ? "stopped" : previous;
        emit stateChanged();
        if (!error.isEmpty())
            emit failure(error);
    });
}
void DesktopViewModel::toggleVoice(const QString &screenSessionId) {
    if (!state_.ready || !state_.voice.value("supported").toBool() || state_.closing)
        return;
    const auto state = state_.voice.value("state").toString();
    if (state == "stopping" || (state == "stopped" && state_.asking && screenSessionId.isEmpty()) ||
        (state != "stopped" && state_.voice.value("screenSessionId").toString() != screenSessionId))
        return;
    const bool start = state == "stopped";
    const auto revision = ++voiceRevision_;
    const auto eventRevision = voiceEventRevision_;
    const auto previous = state_.voice;
    const QString pendingState = start ? "starting" : "stopping";
    state_.voice.insert("state", pendingState);
    if (start && !screenSessionId.isEmpty())
        state_.voice.insert("screenSessionId", screenSessionId);
    emit stateChanged();
    QJsonObject params;
    if (!screenSessionId.isEmpty())
        params.insert("screenSessionId", screenSessionId);
    else if (start && !selectedId_.isEmpty())
        params.insert("selectedId", selectedId_);
    backend_.request(start ? "voice/start" : "voice/stop", params,
                     [this, revision, eventRevision, previous, pendingState](const QJsonValue &value, const QString &error) {
                         if (revision != voiceRevision_ || !state_.ready || state_.closing)
                             return;
                         if (eventRevision == voiceEventRevision_ || state_.voice.value("state").toString() == pendingState)
                             state_.voice = error.isEmpty() ? value.toObject() : previous;
                         if (!error.isEmpty()) {
                             emit failure(error);
                         }
                         emit stateChanged();
                     });
}
void DesktopViewModel::updateReader(const QJsonObject &reader) {
    state_.readerConfigured = reader.value("configured").toBool();
    state_.readerConfiguration = reader.value("configuration").toObject();
    state_.readerProblem = reader.value("error").toString();
    state_.readerStatus =
        state_.readerConfigured ? "读图已配置 · 新资料自动生成概述" : "自动整理待配置 · 请在设置中选择读图工具";
    emit readerConfigurationChanged();
}
void DesktopViewModel::saveReader(const QJsonObject &draft) {
    if (!state_.ready || state_.readerSaving)
        return;
    QString error;
    auto config = configuration(draft, error);
    if (!error.isEmpty()) {
        emit failure(error);
        return;
    }
    config.insert("basePrompt", "");
    if (config.value("provider").toString() != "codex") {
        if (!usesApi(config.value("provider").toString()))
            config.remove("model");
        config.remove("reasoningEffort");
    }
    state_.readerSaving = true;
    emit stateChanged();
    backend_.request("reader/configure", {{"configuration", config}},
                     [this](const QJsonValue &value, const QString &error) {
                         state_.readerSaving = false;
                         if (!error.isEmpty())
                             emit failure(error);
                         else {
                             updateReader(value.toObject());
                             emit notice("读图设置已保存，正在自动重试本次失败的资料。");
                         }
                         emit stateChanged();
                     });
}
void DesktopViewModel::requestPermissions(const QString &kind) {
    if (!state_.ready)
        return;
    backend_.request(kind.isEmpty() ? "permissions/status" : "permissions/request",
                     kind.isEmpty() ? QJsonObject{} : QJsonObject{{"kind", kind}},
                     [this](const QJsonValue &value, const QString &error) {
                         if (!error.isEmpty())
                             emit failure(error);
                         else {
                             state_.permissions = value.toObject();
                             emit stateChanged();
                         }
                     });
}
void DesktopViewModel::capture() {
    if (!state_.ready || state_.closing || state_.capturing || !state_.permissions.value("captureSupported").toBool())
        return;
    const auto revision = ++captureRevision_;
    state_.capturing = true;
    emit stateChanged();
    emit captureVisibilityChanged(false);
    const auto delay = state_.permissions.value("captureMode").toString() == "interactive" ? 150 : 3000;
    QTimer::singleShot(delay, this, [this, revision] {
        if (revision != captureRevision_ || !state_.ready || state_.closing)
            return;
        backend_.request("capture", {}, [this, revision](const QJsonValue &, const QString &error) {
            if (revision != captureRevision_) return;
            finishCapture();
            emit stateChanged();
            if (!error.isEmpty())
                emit failure(error);
        });
    });
}
void DesktopViewModel::finishCapture() {
    ++captureRevision_;
    if (!state_.capturing) return;
    state_.capturing = false;
    emit captureVisibilityChanged(true);
}
void DesktopViewModel::prepareMemory() {
    if (!state_.ready || selectedId_.isEmpty())
        return;
    const auto revision = selectionRevision_;
    backend_.request("library/content", {{"id", selectedId_}},
                     [this, revision](const QJsonValue &value, const QString &error) {
                         if (revision != selectionRevision_ || state_.closing)
                             return;
                         if (!error.isEmpty())
                             emit failure(error);
                         else
                             emit sourceForMemory(value.toObject());
                     });
}
void DesktopViewModel::respond(const QJsonObject &response) {
    if (!interactions_.remove(response.value("id").toString()))
        return;
    backend_.request("interaction/respond", response);
}
void DesktopViewModel::shutdown() {
    if (state_.closing)
        return;
    state_.closing = true;
    ++sessionRevision_;
    finishCapture();
    emit stateChanged();
    backend_.shutdown();
}
void DesktopViewModel::handleEvent(const QString &name, const QJsonObject &data) {
    if (state_.closing || name == "screenTiming" || name == "screenFrame" ||
        name == "screenInput" || name == "screenInputResult")
        return;
    if (name == "libraryChanged") {
        refreshLibrary();
        return;
    }
    if (name == "analysisChanged") {
        analysisChanged(data);
        return;
    }
    if (name == "readerError")
        state_.readerProblem = data.value("message").toString();
    else if (name == "permissionsChanged")
        state_.permissions = data;
    else if (name == "agentState") {
        ++agentEventRevision_;
        state_.agent = data.value("state").toString();
    } else if (name == "voiceState") {
        ++voiceEventRevision_;
        state_.voice = data;
        if ((data.value("state").toString() == "stopped" || data.value("state").toString() == "waiting") && !state_.asking)
            state_.progress.clear();
    } else if (name == "voiceAnswer") {
        state_.progress.clear();
        emit message("语音问答 · Agent", data.value("response").toString());
    } else if (name == "status")
        emit notice(data.value("message").toString());
    else if (name == "warning")
        emit failure(data.value("message").toString());
    else if (name == "progress")
        state_.progress = data.value("text").toString();
    else if (name == "readerStatus") {
        state_.readerStatus = data.value("message").toString();
        emit notice(state_.readerStatus);
    } else if (name == "captured")
        emit notice("截图已保存 · 正在排队生成概述");
    else if (name == "screenshotResult") {
        const auto status = data.value("status").toString();
        if (status == "completed")
            state_.readerStatus = "截图概述文件已保存";
        else if (status == "failed")
            state_.readerStatus = "截图概述失败：" + data.value("error").toString();
        emit notice(state_.readerStatus);
    } else if (name == "interaction") {
        const auto id = data.value("id").toString();
        if (!interactions_.contains(id)) {
            interactions_.insert(id);
            emit interactionRequested(data);
        }
    } else if (name == "interactionCancelled") {
        for (const auto &id : data.value("ids").toArray()) {
            interactions_.remove(id.toString());
            emit interactionCancelled(id.toString());
        }
    }
    emit stateChanged();
}
