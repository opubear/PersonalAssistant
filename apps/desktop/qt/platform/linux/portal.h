#pragma once
#include <QDBusConnection>
#include <QDBusObjectPath>
#include <QJsonObject>
#include <QObject>
#include <QVariantMap>
#include <functional>

using PortalResult = std::function<void(const QVariantMap &, const QString &)>;
class QProcess;

class PortalRequest : public QObject {
    Q_OBJECT
public:
    PortalRequest(const QString &interface, const QString &method, const QVariantList &arguments,
                  QVariantMap options, PortalResult completion, QObject *parent);
    ~PortalRequest() override;
private slots:
    void response(uint code, const QVariantMap &results);
private:
    void finish(const QVariantMap &results, const QString &error);
    void close();
    QDBusConnection bus_ = QDBusConnection::sessionBus();
    QString path_;
    PortalResult completion_;
    bool finished_ = false;
};

class PortalDesktop : public QObject {
    Q_OBJECT
public:
    using Emit = std::function<void(const QJsonObject &)>;
    explicit PortalDesktop(Emit emitRecord, QObject *parent = nullptr);
    static uint property(const QString &interface, const QString &name);
    static QJsonObject captureStatus();
    void capture();
    void shareScreen();
    void watchShortcut();
private slots:
    void activated(const QDBusObjectPath &session, const QString &shortcut, qulonglong timestamp, const QVariantMap &options);
    void sessionClosed();
    void screenClosed(const QVariantMap &details);
private:
    void bindShortcut();
    void openScreenStream(const QVariantMap &result);
    void watchPortalService();
    bool registerApplication();
    void fail(const QString &message);
    QDBusConnection bus_ = QDBusConnection::sessionBus();
    QString session_;
    QProcess *reader_ = nullptr;
    bool failed_ = false;
    Emit emit_;
};
