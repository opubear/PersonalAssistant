#pragma once
#include "backend_client.h"
#include "viewmodels/desktop_view_model.h"
#include "viewmodels/memory_view_model.h"
#include "viewmodels/screen_view_model.h"
#include <QMainWindow>
#include <QPointer>

class QComboBox;
class QDialog;
class QLabel;
class QLineEdit;
class QPlainTextEdit;
class QPushButton;
class QTextBrowser;
class QTreeWidget;
class QTabWidget;
class QScrollArea;
class QStackedWidget;
class MemoryPanel;
class ImagePreview;
class QAction;
class QSystemTrayIcon;
class QTimer;

// View: widget composition, rendering, native dialogs and window lifecycle only.
class MainWindow final : public QMainWindow {
    Q_OBJECT
  public:
    MainWindow(QString backend, QString directory, bool hotkey = true, QWidget *parent = nullptr,
               QStringList backendArguments = {});
    void connectBackend();
  signals:
    void shutdownComplete();

  protected:
    void closeEvent(QCloseEvent *event) override;
    void resizeEvent(QResizeEvent *event) override;
    bool event(QEvent *event) override;

  private:
    void buildInterface();
    void buildStatusTray();
    void updateBackgroundStatus();
    void showMainWindow();
    QWidget *makeLibrary();
    QWidget *makeConversation();
    QWidget *makeSettings();
    void initialize();
    void renderState();
    void renderLibrary();
    void renderContent();
    void showSelected();
    void submitText(bool asQuestion);
    void importImages();
    void startAgent();
    void saveReaderSettings();
    void renderReaderSettings();
    void showPermissions(const QJsonObject &permissions);
    void updateAnalysisStatus();
    void appendMessage(const QString &heading, const QString &text);
    void showFailure(const QString &message);
    void showInteraction(const QJsonObject &request);
    void cancelInteraction(const QString &id);

    BackendClient client_;
    DesktopViewModel viewModel_;
    MemoryViewModel memoryViewModel_;
    ScreenViewModel screenModel_;
    QString presentedReaderProblem_;
    QTabWidget *workspaceTabs_ = nullptr;
    QWidget *settingsPanel_ = nullptr, *libraryPanel_ = nullptr;
    QStackedWidget *conversationStack_ = nullptr, *libraryStack_ = nullptr;
    MemoryPanel *memories_ = nullptr;
    QPushButton *remember_ = nullptr, *memoryNavigation_ = nullptr;
    QPushButton *settingsToggle_ = nullptr;
    QTreeWidget *library_ = nullptr;
    QLineEdit *filter_ = nullptr, *executable_ = nullptr, *arguments_ = nullptr, *agentModel_ = nullptr;
    QComboBox *provider_ = nullptr, *readerProvider_ = nullptr, *readerEffort_ = nullptr;
    QLineEdit *readerExecutable_ = nullptr, *readerArguments_ = nullptr, *readerModel_ = nullptr;
    QPlainTextEdit *basePrompt_ = nullptr, *input_ = nullptr, *content_ = nullptr;
    QTextBrowser *transcript_ = nullptr;
    QTimer *analysisTimer_ = nullptr;
    quint64 imageRevision_ = 0;
    ImagePreview *image_ = nullptr;
    QLabel *summary_ = nullptr, *connection_ = nullptr, *agentStatus_ = nullptr, *permissionStatus_ = nullptr;
    QLabel *libraryCount_ = nullptr, *libraryEmpty_ = nullptr, *composerHint_ = nullptr;
    QLabel *voiceConnection_ = nullptr;
    QLabel *readerStatus_ = nullptr, *analysisStatus_ = nullptr, *readerProblem_ = nullptr;
    QPlainTextEdit *progress_ = nullptr;
    QTabWidget *tabs_ = nullptr;
    QScrollArea *imageScroll_ = nullptr;
    QPushButton *start_ = nullptr, *stop_ = nullptr, *ask_ = nullptr, *save_ = nullptr, *capture_ = nullptr,
                *reconnect_ = nullptr;
    QPushButton *voice_ = nullptr;
    QPushButton *accessibility_ = nullptr, *screenRecording_ = nullptr;
    QPushButton *summarize_ = nullptr, *openOriginal_ = nullptr, *saveReader_ = nullptr, *openSummary_ = nullptr;
    QHash<QString, QPointer<QDialog>> interactions_;
    QSystemTrayIcon *statusTray_ = nullptr;
    QAction *backgroundStatus_ = nullptr, *backgroundAgent_ = nullptr, *backgroundQuit_ = nullptr;
};
