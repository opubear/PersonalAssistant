#include <QDBusAbstractAdaptor>
#include <QDBusArgument>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusMetaType>
#include <QDBusObjectPath>
#include <QDBusUnixFileDescriptor>
#include <QFile>
#include <QDir>
#include <QImage>
#include <QLibrary>
#include <QJsonDocument>
#include <QJsonObject>
#include <QProcess>
#include <QProcessEnvironment>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QTimer>
#include <QUrl>
#include <QtTest>
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/keysym.h>

struct TestShortcut { QString id; QVariantMap options; };
using TestShortcuts = QList<TestShortcut>;
Q_DECLARE_METATYPE(TestShortcut)
Q_DECLARE_METATYPE(TestShortcuts)
QDBusArgument &operator<<(QDBusArgument &argument, const TestShortcut &value) {
    argument.beginStructure(); argument << value.id << value.options; argument.endStructure(); return argument;
}
const QDBusArgument &operator>>(const QDBusArgument &argument, TestShortcut &value) {
    argument.beginStructure(); argument >> value.id >> value.options; argument.endStructure(); return argument;
}

class FakePortal : public QObject {
    Q_OBJECT
public:
    uint screenshotVersion = 3, targets = 14, screenshotResponse = 0;
    int captures = 0;
    QString image;
    QVariantMap lastOptions;
    bool bindShortcut = true;
    QMap<QString, QString> identities;

    QDBusObjectPath reply(const QDBusMessage &message, const QVariantMap &options, uint code, const QVariantMap &results) {
        auto sender = message.service().mid(1); sender.replace('.', '_');
        const auto path = "/org/freedesktop/portal/desktop/request/" + sender + "/" + options.value("handle_token").toString();
        // Intentionally emit before returning the method reply, exercising
        // clients' subscription-before-call requirement.
        auto signal = QDBusMessage::createTargetedSignal(message.service(), path, "org.freedesktop.portal.Request", "Response");
        signal.setArguments({code, results});
        QDBusConnection::sessionBus().send(signal);
        return QDBusObjectPath(path);
    }
};

class RegistryAdaptor : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.freedesktop.host.portal.Registry")
public:
    explicit RegistryAdaptor(FakePortal *portal) : QDBusAbstractAdaptor(portal), portal_(portal) {}
public slots:
    void Register(const QString &applicationID, const QVariantMap &, const QDBusMessage &message) {
        portal_->identities.insert(message.service(), applicationID);
    }
private:
    FakePortal *portal_;
};

class ScreenshotAdaptor : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.freedesktop.portal.Screenshot")
    Q_PROPERTY(uint version READ version)
    Q_PROPERTY(uint AvailableTargets READ targets)
public:
    explicit ScreenshotAdaptor(FakePortal *portal) : QDBusAbstractAdaptor(portal), portal_(portal) {}
    uint version() const { return portal_->screenshotVersion; }
    uint targets() const { return portal_->targets; }
public slots:
    QDBusObjectPath Screenshot(const QString &, const QVariantMap &options, const QDBusMessage &message) {
        ++portal_->captures;
        portal_->lastOptions = options;
        const auto response = portal_->identities.value(message.service()) == "local.qiyi.Assistant" ? portal_->screenshotResponse : uint(2);
        return portal_->reply(message, options, response, {{"uri", QUrl::fromLocalFile(portal_->image).toString()}});
    }
private:
    FakePortal *portal_;
};

struct TestStream { uint node; QVariantMap properties; };
using TestStreams = QList<TestStream>;
Q_DECLARE_METATYPE(TestStream)
Q_DECLARE_METATYPE(TestStreams)
QDBusArgument &operator<<(QDBusArgument &arg, const TestStream &stream) {
    arg.beginStructure(); arg << stream.node << stream.properties; arg.endStructure(); return arg;
}
const QDBusArgument &operator>>(const QDBusArgument &arg, TestStream &stream) {
    arg.beginStructure(); arg >> stream.node >> stream.properties; arg.endStructure(); return arg;
}

class ScreenCastAdaptor : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.freedesktop.portal.ScreenCast")
    Q_PROPERTY(uint version READ version)
    FakePortal &portal_;
  public:
    explicit ScreenCastAdaptor(FakePortal &portal) : QDBusAbstractAdaptor(&portal), portal_(portal) {}
    uint version() const { return 5; }
  public slots:
    QDBusObjectPath CreateSession(const QVariantMap &options, const QDBusMessage &msg) {
        return portal_.reply(msg, options, portal_.identities.contains(msg.service()) ? 0u : 2u,
                             {{"session_handle", "/org/freedesktop/portal/desktop/session/test/screen"}});
    }
    QDBusObjectPath SelectSources(const QDBusObjectPath &, const QVariantMap &options, const QDBusMessage &msg) {
        portal_.lastOptions = options;
        return portal_.reply(msg, options, 0, {});
    }
    QDBusObjectPath Start(const QDBusObjectPath &, const QString &, const QVariantMap &options, const QDBusMessage &msg) {
        const TestStreams streams{{27u, {{"pipewire-serial", qulonglong(431)}}}};
        return portal_.reply(msg, options, 0, {{"streams", QVariant::fromValue(streams)}});
    }
    QDBusUnixFileDescriptor OpenPipeWireRemote(const QDBusObjectPath &, const QVariantMap &) {
        QFile file(portal_.image);
        if (!file.open(QIODevice::ReadOnly)) return {};
        return QDBusUnixFileDescriptor(file.handle());
    }
};

class ShortcutAdaptor : public QDBusAbstractAdaptor {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "org.freedesktop.portal.GlobalShortcuts")
    Q_PROPERTY(uint version READ version)
public:
    explicit ShortcutAdaptor(FakePortal *portal) : QDBusAbstractAdaptor(portal), portal_(portal) {}
    uint version() const { return 1; }
public slots:
    QDBusObjectPath CreateSession(const QVariantMap &options, const QDBusMessage &message) {
        auto sender = message.service().mid(1); sender.replace('.', '_');
        session_ = "/org/freedesktop/portal/desktop/session/" + sender + "/" + options.value("session_handle_token").toString();
        const auto response = portal_->identities.value(message.service()) == "local.qiyi.Assistant" ? uint(0) : uint(2);
        return portal_->reply(message, options, response, {{"session_handle", session_}});
    }
    QDBusObjectPath BindShortcuts(const QDBusObjectPath &session, const TestShortcuts &entries, const QString &,
                                  const QVariantMap &options, const QDBusMessage &message) {
        if (session.path() != session_ || entries.size() != 1 || entries[0].id != "capture") return QDBusObjectPath("/");
        TestShortcuts bound;
        if (portal_->bindShortcut) bound.append({"capture", {{"trigger_description", "Super+S"}}});
        const auto reply = portal_->reply(message, options, 0, {{"shortcuts", QVariant::fromValue(bound)}});
        if (portal_->bindShortcut) QTimer::singleShot(100, this, [this, destination = message.service()] {
            auto signal = QDBusMessage::createTargetedSignal(destination, "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.GlobalShortcuts", "Activated");
            signal.setArguments({QVariant::fromValue(QDBusObjectPath(session_)), "capture", QVariant::fromValue(qulonglong(1)), QVariantMap{}});
            QDBusConnection::sessionBus().send(signal);
        });
        return reply;
    }
private:
    FakePortal *portal_;
    QString session_;
};

class FakeGnomeCapture : public QObject {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "local.qiyi.WindowCapture1")
public:
    uint version = 1;
    int captures = 0;
    QString png, error;
public slots:
    uint GetVersion() { return version; }
    QString CaptureActiveWindow(const QString &token, const QDBusMessage &message, QString &appName) {
        ++captures;
        if (token != QString(64, 'a') || !error.isEmpty()) {
            message.setDelayedReply(true);
            QDBusConnection::sessionBus().send(message.createErrorReply("local.qiyi.WindowCapture.Error.Failed",
                error.isEmpty() ? "会话凭据无效" : error));
            return {};
        }
        appName = "GNOME Editor";
        return png;
    }
};

class LinuxPlatformTests : public QObject {
    Q_OBJECT
    FakePortal portal_;
    FakeGnomeCapture gnome_;
    QTemporaryDir directory_;
    QString helper() const { return QCoreApplication::applicationDirPath() + "/qiyi-linux-platform"; }
    void start(QProcess &process, const QStringList &arguments, const QString &program = {}) {
        auto environment = QProcessEnvironment::systemEnvironment();
        environment.insert("QT_QPA_PLATFORM", "offscreen");
        environment.insert("XDG_SESSION_TYPE", "wayland");
        environment.insert("XDG_DATA_HOME", directory_.filePath("xdg-data"));
        environment.insert("XDG_RUNTIME_DIR", directory_.filePath("runtime"));
        process.setProcessEnvironment(environment);
        process.start(program.isEmpty() ? helper() : program, arguments);
    }
    QJsonObject readResult(QProcess &process) { return QJsonDocument::fromJson(process.readAllStandardOutput()).object(); }
private slots:
    void initTestCase() {
        qDBusRegisterMetaType<TestShortcut>(); qDBusRegisterMetaType<TestShortcuts>();
        qDBusRegisterMetaType<TestStream>(); qDBusRegisterMetaType<TestStreams>();
        new ScreenCastAdaptor(portal_);
        new RegistryAdaptor(&portal_); new ScreenshotAdaptor(&portal_); new ShortcutAdaptor(&portal_);
        QVERIFY(QDBusConnection::sessionBus().registerService("org.freedesktop.portal.Desktop"));
        QVERIFY(QDBusConnection::sessionBus().registerObject("/org/freedesktop/portal/desktop", &portal_, QDBusConnection::ExportAdaptors));
        QVERIFY(QDBusConnection::sessionBus().registerObject("/local/qiyi/WindowCapture", &gnome_, QDBusConnection::ExportAllSlots));
        QVERIFY(QDir().mkpath(directory_.filePath("runtime")));
        QVERIFY(QFile::setPermissions(directory_.filePath("runtime"), QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner));
        portal_.image = directory_.filePath("authorized.png");
        QImage image(2, 2, QImage::Format_RGB32); image.fill(Qt::red);
        QVERIFY(image.save(portal_.image));
        QFile png(portal_.image); QVERIFY(png.open(QIODevice::ReadOnly));
        gnome_.png = QString::fromLatin1(png.readAll().toBase64());
    }
    void init() {
        portal_.screenshotVersion = 3; portal_.targets = 14; portal_.screenshotResponse = 0;
        portal_.captures = 0; portal_.lastOptions.clear(); portal_.bindShortcut = true;
        portal_.identities.clear();
        QDBusConnection::sessionBus().unregisterService("local.qiyi.WindowCapture");
        gnome_.version = 1; gnome_.captures = 0; gnome_.error.clear();
        QFile::remove(directory_.filePath("runtime/qiyi-window-capture.token"));
        QDir(directory_.filePath("xdg-data")).removeRecursively();
    }
    void screenStreamPassesSelectedRemoteAndStopsOnRevocation() {
        const auto binary = directory_.filePath("qiyi-linux-platform");
        QVERIFY(QFile::copy(helper(), binary));
        QFile reader(directory_.filePath("wayland-screen.py"));
        QVERIFY(reader.open(QIODevice::WriteOnly));
        reader.write(R"PY(import json, os, sys
signature = os.read(3, 8).hex()
for line in sys.stdin:
    print(json.dumps({"id": json.loads(line)["id"], "signature": signature, "stream": sys.argv[1:]}), flush=True)
)PY");
        reader.close();
        QProcess process;
        start(process, {"share-screen"}, binary);
        process.write("{\"id\":\"first\"}\n");
        QTRY_VERIFY_WITH_TIMEOUT(process.canReadLine(), 5000);
        auto record = QJsonDocument::fromJson(process.readLine()).object();
        QCOMPARE(record.value("signature").toString(), "89504e470d0a1a0a");
        QCOMPARE(record.value("stream").toArray(), QJsonArray({"27", "431"}));
        QCOMPARE(portal_.lastOptions.value("types").toUInt(), 1u);
        auto closed = QDBusMessage::createSignal("/org/freedesktop/portal/desktop/session/test/screen",
                                                "org.freedesktop.portal.Session", "Closed");
        closed.setArguments({QVariantMap{}});
        QDBusConnection::sessionBus().send(closed);
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QVERIFY(readResult(process).value("error").toString().contains("已结束"));
        QCOMPARE(process.exitCode(), 1);
    }
    void statusDoesNotRequestPermissionOrTakeAScreenshot_data() {
        QTest::addColumn<uint>("version");
        QTest::addColumn<uint>("targets");
        QTest::addColumn<QString>("mode");
        QTest::newRow("active-window-only") << uint(3) << uint(8) << QString("focusedWindow");
        QTest::newRow("active-window-with-chooser") << uint(3) << uint(14) << QString("focusedWindow");
        QTest::newRow("window-chooser") << uint(3) << uint(2) << QString("interactive");
        QTest::newRow("area-chooser") << uint(3) << uint(4) << QString("interactive");
        QTest::newRow("screen-only") << uint(3) << uint(1) << QString("unavailable");
        QTest::newRow("no-targets") << uint(3) << uint(0) << QString("unavailable");
        QTest::newRow("legacy-chooser") << uint(2) << uint(0) << QString("interactive");
        QTest::newRow("unsupported-version") << uint(1) << uint(0) << QString("unavailable");
    }
    void statusDoesNotRequestPermissionOrTakeAScreenshot() {
        QFETCH(uint, version); QFETCH(uint, targets); QFETCH(QString, mode);
        portal_.screenshotVersion = version; portal_.targets = targets;
        QProcess process; start(process, {"status"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        const auto result = readResult(process);
        QCOMPARE(result["captureSupported"].toBool(), mode != "unavailable");
        QCOMPARE(result["captureBackend"].toString(), "portal");
        QCOMPARE(result["captureMode"].toString(), mode);
        QCOMPARE(portal_.captures, 0);
        QVERIFY(portal_.identities.isEmpty());
        QVERIFY(!QFile::exists(directory_.filePath("xdg-data/applications/local.qiyi.Assistant.desktop")));
    }
    void captureReadsOnlyThePortalAuthorizedImage_data() {
        QTest::addColumn<uint>("targets");
        QTest::newRow("active-window-only") << uint(8);
        QTest::newRow("active-window-preferred-over-chooser") << uint(14);
        QTest::newRow("active-window-preferred-over-screen") << uint(9);
    }
    void captureReadsOnlyThePortalAuthorizedImage() {
        QFETCH(uint, targets); portal_.targets = targets;
        QProcess process; start(process, {"capture", "--portal"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QCOMPARE(process.exitCode(), 0);
        const auto result = readResult(process);
        QFile expected(portal_.image); QVERIFY(expected.open(QIODevice::ReadOnly));
        QCOMPARE(QByteArray::fromBase64(result["png"].toString().toLatin1()), expected.readAll());
        QCOMPARE(portal_.captures, 1);
        QCOMPARE(portal_.lastOptions.value("target").toUInt(), uint(8));
        QCOMPARE(portal_.lastOptions.value("interactive").toBool(), false);
        QVERIFY(QFile::exists(directory_.filePath("xdg-data/applications/local.qiyi.Assistant.desktop")));
    }
    void cancellationReturnsAnErrorWithoutAnImage() {
        portal_.screenshotResponse = 1;
        QProcess process; start(process, {"capture", "--portal"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        const auto result = readResult(process);
        QVERIFY(process.exitCode() != 0);
        QVERIFY(result["error"].toString().contains("取消"));
        QVERIFY(!result.contains("png"));
        QCOMPARE(portal_.captures, 1);
        QCOMPARE(portal_.lastOptions.value("target").toUInt(), uint(8));
    }
    void existingDesktopIdentityIsPreserved() {
        const auto applications = directory_.filePath("xdg-data/applications");
        QVERIFY(QDir().mkpath(applications));
        QFile entry(applications + "/local.qiyi.Assistant.desktop");
        QVERIFY(entry.open(QIODevice::WriteOnly));
        const QByteArray contents = "[Desktop Entry]\nType=Application\nName=Custom Qiyi\nExec=Qiyi\n";
        QCOMPARE(entry.write(contents), contents.size()); entry.close();
        QProcess process; start(process, {"capture", "--portal"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QCOMPARE(process.exitCode(), 0);
        QVERIFY(entry.open(QIODevice::ReadOnly));
        QCOMPARE(entry.readAll(), contents);
    }
    void screenOnlyPortalNeverFallsBackToCapturingTheScreen() {
        portal_.targets = 1;
        QProcess process; start(process, {"capture", "--portal"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QVERIFY(process.exitCode() != 0);
        QCOMPARE(portal_.captures, 0);
    }
    void olderPortalsUseTheirInteractiveChooser_data() {
        QTest::addColumn<uint>("version");
        QTest::addColumn<uint>("targets");
        QTest::addColumn<uint>("target");
        QTest::newRow("version-two") << uint(2) << uint(0) << uint(0);
        QTest::newRow("window") << uint(3) << uint(2) << uint(2);
        QTest::newRow("area") << uint(3) << uint(4) << uint(4);
        QTest::newRow("window-before-area") << uint(3) << uint(6) << uint(2);
    }
    void olderPortalsUseTheirInteractiveChooser() {
        QFETCH(uint, version); QFETCH(uint, targets); QFETCH(uint, target);
        portal_.screenshotVersion = version; portal_.targets = targets;
        QProcess process; start(process, {"capture", "--portal"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QCOMPARE(process.exitCode(), 0);
        QVERIFY(portal_.lastOptions.value("interactive").toBool());
        QCOMPARE(portal_.lastOptions.value("target").toUInt(), target);
        QCOMPARE(portal_.lastOptions.contains("target"), version >= 3);
    }
    void gnomePluginIsPreferredOverTheLegacyPortalWithoutSelectingAnArea() {
        portal_.screenshotVersion = 2;
        QVERIFY(QDBusConnection::sessionBus().registerService("local.qiyi.WindowCapture"));
        QProcess process; start(process, {"status"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        const auto status = readResult(process);
        QCOMPARE(status["captureBackend"].toString(), "gnome");
        QCOMPARE(status["captureMode"].toString(), "focusedWindow");
        QCOMPARE(gnome_.captures, 0);
        QVERIFY(!QFile::exists(directory_.filePath("runtime/qiyi-window-capture.token")));
        QFile token(directory_.filePath("runtime/qiyi-window-capture.token"));
        QVERIFY(token.open(QIODevice::WriteOnly)); token.write(QByteArray(64, 'a')); token.close();
        start(process, {"capture", "--desktop"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QCOMPARE(process.exitCode(), 0);
        const auto image = readResult(process);
        QCOMPARE(image["png"].toString(), gnome_.png);
        QCOMPARE(image["appName"].toString(), "GNOME Editor");
        QCOMPARE(gnome_.captures, 1);
        QCOMPARE(portal_.captures, 0);
    }
    void missingOrIncompatiblePluginFallsBackToThePortal_data() {
        QTest::addColumn<bool>("installed");
        QTest::newRow("missing") << false;
        QTest::newRow("incompatible-protocol") << true;
    }
    void missingOrIncompatiblePluginFallsBackToThePortal() {
        QFETCH(bool, installed);
        portal_.screenshotVersion = 2;
        if (installed) {
            gnome_.version = 99;
            QVERIFY(QDBusConnection::sessionBus().registerService("local.qiyi.WindowCapture"));
        }
        QProcess process; start(process, {"status"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QCOMPARE(readResult(process)["captureMode"].toString(), "interactive");
        start(process, {"capture", "--desktop"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QCOMPARE(process.exitCode(), 0);
        QCOMPARE(portal_.captures, 1);
        QCOMPARE(gnome_.captures, 0);
    }
    void gnomeCaptureErrorsNeverOpenAnotherSelector_data() {
        QTest::addColumn<QString>("error");
        QTest::addColumn<bool>("credentials");
        QTest::newRow("locked") << QString("锁屏不允许截图") << true;
        QTest::newRow("no-window") << QString("没有活动窗口") << true;
        QTest::newRow("missing-credentials") << QString() << false;
    }
    void gnomeCaptureErrorsNeverOpenAnotherSelector() {
        QFETCH(QString, error); QFETCH(bool, credentials);
        QVERIFY(QDBusConnection::sessionBus().registerService("local.qiyi.WindowCapture"));
        gnome_.error = error;
        if (credentials) {
            QFile token(directory_.filePath("runtime/qiyi-window-capture.token"));
            QVERIFY(token.open(QIODevice::WriteOnly)); token.write(QByteArray(64, 'a'));
        }
        QProcess process; start(process, {"capture", "--desktop"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QVERIFY(process.exitCode() != 0);
        QVERIFY(readResult(process).contains("error"));
        QCOMPARE(portal_.captures, 0);
    }
    void shortcutRequiresBindingAndReportsTheActualKey() {
        QProcess process; start(process, {"watch-shortcut"});
        QByteArray output;
        QTRY_VERIFY_WITH_TIMEOUT((output += process.readAllStandardOutput()).contains("shortcut"), 5000);
        QVERIFY(output.contains("Super+S"));
        QVERIFY(output.contains("ready"));
        process.terminate(); QVERIFY(process.waitForFinished(2000));
    }
    void declinedShortcutIsNotReportedAsRegistered() {
        portal_.bindShortcut = false;
        QProcess process; start(process, {"watch-shortcut"});
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        const auto result = readResult(process);
        QVERIFY(process.exitCode() != 0);
        QVERIFY(result.contains("error"));
        QVERIFY(!result.contains("event"));
    }
    void portalDisconnectInvalidatesTheShortcutSession() {
        QProcess process; start(process, {"watch-shortcut"});
        QByteArray output;
        QTRY_VERIFY_WITH_TIMEOUT((output += process.readAllStandardOutput()).contains("ready"), 5000);
        QVERIFY(QDBusConnection::sessionBus().unregisterService("org.freedesktop.portal.Desktop"));
        QTRY_COMPARE_WITH_TIMEOUT(process.state(), QProcess::NotRunning, 5000);
        QVERIFY(process.exitCode() != 0);
        QVERIFY(process.readAllStandardOutput().contains("error"));
        QVERIFY(QDBusConnection::sessionBus().registerService("org.freedesktop.portal.Desktop"));
    }
    void malformedX11FrameRequestsReceiveErrors() {
        auto environment = QProcessEnvironment::systemEnvironment();
        environment.insert("DISPLAY", ":65534");
        environment.insert("XDG_SESSION_TYPE", "x11");
        environment.insert("QT_QPA_PLATFORM", "offscreen");
        QProcess stream;
        stream.setProcessEnvironment(environment);
        stream.start(helper(), {"share-screen"});
        QVERIFY(stream.waitForStarted());
        stream.write("{\"id\":\"split\",");
        stream.write("\"method\":\"unknown\"}\n");
        QTRY_VERIFY(stream.canReadLine());
        const auto reply = QJsonDocument::fromJson(stream.readLine()).object();
        QCOMPARE(reply.value("id").toString(), "split");
        QVERIFY(reply.value("error").toObject().contains("message"));
        stream.write(QByteArray(65537, 'x'));
        QTRY_COMPARE(stream.state(), QProcess::NotRunning);
        QCOMPARE(stream.exitCode(), 1);
        QVERIFY(readResult(stream).value("error").toString().contains("过长"));
    }
    void x11PinsTheWindowAndRejectsAClosedTarget() {
        auto xvfb = qEnvironmentVariable("QIYI_XVFB_EXECUTABLE", QStandardPaths::findExecutable("Xvfb"));
        if (xvfb.isEmpty()) QSKIP("Install Xvfb to exercise X11 capture");
        QProcess server;
        server.start(xvfb, {"-displayfd", "1", "-screen", "0", "800x600x24", "-nolisten", "tcp"});
        QVERIFY(server.waitForStarted());
        QVERIFY(server.waitForReadyRead(3000));
        bool validDisplay = false;
        const auto displayNumber = QString::fromLatin1(server.readLine().trimmed());
        displayNumber.toUInt(&validDisplay);
        QVERIFY(validDisplay);
        QVERIFY(server.state() == QProcess::Running);
        const auto displayName = ":" + displayNumber;
        Display *display = nullptr;
        for (int attempt = 0; attempt < 100 && !display; ++attempt) {
            display = XOpenDisplay(displayName.toLocal8Bit());
            if (!display) QTest::qWait(20);
        }
        QVERIFY(display);
        const auto root = DefaultRootWindow(display);
        XCompositeRedirectSubwindows(display, root, CompositeRedirectAutomatic);
        const auto first = XCreateSimpleWindow(display, root, 0, 0, 120, 80, 0, 0, 0xff0000);
        const auto second = XCreateSimpleWindow(display, root, 200, 0, 120, 80, 0, 0, 0x0000ff);
        XMapWindow(display, first); XMapWindow(display, second);
        const auto active = XInternAtom(display, "_NET_ACTIVE_WINDOW", False);
        XChangeProperty(display, root, active, XA_WINDOW, 32, PropModeReplace, reinterpret_cast<const unsigned char *>(&first), 1);
        XSync(display, False);
        auto environment = QProcessEnvironment::systemEnvironment();
        environment.insert("DISPLAY", displayName); environment.insert("XDG_SESSION_TYPE", "x11");
        environment.insert("QT_QPA_PLATFORM", "xcb"); environment.remove("WAYLAND_DISPLAY");
        QProcess screen; screen.setProcessEnvironment(environment); screen.start(helper(), {"capture", "--screen"});
        QVERIFY(screen.waitForFinished(5000));
        const auto desktop = QImage::fromData(QByteArray::fromBase64(readResult(screen)["png"].toString().toLatin1()));
        QCOMPARE(desktop.size(), QSize(800, 600));
        QCOMPARE(desktop.pixelColor(60, 40), QColor(Qt::red));
        QCOMPARE(desktop.pixelColor(260, 40), QColor(Qt::blue));
        QProcess stream;
        stream.setProcessEnvironment(environment);
        stream.start(helper(), {"share-screen"});
        QVERIFY(stream.waitForStarted(5000));
        const auto streamPid = stream.processId();
        for (int i = 1; i <= 3; ++i) {
            if (i == 3) {
                XSetWindowBackground(display, first, 0x00ff00);
                XClearWindow(display, first);
                XSync(display, False);
            }
            const QByteArray id = QByteArray::number(i);
            stream.write("{\"jsonrpc\":\"2.0\",\"id\":\"" + id + "\",\"method\":\"frame\"}\n");
            QTRY_VERIFY_WITH_TIMEOUT(stream.canReadLine(), 5000);
            const auto response = QJsonDocument::fromJson(stream.readLine()).object();
            QCOMPARE(response.value("id").toString(), QString::fromLatin1(id));
            const auto image = QImage::fromData(QByteArray::fromBase64(
                response.value("result").toObject().value("png").toString().toLatin1()));
            QCOMPARE(image.size(), QSize(800, 600));
            QCOMPARE(image.pixelColor(60, 40), i == 3 ? QColor(Qt::green) : QColor(Qt::red));
            QCOMPARE(stream.processId(), streamPid);
        }
        stream.closeWriteChannel();
        QVERIFY(stream.waitForFinished(5000));
        QCOMPARE(stream.exitCode(), 0);
        XSetWindowBackground(display, first, 0xff0000);
        XClearWindow(display, first);
        XSync(display, False);
        QElapsedTimer focusTime; focusTime.start();
        QProcess focus; focus.setProcessEnvironment(environment); focus.start(helper(), {"focus"});
        QVERIFY(focus.waitForFinished(5000));
        qInfo() << "X11 single focus helper elapsed ms:" << focusTime.elapsed();
        QCOMPARE(readResult(focus)["window"].toString(), QString::number(first));
        const auto child = XCreateSimpleWindow(display, first, 5, 5, 20, 20, 0, 0, 0xff0000);
        XMapWindow(display, child);
        XDeleteProperty(display, root, active);
        XSetInputFocus(display, child, RevertToParent, CurrentTime);
        XSync(display, False);
        focus.start(helper(), {"focus"});
        QVERIFY(focus.waitForFinished(5000));
        QCOMPARE(readResult(focus)["window"].toString(), QString::number(first));
        XChangeProperty(display, root, active, XA_WINDOW, 32, PropModeReplace, reinterpret_cast<const unsigned char *>(&second), 1);
        XMoveWindow(display, second, 20, 0);
        XSync(display, False);
        QProcess capture; capture.setProcessEnvironment(environment); capture.start(helper(), {"capture", "--window", QString::number(first)});
        QVERIFY(capture.waitForFinished(5000));
        const auto png = QByteArray::fromBase64(readResult(capture)["png"].toString().toLatin1());
        const auto image = QImage::fromData(png);
        QCOMPARE(image.size(), QSize(120, 80));
        QCOMPARE(image.pixelColor(60, 40), QColor(Qt::red));
        auto scaledEnvironment = environment;
        scaledEnvironment.insert("QT_SCALE_FACTOR", "2");
        capture.setProcessEnvironment(scaledEnvironment);
        capture.start(helper(), {"capture", "--window", QString::number(first)});
        QVERIFY(capture.waitForFinished(5000));
        const auto scaledImage = QImage::fromData(QByteArray::fromBase64(readResult(capture)["png"].toString().toLatin1()));
        QCOMPARE(scaledImage.size(), QSize(120, 80));
        QCOMPARE(scaledImage.pixelColor(60, 40), QColor(Qt::red));
        const auto frame = XCreateSimpleWindow(display, root, 0, 100, 160, 130, 0, 0, 0x00ff00);
        const auto client = XCreateSimpleWindow(display, frame, 10, 20, 120, 80, 0, 0, 0xff0000);
        XMapWindow(display, frame); XMapWindow(display, client);
        XMoveWindow(display, second, 20, 120); XRaiseWindow(display, second); XSync(display, False);
        capture.start(helper(), {"capture", "--window", QString::number(client)});
        QVERIFY(capture.waitForFinished(5000));
        const auto framedImage = QImage::fromData(QByteArray::fromBase64(readResult(capture)["png"].toString().toLatin1()));
        QCOMPARE(framedImage.size(), QSize(120, 80));
        QCOMPARE(framedImage.pixelColor(60, 40), QColor(Qt::red));
        const auto sibling = XCreateSimpleWindow(display, frame, 10, 20, 120, 80, 0, 0, 0x0000ff);
        const auto wmState = XInternAtom(display, "WM_STATE", False);
        const unsigned long normalState[] = {NormalState, None};
        for (const auto managed : {client, sibling})
            XChangeProperty(display, managed, wmState, wmState, 32, PropModeReplace,
                            reinterpret_cast<const unsigned char *>(normalState), 2);
        XMapWindow(display, sibling); XSync(display, False);
        XDeleteProperty(display, root, active); XSetInputFocus(display, client, RevertToParent, CurrentTime); XSync(display, False);
        focus.start(helper(), {"focus"}); QVERIFY(focus.waitForFinished(5000));
        const auto focusedClient = readResult(focus)["window"].toString();
        QCOMPARE(focusedClient, QString::number(client));
        capture.start(helper(), {"capture", "--window", focusedClient});
        QVERIFY(capture.waitForFinished(5000));
        QVERIFY(capture.exitCode() != 0);
        QVERIFY(readResult(capture)["error"].toString().contains("兄弟窗口"));
        XSetInputFocus(display, frame, RevertToParent, CurrentTime); XSync(display, False);
        focus.start(helper(), {"focus"}); QVERIFY(focus.waitForFinished(5000));
        QVERIFY(focus.exitCode() != 0);
        QVERIFY(readResult(focus)["error"].toString().contains("客户窗口"));
        XDestroyWindow(display, sibling);
        const auto holder = XCreateSimpleWindow(display, frame, 10, 20, 130, 100, 0, 0, 0x00ff00);
        XMapWindow(display, holder); XReparentWindow(display, client, holder, 0, 0); XMapWindow(display, client);
        XSync(display, False);
        capture.start(helper(), {"capture", "--window", QString::number(client)});
        QVERIFY(capture.waitForFinished(5000));
        const auto nestedImage = QImage::fromData(QByteArray::fromBase64(readResult(capture)["png"].toString().toLatin1()));
        QCOMPARE(nestedImage.size(), QSize(120, 80));
        QCOMPARE(nestedImage.pixelColor(60, 40), QColor(Qt::red));
        const auto innerSibling = XCreateSimpleWindow(display, holder, 0, 0, 120, 80, 0, 0, 0x0000ff);
        XMapWindow(display, innerSibling); XSync(display, False);
        capture.start(helper(), {"capture", "--window", QString::number(client)});
        QVERIFY(capture.waitForFinished(5000));
        QVERIFY(capture.exitCode() != 0);
        QVERIFY(readResult(capture)["error"].toString().contains("兄弟窗口"));
        XDestroyWindow(display, innerSibling);
        const auto outerSibling = XCreateSimpleWindow(display, frame, 10, 20, 120, 80, 0, 0, 0x0000ff);
        XMapWindow(display, outerSibling); XSync(display, False);
        capture.start(helper(), {"capture", "--window", QString::number(client)});
        QVERIFY(capture.waitForFinished(5000));
        QVERIFY(capture.exitCode() != 0);
        QVERIFY(readResult(capture)["error"].toString().contains("兄弟窗口"));
        XDestroyWindow(display, frame); XSync(display, False);
        // A non-composited target has no reliable independent pixel store.
        XCompositeUnredirectSubwindows(display, root, CompositeRedirectAutomatic);
        XSync(display, False);
        capture.start(helper(), {"capture", "--window", QString::number(first)});
        QVERIFY(capture.waitForFinished(5000));
        QVERIFY(capture.exitCode() != 0);
        QVERIFY(readResult(capture)["error"].toString().contains("独立内容"));
        QProcess watcher; watcher.setProcessEnvironment(environment); watcher.start(helper(), {"watch-shortcut"});
        QVERIFY(watcher.waitForReadyRead(3000));
        QVERIFY(watcher.readAllStandardOutput().contains("ready"));
        QLibrary xtst("Xtst", 6);
        using FakeKey = Bool (*)(Display *, unsigned int, Bool, unsigned long);
        const auto fakeKey = reinterpret_cast<FakeKey>(xtst.resolve("XTestFakeKeyEvent"));
        QVERIFY2(fakeKey, "Install libXtst6 to exercise native hotkey target selection");
        XChangeProperty(display, root, active, XA_WINDOW, 32, PropModeReplace, reinterpret_cast<const unsigned char *>(&first), 1);
        for (const auto symbol : {XK_Control_L, XK_Alt_L, XK_s}) fakeKey(display, XKeysymToKeycode(display, symbol), True, 0);
        for (const auto symbol : {XK_s, XK_Alt_L, XK_Control_L}) fakeKey(display, XKeysymToKeycode(display, symbol), False, 0);
        XSync(display, False);
        QVERIFY(watcher.waitForReadyRead(3000));
        const auto shortcut = QJsonDocument::fromJson(watcher.readLine()).object();
        QCOMPARE(shortcut["event"].toString(), "shortcut");
        QCOMPARE(shortcut["window"].toString(), QString::number(first));
        XChangeProperty(display, root, active, XA_WINDOW, 32, PropModeReplace, reinterpret_cast<const unsigned char *>(&second), 1);
        XSync(display, False);
        QProcess conflict; conflict.setProcessEnvironment(environment); conflict.start(helper(), {"watch-shortcut"});
        QVERIFY(conflict.waitForFinished(3000));
        QVERIFY(conflict.exitCode() != 0);
        QVERIFY(readResult(conflict)["error"].toString().contains("占用"));
        watcher.terminate(); QVERIFY(watcher.waitForFinished(2000));
        XDestroyWindow(display, first); XSync(display, False);
        capture.start(helper(), {"capture", "--window", QString::number(first)});
        QVERIFY(capture.waitForFinished(5000));
        QVERIFY(capture.exitCode() != 0);
        QVERIFY(readResult(capture).contains("error"));
        watcher.start(helper(), {"watch-shortcut"});
        QVERIFY(watcher.waitForReadyRead(3000));
        QVERIFY(watcher.readAllStandardOutput().contains("ready"));
        watcher.terminate(); QVERIFY(watcher.waitForFinished(2000));
        XCloseDisplay(display);
        server.terminate(); QVERIFY(server.waitForFinished(2000));
        server.start(xvfb, {"-displayfd", "1", "-screen", "0", "800x600x24", "-nolisten", "tcp", "-extension", "COMPOSITE"});
        QVERIFY(server.waitForStarted()); QVERIFY(server.waitForReadyRead(3000));
        const auto limitedDisplay = ":" + QString::fromLatin1(server.readLine().trimmed());
        environment.insert("DISPLAY", limitedDisplay);
        QProcess status; status.setProcessEnvironment(environment); status.start(helper(), {"status"});
        QVERIFY(status.waitForFinished(5000));
        const auto unsupported = readResult(status);
        QVERIFY(!unsupported["captureSupported"].toBool());
        QCOMPARE(unsupported["captureMode"].toString(), "unavailable");
        QVERIFY(unsupported["message"].toString().contains("Composite"));
        server.terminate(); QVERIFY(server.waitForFinished(2000));
    }
};
QTEST_GUILESS_MAIN(LinuxPlatformTests)
#include "test_linux_platform.moc"
