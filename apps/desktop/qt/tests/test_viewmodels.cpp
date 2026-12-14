#include "viewmodels/desktop_view_model.h"
#include "viewmodels/memory_view_model.h"
#include "viewmodels/screen_view_model.h"
#include "viewmodels/theme_view_model.h"
#include <QSignalSpy>
#include <QFile>
#include <QTemporaryDir>
#include <QtTest>

class FakeBackend final : public BackendGateway {
  public:
    struct Request {
        QString method;
        QJsonObject params;
        Reply reply;
    };
    QList<Request> pending;
    bool running = false;
    void start(const QString &, const QString &, bool, const QStringList &) override { running = true; }
    void request(const QString &method, const QJsonObject &params, Reply reply = {}) override {
        pending.append({method, params, reply});
    }
    void shutdown() override {
        running = false;
        emit stopped();
    }
    bool isRunning() const override { return running; }
    Request take(const QString &method) {
        for (qsizetype i = 0; i < pending.size(); ++i)
            if (pending[i].method == method)
                return pending.takeAt(i);
        qFatal("Missing request: %s", qPrintable(method));
    }
    void initialize() {
        running = true;
        emit connected({{"reader", QJsonObject{{"configured", true}}}});
    }
};

class ViewModelTests final : public QObject {
    Q_OBJECT
  private slots:
    void themeDefaultsToSystemAndManualChoiceSurvivesRestart() {
        QTemporaryDir directory;
        QSettings settings(directory.filePath("settings.ini"), QSettings::IniFormat);
        ThemeViewModel theme(settings, false);
        QCOMPARE(theme.mode(), ThemeViewModel::Mode::System);
        QVERIFY(!theme.dark());
        theme.setSystemDark(true);
        QVERIFY(theme.dark());
        theme.setMode(ThemeViewModel::Mode::Light);
        QVERIFY(!theme.dark());
        theme.setSystemDark(false);
        theme.setSystemDark(true);
        QVERIFY(!theme.dark());
        ThemeViewModel restarted(settings, true);
        QCOMPARE(restarted.mode(), ThemeViewModel::Mode::Light);
        QVERIFY(!restarted.dark());
        restarted.setMode(ThemeViewModel::Mode::System);
        QVERIFY(restarted.dark());
        restarted.setSystemDark(false);
        QVERIFY(!restarted.dark());
        settings.setValue("appearance/theme", "invalid");
        ThemeViewModel recovered(settings, true);
        QCOMPARE(recovered.mode(), ThemeViewModel::Mode::System);
    }
    void configurationRejectsInvalidArgumentsBeforeCallingBackend() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        QSignalSpy failure(&vm, &DesktopViewModel::failure);
        vm.startAgent({{"executable", "codex"}, {"arguments", "[1]"}});
        QCOMPARE(failure.size(), 1);
        QVERIFY(!vm.state().starting);
        for (const auto &request : backend.pending)
            QVERIFY(request.method != "agent/start");
    }
    void blankReaderModelLetsCodexUseTheDefault() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        vm.saveReader({{"provider", "codex"}, {"executable", "codex"},
                       {"arguments", R"(["app-server"])"}, {"model", "  "},
                       {"reasoningEffort", "medium"}});
        const auto config = backend.take("reader/configure").params.value("configuration").toObject();
        QVERIFY(!config.contains("model"));
        QCOMPARE(config.value("reasoningEffort").toString(), "medium");
    }
    void lateVoiceAndAgentRepliesPreserveNewerState() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        emit backend.eventReceived("voiceState", {{"supported", true}, {"state", "listening"}, {"screenSessionId", "screen"}});
        vm.toggleVoice("screen");
        auto stopVoice = backend.take("voice/stop");
        const QJsonObject resumed{{"supported", true}, {"state", "listening"}, {"screenSessionId", "screen"}};
        emit backend.eventReceived("voiceState", resumed);
        stopVoice.reply({}, "late stop error");
        QCOMPARE(vm.state().voice, resumed);
        QSignalSpy messages(&vm, &DesktopViewModel::message);
        vm.startAgent({{"executable", "codex"}, {"arguments", R"(["app-server"])"}});
        auto start = backend.take("agent/start");
        vm.stopAgent();
        emit backend.eventReceived("agentState", {{"state", "stopped"}});
        backend.take("agent/stop").reply({}, {});
        start.reply(QJsonObject{{"ready", true}}, {});
        QCOMPARE(vm.state().agent, "stopped");
        QVERIFY(!vm.state().starting);
        QVERIFY(messages.isEmpty());
    }
    void captureDisconnectRestoresVisibilityAndInvalidatesTimer() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        const auto permissions = QJsonObject{{"captureSupported", true}, {"captureMode", "interactive"}};
        emit backend.connected({{"permissions", permissions}});
        QSignalSpy visibility(&vm, &DesktopViewModel::captureVisibilityChanged);
        vm.capture();
        QCOMPARE(visibility.takeFirst().at(0).toBool(), false);
        emit backend.disconnected("disconnected");
        QVERIFY(!vm.state().capturing);
        QCOMPARE(visibility.takeFirst().at(0).toBool(), true);
        emit backend.connected({{"permissions", permissions}});
        vm.capture();
        QTest::qWait(200);
        backend.take("capture").reply({}, {});
        for (const auto &request : backend.pending) QVERIFY(request.method != "capture");
        QCOMPARE(visibility.size(), 2);
    }
    void screenStopFailureAllowsAnotherStop() {
        FakeBackend backend;
        ScreenViewModel vm(backend);
        backend.initialize();
        emit backend.eventReceived("screenState", {{"id", "screen"}, {"state", "sharing"}});
        vm.stop();
        QCOMPARE(vm.state(), "stopping");
        emit backend.eventReceived("screenState", {{"id", "screen"}, {"state", "sharing"}});
        QCOMPARE(vm.state(), "stopping");
        backend.take("screen/stop").reply({}, "stop failed");
        QCOMPARE(vm.state(), "sharing");
        QCOMPARE(vm.id(), "screen");
        QCOMPARE(vm.detail(), "stop failed");
        vm.stop();
        backend.take("screen/stop").reply({}, {});
        QCOMPARE(vm.state(), "stopped");
    }
    void screenTimingOnlyUpdatesTheActiveScreenPanel() {
        FakeBackend backend;
        DesktopViewModel desktop(backend, {}, {}, false, {});
        ScreenViewModel screen(backend);
        backend.initialize();
        emit backend.eventReceived("screenState", {{"id", "current"}, {"state", "starting"}});
        QSignalSpy timings(&screen, &ScreenViewModel::timing);
        QSignalSpy inputs(&screen, &ScreenViewModel::imageInput);
        QSignalSpy results(&screen, &ScreenViewModel::imageResult);
        QSignalSpy desktopChanges(&desktop, &DesktopViewModel::stateChanged);
        emit backend.eventReceived("screenTiming", {{"sessionId", "old"}, {"kind", "summary"}});
        QVERIFY(timings.isEmpty());
        emit backend.eventReceived("screenTiming", {{"sessionId", "current"}, {"kind", "sample"}});
        QCOMPARE(timings.size(), 1);
        emit backend.eventReceived("screenFrame", {{"sessionId", "current"}, {"id", 1}});
        emit backend.eventReceived("screenInput", {{"sessionId", "old"}, {"inputId", 1}});
        emit backend.eventReceived("screenInputResult", {{"sessionId", "old"}, {"inputId", 1}});
        QVERIFY(inputs.isEmpty() && results.isEmpty());
        emit backend.eventReceived("screenInput", {{"sessionId", "current"}, {"inputId", 1}});
        emit backend.eventReceived("screenInputResult", {{"sessionId", "current"}, {"inputId", 1}});
        QCOMPARE(inputs.size(), 1);
        QCOMPARE(results.size(), 1);
        QVERIFY(desktopChanges.isEmpty());
    }
    void uploadAndServerSettingsRejectOverlappingRequestsAndAlwaysReply() {
        FakeBackend backend;
        MemoryViewModel vm(backend);
        vm.initialize({{"server", QJsonObject{{"configured", true}, {"url", "https://first.example"}}}});
        const QJsonObject memory{{"id", "local"}, {"revision", 1}, {"status", "confirmed"}};
        vm.prepareUpload(memory);
        vm.prepareUpload(memory);
        auto prepare = backend.take("upload/prepare");
        for (const auto &request : backend.pending) QVERIFY(request.method != "upload/prepare");
        int replies = 0;
        vm.commitUpload("preview", [&replies](const QJsonValue &, const QString &error) {
            QVERIFY(!error.isEmpty()); ++replies;
        });
        QCOMPARE(replies, 1);
        prepare.reply(QJsonObject{{"id", "preview"}}, {});
        vm.commitUpload("preview", [&replies](const QJsonValue &, const QString &error) {
            QVERIFY(error.isEmpty()); ++replies;
        });
        vm.commitUpload("preview", [&replies](const QJsonValue &, const QString &error) {
            QVERIFY(!error.isEmpty()); ++replies;
        });
        backend.take("upload/commit").reply({}, {});
        QCOMPARE(replies, 3);
        vm.configureServer("https://second.example", "token", [&replies](const QJsonValue &, const QString &error) {
            QVERIFY(error.isEmpty()); ++replies;
        });
        vm.disconnectServer([&replies](const QJsonValue &, const QString &error) {
            QVERIFY(!error.isEmpty()); ++replies;
        });
        for (const auto &request : backend.pending) QVERIFY(request.method != "server/disconnect");
        backend.take("server/configure").reply(QJsonObject{{"configured", true}, {"url", "https://second.example"}}, {});
        QCOMPARE(vm.serverSettings().value("url").toString(), "https://second.example");
        vm.disconnectServer([&replies](const QJsonValue &, const QString &error) {
            QVERIFY(!error.isEmpty()); ++replies;
        });
        backend.take("server/disconnect").reply({}, "offline");
        QCOMPARE(vm.serverSettings().value("url").toString(), "https://second.example");
        vm.disconnectServer([&replies](const QJsonValue &, const QString &error) {
            QVERIFY(error.isEmpty()); ++replies;
        });
        backend.take("server/disconnect").reply(QJsonObject{}, {});
        QVERIFY(vm.serverSettings().isEmpty());
        QCOMPARE(replies, 7);
    }
    void screenVoiceQuestionsAndAnswersBelongToTheSharingSession() {
        FakeBackend backend;
        DesktopViewModel desktop(backend, "unused", "unused", false, {});
        ScreenViewModel screen(backend);
        backend.initialize();
        emit backend.eventReceived("screenState", {{"id", "sharing-id"}, {"state", "sharing"}});
        emit backend.eventReceived("voiceState", {{"state", "stopped"}, {"supported", true}});
        desktop.toggleVoice(screen.id());
        const auto request = backend.take("voice/start");
        QCOMPARE(request.params.value("screenSessionId").toString(), screen.id());
        QVERIFY(!request.params.contains("selectedId"));
        QSignalSpy messages(&screen, &ScreenViewModel::message);
        emit backend.eventReceived("screenVoiceTurn", {{"sessionId", "old"}, {"state", "asking"}, {"question", "旧问题"}});
        QVERIFY(messages.isEmpty());
        emit backend.eventReceived("screenVoiceTurn", {{"sessionId", screen.id()}, {"state", "asking"}, {"question", "看这里"}});
        QVERIFY(screen.asking());
        QSignalSpy progress(&screen, &ScreenViewModel::progress);
        emit backend.eventReceived("screenProgress", {{"sessionId", "old"}, {"text", "旧进度"}});
        QVERIFY(progress.isEmpty());
        emit backend.eventReceived("screenProgress", {{"sessionId", screen.id()}, {"text", "增量回复"}});
        QCOMPARE(progress.size(), 1);
        QCOMPARE(progress.at(0).at(0).toString(), "增量回复");
        emit backend.eventReceived("screenVoiceTurn", {{"sessionId", screen.id()}, {"state", "answered"},
                                   {"response", "答复"}, {"frameIds", QJsonArray{2}}});
        QVERIFY(!screen.asking());
        QVERIFY(progress.last().at(0).toString().isEmpty());
        QCOMPARE(messages.size(), 2);
        QCOMPARE(messages.at(0).at(1).toString(), "看这里");
        QVERIFY(messages.at(1).at(0).toString().contains("#2"));
        QCOMPARE(messages.at(1).at(1).toString(), "答复");
        desktop.toggleVoice(screen.id());
        QCOMPARE(backend.take("voice/stop").params.value("screenSessionId").toString(), screen.id());
    }
    void staleScreenAnswerCannotCompleteTheNewSessionQuestion() {
        FakeBackend backend;
        ScreenViewModel vm(backend);
        backend.initialize();
        emit backend.eventReceived("screenState", {{"id", "a"}, {"state", "sharing"}});
        vm.ask("first");
        auto previous = backend.take("screen/ask");
        emit backend.eventReceived("screenState", {{"id", "b"}, {"state", "sharing"}});
        QVERIFY(!vm.asking());
        vm.ask("second");
        QSignalSpy messages(&vm, &ScreenViewModel::message);
        previous.reply(QJsonObject{{"response", "obsolete"}}, {});
        QVERIFY(messages.isEmpty());
        QVERIFY(vm.asking());
        QSignalSpy progress(&vm, &ScreenViewModel::progress);
        backend.take("screen/ask").reply({}, "failed");
        QVERIFY(!vm.asking());
        QCOMPARE(progress.count(), 1);
        QVERIFY(progress.first().at(0).toString().isEmpty());
    }
    void staleSelectionsAndDisconnectedRepliesCannotReplaceCurrentContent() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        backend.take("library/list").reply(QJsonArray{QJsonObject{{"id", "a"}}, QJsonObject{{"id", "b"}}}, {});
        vm.selectSource("a");
        emit backend.eventReceived("voiceState", {{"state", "stopped"}, {"supported", true}});
        vm.toggleVoice();
        QCOMPARE(backend.take("voice/start").params.value("selectedId").toString(), "a");
        const auto first = backend.take("library/content");
        vm.selectSource("b");
        const auto second = backend.take("library/content");
        second.reply(QJsonObject{{"text", "B"}}, {});
        first.reply(QJsonObject{{"text", "A"}}, {});
        QCOMPARE(vm.content().value("text").toString(), "B");
        QCOMPARE(backend.take("voice/selectSource").params.value("selectedId").toString(), "b");
        vm.selectSource({});
        QVERIFY(backend.take("voice/selectSource").params.value("selectedId").isNull());
        vm.selectSource("a");
        const auto late = backend.take("library/content");
        emit backend.disconnected("offline");
        late.reply(QJsonObject{{"text", "late"}}, {});
        QVERIFY(vm.content().isEmpty());
        QVERIFY(!vm.state().ready);
    }
    void filteringClearsHiddenSelectionAndAnalysisEventsUpdateCommands() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        backend.take("library/list")
            .reply(QJsonArray{QJsonObject{{"id", "a"}, {"source", "Design"}, {"state", "pending"}}}, {});
        vm.selectSource("a");
        QVERIFY(vm.canSummarize());
        emit backend.eventReceived("analysisChanged", {{"id", "a"}, {"analysis", QJsonObject{{"stage", "analyzing"}}}});
        QVERIFY(!vm.canSummarize());
        QVERIFY(vm.analysisDescription().contains("分析中"));
        emit backend.disconnected("offline");
        QCOMPARE(DesktopViewModel::stage(vm.selectedRecord()), "interrupted");
        vm.setQuery("unmatched");
        QVERIFY(vm.selectedId().isEmpty());
        QVERIFY(vm.visibleRecords().isEmpty());
        vm.setQuery("design");
        QCOMPARE(vm.visibleRecords().size(), 1);
    }
    void duplicateSubmissionsAndOldSessionsAreGuarded() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        emit backend.eventReceived("agentState", {{"state", "ready"}});
        QSignalSpy messages(&vm, &DesktopViewModel::message);
        vm.ask("first");
        vm.ask("second");
        QCOMPARE(messages.size(), 1);
        QVERIFY(vm.state().asking);
        const auto reply = backend.take("chat/ask");
        vm.stopAgent();
        reply.reply(QJsonObject{{"response", "expired"}}, {});
        QCOMPARE(messages.size(), 1);
        QVERIFY(!vm.state().asking);
    }
    void uploadRequiresConfirmedMemoryAndDoesNotCommitDuringPreview() {
        FakeBackend backend;
        MemoryViewModel vm(backend);
        vm.initialize({{"server", QJsonObject{{"configured", true}}}});
        const QJsonObject proposed{{"id", "a"}, {"revision", 1}, {"status", "proposed"}};
        QVERIFY(!vm.canUpload(proposed, true));
        QVERIFY(!vm.canUpload(proposed, false));
        auto confirmed = proposed;
        confirmed.insert("status", "confirmed");
        QVERIFY(vm.canUpload(confirmed, true));
        vm.prepareUpload(confirmed);
        QVERIFY(vm.uploading());
        vm.prepareUpload(confirmed);
        QSignalSpy prepared(&vm, &MemoryViewModel::uploadPrepared);
        backend.take("upload/prepare").reply(QJsonObject{{"id", "snapshot"}}, {});
        QCOMPARE(prepared.size(), 1);
        QVERIFY(!vm.uploading());
        for (const auto &request : backend.pending)
            QVERIFY(request.method != "upload/commit");
        vm.commitUpload("snapshot", [](const QJsonValue &, const QString &) {});
        QCOMPARE(backend.take("upload/commit").params.value("id").toString(), "snapshot");
    }
    void uploadPreviewContainsOriginalTextAndRefusesUnreadableAttachments() {
        FakeBackend backend;
        MemoryViewModel vm(backend);
        vm.initialize({{"server", QJsonObject{{"configured", true}}}});
        QTemporaryDir directory;
        QFile original(directory.filePath("original.txt"));
        QVERIFY(original.open(QIODevice::WriteOnly));
        original.write("original text");
        original.close();
        const QJsonObject memory{{"id", "a"}, {"revision", 1}, {"status", "confirmed"}};
        QSignalSpy prepared(&vm, &MemoryViewModel::uploadPrepared);
        QSignalSpy messages(&vm, &MemoryViewModel::message);
        vm.prepareUpload(memory);
        backend.take("upload/prepare")
            .reply(QJsonObject{{"id", "snapshot"},
                               {"attachment", QJsonObject{{"mimeType", "text/plain"}, {"path", original.fileName()}}}},
                   {});
        QCOMPARE(prepared.size(), 1);
        QCOMPARE(prepared.takeFirst()[0].toJsonObject().value("attachmentText").toString(), "original text");
        QVERIFY(original.remove());
        vm.prepareUpload(memory);
        backend.take("upload/prepare")
            .reply(QJsonObject{{"id", "snapshot"},
                               {"attachment", QJsonObject{{"mimeType", "text/plain"}, {"path", original.fileName()}}}},
                   {});
        QCOMPARE(prepared.size(), 0);
        QCOMPARE(messages.size(), 1);
    }
    void batchImageImportProcessesEverySelectedFileWithoutFloodingTheBackend() {
        FakeBackend backend;
        DesktopViewModel vm(backend, "unused", "unused", false, {});
        backend.initialize();
        QSignalSpy failures(&vm, &DesktopViewModel::failure);
        QStringList paths;
        for (int i = 0; i < 100; ++i) paths.append(QString("/synthetic/%1.png").arg(i));
        vm.importImages(paths);
        for (int i = 0; i < paths.size(); ++i) {
            int imports = 0;
            for (const auto &request : backend.pending) if (request.method == "library/addImage") ++imports;
            QCOMPARE(imports, 1);
            const auto request = backend.take("library/addImage");
            QCOMPARE(request.params.value("path").toString(), paths[i]);
            request.reply({}, i == 10 ? "synthetic decode failure" : QString());
            QCoreApplication::processEvents();
        }
        QCOMPARE(failures.size(), 1);
        QVERIFY(failures[0][0].toString().contains(paths[10]));
    }
    void changingSelectionDropsPendingOriginalAndValidatesEdits() {
        FakeBackend backend;
        MemoryViewModel vm(backend);
        vm.initialize({});
        QSignalSpy loaded(&vm, &MemoryViewModel::originalLoaded);
        vm.select({{"id", "a"}, {"sourceId", "source-a"}}, true);
        vm.loadOriginal();
        const auto original = backend.take("library/content");
        vm.select({{"id", "b"}}, true);
        original.reply(QJsonObject{{"text", "old"}}, {});
        QCOMPARE(loaded.size(), 0);
        QString failure;
        vm.save({{"title", ""}}, {}, {}, [&failure](const QJsonValue &, const QString &error) { failure = error; });
        QVERIFY(!failure.isEmpty());
        for (const auto &request : backend.pending)
            QVERIFY(request.method != "memory/save");
    }
};
QTEST_GUILESS_MAIN(ViewModelTests)
#include "test_viewmodels.moc"
