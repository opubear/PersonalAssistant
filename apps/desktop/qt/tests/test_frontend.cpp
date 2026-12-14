#include "main_window.h"
#include "ui_theme.h"
#include "viewmodels/theme_view_model.h"
#include <QSettings>
#include "image_preview.h"
#include "memory_panel.h"
#include "screen_panel.h"
#include "screen_input_view.h"
#include "viewmodels/screen_view_model.h"
#include <QAction>
#include <QFileInfo>
#include <QFile>
#include <QJsonDocument>
#include <QStandardPaths>
#include <QDialog>
#include <QDialogButtonBox>
#include <QComboBox>
#include <QTextBrowser>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QPainter>
#include <QLineEdit>
#include <QLabel>
#include <QListWidget>
#include <QDoubleSpinBox>
#include <QSpinBox>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QTreeWidget>
#include <QtTest>
#include <QTabWidget>
#include <QTcpServer>
#include <QHostAddress>
#include <QMenu>
#include <QSystemTrayIcon>
#include <QScrollArea>
#include <QTimer>
#include <QRandomGenerator>

class DeferredFrontendBackend final : public BackendGateway {
public:
    QList<QPair<QString, Reply>> pending;
    QJsonObject screenStartOptions;
    void start(const QString &, const QString &, bool, const QStringList &) override {}
    void request(const QString &method, const QJsonObject &params, Reply reply) override {
        if (method == "screen/start") screenStartOptions = params;
        if (method == "memory/list") { if (reply) reply(QJsonArray{}, {}); }
        else pending.append({method, std::move(reply)});
    }
    void shutdown() override {}
    bool isRunning() const override { return true; }
};

class FrontendTests : public QObject {
    Q_OBJECT
    QTemporaryDir commands_;
    QByteArray originalPath_;
    QString service() const { return qEnvironmentVariable("QIYI_TEST_BACKEND"); }
private slots:
    void initTestCase() {
        QCoreApplication::setOrganizationName("QiyiTests");
        QSettings::setDefaultFormat(QSettings::IniFormat);
        QSettings::setPath(QSettings::IniFormat, QSettings::UserScope, commands_.path());
        QiyiUi::applyTheme(*qApp);
        originalPath_ = qgetenv("PATH");
        const auto fake = QFINDTESTDATA("fake_codex.py");
        QVERIFY(!fake.isEmpty());
        QFile command(commands_.filePath("codex"));
        QVERIFY(command.open(QIODevice::WriteOnly));
        command.write("#!" + QStandardPaths::findExecutable("python3").toUtf8() + "\nimport runpy\nrunpy.run_path(" +
                      QJsonDocument(QJsonArray{fake}).toJson(QJsonDocument::Compact) + "[0], run_name='__main__')\n");
        command.close();
        QVERIFY(command.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner));
        qputenv("PATH", commands_.path().toUtf8() + QDir::listSeparator().toLatin1() + originalPath_);
    }
    void cleanupTestCase() { qputenv("PATH", originalPath_); }

    void screenImageDescriptionsFollowTheirOwnUpload() {
        QTemporaryDir directory;
        const auto path = directory.filePath("image.png");
        QImage png(32, 24, QImage::Format_RGB32);
        png.fill(Qt::green);
        QVERIFY(png.save(path));
        ScreenInputView view;
        auto *history = view.findChild<QListWidget *>("screenFrames");
        auto *description = view.findChild<QPlainTextEdit *>("screenInputDescription");
        const auto add = [&](int id) {
            view.addInput({{"inputId", id}, {"source", "reader"},
                           {"images", QJsonArray{QJsonObject{{"frameId", id}, {"path", path}}}}});
        };
        add(1);
        add(2);
        view.setResult({{"inputId", 1}, {"description", "<第一帧>"}});
        QCOMPARE(description->toPlainText(), "正在读图…");
        history->setCurrentRow(0);
        QCOMPARE(description->toPlainText(), "<第一帧>");
        view.setResult({{"inputId", 2}, {"error", "连接已断开"}});
        add(3);
        QCOMPARE(description->toPlainText(), "<第一帧>");
        history->setCurrentRow(1);
        QVERIFY(description->toPlainText().contains("连接已断开"));
        add(4);
        add(5);
        QCOMPARE(history->count(), 4);
        QVERIFY(description->toPlainText().contains("连接已断开"));
        view.setResult({{"inputId", 1}, {"description", "过期"}});
        view.clear();
        view.setResult({{"inputId", 2}, {"description", "过期"}});
        QCOMPARE(history->count(), 0);
        QVERIFY(description->toPlainText().isEmpty());
    }

    void screenStartFailureRetainsStrategyUntilTheSessionEnds() {
        BackendClient backend;
        DesktopViewModel desktop(backend, {}, {}, false, {});
        ScreenViewModel model(backend);
        ScreenPanel panel(model, desktop);
        emit backend.connected({});
        auto *context = panel.findChild<QComboBox *>("screenContext");
        auto *toggle = panel.findChild<QPushButton *>("screenToggle");
        context->setCurrentIndex(1);
        toggle->click(); // This gateway has no process, so screen/start fails.
        QCOMPARE(model.state(), "stopped");
        QCOMPARE(context->currentData().toString(), "direct");
        emit backend.connected({});
        QCOMPARE(context->currentData().toString(), "direct");
        emit backend.eventReceived("screenState", {{"id", "screen"}, {"state", "sharing"}});
        toggle->click();
        QVERIFY(toggle->isEnabled());
        QCOMPARE(model.state(), "sharing");
        emit backend.eventReceived("screenState", {{"id", "screen"}, {"state", "stopped"}});
        QCOMPARE(context->currentData().toString(), "summary");
    }

    void incrementalScreenUploadsExposeTheConfiguredCadence() {
        DeferredFrontendBackend backend;
        DesktopViewModel desktop(backend, {}, {}, false, {});
        ScreenViewModel model(backend);
        ScreenPanel panel(model, desktop);
        emit backend.connected({});
        auto *context = panel.findChild<QComboBox *>("screenContext");
        auto *cadence = panel.findChild<QSpinBox *>("screenFullFrameInterval");
        QVERIFY(cadence && cadence->isHidden());
        QCOMPARE(cadence->value(), 5);
        context->setCurrentIndex(context->findData("incremental"));
        QVERIFY(!cadence->isHidden());
        cadence->setValue(3);
        panel.findChild<QPushButton *>("screenToggle")->click();
        QCOMPARE(backend.screenStartOptions.value("context").toString(), "incremental");
        QCOMPARE(backend.screenStartOptions.value("fullFrameInterval").toInt(), 3);
        QVERIFY(!cadence->isEnabled());
        emit backend.eventReceived("screenState", {{"id", "session"}, {"state", "sharing"}});
        emit backend.eventReceived("screenTiming", {{"sessionId", "session"}, {"kind", "summary"},
            {"frameId", 2}, {"uploadKind", "regions"},
            {"regions", QJsonArray{QJsonObject{{"x", 20}, {"y", 40}, {"width", 30}, {"height", 10}}}}});
        QVERIFY(panel.findChild<QPlainTextEdit *>("screenTimingLog")->toPlainText().contains("(20, 40) 30×10"));
        emit backend.eventReceived("screenState", {{"id", "session"}, {"state", "stopped"}});
        QCOMPARE(context->currentData().toString(), "summary");
        QVERIFY(cadence->isHidden());
        QSettings().remove("screen/fullFrameInterval");
    }

    void closeWhileBackendIsStartingCompletesAsynchronously() {
        QTemporaryDir directory;
        QFile script(directory.filePath("idle.py"));
        QVERIFY(script.open(QIODevice::WriteOnly));
        script.write("import sys\nsys.stdin.read()\n");
        script.close();
        BackendClient backend;
        QSignalSpy stopped(&backend, &BackendClient::stopped);
        QSignalSpy connected(&backend, &BackendClient::connected);
        backend.start(QStandardPaths::findExecutable("python3"), directory.path(), false, {script.fileName()});
        QVERIFY(backend.isRunning());
        backend.shutdown();
        QVERIFY(stopped.isEmpty());
        QTRY_COMPARE_WITH_TIMEOUT(stopped.size(), 1, 2000);
        QVERIFY(connected.isEmpty());
    }
    void disconnectedCaptureImmediatelyRestoresWindow() {
        MainWindow window({}, {}, false);
        auto *backend = window.findChild<BackendClient *>();
        auto *capture = window.findChild<QPushButton *>("captureButton");
        const QJsonObject initial{{"permissions", QJsonObject{{"captureSupported", true}, {"captureMode", "focusedWindow"}}}};
        window.show();
        emit backend->connected(initial);
        QVERIFY(capture->isEnabled());
        capture->click();
        QVERIFY(!window.isVisible());
        emit backend->disconnected("test disconnect");
        QVERIFY(window.isVisible());
        emit backend->connected(initial);
        QVERIFY(capture->isEnabled());
        window.hide();
        capture->click();
        emit backend->disconnected("test disconnect");
        QVERIFY(!window.isVisible());
    }
    void screenVoiceShowsReplyAndMuteOnlyForItsActiveSession() {
        BackendClient backend;
        DesktopViewModel desktop(backend, {}, {}, false, {});
        ScreenViewModel model(backend);
        ScreenPanel panel(model, desktop);
        emit backend.connected({});
        emit backend.eventReceived("screenState", {{"id", "screen"}, {"state", "sharing"}});
        QJsonObject voice{{"supported", true}, {"state", "connecting"}, {"screenSessionId", "screen"}};
        auto *status = panel.findChild<QLabel *>("screenVoiceStatus");
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(status->text().contains("正在连接"));
        voice.insert("state", "listening");
        voice.insert("progress", "audioSubmitted");
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(status->text().contains("等待回复"));
        voice.insert("continuousInput", true);
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(status->text().contains("正在收音"));
        voice.insert("progress", "inputRecognized");
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(!status->text().contains("正在收音"));
        voice.insert("progress", "replyAudioReceived");
        voice.insert("replyAudio", QJsonObject{{"durationMs", 2000}, {"peakDbfs", -12}});
        voice.insert("outputSilenced", true);
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(status->text().contains("已收到回复音频"));
        QVERIFY(status->text().contains("2.00 秒"));
        QVERIFY(status->text().contains("静音"));
        voice.remove("outputSilenced");
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(!status->text().contains("静音"));
        emit backend.eventReceived("screenVoiceTurn", {{"sessionId", "screen"}, {"state", "asking"}, {"question", "正在说的问题"}});
        emit backend.eventReceived("screenVoiceTurn", {{"sessionId", "screen"}, {"state", "answered"}, {"response", "当前回答"}});
        const auto transcript = panel.findChild<QTextBrowser *>("screenTranscript")->toPlainText();
        QVERIFY(transcript.indexOf("正在说的问题") < transcript.indexOf("当前回答"));
        emit backend.eventReceived("voiceState", {{"supported", true}, {"state", "stopped"}});
        QVERIFY(status->text().isEmpty());
        emit backend.eventReceived("screenState", {{"id", "new-screen"}, {"state", "sharing"}});
        emit backend.eventReceived("voiceState", voice);
        QVERIFY(!status->text().contains("回复音频"));
    }
    void backendAdvertisesReaderDefaultsAndProviderOptions() {
        MainWindow window({}, {}, false);
        auto *backend = window.findChild<BackendClient *>();
        auto *provider = window.findChild<QComboBox *>("readerProvider");
        auto *model = window.findChild<QLineEdit *>("readerModel");
        auto *effort = window.findChild<QComboBox *>("readerReasoningEffort");
        const QJsonObject config{{"provider", "codex"}, {"executable", "codex"}, {"arguments", QJsonArray{"app-server"}}};
        emit backend->connected({{"reader", QJsonObject{{"configured", true}, {"configuration", config}}},
                                 {"agentProviders", QJsonArray{"codex", "openai", "deepseek", "pi", "dsh"}},
                                 {"readerDefaults", QJsonObject{{"model", "synthetic-default"}, {"reasoningEffort", "high"}}}});
        QCOMPARE(provider->count(), 5);
        QCOMPARE(model->text(), "synthetic-default");
        QCOMPARE(effort->currentData().toString(), "high");
        provider->setCurrentText("pi");
        QVERIFY(model->text().isEmpty());
        QVERIFY(!model->isEnabled());
        provider->setCurrentText("codex");
        QCOMPARE(model->text(), "synthetic-default");
    }
    void largePreviewRunsAsynchronouslyAndKeepsScaledDimensions() {
        QTemporaryDir directory;
        const auto path = directory.filePath("large.png");
        QImage input(2500, 2500, QImage::Format_RGB888);
        QRandomGenerator generator(42);
        for (int y = 0; y < input.height(); ++y)
            generator.fillRange(reinterpret_cast<quint32 *>(input.scanLine(y)), input.bytesPerLine() / 4);
        QVERIFY(input.save(path));
        const auto bytes = QFileInfo(path).size();
        QVERIFY(bytes > 17 * 1024 * 1024 && bytes < 20 * 1024 * 1024);
        QImage decoded;
        QString error;
        bool complete = false;
        QElapsedTimer elapsed;
        elapsed.start();
        loadPreviewImage(this, path, {}, {600, 240}, [&](const QImage &result, const QString &detail) {
            decoded = result; error = detail; complete = true;
        });
        QVERIFY(!complete);
        QTRY_VERIFY_WITH_TIMEOUT(complete, 3000);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        QCOMPARE(decoded.size(), QSize(240, 240));
        qInfo() << "preview bytes" << bytes << "elapsed ms" << elapsed.elapsed();
    }
    void thinScreenshotRetainsOnePixelInPreview() {
        QTemporaryDir directory;
        const auto path = directory.filePath("thin.png");
        QImage input(1, 2000, QImage::Format_RGB32);
        input.fill(Qt::green);
        QVERIFY(input.save(path));
        QSize decoded;
        loadPreviewImage(this, path, {}, {240, 240}, [&](const QImage &image, const QString &) {
            decoded = image.size();
        });
        QTRY_COMPARE(decoded, QSize(1, 240));
    }
    void longConversationAndIdleAnalysisStayBounded() {
        MainWindow window({}, {}, false);
        window.show();
        auto *backend = window.findChild<BackendClient *>();
        auto *timer = window.findChild<QTimer *>("analysisTimer");
        auto *transcript = window.findChild<QTextBrowser *>("transcript");
        emit backend->connected({});
        QVERIFY(!timer->isActive());
        QElapsedTimer elapsed;
        elapsed.start();
        const QString reply(9000, 'a');
        for (int i = 0; i < 75; ++i)
            emit backend->eventReceived("voiceAnswer", {{"response", reply + QString::number(i)}});
        QVERIFY(transcript->document()->characterCount() <= 512 * 1024);
        QVERIFY(transcript->toPlainText().contains(reply + "74"));
        QVERIFY(!transcript->toPlainText().contains(reply + "0"));
        window.showMinimized();
        QVERIFY(!timer->isActive());
        qInfo() << "rendered 75 replies in ms" << elapsed.elapsed()
                << "retained characters" << transcript->document()->characterCount();
    }
    void uploadAndServerDialogsRestoreControlsOnFailureOrBusy() {
        DeferredFrontendBackend backend;
        MemoryViewModel vm(backend);
        MemoryPanel panel(&vm);
        vm.initialize({{"server", QJsonObject{{"configured", true}, {"url", "https://old.example"}}}});
        panel.show();
        emit vm.uploadPrepared({{"id", "first-preview"}});
        auto *first = panel.findChild<QDialog *>("uploadPreview");
        emit vm.uploadPrepared({{"id", "second-preview"}});
        auto *second = panel.findChildren<QDialog *>("uploadPreview").last();
        QVERIFY(first != second);
        auto *firstButtons = first->findChild<QDialogButtonBox *>();
        auto *secondButtons = second->findChild<QDialogButtonBox *>();
        firstButtons->button(QDialogButtonBox::Ok)->click();
        QCOMPARE(backend.pending.size(), 1);
        QVERIFY(!firstButtons->isEnabled());
        secondButtons->button(QDialogButtonBox::Ok)->click();
        QCOMPARE(backend.pending.size(), 1);
        QVERIFY(secondButtons->isEnabled());
        backend.pending.takeFirst().second({}, "fake failure");
        QVERIFY(firstButtons->isEnabled());
        QVERIFY(first->isVisible());
        first->reject();
        secondButtons->button(QDialogButtonBox::Ok)->click();
        QCOMPARE(backend.pending.size(), 1);
        backend.pending.takeFirst().second({}, {});
        QTRY_VERIFY(panel.findChildren<QDialog *>("uploadPreview").isEmpty());
        panel.findChild<QPushButton *>("serverSettingsButton")->click();
        auto *settings = panel.findChild<QDialog *>("serverConnectionDialog");
        auto *save = settings->findChild<QDialogButtonBox *>()->button(QDialogButtonBox::Save);
        auto *disconnect = settings->findChild<QPushButton *>("serverDisconnectButton");
        settings->findChild<QLineEdit *>("serverUrl")->setText("https://new.example");
        save->click();
        QVERIFY(!save->isEnabled());
        QVERIFY(!disconnect->isEnabled());
        disconnect->click();
        QCOMPARE(backend.pending.size(), 1);
        QCOMPARE(backend.pending.first().first, "server/configure");
        backend.pending.takeFirst().second({}, "fake failure");
        QVERIFY(save->isEnabled());
        QVERIFY(disconnect->isEnabled());
        save->click();
        backend.pending.takeFirst().second(QJsonObject{{"configured", true}, {"url", "https://new.example"}}, {});
        QCOMPARE(vm.serverSettings().value("url").toString(), "https://new.example");
        QTRY_VERIFY(!panel.findChild<QDialog *>("serverConnectionDialog"));
    }

    void undecodableOriginalCannotBeConfirmedForUpload() {
        QTemporaryDir directory;
        const auto path = directory.filePath("truncated.png");
        QFile file(path); QVERIFY(file.open(QIODevice::WriteOnly));
        file.write(QByteArray::fromHex("89504e470d0a1a0a")); file.close();
        BackendClient backend;
        MemoryViewModel vm(backend);
        MemoryPanel panel(&vm);
        QSignalSpy errors(&panel, &MemoryPanel::message);
        emit vm.uploadPrepared({{"id", "synthetic-upload"}, {"attachment", QJsonObject{{"path", path}, {"mimeType", "image/png"}}}});
        QTRY_COMPARE(errors.size(), 1);
        QVERIFY(errors[0][0].toString().contains("无法预览关联图片"));
        QTRY_VERIFY(!panel.findChild<QDialog *>("uploadPreview"));
    }

    void platformCapabilitiesDriveCaptureAndPermissionControls_data() {
        QTest::addColumn<QJsonObject>("permissions");
        QTest::addColumn<bool>("systemSettings");
        QTest::addColumn<QString>("buttonText");
        QTest::newRow("Wayland") << QJsonObject{{"platform", "Linux"}, {"captureSupported", true},
            {"captureMode", "interactive"}, {"permissionMode", "onCapture"}, {"message", "由系统选择器授权"}}
            << false << QString("选择窗口或区域…");
        QTest::newRow("X11") << QJsonObject{{"platform", "Linux"}, {"captureSupported", true},
            {"captureMode", "focusedWindow"}, {"permissionMode", "none"}} << false << QString("截取窗口 · 3 秒");
        QTest::newRow("Wayland-active-window") << QJsonObject{{"platform", "Linux"}, {"captureSupported", true},
            {"captureMode", "focusedWindow"}, {"permissionMode", "onCapture"}} << false << QString("截取窗口 · 3 秒");
        QTest::newRow("macOS") << QJsonObject{{"platform", "macOS"}, {"captureSupported", true},
            {"captureMode", "focusedWindow"}, {"permissionMode", "systemSettings"}} << true << QString("截取窗口 · 3 秒");
    }

    void platformCapabilitiesDriveCaptureAndPermissionControls() {
        QFETCH(QJsonObject, permissions);
        QFETCH(bool, systemSettings);
        QFETCH(QString, buttonText);
        QTemporaryDir directory;
        QFile configuration(directory.filePath("permissions.json"));
        QVERIFY(configuration.open(QIODevice::WriteOnly));
        configuration.write(QJsonDocument(permissions).toJson()); configuration.close();
        QFile backend(directory.filePath("backend.py"));
        QVERIFY(backend.open(QIODevice::WriteOnly));
        backend.write(R"PY(import json, pathlib, sys
permissions = json.loads(pathlib.Path(__file__).with_name('permissions.json').read_text())
for line in sys.stdin:
    request = json.loads(line)
    if request['method'] == 'shutdown': break
    result = {'protocolVersion': 1, 'permissions': permissions} if request['method'] == 'initialize' else []
    print(json.dumps({'id': request['id'], 'result': result}), flush=True)
)PY");
        backend.close();
        MainWindow window(QStandardPaths::findExecutable("python3"), directory.path(), false, nullptr, {backend.fileName()});
        window.show(); window.connectBackend();
        auto capture = window.findChild<QPushButton *>("captureButton");
        QTRY_VERIFY(capture->isEnabled());
        QCOMPARE(capture->text(), buttonText);
        QCOMPARE(!window.findChild<QPushButton *>("accessibilityPermissionButton")->isHidden(), systemSettings);
        QCOMPARE(!window.findChild<QPushButton *>("screenCapturePermissionButton")->isHidden(), systemSettings);
        window.close();
    }

#ifdef Q_OS_LINUX
    void screenSharingChatUsesChangedFramesThroughDesktopBackend() {
        const auto entry = qEnvironmentVariable("QIYI_DESKTOP_ENTRY");
        if (entry.isEmpty()) QSKIP("Set desktop integration paths");
        QTemporaryDir directory;
        const auto python = QStandardPaths::findExecutable("python3");
        QImage sample(32, 32, QImage::Format_RGB32);
        sample.fill(Qt::blue);
        QVERIFY(sample.save(directory.filePath("test.png")));
        QFile helper(directory.filePath("platform"));
        QVERIFY(helper.open(QIODevice::WriteOnly));
        helper.write("#!" + python.toUtf8() + "\n");
        helper.write(R"PY(import base64, json, pathlib, sys
if sys.argv[1:] == ["share-screen"]:
    for line in sys.stdin:
        request = json.loads(line)
        assert request["method"] == "frame"
        pixels = pathlib.Path(__file__).with_name("test.png").read_bytes()
        print(json.dumps({"id": request["id"], "result": {"png": base64.b64encode(pixels).decode()}}), flush=True)
else:
    print(json.dumps({"platform": "Linux", "captureBackend": "x11"}))
)PY");
        helper.close();
        QVERIFY(helper.setPermissions(QFileDevice::ReadOwner | QFileDevice::ExeOwner));
        QFile launcher(directory.filePath("capture-service"));
        QVERIFY(launcher.open(QIODevice::WriteOnly));
        launcher.write("#!" + python.toUtf8() + "\nimport os, sys\nos.environ['XDG_SESSION_TYPE'] = 'x11'\nargs = ");
        const auto serviceJs = QFileInfo(entry).dir().filePath("capture-service.js");
        launcher.write(QJsonDocument(QJsonArray{QStandardPaths::findExecutable("node"), serviceJs,
                                                 "--platform-helper", helper.fileName()}).toJson(QJsonDocument::Compact));
        launcher.write("\nos.execv(args[0], args + sys.argv[1:])\n");
        launcher.close();
        QVERIFY(launcher.setPermissions(QFileDevice::ReadOwner | QFileDevice::ExeOwner));

        MainWindow window(QStandardPaths::findExecutable("node"), directory.path(), false, nullptr,
                          {entry, "--capture-backend", launcher.fileName(), "--local-directory", directory.filePath("local")});
        window.show();
        window.connectBackend();
        QTest::mouseClick(window.findChild<QPushButton *>("screenNavigation"), Qt::LeftButton);
        auto *toggle = window.findChild<QPushButton *>("screenToggle");
        auto *send = window.findChild<QPushButton *>("screenAsk");
        auto *frames = window.findChild<QListWidget *>("screenFrames");
        auto *images = window.findChild<QListWidget *>("screenInputImages");
        auto *description = window.findChild<QPlainTextEdit *>("screenInputDescription");
        auto *timings = window.findChild<QPlainTextEdit *>("screenTimingLog");
        auto *input = window.findChild<QPlainTextEdit *>("screenInput");
        QTRY_VERIFY(toggle->isEnabled() && toggle->isVisible());
        auto *screenVoice = window.findChild<QPushButton *>("screenVoiceButton");
        QVERIFY(screenVoice && !screenVoice->isEnabled());
        QCOMPARE(window.findChild<QDoubleSpinBox *>("screenInterval")->value(), 1.0);
        QCOMPARE(window.findChild<QComboBox *>("screenContext")->currentData().toString(), "summary");
        QTest::mouseClick(toggle, Qt::LeftButton);
        QTRY_COMPARE_WITH_TIMEOUT(frames->count(), 1, 8000);
        QCOMPARE(images->count(), 1);
        QTRY_VERIFY(!images->item(0)->icon().isNull());
        QTRY_VERIFY(description->toPlainText().contains("Codex Luna"));
        QVERIFY(timings);
        QTRY_VERIFY(timings->isVisible());
        QVERIFY(timings->toPlainText().contains("画面 #1 · 采纳间隔 首张 · 差异计算 —"));
        QTRY_VERIFY_WITH_TIMEOUT(timings->toPlainText().contains("画面 #1 · gpt-6-luna 读图至概述"), 8000);
        QTRY_VERIFY_WITH_TIMEOUT(timings->toPlainText().contains("画面无变化 · 差异计算"), 5000);
        QTRY_VERIFY(send->isEnabled());
        QTRY_VERIFY(screenVoice->isEnabled());
        input->setPlainText("画面里有什么？");
        QTest::mouseClick(send, Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(input->toPlainText().isEmpty(), 8000);
        QVERIFY(window.findChild<QTextBrowser *>("screenTranscript")->toPlainText().contains("Codex Luna"));
        sample.fill(Qt::red);
        QVERIFY(sample.save(directory.filePath("test.png")));
        QTRY_COMPARE_WITH_TIMEOUT(frames->count(), 2, 5000);
        QTRY_VERIFY(timings->toPlainText().contains("画面 #2 · 采纳间隔 "));
        QVERIFY(!timings->toPlainText().contains("画面 #2 · 采纳间隔 首张"));
        QTest::mouseClick(toggle, Qt::LeftButton);
        QTRY_COMPARE(frames->count(), 0);
        QVERIFY(!screenVoice->isEnabled());
        QVERIFY(!send->isEnabled());
        QCOMPARE(window.findChild<QTreeWidget *>("libraryList")->topLevelItemCount(), 0);

        // Two distant updates must show the two delivered crops in attachment order.
        auto *strategy = window.findChild<QComboBox *>("screenContext");
        strategy->setCurrentIndex(strategy->findData("incremental"));
        sample = QImage(480, 240, QImage::Format_RGB32);
        sample.fill(Qt::white);
        QVERIFY(sample.save(directory.filePath("test.png")));
        QTest::mouseClick(toggle, Qt::LeftButton);
        QTRY_COMPARE_WITH_TIMEOUT(frames->count(), 1, 8000);
        {
            QPainter painter(&sample);
            painter.fillRect(40, 24, 76, 26, QColor("#dbeafe"));
            painter.fillRect(336, 180, 80, 28, QColor("#176d50"));
            painter.setPen(Qt::black);
            painter.drawText(QRect(40, 24, 76, 26), Qt::AlignCenter, "10:45");
            painter.setPen(Qt::white);
            painter.drawText(QRect(336, 180, 80, 28), Qt::AlignCenter, "已保存");
        }
        QVERIFY(sample.save(directory.filePath("test.png")));
        QTRY_COMPARE_WITH_TIMEOUT(frames->count(), 2, 8000);
        QCOMPARE(images->count(), 2);
        QTRY_VERIFY(!images->item(0)->icon().isNull() && !images->item(1)->icon().isNull());
        QTRY_VERIFY(description->toPlainText().contains("Codex Luna"));
        QVERIFY(images->item(0)->toolTip().contains("变化范围 (40, 24) 76×26"));
        const auto crop = images->item(1)->data(Qt::UserRole).toString();
        QCOMPARE(QImage(crop), sample.copy(324, 168, 104, 52).convertToFormat(QImage(crop).format()));
        const auto preview = qEnvironmentVariable("QIYI_SCREEN_INPUT_PREVIEW");
        if (!preview.isEmpty()) QVERIFY(window.grab().save(preview));
        emit images->itemActivated(images->item(1));
        auto *original = images->window()->findChild<QDialog *>();
        QVERIFY(original && original->isVisible());
        frames->setCurrentRow(0);
        QCOMPARE(images->count(), 1);
        QCOMPARE(images->item(0)->text(), "完整帧 #1");
        QTest::mouseClick(toggle, Qt::LeftButton);
        QTRY_COMPARE(frames->count(), 0);
        QCOMPARE(images->count(), 0);
        QVERIFY(description->toPlainText().isEmpty());
        QVERIFY(!QFileInfo::exists(crop));
        window.close();
    }
#endif
    void voiceIndicatorFollowsTheCloudConnection() {
        QTemporaryDir directory;
        bool startReplied = false;
        QFile backend(directory.filePath("backend.py"));
        QVERIFY(backend.open(QIODevice::WriteOnly));
        backend.write(R"PY(import json, sys
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    if method == 'shutdown': break
    result = []
    if method == 'initialize':
        result = {'protocolVersion': 1, 'voice': {'supported': True, 'state': 'stopped', 'cloudState': 'disconnect'}}
    elif method == 'voice/start':
        active = {'supported': True, 'state': 'listening', 'cloudState': 'active'}
        print(json.dumps({'event': 'voiceState', 'data': active}), flush=True)
        result = {'supported': True, 'state': 'waiting', 'cloudState': 'disconnect'}
    elif method == 'test/voice':
        print(json.dumps({'event': 'voiceState', 'data': {'supported': True, **request['params']}}), flush=True)
    print(json.dumps({'id': request['id'], 'result': result}), flush=True)
)PY");
        backend.close();
        MainWindow window(QStandardPaths::findExecutable("python3"), directory.path(), false, nullptr, {backend.fileName()});
        window.resize(980, 700);
        window.show();
        auto *client = window.findChild<BackendClient *>();
        auto *indicator = window.findChild<QLabel *>("voiceConnectionStatus");
        auto *hint = window.findChild<QLabel *>("composerHint");
        auto *voice = window.findChild<QPushButton *>("voiceButton");
        auto *settings = window.findChild<QPushButton *>("settingsToggle");
        auto *send = window.findChild<QPushButton *>("askButton");
        QVERIFY(client && indicator && hint && voice && settings && send);
        QVERIFY(indicator->isHidden());
        window.connectBackend();
        QTRY_VERIFY(indicator->isVisible());
        QCOMPARE(indicator->text(), "Disconnect");
        QCOMPARE(indicator->property("tone").toString(), "neutral");

        QTest::mouseClick(settings, Qt::LeftButton);
        QTest::mouseClick(voice, Qt::LeftButton);
        client->request("test/fence", {}, [&](const QJsonValue &, const QString &) { startReplied = true; });
        QTRY_VERIFY(startReplied);
        QCOMPARE(indicator->text(), "Active");
        QCOMPARE(indicator->property("tone").toString(), "success");
        QVERIFY(hint->text().contains("等待人声"));
        QCOMPARE(window.width(), 980);
        QVERIFY(window.rect().contains(QRect(send->mapTo(&window, QPoint()), send->size())));

        client->request("test/voice", {{"state", "listening"}, {"cloudState", "active"}, {"progress", "audioSubmitted"}});
        QTRY_VERIFY(hint->text().contains("已提交语音"));
        client->request("test/voice", {{"state", "listening"}, {"cloudState", "active"}, {"progress", "replyAudioReceived"},
                                       {"replyAudio", QJsonObject{{"durationMs", 820}, {"peakDbfs", -18}}}});
        QTRY_VERIFY(hint->text().contains("已收到回复音频"));
        QVERIFY(hint->text().contains("0.82 秒 · 峰值 -18 dBFS"));
        QCOMPARE(indicator->text(), "Active");

        client->request("test/voice", {{"state", "listening"}, {"cloudState", "active"}, {"progress", "replyAudioReceived"},
                                       {"outputSilenced", true}});
        QTRY_VERIFY(hint->text().contains("输出音量为 0 或已静音"));
        QCOMPARE(indicator->text(), "Active");

        client->request("test/voice", {{"state", "waiting"}, {"cloudState", "standby"}});
        QTRY_COMPARE(indicator->text(), "Standby");
        QVERIFY(!hint->text().contains("输出音量为 0 或已静音"));
        QCOMPARE(indicator->property("tone").toString(), "warning");

        client->request("test/voice", {{"state", "waiting"}, {"cloudState", "disconnect"}});
        QTRY_COMPARE(indicator->text(), "Disconnect");
        QCOMPARE(indicator->property("tone").toString(), "neutral");
        window.close();
    }

    void imagePreviewFitsTheViewportWithoutDistortingTheOriginal() {
        ImagePreview preview;
        preview.resize(480, 300);
        preview.show();
        QPixmap original(1600, 900);
        original.fill(Qt::darkGreen);
        preview.setPreview(original);
        QTRY_COMPARE(preview.pixmap().size(), QSize(480, 270));
        preview.resize(240, 300);
        QTRY_COMPARE(preview.pixmap().size(), QSize(240, 135));
        preview.resize(640, 400);
        QTRY_COMPARE(preview.pixmap().size(), QSize(640, 360));
        preview.clearPreview();
        QVERIFY(preview.pixmap().isNull());
    }

    void settingsPreserveDraftAndKeepTheComposerVisible() {
        QTemporaryDir directory;
        MainWindow window(directory.filePath("unused-backend"), directory.path(), false);
        window.resize(980, 700);
        window.show();
        auto *settings = window.findChild<QWidget *>("settingsPanel");
        auto *toggle = window.findChild<QPushButton *>("settingsToggle");
        auto *input = window.findChild<QPlainTextEdit *>("messageInput");
        auto *send = window.findChild<QPushButton *>("askButton");
        QVERIFY(settings && toggle && input && send);
        QVERIFY(!settings->isVisible());
        QVERIFY(window.findChild<QWidget *>("conversationWelcome")->isVisible());
        QVERIFY(!window.findChild<QPlainTextEdit *>("agentProgress")->isVisible());
        const auto welcomePreview = qEnvironmentVariable("QIYI_WELCOME_PREVIEW");
        if (!welcomePreview.isEmpty()) QVERIFY(window.grab().save(welcomePreview));
        input->setPlainText("尚未发送的资料与问题");
        QTest::mouseClick(toggle, Qt::LeftButton);
        QTRY_VERIFY(settings->isVisible());
        const auto settingsPreview = qEnvironmentVariable("QIYI_SETTINGS_PREVIEW");
        if (!settingsPreview.isEmpty()) QVERIFY(window.grab().save(settingsPreview));
        QCOMPARE(window.width(), 980);
        const auto inputRect = QRect(input->mapTo(&window, QPoint()), input->size());
        const auto sendRect = QRect(send->mapTo(&window, QPoint()), send->size());
        QVERIFY(window.rect().contains(inputRect));
        QVERIFY(window.rect().contains(sendRect));
        QVERIFY(sendRect.right() < settings->mapTo(&window, QPoint()).x());
        QTest::mouseClick(toggle, Qt::LeftButton);
        QTRY_VERIFY(!settings->isVisible());
        QCOMPARE(input->toPlainText(), "尚未发送的资料与问题");
        window.close();
    }

    void appearanceSwitchesTheWholeWindowAndKeepsDrafts() {
        QTemporaryDir directory;
        MainWindow window(directory.filePath("unused-backend"), directory.path(), false);
        window.show();
        auto *input = window.findChild<QPlainTextEdit *>("messageInput"); input->setPlainText("保留我的草稿");
        auto *toggle = window.findChild<QPushButton *>("settingsToggle"); QTest::mouseClick(toggle, Qt::LeftButton);
        auto *theme = window.findChild<QComboBox *>("themeMode"); QVERIFY(theme);
        QCOMPARE(theme->currentData().toInt(), static_cast<int>(ThemeViewModel::Mode::System));
        theme->setCurrentIndex(theme->findData(static_cast<int>(ThemeViewModel::Mode::Dark)));
        QVERIFY(qApp->palette().color(QPalette::Window).lightness() < 128);
        QCOMPARE(input->toPlainText(), "保留我的草稿");
        QTest::mouseClick(toggle, Qt::LeftButton);
        QCoreApplication::processEvents();
        const auto nightPreview = qEnvironmentVariable("QIYI_DARK_PREVIEW"); if (!nightPreview.isEmpty()) QVERIFY(window.grab().save(nightPreview));
        QiyiUi::theme().setMode(ThemeViewModel::Mode::Light);
        QVERIFY(qApp->palette().color(QPalette::Window).lightness() > 128);
        QiyiUi::theme().setMode(ThemeViewModel::Mode::System); window.close();
    }

    void statusMenuRestoresWindowAndStopsAllDesktopBackends() {
        const auto entry = qEnvironmentVariable("QIYI_DESKTOP_ENTRY");
        const auto fake = qEnvironmentVariable("QIYI_FAKE_PI");
        if (entry.isEmpty() || service().isEmpty() || fake.isEmpty()) QSKIP("Set desktop integration paths");
        QTemporaryDir directory;
        QJsonObject config{{"provider", "pi"}, {"executable", QStandardPaths::findExecutable("python3")},
                           {"arguments", QJsonArray{"-u", fake}}, {"basePrompt", "用中文回答"}};
        QFile settings(directory.filePath("agent-settings.json"));
        QVERIFY(settings.open(QIODevice::WriteOnly));
        settings.write(QJsonDocument(config).toJson());
        settings.close();
        MainWindow window(QStandardPaths::findExecutable("node"), directory.path(), false, nullptr,
                          {entry, "--capture-backend", service(), "--local-directory", directory.filePath("local")});
        auto *tray = window.findChild<QSystemTrayIcon *>("backgroundStatusTray");
        QVERIFY(tray);
        QVERIFY(!tray->icon().isNull());
        if (QSystemTrayIcon::isSystemTrayAvailable()) QVERIFY(tray->isVisible());
        auto *menu = tray->contextMenu();
        auto *backend = menu->findChild<QAction *>("backgroundBackendStatus");
        auto *agent = menu->findChild<QAction *>("backgroundAgentStatus");
        auto *open = menu->findChild<QAction *>("backgroundOpenWindow");
        auto *quit = menu->findChild<QAction *>("backgroundQuit");
        QVERIFY(backend && agent && open && quit);
        QVERIFY(!backend->isEnabled());
        QVERIFY(backend->text().contains("正在连接"));
        window.show(); window.connectBackend();
        QTRY_VERIFY_WITH_TIMEOUT(backend->text().contains("后端已连接"), 7000);
        if (QSystemTrayIcon::isSystemTrayAvailable()) {
            QTRY_VERIFY_WITH_TIMEOUT(!tray->geometry().isEmpty(), 3000);
        }
        QVERIFY(agent->text().contains("未启动") || agent->text().contains("已停止"));
        QTest::mouseClick(window.findChild<QPushButton *>("startAgentButton"), Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(agent->text().contains("已就绪"), 5000);
        QVERIFY(tray->toolTip().contains("后端已连接"));
        QVERIFY(tray->toolTip().contains("Agent 已就绪"));
        window.showMinimized();
        open->trigger();
        QTRY_VERIFY(window.isVisible() && !window.isMinimized());
        window.hide();
        open->trigger();
        QTRY_VERIFY(window.isVisible());
        // Exercise quit while hidden, as during delayed capture, with an Agent running.
        window.hide();
        auto *client = window.findChild<BackendClient *>();
        QVERIFY(client && client->isRunning());
        QSignalSpy stopped(client, &BackendClient::stopped);
        QSignalSpy shutdown(&window, &MainWindow::shutdownComplete);
        quit->trigger();
        QVERIFY(!quit->isEnabled());
        QVERIFY(backend->text().contains("正在停止"));
        QTRY_COMPARE_WITH_TIMEOUT(stopped.count(), 1, 7000);
        QTRY_COMPARE_WITH_TIMEOUT(shutdown.count(), 1, 7000);
        QVERIFY(!client->isRunning());
        QVERIFY(!tray->isVisible());
        QVERIFY(!window.isVisible());
    }

    void statusMenuReportsBackendStartFailure() {
        QTemporaryDir directory;
        MainWindow window(directory.filePath("does-not-exist"), directory.path(), false);
        auto *tray = window.findChild<QSystemTrayIcon *>("backgroundStatusTray");
        QVERIFY(tray);
        auto *backend = tray->contextMenu()->findChild<QAction *>("backgroundBackendStatus");
        QVERIFY(backend);
        window.show(); window.connectBackend();
        QTRY_VERIFY_WITH_TIMEOUT(backend->text().contains("后端未连接"), 3000);
        QVERIFY(tray->toolTip().contains("后端未连接"));
        QSignalSpy shutdown(&window, &MainWindow::shutdownComplete);
        tray->contextMenu()->findChild<QAction *>("backgroundQuit")->trigger();
        QCOMPARE(shutdown.count(), 1);
        QVERIFY(!tray->isVisible());
        QVERIFY(!window.isVisible());
    }

    void desktopKeepsMemoryLocalUntilExplicitUploadAndIncludesOriginal() {
        const auto entry = qEnvironmentVariable("QIYI_DESKTOP_ENTRY");
        const auto serverEntry = qEnvironmentVariable("QIYI_SERVER_ENTRY");
        if (entry.isEmpty() || serverEntry.isEmpty() || service().isEmpty()) QSKIP("Set desktop integration paths");
        QTemporaryDir directory;
        QTcpServer reservation;
        QVERIFY(reservation.listen(QHostAddress::LocalHost, 0));
        const auto port = reservation.serverPort(); reservation.close();
        QProcess server;
        auto environment = QProcessEnvironment::systemEnvironment();
        environment.insert("ENV_FILE", directory.filePath("empty.env"));
        environment.insert("MCP_ENV_FILE", directory.filePath("empty.env"));
        environment.insert("MCP_TOKEN", ""); environment.insert("MCP_URL", "");
        environment.insert("MODEL_BASE_URL", ""); environment.insert("MODEL_NAME", "");
        environment.insert("API_TOKEN", "desktop-test-token-at-least-32-characters");
        environment.insert("SERVER_HOST", "127.0.0.1"); environment.insert("SERVER_PORT", QString::number(port));
        environment.insert("DATABASE_PATH", directory.filePath("server.sqlite"));
        server.setProcessEnvironment(environment);
        const auto node = QStandardPaths::findExecutable("node");
        server.start(node, {serverEntry});
        QVERIFY(server.waitForStarted(5000));
        QVERIFY2(server.waitForReadyRead(5000), server.readAllStandardError().constData());
        MainWindow window(node, directory.path(), false, nullptr, {entry, "--capture-backend", service(), "--local-directory", directory.filePath("local")});
        window.show(); window.connectBackend();
        auto *save = window.findChild<QPushButton *>("saveTextButton");
        auto *input = window.findChild<QPlainTextEdit *>("messageInput");
        auto *library = window.findChild<QTreeWidget *>("libraryList");
        QTRY_VERIFY_WITH_TIMEOUT(save->isEnabled(), 7000);
        input->setPlainText("原始资料：我希望使用中文回答。LOCAL_ORIGINAL");
        QTest::mouseClick(save, Qt::LeftButton);
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 1, 5000);
        library->setCurrentItem(library->topLevelItem(0));
        QTest::mouseClick(window.findChild<QPushButton *>("rememberSourceButton"), Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(window.findChild<QDialog *>("memoryEditor"), 5000);
        auto *editor = window.findChild<QDialog *>("memoryEditor");
        editor->findChild<QLineEdit *>("memoryTitle")->setText("中文交流偏好");
        editor->findChild<QComboBox *>("memoryStatus")->setCurrentIndex(1);
        QTest::mouseClick(editor->findChild<QDialogButtonBox *>()->button(QDialogButtonBox::Save), Qt::LeftButton);
        auto *local = window.findChild<QTreeWidget *>("localMemoryList");
        auto *remote = window.findChild<QTreeWidget *>("serverMemoryList");
        QTRY_COMPARE_WITH_TIMEOUT(local->topLevelItemCount(), 1, 5000);
        QCOMPARE(local->topLevelItem(0)->text(2), "仅本地");
        local->setCurrentItem(local->topLevelItem(0));
        QTest::mouseClick(window.findChild<QPushButton *>("serverSettingsButton"), Qt::LeftButton);
        auto *settings = window.findChild<QDialog *>("serverConnectionDialog");
        QVERIFY(settings);
        settings->findChild<QLineEdit *>("serverUrl")->setText(QString("http://127.0.0.1:%1").arg(port));
        settings->findChild<QLineEdit *>("serverToken")->setText("desktop-test-token-at-least-32-characters");
        QTest::mouseClick(settings->findChild<QDialogButtonBox *>()->button(QDialogButtonBox::Save), Qt::LeftButton);
        auto *upload = window.findChild<QPushButton *>("uploadMemoryButton");
        QTRY_VERIFY_WITH_TIMEOUT(upload->isEnabled(), 5000);
        QTest::mouseClick(upload, Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(window.findChild<QDialog *>("uploadPreview"), 5000);
        auto *preview = window.findChild<QDialog *>("uploadPreview");
        QVERIFY(preview->findChild<QPlainTextEdit *>()->toPlainText().contains("LOCAL_ORIGINAL"));
        QVERIFY(preview->findChild<QPlainTextEdit *>()->toPlainText().contains("text/plain"));
        auto *buttons = preview->findChild<QDialogButtonBox *>();
        QTRY_VERIFY(buttons->button(QDialogButtonBox::Ok)->isEnabled());
        QVERIFY(buttons->button(QDialogButtonBox::Cancel)->isDefault());
        QCOMPARE(remote->topLevelItemCount(), 0);
        QTest::mouseClick(buttons->button(QDialogButtonBox::Ok), Qt::LeftButton);
        QTRY_COMPARE_WITH_TIMEOUT(local->topLevelItem(0)->text(2), "已上传此版本", 7000);
        QTest::mouseClick(window.findChild<QPushButton *>("loadServerMemoriesButton"), Qt::LeftButton);
        QTRY_COMPARE_WITH_TIMEOUT(remote->topLevelItemCount(), 1, 5000);
        QCOMPARE(remote->topLevelItem(0)->text(1), "中文交流偏好");
        QVERIFY(remote->topLevelItem(0)->data(0, Qt::UserRole).toJsonObject().contains("attachment"));
        remote->setCurrentItem(remote->topLevelItem(0));
        const auto previewPath = qEnvironmentVariable("QIYI_DESKTOP_PREVIEW");
        if (!previewPath.isEmpty()) QVERIFY(window.grab().save(previewPath));
        window.close();
        QTRY_VERIFY_WITH_TIMEOUT(!window.isVisible(), 7000);
        server.terminate(); QVERIFY(server.waitForFinished(5000));
    }

    void missingBackendReportsAnError() {
        BackendClient client;
        QTemporaryDir directory;
        QSignalSpy failed(&client, &BackendClient::disconnected);
        client.start(directory.filePath("does-not-exist"), directory.path(), false);
        QTRY_COMPARE_WITH_TIMEOUT(failed.count(), 1, 3000);
        QVERIFY(!client.isRunning());
    }

    void nestedBackendCallbacksPreserveFrameOrder() {
        QTemporaryDir directory;
        QFile script(directory.filePath("frames.py"));
        QVERIFY(script.open(QIODevice::WriteOnly));
        script.write(R"(import json, sys
initialize = json.loads(sys.stdin.readline())
print(json.dumps({"id": initialize["id"], "result": {"protocolVersion": 1}}))
print('{"event":"first"}\n{"event":"second"}', flush=True)
sys.stdin.readline()
print('{"event":"third"}', flush=True)
)");
        script.close();
        BackendClient client;
        QSignalSpy stopped(&client, &BackendClient::stopped);
        QStringList events;
        QEventLoop nested;
        connect(&client, &BackendGateway::eventReceived, this, [&](const QString &name, const QJsonObject &) {
            events.append(name);
            if (name == "first") {
                client.request("more", {});
                QTimer::singleShot(2000, &nested, &QEventLoop::quit);
                nested.exec();
            } else if (name == "third") nested.quit();
        });
        client.start(QStandardPaths::findExecutable("python3"), directory.path(), false, {script.fileName()});
        QTRY_COMPARE_WITH_TIMEOUT(stopped.count(), 1, 4000);
        QCOMPARE(events, (QStringList{"first", "second", "third"}));
    }

    void realBackendPersistsTextAndRepliesToConcurrentRequests() {
        if (service().isEmpty()) QSKIP("Set QIYI_TEST_BACKEND for service integration tests");
        BackendClient client;
        QTemporaryDir directory;
        QSignalSpy connected(&client, &BackendClient::connected);
        QSignalSpy stopped(&client, &BackendClient::stopped);
        client.start(service(), directory.path(), false);
        QTRY_COMPARE_WITH_TIMEOUT(connected.count(), 1, 5000);
        bool saved = false;
        QString id, error;
        client.request("library/addText", {{"text", "Qt 保存的原文\n第二行"}}, [&](const QJsonValue &value, const QString &failure) {
            id = value.toObject().value("id").toString(); error = failure; saved = true;
        });
        QTRY_VERIFY_WITH_TIMEOUT(saved, 5000);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        QVERIFY(!id.isEmpty());
        int replies = 0;
        client.request("library/content", {{"id", id}}, [&](const QJsonValue &value, const QString &failure) {
            QVERIFY2(failure.isEmpty(), qPrintable(failure));
            QCOMPARE(value.toObject().value("text").toString(), "Qt 保存的原文\n第二行");
            ++replies;
        });
        client.request("library/list", {}, [&](const QJsonValue &value, const QString &failure) {
            QVERIFY2(failure.isEmpty(), qPrintable(failure));
            QCOMPARE(value.toArray().size(), 1);
            ++replies;
        });
        QTRY_COMPARE_WITH_TIMEOUT(replies, 2, 5000);
        QVERIFY(QFileInfo::exists(directory.filePath("library/index.json")));
        client.shutdown();
        QTRY_COMPARE_WITH_TIMEOUT(stopped.count(), 1, 7000);
    }

    void saveButtonAndLibrarySelectionUseTheBackend() {
        if (service().isEmpty()) QSKIP("Set QIYI_TEST_BACKEND for service integration tests");
        QTemporaryDir directory;
        MainWindow window(service(), directory.path(), false);
        window.show();
        window.connectBackend();
        auto *save = window.findChild<QPushButton *>("saveTextButton");
        auto *input = window.findChild<QPlainTextEdit *>("messageInput");
        auto *library = window.findChild<QTreeWidget *>("libraryList");
        auto *content = window.findChild<QPlainTextEdit *>("originalText");
        auto *ask = window.findChild<QPushButton *>("askButton");
        QVERIFY(save && input && library && content && ask);
        QTRY_VERIFY_WITH_TIMEOUT(save->isEnabled(), 5000);
        QVERIFY(!ask->isEnabled());
        auto *empty = window.findChild<QLabel *>("libraryEmptyState");
        QVERIFY(empty->isVisible());
        QVERIFY(empty->text().contains("还没有资料"));
        input->setPlainText("<script>这是资料原文，不是 HTML</script>");
        QTest::mouseClick(save, Qt::LeftButton);
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 1, 5000);
        QVERIFY(!empty->isVisible());
        library->setCurrentItem(library->topLevelItem(0));
        QTRY_COMPARE_WITH_TIMEOUT(content->toPlainText(), "<script>这是资料原文，不是 HTML</script>", 5000);
        const auto preview = qEnvironmentVariable("QIYI_PREVIEW_PATH");
        if (!preview.isEmpty()) QVERIFY(window.grab().save(preview));
        window.findChild<QLineEdit *>("libraryFilter")->setText("不存在的概述");
        QVERIFY(library->topLevelItem(0)->isHidden());
        QVERIFY(empty->isVisible());
        QVERIFY(empty->text().contains("没有找到相关资料"));
        QVERIFY(!window.findChild<QPushButton *>("rememberSourceButton")->isEnabled());
        window.findChild<QLineEdit *>("libraryFilter")->clear();
        QVERIFY(!empty->isVisible());
        QVERIFY(library->isVisible());
        window.close();
        QTRY_VERIFY_WITH_TIMEOUT(!window.isVisible(), 7000);
    }

    void temporaryReaderSavesSummariesWithoutStartingThePersistentAgent() {
        const auto fake = qEnvironmentVariable("QIYI_FAKE_PI");
        if (service().isEmpty() || fake.isEmpty()) QSKIP("Set reader integration paths");
        QTemporaryDir directory;
        MainWindow window(service(), directory.path(), false);
        window.show(); window.connectBackend();
        auto *save = window.findChild<QPushButton *>("saveTextButton");
        QTRY_VERIFY_WITH_TIMEOUT(save->isEnabled(), 5000);
        QTest::mouseClick(window.findChild<QPushButton *>("settingsToggle"), Qt::LeftButton);
        window.findChild<QComboBox *>("readerProvider")->setCurrentText("pi");
        QVERIFY(!window.findChild<QComboBox *>("readerReasoningEffort")->isEnabled());
        window.findChild<QLineEdit *>("readerExecutable")->setText(QStandardPaths::findExecutable("python3"));
        const auto trace = directory.filePath("reader-trace.jsonl");
        window.findChild<QLineEdit *>("readerArguments")->setText(QString::fromUtf8(QJsonDocument(QJsonArray{"-u", fake, "--trace", trace}).toJson(QJsonDocument::Compact)));
        QTest::mouseClick(window.findChild<QPushButton *>("saveReaderSettingsButton"), Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(window.findChild<QLabel *>("readerStatus")->text().contains("已配置"), 5000);
        QVERIFY(!QFileInfo::exists(trace));
        QVERIFY(!QFileInfo::exists(directory.filePath("agent-settings.json")));
        QTest::mouseClick(window.findChild<QPushButton *>("settingsToggle"), Qt::LeftButton);
        window.findChild<QPlainTextEdit *>("messageInput")->setPlainText("TEMPORARY_READER_SOURCE");
        QTest::mouseClick(save, Qt::LeftButton);
        auto *library = window.findChild<QTreeWidget *>("libraryList");
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 1, 5000);
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItem(0)->text(0), "已整理", 5000);
        QVERIFY(window.findChild<QTextBrowser *>("transcript")->toPlainText().isEmpty());
        QVERIFY(!window.findChild<QPushButton *>("stopAgentButton")->isVisible());
        library->setCurrentItem(library->topLevelItem(0));
        QTRY_VERIFY_WITH_TIMEOUT(window.findChild<QPushButton *>("openSummaryButton")->isEnabled(), 5000);
        QVERIFY(window.findChild<QPushButton *>("summarizeButton")->isEnabled());
        const auto id = library->topLevelItem(0)->data(0, Qt::UserRole).toString();
        QVERIFY(QFileInfo::exists(directory.filePath("library/summaries/" + id + ".md")));
        window.close();
        QTRY_VERIFY_WITH_TIMEOUT(!window.isVisible(), 7000);
    }

    void defaultReaderAnalyzesAutomaticallyAndPromptsOnlyOnFailure_data() {
        QTest::addColumn<bool>("missingExecutable");
        QTest::newRow("missing executable") << true;
        QTest::newRow("unavailable model") << false;
    }

    void defaultReaderAnalyzesAutomaticallyAndPromptsOnlyOnFailure() {
        if (service().isEmpty()) QSKIP("Set reader integration paths");
        QFETCH(bool, missingExecutable);
        QTemporaryDir directory;
        QImage image(32, 32, QImage::Format_RGB32); image.fill(Qt::darkGreen);
        const auto path = directory.filePath("automatic.png");
        QVERIFY(image.save(path));
        MainWindow window(service(), directory.path(), false);
        window.show(); window.connectBackend();
        auto *client = window.findChild<BackendClient *>();
        auto *library = window.findChild<QTreeWidget *>("libraryList");
        auto *settings = window.findChild<QScrollArea *>("settingsPanel");
        auto *toggle = window.findChild<QPushButton *>("settingsToggle");
        auto *model = window.findChild<QLineEdit *>("readerModel");
        auto *program = window.findChild<QLineEdit *>("readerExecutable");
        auto *save = window.findChild<QPushButton *>("saveReaderSettingsButton");
        auto *problem = window.findChild<QLabel *>("readerProblem");
        QTRY_VERIFY_WITH_TIMEOUT(window.findChild<QPushButton *>("saveTextButton")->isEnabled(), 5000);
        QCOMPARE(model->text(), "gpt-6-luna");
        QCOMPARE(window.findChild<QComboBox *>("readerReasoningEffort")->currentData().toString(), "low");
        QVERIFY(!settings->isVisible());
        QVERIFY(!QFileInfo::exists(directory.filePath("reader-settings.json")));
        client->request("library/addImage", {{"path", path}});
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 1, 5000);
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItem(0)->text(0), "已整理", 5000);
        QVERIFY(!settings->isVisible());
        QTest::mouseClick(toggle, Qt::LeftButton);
        if (missingExecutable) program->setText(directory.filePath("not-installed"));
        else model->setText("unavailable-model");
        settings->ensureWidgetVisible(save);
        QTest::mouseClick(save, Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(QFileInfo::exists(directory.filePath("reader-settings.json")) && save->isEnabled(), 5000);
        QTest::mouseClick(toggle, Qt::LeftButton);
        QVERIFY(!settings->isVisible());
        QString failedID;
        client->request("library/addImage", {{"path", path}}, [&](const QJsonValue &value, const QString &error) {
            QVERIFY2(error.isEmpty(), qPrintable(error)); failedID = value.toObject().value("id").toString();
        });
        QTRY_VERIFY_WITH_TIMEOUT(settings->isVisible() && problem->isVisible(), 5000);
        QVERIFY(problem->text().contains(missingExecutable ? "找不到启动程序" : "模型不可用"));
        QVERIFY(problem->text().contains("保存设置后会自动重试"));
        // Recover by saving the settings; never click the generate/retry button.
        program->setText("codex"); model->setText("gpt-6-luna");
        settings->ensureWidgetVisible(save);
        QTest::mouseClick(save, Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(!problem->isVisible(), 5000);
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 2, 5000);
        QTRY_VERIFY_WITH_TIMEOUT(library->topLevelItem(0)->text(0) == "已整理" && library->topLevelItem(1)->text(0) == "已整理", 5000);
        QVERIFY(!failedID.isEmpty());
        window.close();
        QTRY_VERIFY_WITH_TIMEOUT(!window.isVisible(), 7000);
    }

    void imageAnalysisStatusTracksTheSelectedImageAndAllowsRetryAfterInterruption() {
        const auto fake = qEnvironmentVariable("QIYI_FAKE_PI");
        if (service().isEmpty() || fake.isEmpty()) QSKIP("Set reader integration paths");
        QTemporaryDir directory;
        QJsonObject config{{"provider", "pi"}, {"executable", QStandardPaths::findExecutable("python3")},
                           {"arguments", QJsonArray{"-u", fake, "--hold-reader"}}, {"basePrompt", ""}};
        QFile settings(directory.filePath("reader-settings.json"));
        QVERIFY(settings.open(QIODevice::WriteOnly));
        settings.write(QJsonDocument(config).toJson()); settings.close();
        QImage image(800, 440, QImage::Format_RGB32);
        image.fill(QColor("#edf4ef"));
        QPainter painter(&image);
        painter.setPen(QColor("#304c3d")); painter.setFont(QFont("Sans", 24));
        painter.drawText(image.rect(), Qt::AlignCenter, "Project notes\nDelivery: November 30");
        painter.end();
        const auto path = directory.filePath("project-notes.png");
        QVERIFY(image.save(path));
        MainWindow window(service(), directory.path(), false);
        window.show(); window.connectBackend();
        auto *client = window.findChild<BackendClient *>();
        auto *library = window.findChild<QTreeWidget *>("libraryList");
        auto *status = window.findChild<QLabel *>("analysisStatus");
        auto *summarize = window.findChild<QPushButton *>("summarizeButton");
        QTRY_VERIFY_WITH_TIMEOUT(window.findChild<QPushButton *>("saveTextButton")->isEnabled(), 5000);
        QString firstID, secondID;
        client->request("library/addImage", {{"path", path}}, [&](const QJsonValue &value, const QString &error) {
            QVERIFY2(error.isEmpty(), qPrintable(error)); firstID = value.toObject().value("id").toString();
        });
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 1, 5000);
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItem(0)->text(0), "待回应", 5000);
        library->setCurrentItem(library->topLevelItem(0));
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("待回应"), 5000);
        QVERIFY(!summarize->isEnabled());
        client->request("library/addImage", {{"path", path}}, [&](const QJsonValue &value, const QString &error) {
            QVERIFY2(error.isEmpty(), qPrintable(error)); secondID = value.toObject().value("id").toString();
        });
        QTRY_COMPARE_WITH_TIMEOUT(library->topLevelItemCount(), 2, 5000);
        const auto select = [&](const QString &id) {
            for (int i = 0; i < library->topLevelItemCount(); ++i)
                if (library->topLevelItem(i)->data(0, Qt::UserRole).toString() == id)
                    library->setCurrentItem(library->topLevelItem(i));
        };
        select(secondID);
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("等待队列第 1 位"), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(!status->text().contains("当前阶段 0 秒"), 2500);
        QVERIFY(!summarize->isEnabled());
        const auto preview = qEnvironmentVariable("QIYI_ANALYSIS_PREVIEW");
        if (!preview.isEmpty()) QVERIFY(window.grab().save(preview));
        auto *dialog = window.findChild<QDialog *>();
        QVERIFY(dialog);
        dialog->findChild<QComboBox *>()->setCurrentIndex(1);
        QTest::mouseClick(dialog->findChild<QDialogButtonBox *>()->button(QDialogButtonBox::Ok), Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("待回应"), 5000);
        QCOMPARE(library->currentItem()->data(0, Qt::UserRole).toString(), secondID);
        bool configured = false;
        config.insert("arguments", QJsonArray{"-u", fake});
        client->request("reader/configure", {{"configuration", config}}, [&](const QJsonValue &, const QString &error) {
            QVERIFY2(error.isEmpty(), qPrintable(error)); configured = true;
        });
        QTRY_VERIFY_WITH_TIMEOUT(configured, 5000);
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("已中断") && status->text().contains("设置已更改"), 5000);
        QTRY_VERIFY_WITH_TIMEOUT(summarize->isEnabled(), 5000);
        QCOMPARE(summarize->text(), "重试资料概述");
        select(firstID);
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("已整理"), 5000);
        QVERIFY(window.findChild<QLabel *>("sourceSummary")->text().contains("临时读图概述已完成"));
        select(secondID);
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("已中断"), 5000);
        QTest::mouseClick(summarize, Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(status->text().contains("已整理"), 5000);
        QVERIFY(window.findChild<QPushButton *>("openSummaryButton")->isEnabled());
        window.close();
        QTRY_VERIFY_WITH_TIMEOUT(!window.isVisible(), 7000);
    }

    void agentInteractionRequiresAUserChoiceInTheQtDialog() {
        if (service().isEmpty() || qEnvironmentVariable("QIYI_FAKE_PI").isEmpty()) QSKIP("Set integration test paths");
        QTemporaryDir directory;
        QJsonObject config{{"provider", "pi"}, {"executable", QStandardPaths::findExecutable("python3")},
                           {"arguments", QJsonArray{"-u", qEnvironmentVariable("QIYI_FAKE_PI")}}, {"basePrompt", "用中文回答"}};
        QFile settings(directory.filePath("agent-settings.json"));
        QVERIFY(settings.open(QIODevice::WriteOnly));
        settings.write(QJsonDocument(config).toJson());
        settings.close();
        MainWindow window(service(), directory.path(), false);
        window.show(); window.connectBackend();
        auto *start = window.findChild<QPushButton *>("startAgentButton");
        auto *ask = window.findChild<QPushButton *>("askButton");
        auto *input = window.findChild<QPlainTextEdit *>("messageInput");
        auto *transcript = window.findChild<QTextBrowser *>("transcript");
        QTRY_VERIFY_WITH_TIMEOUT(start->isEnabled(), 5000);
        QTest::mouseClick(start, Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(ask->isEnabled(), 5000);
        input->setPlainText("要求审批");
        input->setFocus();
        QTest::keyClick(input, Qt::Key_Return, Qt::ControlModifier);
        QTRY_VERIFY_WITH_TIMEOUT(!window.findChildren<QDialog *>().isEmpty(), 5000);
        auto *dialog = window.findChildren<QDialog *>().first();
        auto *choices = dialog->findChild<QComboBox *>();
        auto *buttons = dialog->findChild<QDialogButtonBox *>();
        QCOMPARE(choices->currentIndex(), 0);
        QVERIFY(!buttons->button(QDialogButtonBox::Ok)->isEnabled());
        QVERIFY(!transcript->toPlainText().contains("用户选择"));
        choices->setCurrentIndex(2);
        QTest::mouseClick(buttons->button(QDialogButtonBox::Ok), Qt::LeftButton);
        QTRY_VERIFY_WITH_TIMEOUT(transcript->toPlainText().contains("用户选择：拒绝本次"), 5000);
        window.close();
        QTRY_VERIFY_WITH_TIMEOUT(!window.isVisible(), 7000);
    }
};

QTEST_MAIN(FrontendTests)
#include "test_frontend.moc"
