#pragma once
#include <QJsonObject>
#include <QObject>
#include <QStringList>
#include <functional>

// The presentation layer depends on this port, never on a process or a widget.
class BackendGateway : public QObject {
    Q_OBJECT
  public:
    using Reply = std::function<void(const QJsonValue &, const QString &)>;
    using QObject::QObject;
    virtual void start(const QString &executable, const QString &directory, bool hotkey, const QStringList &prefix) = 0;
    virtual void request(const QString &method, const QJsonObject &params, Reply reply = {}) = 0;
    virtual void shutdown() = 0;
    virtual bool isRunning() const = 0;
  signals:
    void connected(const QJsonObject &initialState);
    void eventReceived(const QString &name, const QJsonObject &data);
    void disconnected(const QString &reason);
    void stopped();
};
