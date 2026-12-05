#pragma once
#include "backend_gateway.h"
#include <QJsonArray>
#include <QSet>

struct DesktopState {
    bool ready = false, starting = false, asking = false, saving = false, readerSaving = false;
    bool closing = false, capturing = false, hasAssistant = false, readerConfigured = false;
    QString connection = "正在连接后端…", agent = "stopped", readerStatus, readerProblem, progress;
    QJsonObject configuration, readerConfiguration, readerDefaults, permissions, assistant, voice;
    QStringList agentProviders;
};

class DesktopViewModel final : public QObject {
    Q_OBJECT
  public:
    DesktopViewModel(BackendGateway &backend, QString executable, QString directory, bool hotkey, QStringList arguments,
                     QObject *parent = nullptr);
    const DesktopState &state() const { return state_; }
    const QJsonArray &records() const { return records_; }
    QJsonArray visibleRecords() const;
    bool matches(const QJsonObject &record) const;
    QString selectedId() const { return selectedId_; }
    QJsonObject selectedRecord() const;
    QJsonObject content() const { return content_; }
    QString query() const { return query_; }
    QString directory() const { return directory_; }
    bool isRunning() const { return backend_.isRunning(); }
    bool canSummarize() const;
    QString summarizeLabel() const;
    QString analysisDescription() const;
    void connectBackend();
    void refreshLibrary();
    void selectSource(const QString &id);
    void setQuery(const QString &query);
    void saveText(const QString &text);
    void ask(const QString &text);
    void importImages(const QStringList &paths);
    void summarizeSelected();
    void startAgent(const QJsonObject &draft);
    void stopAgent();
    void toggleVoice(const QString &screenSessionId = {});
    void saveReader(const QJsonObject &draft);
    void requestPermissions(const QString &kind = {});
    void capture();
    void respond(const QJsonObject &response);
    void shutdown();
    static QString stage(const QJsonObject &record);
    static QString stageTitle(const QString &stage);
    static bool analysisBusy(const QString &stage);
    static QString voiceReplyHint(const QJsonObject &voice);
    static bool usesApi(const QString &provider);
    static QString defaultArguments(const QString &provider);
    static QJsonObject configuration(const QJsonObject &draft, QString &error);
  signals:
    void stateChanged();
    void initialized();
    void libraryChanged();
    void contentChanged();
    void readerConfigurationChanged();
    void message(const QString &heading, const QString &text);
    void notice(const QString &text);
    void failure(const QString &text);
    void textAccepted(const QString &text);
    void sourceForMemory(const QJsonObject &source);
    void interactionRequested(const QJsonObject &request);
    void interactionCancelled(const QString &id);
    void captureVisibilityChanged(bool visible);
    void stopped();
  public slots:
    void prepareMemory();

  private:
    void initialize(const QJsonObject &state);
    void handleEvent(const QString &name, const QJsonObject &data);
    void disconnect(const QString &reason);
    void readSelected();
    void analysisChanged(const QJsonObject &data);
    void updateReader(const QJsonObject &reader);
    void importNextImage();
    void finishCapture();
    bool validText(const QString &text);
    BackendGateway &backend_;
    QString executable_, directory_, selectedId_, query_;
    QStringList arguments_;
    bool hotkey_;
    DesktopState state_;
    QJsonArray records_;
    QJsonObject content_;
    QSet<QString> interactions_;
    QStringList pendingImages_;
    bool importingImage_ = false;
    int libraryRevision_ = 0, contentRevision_ = 0, selectionRevision_ = 0, sessionRevision_ = 0, voiceRevision_ = 0;
    int agentEventRevision_ = 0, voiceEventRevision_ = 0, captureRevision_ = 0;
};
