#pragma once
#include "backend_gateway.h"
#include <QJsonArray>

class MemoryViewModel final : public QObject {
    Q_OBJECT
  public:
    explicit MemoryViewModel(BackendGateway &backend, QObject *parent = nullptr);
    const QJsonArray &local() const { return local_; }
    const QJsonArray &server() const { return server_; }
    QJsonObject serverSettings() const { return serverSettings_; }
    QString directory() const { return directory_; }
    bool ready() const { return ready_; }
    bool uploading() const { return uploading_; }
    bool canUpload(const QJsonObject &memory, bool local) const;
    void initialize(const QJsonObject &state);
    void refreshLocal();
    void refreshServer();
    void save(QJsonObject memory, const QJsonObject &existing, const QString &sourceId, BackendGateway::Reply reply);
    void remove(const QJsonObject &memory, bool local);
    void prepareUpload(const QJsonObject &memory);
    void commitUpload(const QString &id, BackendGateway::Reply reply);
    void configureServer(const QString &url, const QString &token, BackendGateway::Reply reply);
    void disconnectServer(BackendGateway::Reply reply);
    void select(const QJsonObject &memory, bool local);
    void loadOriginal();
    static QJsonObject draftFromSource(const QJsonObject &source);
    static QString validationError(const QJsonObject &memory);
  signals:
    void stateChanged();
    void localChanged();
    void serverChanged();
    void serverLoaded();
    void originalLoaded(const QJsonObject &source, bool local);
    void uploadPrepared(const QJsonObject &preview);
    void message(const QString &message);

  private:
    void changeServer(const QString &method, const QJsonObject &params, BackendGateway::Reply reply);
    BackendGateway &backend_;
    QJsonArray local_, server_;
    QJsonObject serverSettings_, selection_;
    QString directory_;
    bool ready_ = false, selectedLocal_ = true, uploading_ = false;
    bool configuringServer_ = false;
    int localRevision_ = 0, serverRevision_ = 0, selectionRevision_ = 0;
    int connectionRevision_ = 0;
};
