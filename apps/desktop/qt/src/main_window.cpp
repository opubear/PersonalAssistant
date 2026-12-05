#include "main_window.h"
#include "screen_panel.h"
#include "memory_panel.h"
#include "image_preview.h"
#include "ui_theme.h"
#include "viewmodels/theme_view_model.h"
#include <QButtonGroup>
#include <QTabBar>
#include <QAction>
#include <QApplication>
#include <QCloseEvent>
#include <QComboBox>
#include <QDesktopServices>
#include <QDialog>
#include <QDialogButtonBox>
#include <QDateTime>
#include <QFileDialog>
#include <QFormLayout>
#include <QFrame>
#include <QGroupBox>
#include <QHeaderView>
#include <QJsonDocument>
#include <QLabel>
#include <QLineEdit>
#include <QMenu>
#include <QPainter>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QScrollArea>
#include <QShortcut>
#include <QSignalBlocker>
#include <QSplitter>
#include <QStackedWidget>
#include <QStyledItemDelegate>
#include <QStyle>
#include <QStatusBar>
#include <QSystemTrayIcon>
#include <QTabWidget>
#include <QTextBrowser>
#include <QTextBlock>
#include <QTextCursor>
#include <QTimer>
#include <QTreeWidget>
#include <QUrl>
#include <QVBoxLayout>

namespace {
QLabel *wrapped(const QString &text) {
    auto *label = new QLabel(text);
    label->setWordWrap(true);
    label->setTextFormat(Qt::PlainText);
    return label;
}

// Keep native selection and keyboard behavior while giving each source a readable second line.
class LibraryItemDelegate final : public QStyledItemDelegate {
  public:
    using QStyledItemDelegate::QStyledItemDelegate;
    QSize sizeHint(const QStyleOptionViewItem &option, const QModelIndex &index) const override {
        return {QStyledItemDelegate::sizeHint(option, index).width(), 66};
    }
    void paint(QPainter *painter, const QStyleOptionViewItem &option, const QModelIndex &index) const override {
        if (index.column() == 0) {
            QStyledItemDelegate::paint(painter, option, index);
            return;
        }
        QStyleOptionViewItem background(option);
        initStyleOption(&background, index);
        background.text.clear();
        const auto *style = option.widget ? option.widget->style() : QApplication::style();
        style->drawControl(QStyle::CE_ItemViewItem, &background, painter, option.widget);
        painter->save();
        const auto rect = option.rect.adjusted(7, 10, -9, -9);
        auto font = option.font;
        font.setWeight(QFont::Medium);
        painter->setFont(font);
        painter->setPen(
            option.palette.color(option.state & QStyle::State_Selected ? QPalette::HighlightedText : QPalette::Text));
        painter->drawText(rect, Qt::AlignLeft | Qt::AlignTop,
                          QFontMetrics(font).elidedText(index.data().toString(), Qt::ElideRight, rect.width()));
        font.setPixelSize(12);
        font.setWeight(QFont::Normal);
        painter->setFont(font);
        painter->setPen(option.palette.color(QPalette::PlaceholderText));
        painter->drawText(
            rect, Qt::AlignLeft | Qt::AlignBottom,
            QFontMetrics(font).elidedText(index.data(Qt::UserRole + 1).toString(), Qt::ElideRight, rect.width()));
        painter->restore();
    }
};
} // namespace

MainWindow::MainWindow(QString backend, QString directory, bool hotkey, QWidget *parent, QStringList backendArguments)
    : QMainWindow(parent), client_(this),
      viewModel_(client_, std::move(backend), std::move(directory), hotkey, std::move(backendArguments), this),
      memoryViewModel_(client_, this), screenModel_(client_, this) {
    setWindowTitle("栖忆 · 个人记忆工作台");
    resize(1360, 880);
    setMinimumSize(980, 700);
    buildInterface();
    buildStatusTray();
    connect(&viewModel_, &DesktopViewModel::initialized, this, &MainWindow::initialize);
    connect(&viewModel_, &DesktopViewModel::stateChanged, this, &MainWindow::renderState);
    connect(&viewModel_, &DesktopViewModel::libraryChanged, this, &MainWindow::renderLibrary);
    connect(&viewModel_, &DesktopViewModel::contentChanged, this, &MainWindow::renderContent);
    connect(&viewModel_, &DesktopViewModel::readerConfigurationChanged, this, &MainWindow::renderReaderSettings);
    connect(&viewModel_, &DesktopViewModel::message, this, &MainWindow::appendMessage);
    connect(&viewModel_, &DesktopViewModel::failure, this, &MainWindow::showFailure);
    connect(&viewModel_, &DesktopViewModel::notice, this,
            [this](const QString &text) { statusBar()->showMessage(text); });
    connect(&viewModel_, &DesktopViewModel::textAccepted, this, [this](const QString &text) {
        if (input_->toPlainText() == text)
            input_->clear();
    });
    connect(&viewModel_, &DesktopViewModel::sourceForMemory, this, [this](const QJsonObject &source) {
        memoryNavigation_->click();
        memories_->addFromSource(source);
    });
    connect(&viewModel_, &DesktopViewModel::interactionRequested, this, &MainWindow::showInteraction);
    connect(&viewModel_, &DesktopViewModel::interactionCancelled, this, &MainWindow::cancelInteraction);
    connect(&viewModel_, &DesktopViewModel::captureVisibilityChanged, this,
            [this, wasVisible = false](bool visible) mutable {
                if (!visible) { wasVisible = isVisible(); hide(); }
                else if (wasVisible) show();
            });
    connect(&viewModel_, &DesktopViewModel::stopped, this, [this] {
        if (viewModel_.state().closing)
            close();
    });
    renderState();
}

void MainWindow::buildStatusTray() {
    // Draw a template icon so the system can adapt it to light and dark menu bars.
    QPixmap pixels(44, 44);
    pixels.setDevicePixelRatio(2);
    pixels.fill(Qt::transparent);
    QPainter painter(&pixels);
    painter.setRenderHint(QPainter::Antialiasing);
    painter.setPen(QPen(Qt::black, 2.2, Qt::SolidLine, Qt::RoundCap));
    painter.drawEllipse(QRectF(4, 3, 13, 13));
    painter.drawLine(QPointF(13, 13), QPointF(19, 19));
    painter.end();
    QIcon icon(pixels);
#ifdef Q_OS_MACOS
    icon.setIsMask(true);
#endif
    statusTray_ = new QSystemTrayIcon(icon, this);
    statusTray_->setObjectName("backgroundStatusTray");
    auto *menu = new QMenu(this);
    menu->addAction("栖忆个人助手")->setEnabled(false);
    backgroundStatus_ = menu->addAction(QString{});
    backgroundStatus_->setObjectName("backgroundBackendStatus");
    backgroundStatus_->setEnabled(false);
    backgroundAgent_ = menu->addAction(QString{});
    backgroundAgent_->setObjectName("backgroundAgentStatus");
    backgroundAgent_->setEnabled(false);
    menu->addSeparator();
    auto *open = menu->addAction("打开主窗口");
    open->setObjectName("backgroundOpenWindow");
    connect(open, &QAction::triggered, this, &MainWindow::showMainWindow);
    auto *endSharing = menu->addAction("结束屏幕共享");
    endSharing->setVisible(false);
    connect(endSharing, &QAction::triggered, &screenModel_, &ScreenViewModel::stop);
    connect(&screenModel_, &ScreenViewModel::changed, this, [this, endSharing] {
        endSharing->setVisible(screenModel_.state() == "sharing" || screenModel_.state() == "starting");
        updateBackgroundStatus();
    });
    backgroundQuit_ = menu->addAction("退出栖忆（停止后台服务）");
    backgroundQuit_->setObjectName("backgroundQuit");
    connect(backgroundQuit_, &QAction::triggered, this, [this] { close(); });
    statusTray_->setContextMenu(menu);
    connect(statusTray_, &QSystemTrayIcon::activated, this, [this](QSystemTrayIcon::ActivationReason reason) {
        if (reason == QSystemTrayIcon::DoubleClick)
            showMainWindow();
    });
    updateBackgroundStatus();
    if (QSystemTrayIcon::isSystemTrayAvailable())
        statusTray_->show();
}

void MainWindow::updateBackgroundStatus() {
    backgroundStatus_->setText(viewModel_.state().closing ? "后台：正在停止…" : "后台：" + connection_->text());
    backgroundAgent_->setText(agentStatus_->text() + (screenModel_.state() == "sharing" ? " · 屏幕共享中" : ""));
    backgroundQuit_->setEnabled(!viewModel_.state().closing);
    statusTray_->setToolTip("栖忆个人助手\n" + backgroundStatus_->text() + "\n" + backgroundAgent_->text());
}

void MainWindow::showMainWindow() {
    if (isMinimized())
        showNormal();
    else
        show();
    raise();
    activateWindow();
}

void MainWindow::buildInterface() {
    auto *shell = new QWidget;
    shell->setObjectName("appShell");
    auto *root = new QHBoxLayout(shell);
    root->setContentsMargins(0, 0, 0, 0);
    root->setSpacing(0);
    auto *navigation = new QFrame;
    navigation->setObjectName("navigation");
    navigation->setFixedWidth(158);
    auto *rail = new QVBoxLayout(navigation);
    rail->setContentsMargins(14, 24, 14, 18);
    rail->setSpacing(12);
    auto *brand = new QHBoxLayout;
    auto *mark = new QLabel("栖");
    mark->setObjectName("brandMark");
    mark->setAlignment(Qt::AlignCenter);
    mark->setFixedSize(42, 42);
    brand->addWidget(mark);
    auto *name = new QLabel("栖忆");
    name->setProperty("role", "heading");
    brand->addWidget(name);
    brand->addStretch();
    rail->addLayout(brand);
    auto *tagline = wrapped("个人记忆工作台");
    tagline->setProperty("role", "muted");
    rail->addWidget(tagline);
    rail->addSpacing(24);
    auto *group = new QButtonGroup(this);
    group->setExclusive(true);
    const auto nav = [&](const QString &label, const QString &id) {
        auto *button = new QPushButton(label);
        button->setObjectName(id);
        button->setCheckable(true);
        button->setProperty("nav", true);
        group->addButton(button);
        rail->addWidget(button);
        return button;
    };
    auto *libraryNav = nav("▤   资料工作台", "libraryNavigation");
    libraryNav->setChecked(true);
    auto *chatNav = nav("◌   资料问答", "chatNavigation");
    auto *screenNav = nav("▣   屏幕协作", "screenNavigation");
    memoryNavigation_ = nav("◇   个人记忆", "memoryNavigation");
    memoryNavigation_->setEnabled(false);
    rail->addStretch();
    auto *privacy = wrapped("保存在本机\n分享前由你确认");
    privacy->setProperty("role", "muted");
    rail->addWidget(privacy);
    auto *settings = new QPushButton("偏好与设置");
    settings->setObjectName("settingsToggle");
    settingsToggle_ = settings;
    settings->setProperty("quiet", true);
    settings->setCheckable(true);
    rail->addWidget(settings);
    root->addWidget(navigation);
    auto *workspace = new QVBoxLayout;
    workspace->setContentsMargins(22, 20, 22, 4);
    workspace->setSpacing(18);
    root->addLayout(workspace, 1);
    auto *toolbar = new QHBoxLayout;
    auto *titles = new QVBoxLayout;
    titles->setSpacing(5);
    auto *title = new QLabel("把片刻，留作记忆");
    title->setProperty("role", "title");
    titles->addWidget(title);
    auto *subtitle = wrapped("收集资料、连接想法，让下一次对话更了解你。");
    subtitle->setProperty("role", "muted");
    titles->addWidget(subtitle);
    toolbar->addLayout(titles, 1);
    connection_ = new QLabel("正在连接后端…");
    connection_->setObjectName("backendStatus");
    connection_->setProperty("tone", "neutral");
    toolbar->addWidget(connection_);
    capture_ = new QPushButton("截取窗口 · 3 秒");
    capture_->setObjectName("captureButton");
    capture_->setProperty("primary", true);
    capture_->setEnabled(false);
    connect(capture_, &QPushButton::clicked, &viewModel_, &DesktopViewModel::capture);
    toolbar->addWidget(capture_);
    workspace->addLayout(toolbar);
    auto *splitter = new QSplitter;
    splitter->setObjectName("librarySplitter");
    splitter->setChildrenCollapsible(false);
    splitter->setHandleWidth(14);
    libraryPanel_ = makeLibrary();
    splitter->addWidget(libraryPanel_);
    splitter->addWidget(makeConversation());
    splitter->setStretchFactor(1, 1);
    splitter->setSizes({280, 800});
    workspaceTabs_ = new QTabWidget;
    workspaceTabs_->setObjectName("workspaceTabs");
    workspaceTabs_->tabBar()->hide();
    workspaceTabs_->addTab(splitter, "资料与对话");
    memories_ = new MemoryPanel(&memoryViewModel_);
    workspaceTabs_->addTab(memories_, "个人记忆");
    auto *screenPanel = new ScreenPanel(screenModel_, viewModel_);
    workspaceTabs_->addTab(screenPanel, "屏幕协作");
    connect(workspaceTabs_, &QTabWidget::currentChanged, this, &MainWindow::updateAnalysisStatus);
    connect(screenNav, &QPushButton::clicked, this, [this, screenPanel] { workspaceTabs_->setCurrentWidget(screenPanel); });
    connect(&screenModel_, &ScreenViewModel::changed, this, [this, screenNav] {
        screenNav->setText(screenModel_.state() == "sharing" ? "●   屏幕共享中" : "▣   屏幕协作");
    });
    connect(memories_, &MemoryPanel::message, this, &MainWindow::showFailure);
    connect(libraryNav, &QPushButton::clicked, this, [this] {
        workspaceTabs_->setCurrentIndex(0);
        tabs_->setCurrentIndex(1);
    });
    connect(chatNav, &QPushButton::clicked, this, [this] {
        workspaceTabs_->setCurrentIndex(0);
        tabs_->setCurrentIndex(0);
        input_->setFocus();
    });
    connect(memoryNavigation_, &QPushButton::clicked, this, [this] { workspaceTabs_->setCurrentIndex(1); });
    auto *body = new QSplitter;
    body->setObjectName("workspaceSplitter");
    body->setChildrenCollapsible(false);
    body->setHandleWidth(14);
    body->addWidget(workspaceTabs_);
    settingsPanel_ = makeSettings();
    body->addWidget(settingsPanel_);
    body->setStretchFactor(0, 1);
    settingsPanel_->hide();
    connect(settings, &QPushButton::toggled, this, [this, body](bool visible) {
        settingsPanel_->setVisible(visible);
        libraryPanel_->setVisible(!visible || width() >= 1320);
        if (visible)
            body->setSizes({qMax(350, body->width() - 310), 310});
    });
    workspace->addWidget(body, 1);
    setCentralWidget(shell);
    statusBar()->showMessage("本地资料库  ·  资料与记忆由你掌握");
}

QWidget *MainWindow::makeLibrary() {
    auto *panel = new QFrame;
    panel->setProperty("role", "card");
    panel->setMinimumWidth(240);
    auto *layout = new QVBoxLayout(panel);
    layout->setContentsMargins(14, 18, 14, 14);
    layout->setSpacing(12);
    auto *header = new QHBoxLayout;
    auto *heading = new QLabel("资料库");
    heading->setProperty("role", "heading");
    header->addWidget(heading);
    libraryCount_ = new QLabel("0 份");
    libraryCount_->setProperty("role", "muted");
    header->addWidget(libraryCount_);
    header->addStretch();
    auto *refresh = new QPushButton("刷新");
    refresh->setProperty("quiet", true);
    refresh->setToolTip("刷新本地资料库");
    connect(refresh, &QPushButton::clicked, this, [this] { viewModel_.refreshLibrary(); });
    header->addWidget(refresh);
    layout->addLayout(header);
    filter_ = new QLineEdit;
    filter_->setPlaceholderText("搜索资料或来源…");
    filter_->setClearButtonEnabled(true);
    filter_->setObjectName("libraryFilter");
    connect(filter_, &QLineEdit::textChanged, this, [this](const QString &query) { viewModel_.setQuery(query); });
    layout->addWidget(filter_);
    library_ = new QTreeWidget;
    library_->setObjectName("libraryList");
    library_->setColumnCount(2);
    library_->setHeaderLabels({"状态", "资料概述 / 来源"});
    library_->setHeaderHidden(true);
    library_->setRootIsDecorated(false);
    library_->setUniformRowHeights(true);
    library_->setItemDelegate(new LibraryItemDelegate(library_));
    library_->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    library_->header()->setSectionResizeMode(0, QHeaderView::Fixed);
    library_->setColumnWidth(0, 58);
    library_->header()->setSectionResizeMode(1, QHeaderView::Stretch);
    connect(library_, &QTreeWidget::itemSelectionChanged, this, &MainWindow::showSelected);
    libraryStack_ = new QStackedWidget;
    libraryStack_->addWidget(library_);
    libraryEmpty_ = wrapped("还没有资料\n截取一个窗口，或导入图片开始收集。");
    libraryEmpty_->setObjectName("libraryEmptyState");
    libraryEmpty_->setAlignment(Qt::AlignCenter);
    libraryEmpty_->setProperty("role", "muted");
    libraryEmpty_->setMinimumWidth(0);
    libraryStack_->addWidget(libraryEmpty_);
    libraryStack_->setCurrentWidget(libraryEmpty_);
    layout->addWidget(libraryStack_, 1);
    auto *import = new QPushButton("＋ 导入图片");
    connect(import, &QPushButton::clicked, this, &MainWindow::importImages);
    summarize_ = new QPushButton("生成资料概述");
    summarize_->setObjectName("summarizeButton");
    summarize_->setEnabled(false);
    summarize_->setToolTip("截图或导入后自动生成概述；此按钮用于处理历史资料或重新生成概述。");
    connect(summarize_, &QPushButton::clicked, this, [this] { viewModel_.summarizeSelected(); });
    layout->addWidget(import);
    layout->addWidget(summarize_);
    remember_ = new QPushButton("整理为个人记忆…");
    remember_->setObjectName("rememberSourceButton");
    remember_->setEnabled(false);
    remember_->hide();
    connect(remember_, &QPushButton::clicked, &viewModel_, &DesktopViewModel::prepareMemory);
    layout->addWidget(remember_);
    readerStatus_ = wrapped("临时读图尚未配置");
    readerStatus_->setObjectName("readerStatus");
    readerStatus_->setProperty("role", "muted");
    layout->addWidget(readerStatus_);
    auto *note = wrapped("每次截图独立生成概述文件。持久 Agent 在提问时按需查阅。");
    note->setProperty("role", "muted");
    layout->addWidget(note);
    return panel;
}

QWidget *MainWindow::makeConversation() {
    auto *panel = new QWidget;
    auto *layout = new QVBoxLayout(panel);
    layout->setContentsMargins(0, 0, 0, 0);
    layout->setSpacing(12);
    auto *card = new QFrame;
    card->setProperty("role", "card");
    auto *cardLayout = new QVBoxLayout(card);
    cardLayout->setContentsMargins(1, 1, 1, 1);
    cardLayout->setSpacing(0);
    auto *session = new QFrame;
    session->setObjectName("sessionBar");
    auto *sessionLayout = new QHBoxLayout(session);
    sessionLayout->setContentsMargins(18, 12, 14, 12);
    auto *heading = new QLabel("资料问答");
    heading->setProperty("role", "heading");
    sessionLayout->addWidget(heading);
    sessionLayout->addStretch();
    agentStatus_ = new QLabel("Agent 未启动");
    agentStatus_->setProperty("tone", "neutral");
    sessionLayout->addWidget(agentStatus_);
    start_ = new QPushButton("启动 Agent");
    start_->setObjectName("startAgentButton");
    start_->setEnabled(false);
    connect(start_, &QPushButton::clicked, this, &MainWindow::startAgent);
    sessionLayout->addWidget(start_);
    stop_ = new QPushButton("停止");
    stop_->setObjectName("stopAgentButton");
    stop_->setProperty("quiet", true);
    stop_->setEnabled(false);
    stop_->hide();
    connect(stop_, &QPushButton::clicked, this, [this] { viewModel_.stopAgent(); });
    sessionLayout->addWidget(stop_);
    cardLayout->addWidget(session);
    tabs_ = new QTabWidget;
    tabs_->setObjectName("conversationTabs");
    conversationStack_ = new QStackedWidget;
    auto *welcome = new QWidget;
    welcome->setObjectName("conversationWelcome");
    auto *welcomeLayout = new QVBoxLayout(welcome);
    welcomeLayout->setContentsMargins(24, 24, 24, 24);
    welcomeLayout->setSpacing(16);
    welcomeLayout->addStretch();
    auto *mark = new QLabel("栖");
    mark->setObjectName("emptyMark");
    mark->setAlignment(Qt::AlignCenter);
    mark->setFixedSize(64, 64);
    welcomeLayout->addWidget(mark, 0, Qt::AlignHCenter);
    auto *welcomeTitle = wrapped("从一份资料，开始对话");
    welcomeTitle->setObjectName("emptyTitle");
    welcomeTitle->setAlignment(Qt::AlignCenter);
    welcomeLayout->addWidget(welcomeTitle);
    auto *welcomeText = wrapped("截取窗口、导入图片，或写下一段文字。\n临时 Agent 整理概述，持久 Agent 在提问时查阅。");
    welcomeText->setProperty("role", "muted");
    welcomeText->setAlignment(Qt::AlignCenter);
    welcomeLayout->addWidget(welcomeText);
    auto *suggestion = new QPushButton("试着问：帮我总结资料中的要点");
    suggestion->setProperty("quiet", true);
    connect(suggestion, &QPushButton::clicked, this, [this] {
        input_->setPlainText("帮我总结资料中的要点");
        input_->setFocus();
    });
    welcomeLayout->addWidget(suggestion, 0, Qt::AlignHCenter);
    welcomeLayout->addStretch();
    conversationStack_->addWidget(welcome);
    transcript_ = new QTextBrowser;
    transcript_->setObjectName("transcript");
    transcript_->setOpenLinks(false);
    transcript_->setOpenExternalLinks(false);
    transcript_->document()->setMaximumBlockCount(1500);
    transcript_->document()->setDefaultStyleSheet(
        "p { line-height: 155%; margin-top: 7px; margin-bottom: 16px; } hr { color: palette(mid); }");
    conversationStack_->addWidget(transcript_);
    tabs_->addTab(conversationStack_, "对话");
    auto *detail = new QWidget;
    auto *detailLayout = new QVBoxLayout(detail);
    detailLayout->setContentsMargins(18, 18, 18, 14);
    detailLayout->setSpacing(12);
    analysisStatus_ = wrapped("");
    analysisStatus_->setObjectName("analysisStatus");
    analysisStatus_->setTextInteractionFlags(Qt::TextSelectableByMouse);
    analysisStatus_->hide();
    detailLayout->addWidget(analysisStatus_);
    analysisTimer_ = new QTimer(this);
    analysisTimer_->setObjectName("analysisTimer");
    analysisTimer_->setInterval(1000);
    connect(analysisTimer_, &QTimer::timeout, this, &MainWindow::updateAnalysisStatus);
    connect(tabs_, &QTabWidget::currentChanged, this, &MainWindow::updateAnalysisStatus);
    summary_ = wrapped("选择左侧资料，查看概述和原始内容。");
    summary_->setObjectName("sourceSummary");
    summary_->setTextInteractionFlags(Qt::TextSelectableByMouse);
    detailLayout->addWidget(summary_);
    image_ = new ImagePreview;
    image_->hide();
    imageScroll_ = new QScrollArea;
    imageScroll_->setWidgetResizable(true);
    imageScroll_->setWidget(image_);
    imageScroll_->hide();
    detailLayout->addWidget(imageScroll_, 1);
    content_ = new QPlainTextEdit;
    content_->setObjectName("originalText");
    content_->setReadOnly(true);
    detailLayout->addWidget(content_, 1);
    content_->setPlaceholderText("选择资料后，原始文本会显示在这里。");
    openOriginal_ = new QPushButton("打开原始文件");
    openOriginal_->setEnabled(false);
    connect(openOriginal_, &QPushButton::clicked, this, [this] {
        const auto path = viewModel_.content().value("path").toString();
        if (!path.isEmpty())
            QDesktopServices::openUrl(QUrl::fromLocalFile(path));
    });
    openSummary_ = new QPushButton("打开概述文件");
    openSummary_->setObjectName("openSummaryButton");
    openSummary_->setEnabled(false);
    connect(openSummary_, &QPushButton::clicked, this, [this] {
        const auto path = viewModel_.content().value("summaryPath").toString();
        if (!path.isEmpty())
            QDesktopServices::openUrl(QUrl::fromLocalFile(path));
    });
    auto *files = new QHBoxLayout;
    files->addStretch();
    files->addWidget(openSummary_);
    files->addWidget(openOriginal_);
    detailLayout->addLayout(files);
    tabs_->addTab(detail, "资料详情");
    cardLayout->addWidget(tabs_, 1);
    layout->addWidget(card, 1);
    progress_ = new QPlainTextEdit;
    progress_->setObjectName("agentProgress");
    progress_->setReadOnly(true);
    progress_->setMaximumHeight(72);
    progress_->hide();
    layout->addWidget(progress_);
    auto *composer = new QFrame;
    composer->setObjectName("composer");
    auto *composerLayout = new QVBoxLayout(composer);
    composerLayout->setContentsMargins(12, 10, 12, 10);
    composerLayout->setSpacing(6);
    input_ = new QPlainTextEdit;
    input_->setObjectName("messageInput");
    input_->setPlaceholderText("提问，或写下想保存的内容…");
    input_->setFixedHeight(76);
    composerLayout->addWidget(input_);
    auto *buttons = new QHBoxLayout;
    composerHint_ = wrapped("启动 Agent 后可发送文字提问，语音查库时会自动启动");
    composerHint_->setObjectName("composerHint");
    composerHint_->setProperty("role", "muted");
    buttons->addWidget(composerHint_, 1);
    save_ = new QPushButton("保存为资料");
    save_->setObjectName("saveTextButton");
    save_->setEnabled(false);
    ask_ = new QPushButton("发送提问");
    ask_->setObjectName("askButton");
    ask_->setProperty("primary", true);
    ask_->setEnabled(false);
    connect(save_, &QPushButton::clicked, this, [this] { submitText(false); });
    connect(ask_, &QPushButton::clicked, this, [this] { submitText(true); });
    const QKeySequence sendShortcut(Qt::CTRL | Qt::Key_Return);
    ask_->setToolTip(sendShortcut.toString(QKeySequence::NativeText) + " 发送提问");
    auto *send = new QShortcut(sendShortcut, input_);
    send->setContext(Qt::WidgetWithChildrenShortcut);
    connect(send, &QShortcut::activated, ask_, &QPushButton::click);
    auto *sendKeypad = new QShortcut(QKeySequence(Qt::CTRL | Qt::Key_Enter), input_);
    sendKeypad->setContext(Qt::WidgetWithChildrenShortcut);
    connect(sendKeypad, &QShortcut::activated, ask_, &QPushButton::click);
    voice_ = new QPushButton("语音对话");
    voice_->setObjectName("voiceButton");
    voice_->setVisible(false);
    voice_->setToolTip("检测到人声后连接 OpenAI，并发送个人记忆与近期资料的文字节选。可说“看这张图”或“看看当前窗口”。");
    connect(voice_, &QPushButton::clicked, this, [this] { viewModel_.toggleVoice(); });
    voiceConnection_ = new QLabel("Disconnect");
    voiceConnection_->setObjectName("voiceConnectionStatus");
    voiceConnection_->setToolTip("云端语音连接状态");
    voiceConnection_->hide();
    buttons->addWidget(voiceConnection_);
    buttons->addWidget(voice_);
    buttons->addWidget(save_);
    buttons->addWidget(ask_);
    composerLayout->addLayout(buttons);
    layout->addWidget(composer);
    return panel;
}

QWidget *MainWindow::makeSettings() {
    auto *scroll = new QScrollArea;
    scroll->setObjectName("settingsPanel");
    scroll->setWidgetResizable(true);
    scroll->setMinimumWidth(290);
    scroll->setMaximumWidth(340);
    scroll->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    auto *panel = new QWidget;
    auto *layout = new QVBoxLayout(panel);
    layout->setContentsMargins(0, 6, 4, 12);
    layout->setSpacing(12);
    auto *heading = new QLabel("偏好与连接");
    heading->setProperty("role", "heading");
    layout->addWidget(heading);
    auto *appearance = new QGroupBox("外观");
    auto *appearanceLayout = new QVBoxLayout(appearance);
    auto *theme = new QComboBox;
    theme->setObjectName("themeMode");
    theme->addItem("跟随系统（默认）", static_cast<int>(ThemeViewModel::Mode::System));
    theme->addItem("浅色", static_cast<int>(ThemeViewModel::Mode::Light));
    theme->addItem("深色", static_cast<int>(ThemeViewModel::Mode::Dark));
    theme->setCurrentIndex(theme->findData(static_cast<int>(QiyiUi::theme().mode())));
    connect(theme, &QComboBox::currentIndexChanged, this,
            [theme] { QiyiUi::theme().setMode(static_cast<ThemeViewModel::Mode>(theme->currentData().toInt())); });
    connect(&QiyiUi::theme(), &ThemeViewModel::changed, theme, [theme] {
        const QSignalBlocker blocker(theme);
        theme->setCurrentIndex(theme->findData(static_cast<int>(QiyiUi::theme().mode())));
    });
    appearanceLayout->addWidget(theme);
    auto *themeNote = wrapped("跟随系统会自动切换日间与夜间外观。选择会保存在此设备。");
    themeNote->setProperty("role", "muted");
    appearanceLayout->addWidget(themeNote);
    layout->addWidget(appearance);
    auto *readerGroup = new QGroupBox("临时读图 Agent");
    auto *readerForm = new QFormLayout(readerGroup);
    readerForm->setRowWrapPolicy(QFormLayout::WrapAllRows);
    readerForm->setFieldGrowthPolicy(QFormLayout::AllNonFixedFieldsGrow);
    readerForm->setVerticalSpacing(10);
    readerProvider_ = new QComboBox;
    readerProvider_->setObjectName("readerProvider");
    readerProvider_->addItems({"codex", "openai", "deepseek", "pi", "dsh"});
    readerExecutable_ = new QLineEdit("codex");
    readerExecutable_->setObjectName("readerExecutable");
    readerArguments_ = new QLineEdit(DesktopViewModel::defaultArguments("codex"));
    readerArguments_->setObjectName("readerArguments");
    readerModel_ = new QLineEdit;
    readerModel_->setObjectName("readerModel");
    readerModel_->setPlaceholderText("留空使用默认模型");
    readerEffort_ = new QComboBox;
    readerEffort_->setObjectName("readerReasoningEffort");
    for (const auto &effort : {"low", "medium", "high", "xhigh", "max", "ultra"})
        readerEffort_->addItem(QString(effort) == "medium" ? "中等（medium）" : effort, effort);
    readerEffort_->setCurrentIndex(readerEffort_->findData("medium"));
    readerEffort_->setToolTip("仅用于临时读图 Codex；可用等级取决于模型，不影响持久 Agent。");
    connect(readerProvider_, &QComboBox::currentTextChanged, this, [this](const QString &name) {
        const bool api = DesktopViewModel::usesApi(name);
        readerExecutable_->setEnabled(!api);
        readerArguments_->setEnabled(!api);
        readerExecutable_->setText(api ? QString{} : name);
        readerArguments_->setText(DesktopViewModel::defaultArguments(name));
        readerModel_->setEnabled(name == "codex" || api);
        readerModel_->clear();
        if (name == "codex") {
            const auto defaults = viewModel_.state().readerDefaults;
            readerModel_->setText(defaults.value("model").toString());
            const int effort = readerEffort_->findData(defaults.value("reasoningEffort").toString("medium"));
            if (effort >= 0) readerEffort_->setCurrentIndex(effort);
        }
        readerEffort_->setEnabled(name == "codex");
    });
    readerForm->addRow("读图使用的 Agent", readerProvider_);
    readerForm->addRow("启动程序", readerExecutable_);
    readerForm->addRow("启动参数（JSON 数组）", readerArguments_);
    readerForm->addRow("读图模型", readerModel_);
    readerForm->addRow("思考深度（Codex）", readerEffort_);
    auto *readerNote = wrapped("截图或导入后自动生成概述，无需先保存设置或启动 "
                               "Agent。工具不可用时可在这里修改。");
    readerNote->setProperty("role", "muted");
    readerForm->addRow(readerNote);
    readerProblem_ = wrapped("");
    readerProblem_->setObjectName("readerProblem");
    QiyiUi::setStatusTone(readerProblem_, "warning");
    readerProblem_->hide();
    readerForm->addRow(readerProblem_);
    saveReader_ = new QPushButton("保存读图设置");
    saveReader_->setObjectName("saveReaderSettingsButton");
    saveReader_->setEnabled(false);
    connect(saveReader_, &QPushButton::clicked, this, &MainWindow::saveReaderSettings);
    readerForm->addRow(saveReader_);
    layout->addWidget(readerGroup);

    auto *group = new QGroupBox("持久问答 Agent");
    auto *form = new QFormLayout(group);
    form->setVerticalSpacing(10);
    form->setFieldGrowthPolicy(QFormLayout::AllNonFixedFieldsGrow);
    form->setRowWrapPolicy(QFormLayout::WrapAllRows);
    provider_ = new QComboBox;
    provider_->addItems({"codex", "openai", "deepseek", "pi", "dsh"});
    executable_ = new QLineEdit("codex");
    arguments_ = new QLineEdit(DesktopViewModel::defaultArguments("codex"));
    agentModel_ = new QLineEdit;
    agentModel_->setPlaceholderText("留空使用默认模型");
    basePrompt_ = new QPlainTextEdit;
    basePrompt_->setFixedHeight(115);
    basePrompt_->setPlaceholderText("填写希望 agent 始终遵循的基础提示词…");
    connect(provider_, &QComboBox::currentTextChanged, this, [this](const QString &name) {
        const bool api = DesktopViewModel::usesApi(name);
        executable_->setEnabled(!api);
        arguments_->setEnabled(!api);
        agentModel_->setEnabled(api || name == "codex");
        agentModel_->clear();
        executable_->setText(api ? QString{} : name);
        arguments_->setText(DesktopViewModel::defaultArguments(name));
    });
    form->addRow("使用的 Agent", provider_);
    form->addRow("启动程序", executable_);
    form->addRow("启动参数（JSON 数组）", arguments_);
    form->addRow("模型", agentModel_);
    form->addRow("基础提示词", basePrompt_);
    auto *agentNote =
        wrapped("启动新会话时生效。提问时优先查阅概述，仅在需要细节时读取原件。AI 处理使用各自 Agent 配置的模型服务。");
    agentNote->setProperty("role", "muted");
    form->addRow(agentNote);
    layout->addWidget(group);
    auto *permissions = new QGroupBox("截图与连接");
    auto *controls = new QVBoxLayout(permissions);
    permissionStatus_ = wrapped("正在读取权限…");
    permissionStatus_->setObjectName("permissionStatus");
    controls->addWidget(permissionStatus_);
    accessibility_ = new QPushButton("授权辅助功能…");
    screenRecording_ = new QPushButton("授权屏幕录制…");
    accessibility_->setObjectName("accessibilityPermissionButton");
    screenRecording_->setObjectName("screenCapturePermissionButton");
    for (auto pair :
         {qMakePair(accessibility_, QString("accessibility")), qMakePair(screenRecording_, QString("screenCapture"))}) {
        connect(pair.first, &QPushButton::clicked, this,
                [this, kind = pair.second] { viewModel_.requestPermissions(kind); });
        controls->addWidget(pair.first);
    }
    auto *refresh = new QPushButton("刷新权限状态");
    connect(refresh, &QPushButton::clicked, this, [this] { viewModel_.requestPermissions(); });
    controls->addWidget(refresh);
    reconnect_ = new QPushButton("重新连接后端");
    reconnect_->setEnabled(false);
    connect(reconnect_, &QPushButton::clicked, this, &MainWindow::connectBackend);
    controls->addWidget(reconnect_);
    layout->addWidget(permissions);
    auto *folder = new QPushButton("打开本地资料文件夹");
    folder->setProperty("quiet", true);
    connect(folder, &QPushButton::clicked, this,
            [this] { QDesktopServices::openUrl(QUrl::fromLocalFile(viewModel_.directory())); });
    layout->addWidget(folder);
    layout->addStretch();
    scroll->setWidget(panel);
    return scroll;
}

void MainWindow::connectBackend() { viewModel_.connectBackend(); }
void MainWindow::initialize() {
    const auto &state = viewModel_.state();
    memoryNavigation_->setEnabled(state.hasAssistant);
    remember_->setVisible(state.hasAssistant);
    if (state.hasAssistant)
        memories_->initialize(state.assistant);
    const auto config = state.configuration;
    const QSignalBlocker blocker(provider_);
    if (!state.agentProviders.isEmpty()) {
        const QSignalBlocker readerBlocker(readerProvider_);
        readerProvider_->clear();
        readerProvider_->addItems(state.agentProviders);
        provider_->clear();
        provider_->addItems(state.agentProviders);
        renderReaderSettings();
    }
    provider_->setCurrentText(config.value("provider").toString("codex"));
    executable_->setText(config.value("executable").toString("codex"));
    arguments_->setText(
        QString::fromUtf8(QJsonDocument(config.value("arguments").toArray()).toJson(QJsonDocument::Compact)));
    const bool api = DesktopViewModel::usesApi(provider_->currentText());
    executable_->setEnabled(!api);
    arguments_->setEnabled(!api);
    agentModel_->setEnabled(api || provider_->currentText() == "codex");
    agentModel_->setText(config.value("model").toString());
    basePrompt_->setPlainText(config.value("basePrompt").toString());
}
void MainWindow::renderState() {
    const auto &state = viewModel_.state();
    connection_->setText(state.connection);
    QiyiUi::setStatusTone(connection_, state.ready ? "success" : "neutral");
    reconnect_->setEnabled(!state.ready && !state.closing);
    save_->setEnabled(state.ready && !state.saving);
    saveReader_->setEnabled(state.ready && !state.readerSaving);
    agentStatus_->setText(state.agent == "ready"      ? "Agent 已就绪"
                          : state.agent == "starting" ? "正在启动 Agent…"
                          : state.agent == "stopping" ? "正在停止 Agent…"
                                                      : "Agent 已停止");
    QiyiUi::setStatusTone(agentStatus_, state.agent == "ready"      ? "success"
                                        : state.agent == "starting" ? "warning"
                                                                    : "neutral");
    start_->setText(state.agent == "ready" ? "新建会话" : state.starting ? "正在启动…" : "启动 Agent");
    start_->setEnabled(state.ready && !state.starting && !state.asking && state.agent != "starting" && state.agent != "stopping");
    stop_->setEnabled(state.ready && state.agent != "stopped" && state.agent != "stopping");
    stop_->setVisible(state.agent != "stopped");
    const auto voiceState = state.voice.value("state").toString("stopped");
    const bool voiceActive = voiceState != "stopped";
    const bool screenVoice = state.voice.contains("screenSessionId");
    const QString voiceProvider = state.voice.value("strategy").toString() == "realtime" ? "OpenAI Realtime" : "GPT-Live";
    const bool voiceSupported = state.voice.value("supported").toBool();
    voice_->setVisible(voiceSupported);
    voiceConnection_->setVisible(voiceSupported);
    const auto cloudState = state.voice.value("cloudState").toString(voiceState == "listening" ? "active" : "disconnect");
    const auto replyHint = DesktopViewModel::voiceReplyHint(state.voice);
    const auto voiceHint = replyHint.isEmpty() ? QString("等待人声") : replyHint;
    voiceConnection_->setText(cloudState == "active" ? "Active" : cloudState == "standby" ? "Standby" : "Disconnect");
    QiyiUi::setStatusTone(voiceConnection_, cloudState == "active" ? "success" : cloudState == "standby" ? "warning" : "neutral");
    voice_->setEnabled(state.ready && !state.closing && !state.asking && !screenVoice && voiceState != "stopping");
    voice_->setText(screenVoice ? "屏幕协作正在使用语音"
                    : voiceState == "stopping" ? "正在停止语音…"
                    : voiceState == "starting" ? "取消启动"
                    : voiceState == "connecting" ? "取消语音连接"
                    : voiceActive ? "停止语音" : "语音对话");
    ask_->setEnabled(state.ready && state.agent == "ready" && !state.asking && (!voiceActive || screenVoice));
    ask_->setText(state.asking ? "正在回复…" : "发送提问");
    composerHint_->setText(screenVoice ? "语音问题将显示在屏幕协作对话中"
                           : voiceState == "waiting" ? "等待说话 · 麦克风仅在本机检测人声"
                           : voiceState == "starting" ? "正在启动本地人声检测…"
                           : voiceState == "listening" ? voiceProvider + " · " + voiceHint
                           : voiceState == "connecting" ? "正在连接 " + voiceProvider + "…"
                           : state.asking ? "正在查阅资料并生成回答…"
                           : state.agent == "ready"
                               ? QKeySequence(Qt::CTRL | Qt::Key_Return).toString(QKeySequence::NativeText) +
                                     " 发送 · Enter 换行"
                               : "启动 Agent 后可发送文字提问，语音查库时会自动启动");
    remember_->setEnabled(state.ready && !viewModel_.selectedId().isEmpty());
    summarize_->setEnabled(viewModel_.canSummarize());
    summarize_->setText(viewModel_.summarizeLabel());
    readerStatus_->setText(state.readerStatus);
    progress_->setPlainText(state.progress);
    progress_->setVisible(!state.progress.isEmpty());
    readerProblem_->setVisible(!state.readerProblem.isEmpty());
    if (!state.readerProblem.isEmpty() && !state.closing) {
        readerProblem_->setText("自动读图未能完成：" + state.readerProblem +
                                "\n检查启动程序、模型和登录状态。保存设置后会自动重试本次失败的资料。");
        if (presentedReaderProblem_ != state.readerProblem)
            settingsToggle_->setChecked(true);
    }
    presentedReaderProblem_ = state.readerProblem;
    showPermissions(state.permissions);
    updateAnalysisStatus();
    updateBackgroundStatus();
}
void MainWindow::renderLibrary() {
    const QSignalBlocker blocker(library_);
    library_->clear();
    const auto records = viewModel_.visibleRecords();
    for (const auto &value : viewModel_.records()) {
        const auto record = value.toObject();
        const auto stage = DesktopViewModel::stage(record);
        auto *item =
            new QTreeWidgetItem(library_, {DesktopViewModel::stageTitle(stage),
                                           record.value("summary").toString(record.value("source").toString())});
        item->setHidden(!viewModel_.matches(record));
        item->setData(0, Qt::UserRole, record.value("id").toString());
        item->setToolTip(0, record.value("analysis").toObject().value("message").toString());
        const auto date = QDateTime::fromString(record.value("createdAt").toString(), Qt::ISODate).toLocalTime();
        item->setData(1, Qt::UserRole + 1,
                      record.value("source").toString() + (date.isValid() ? " · " + date.toString("MM/dd HH:mm") : ""));
        item->setToolTip(1, item->text(1));
        if (record.value("id").toString() == viewModel_.selectedId())
            library_->setCurrentItem(item);
    }
    libraryCount_->setText(viewModel_.query().isEmpty()
                               ? QString("%1 份").arg(viewModel_.records().size())
                               : QString("%1 / %2 份").arg(records.size()).arg(viewModel_.records().size()));
    libraryEmpty_->setText(viewModel_.records().isEmpty() ? "还没有资料\n截取窗口、导入图片，或保存一段文字。"
                                                          : "没有找到相关资料\n试试其他关键词，或清除搜索条件。");
    libraryStack_->setCurrentWidget(records.isEmpty() ? static_cast<QWidget *>(libraryEmpty_) : library_);
    renderState();
}
void MainWindow::showSelected() {
    const auto *item = library_->currentItem();
    viewModel_.selectSource(item ? item->data(0, Qt::UserRole).toString() : QString{});
    if (item)
        tabs_->setCurrentIndex(1);
}
void MainWindow::renderContent() {
    const auto revision = ++imageRevision_;
    const auto result = viewModel_.content(), item = result.value("item").toObject();
    content_->clear();
    image_->clearPreview();
    openOriginal_->setEnabled(!result.value("path").toString().isEmpty());
    openSummary_->setEnabled(!result.value("summaryPath").toString().isEmpty());
    const bool isImage = item.value("kind").toString() == "image";
    imageScroll_->setVisible(isImage);
    image_->setVisible(isImage);
    content_->setVisible(!isImage);
    summary_->setText(result.isEmpty()
                          ? viewModel_.selectedId().isEmpty() ? "选择资料，查看概述和原件。" : "正在读取资料…"
                          : "资料概述\n" + item.value("summary").toString("概述生成后将显示在这里。"));
    if (isImage) {
        loadPreviewImage(this, result.value("path").toString(), {}, {1440, 840},
                         [this, revision](const QImage &image, const QString &error) {
                             if (revision != imageRevision_) return;
                             if (image.isNull()) image_->setText("无法预览图片：" + error);
                             else image_->setPreview(QPixmap::fromImage(image));
                         });
    } else
        content_->setPlainText(result.value("text").toString());
    updateAnalysisStatus();
}
void MainWindow::updateAnalysisStatus() {
    const auto stage = DesktopViewModel::stage(viewModel_.selectedRecord());
    const bool showTime = tabs_->isVisible() && !isMinimized() && tabs_->currentIndex() == 1 &&
                          !viewModel_.content().isEmpty() && DesktopViewModel::analysisBusy(stage);
    if (showTime && !analysisTimer_->isActive()) analysisTimer_->start();
    else if (!showTime && analysisTimer_->isActive()) analysisTimer_->stop();
    analysisStatus_->setVisible(!viewModel_.selectedId().isEmpty());
    if (!viewModel_.selectedId().isEmpty() && viewModel_.content().isEmpty()) {
        analysisStatus_->setText("正在读取分析状态…");
        QiyiUi::setStatusTone(analysisStatus_, "neutral");
        return;
    }
    analysisStatus_->setText(viewModel_.analysisDescription());
    QiyiUi::setStatusTone(analysisStatus_, stage == "completed" ? "success"
                                           : stage == "failed" || stage == "interrupted" || stage == "waiting_input"
                                               ? "warning"
                                               : "neutral");
}
void MainWindow::submitText(bool question) {
    if (question) {
        tabs_->setCurrentIndex(0);
        viewModel_.ask(input_->toPlainText());
    } else
        viewModel_.saveText(input_->toPlainText());
}
void MainWindow::importImages() {
    viewModel_.importImages(QFileDialog::getOpenFileNames(this, "导入资料图片", {}, "图片 (*.png *.jpg *.jpeg)"));
}
void MainWindow::startAgent() {
    QJsonObject draft{{"provider", provider_->currentText()},
                      {"executable", executable_->text()},
                      {"arguments", arguments_->text()},
                      {"basePrompt", basePrompt_->toPlainText()}};
    const auto model = agentModel_->text().trimmed();
    if (agentModel_->isEnabled() && !model.isEmpty())
        draft.insert("model", model);
    viewModel_.startAgent(draft);
}
void MainWindow::saveReaderSettings() {
    viewModel_.saveReader({{"provider", readerProvider_->currentText()},
                           {"executable", readerExecutable_->text()},
                           {"arguments", readerArguments_->text()},
                           {"model", readerModel_->text().trimmed()},
                           {"reasoningEffort", readerEffort_->currentData().toString()}});
}
void MainWindow::renderReaderSettings() {
    const auto config = viewModel_.state().readerConfiguration;
    const QSignalBlocker blocker(readerProvider_);
    readerProvider_->setCurrentText(config.value("provider").toString("codex"));
    readerExecutable_->setText(config.value("executable").toString("codex"));
    readerArguments_->setText(
        QString::fromUtf8(QJsonDocument(config.value("arguments").toArray()).toJson(QJsonDocument::Compact)));
    const bool api = DesktopViewModel::usesApi(readerProvider_->currentText());
    readerExecutable_->setEnabled(!api);
    readerArguments_->setEnabled(!api);
    const auto readerDefaultModel = readerProvider_->currentText() == "codex"
        ? viewModel_.state().readerDefaults.value("model").toString() : QString{};
    readerModel_->setText(config.value("model").toString(readerDefaultModel));
    readerModel_->setEnabled(readerProvider_->currentText() == "codex" || api);
    const auto effort = config.value("reasoningEffort").toString(
        viewModel_.state().readerDefaults.value("reasoningEffort").toString("medium"));
    if (readerEffort_->findData(effort) < 0)
        readerEffort_->addItem(effort, effort);
    readerEffort_->setCurrentIndex(readerEffort_->findData(effort));
    readerEffort_->setEnabled(readerProvider_->currentText() == "codex");
}

void MainWindow::showPermissions(const QJsonObject &permissions) {
    const bool supported = permissions.value("captureSupported").toBool();
    const auto captureMode = permissions.value("captureMode").toString("focusedWindow");
    const bool systemSettings =
        permissions.value("permissionMode")
            .toString(permissions.value("platform").toString() == "macOS" ? "systemSettings" : "none") ==
        "systemSettings";
    accessibility_->setVisible(supported && systemSettings);
    screenRecording_->setVisible(supported && systemSettings);
    capture_->setEnabled(viewModel_.state().ready && supported && !viewModel_.state().capturing);
    const auto message = permissions.value("message").toString();
    if (!supported) {
        permissionStatus_->setText(message.isEmpty() ? "此平台尚未接入窗口截图。可使用资料导入和对话。" : message);
        return;
    }
    capture_->setText(captureMode == "interactive" ? "选择窗口或区域…" : "截取窗口 · 3 秒");
    auto shortcut = permissions.value("shortcutRegistered").toBool()
                        ? permissions.value("shortcutLabel").toString("⌃⌥S")
                        : QString("未注册");
    capture_->setToolTip(captureMode == "interactive"
                             ? "通过系统截图选择器选择窗口或区域；取消不会保存资料。"
                             : "窗口会暂时隐藏，请在三秒内切换到目标窗口。截图快捷键：" + shortcut);
    QString status = systemSettings ? QString("辅助功能：%1\n屏幕录制：%2")
                                          .arg(permissions.value("accessibility").toBool() ? "已授权" : "未授权")
                                          .arg(permissions.value("screenCapture").toBool() ? "已授权" : "未授权")
                                    : message;
    status += "\n快捷键：" + shortcut;
    const auto error = permissions.value("shortcutError").toString();
    if (!error.isEmpty())
        status += "\n" + error;
    permissionStatus_->setText(status);
}

void MainWindow::appendMessage(const QString &heading, const QString &text) {
    // Render model and source text as text, never executable HTML or remote resources.
    conversationStack_->setCurrentWidget(transcript_);
    const qsizetype displayLimit = 128 * 1024;
    const auto preview = text.size() <= displayLimit ? text : text.left(displayLimit) + "\n…";
    transcript_->append("<p><b>" + heading.toHtmlEscaped() + "</b></p><p>" +
                        preview.toHtmlEscaped().replace('\n', "<br>") + "</p><hr>");
    auto *document = transcript_->document();
    const int overflow = document->characterCount() - 512 * 1024;
    if (overflow > 0) {
        QTextCursor oldest(document->findBlock(overflow).next());
        oldest.movePosition(QTextCursor::Start, QTextCursor::KeepAnchor);
        oldest.removeSelectedText();
    }
}

void MainWindow::showFailure(const QString &message) {
    statusBar()->showMessage(message);
    appendMessage("提示", message);
}

void MainWindow::showInteraction(const QJsonObject &request) {
    const auto id = request.value("id").toString();
    if (interactions_.contains(id))
        return;
    auto *dialog = new QDialog(this);
    dialog->setAttribute(Qt::WA_DeleteOnClose);
    dialog->setWindowTitle(request.value("title").toString("Agent 需要回应"));
    dialog->resize(620, 420);
    auto *layout = new QVBoxLayout(dialog);
    auto *details = new QPlainTextEdit(request.value("detail").toString());
    details->setReadOnly(true);
    layout->addWidget(details);
    auto *choices = new QComboBox;
    choices->addItem("请选择…", "");
    for (const auto &value : request.value("choices").toArray()) {
        const auto choice = value.toObject();
        choices->addItem(choice.value("title").toString(), choice.value("id").toString());
    }
    choices->setVisible(choices->count() > 1);
    layout->addWidget(choices);
    auto *text = new QPlainTextEdit(request.value("initialText").toString());
    text->setVisible(request.value("acceptsText").toBool());
    text->setMaximumHeight(120);
    layout->addWidget(text);
    auto *buttons = new QDialogButtonBox(QDialogButtonBox::Ok | QDialogButtonBox::Cancel);
    buttons->button(QDialogButtonBox::Ok)->setText("提交回应");
    buttons->button(QDialogButtonBox::Cancel)->setText("取消本次");
    const auto validate = [=] {
        buttons->button(QDialogButtonBox::Ok)
            ->setEnabled(choices->currentIndex() > 0 || (text->isVisible() && !text->toPlainText().isEmpty()));
    };
    connect(choices, &QComboBox::currentIndexChanged, dialog, validate);
    connect(text, &QPlainTextEdit::textChanged, dialog, validate);
    connect(buttons, &QDialogButtonBox::accepted, dialog, &QDialog::accept);
    connect(buttons, &QDialogButtonBox::rejected, dialog, &QDialog::reject);
    layout->addWidget(buttons);
    interactions_.insert(id, dialog);
    connect(dialog, &QDialog::finished, this, [=](int result) {
        if (!interactions_.remove(id))
            return;
        QJsonObject reply{{"id", id}, {"kind", "cancelled"}};
        if (result == QDialog::Accepted) {
            if (request.value("acceptsText").toBool() && !text->toPlainText().isEmpty()) {
                reply.insert("kind", "text");
                reply.insert("value", text->toPlainText());
            } else {
                reply.insert("kind", "choice");
                reply.insert("value", choices->currentData().toString());
            }
        }
        viewModel_.respond(reply);
    });
    dialog->open();
    validate();
}

void MainWindow::cancelInteraction(const QString &id) {
    const auto dialog = interactions_.take(id);
    if (dialog)
        dialog->reject();
}

void MainWindow::closeEvent(QCloseEvent *event) {
    if (!viewModel_.isRunning()) {
        statusTray_->hide();
        event->accept();
        emit shutdownComplete();
        return;
    }
    event->ignore();
    if (viewModel_.state().closing)
        return;
    setEnabled(false);
    statusBar()->showMessage("正在停止后端和 Agent…");
    viewModel_.shutdown();
}

void MainWindow::resizeEvent(QResizeEvent *event) {
    QMainWindow::resizeEvent(event);
    if (libraryPanel_ && settingsPanel_)
        libraryPanel_->setVisible(settingsPanel_->isHidden() || width() >= 1320);
}

bool MainWindow::event(QEvent *event) {
    if ((event->type() == QEvent::Show || event->type() == QEvent::Hide ||
         event->type() == QEvent::WindowStateChange) && analysisTimer_)
        updateAnalysisStatus();
    return QMainWindow::event(event);
}
