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
    bool supported() const { return supported_; }
    bool asking() const { return asking_ || voiceAsking_; }
    void start(int intervalMs, const QString &comparison, const QString &context, int fullFrameInterval = 5);
    void stop();
    void ask(const QString &text);
  signals:
    void changed();
    void newSession();
    void sessionEnded();
    void progress(const QString &text);
    void imageInput(const QJsonObject &data);
    void imageResult(const QJsonObject &data);
    void timing(const QJsonObject &data);
    void message(const QString &who, const QString &text);
    void accepted(const QString &text);

  private:
    void update(const QJsonObject &status);
    void showAnswer(const QJsonObject &answer);
    BackendGateway &backend_;
    QString id_, state_ = "stopped", detail_;
    QJsonObject stateBeforeStop_;
    bool connected_ = false, asking_ = false, voiceAsking_ = false;
    bool resetContextOnStop_ = false;
    bool supported_ = true;
    int revision_ = 0;
};
