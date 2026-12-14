#pragma once
#include <QHash>
#include <QJsonObject>
#include "backend_gateway.h"
#include <QProcess>
#include <QTimer>
#include <functional>

class BackendClient final : public BackendGateway {
    Q_OBJECT
public:
    explicit BackendClient(QObject *parent = nullptr);
    ~BackendClient() override;
    void start(const QString &executable, const QString &directory, bool hotkey = true, const QStringList &prefix = {}) override;
    void request(const QString &method, const QJsonObject &params, Reply reply = {}) override;
    void shutdown() override;
    bool isRunning() const override;
private:
    void consume();
    void failPending(const QString &reason);
    QProcess process_;
    QTimer shutdownDeadline_;
    QByteArray buffer_;
    qsizetype consumed_ = 0;
    qsizetype scanned_ = 0;
    QByteArray diagnostics_;
    QHash<QString, Reply> pending_;
    quint64 sequence_ = 0;
    quint64 processRevision_ = 0;
    bool closing_ = false;
    bool invalid_ = false;
};
