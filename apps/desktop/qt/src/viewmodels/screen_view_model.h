#pragma once
#include "backend_gateway.h"

class ScreenViewModel final : public QObject {
    Q_OBJECT
  public:
    explicit ScreenViewModel(BackendGateway &backend, QObject *parent = nullptr);
    QString state() const { return state_; }
    QString id() const { return id_; }
    QString detail() const { return detail_; }
    bool connected() const { return connected_; }
    bool asking() const { return asking_ || voiceAsking_; }
    void start(int intervalMs, const QString &comparison, const QString &context);
    void stop();
    void ask(const QString &text);
  signals:
    void changed();
    void newSession();
    void frame(const QJsonObject &data);
    void message(const QString &who, const QString &text);
    void accepted(const QString &text);

  private:
    void update(const QJsonObject &status);
    void showAnswer(const QJsonObject &answer);
    BackendGateway &backend_;
    QString id_, state_ = "stopped", detail_;
    bool connected_ = false, asking_ = false, voiceAsking_ = false;
    int revision_ = 0;
};
