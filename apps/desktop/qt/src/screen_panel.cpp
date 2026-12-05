#include "screen_panel.h"
#include "viewmodels/desktop_view_model.h"
#include "viewmodels/screen_view_model.h"
#include <QComboBox>
#include <QDateTime>
#include <QDoubleSpinBox>
#include <QHBoxLayout>
#include <QLabel>
#include <QListWidget>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSettings>
#include <QShortcut>
#include <QTextBrowser>
#include <QVBoxLayout>

ScreenPanel::ScreenPanel(ScreenViewModel &model, DesktopViewModel &desktop, QWidget *parent) : QWidget(parent) {
    auto *layout = new QVBoxLayout(this);
    auto *heading = new QLabel("屏幕协作");
    heading->setProperty("role", "heading");
    layout->addWidget(heading);
    auto *controls = new QHBoxLayout;
    layout->addLayout(controls);
    controls->addWidget(new QLabel("采样间隔"));
    auto *interval = new QDoubleSpinBox;
    interval->setObjectName("screenInterval");
    interval->setRange(0.25, 60);
    interval->setSingleStep(0.25);
    interval->setSuffix(" 秒");
    interval->setValue(QSettings().value("screen/seconds", 1).toDouble());
    controls->addWidget(interval);
    auto *comparison = new QComboBox;
    comparison->addItem("标准变化检测", "balanced");
    comparison->addItem("灵敏变化检测", "sensitive");
    auto *context = new QComboBox;
    context->setObjectName("screenContext");
    context->addItem("概述优先 · MCP 按需读图", "summary");
    context->addItem("直接发送原图", "direct");
    comparison->setCurrentIndex(qMax(0, comparison->findData(QSettings().value("screen/comparison", "balanced"))));
    controls->addWidget(comparison);
    controls->addWidget(context);
    controls->addStretch();
    auto *toggle = new QPushButton("开始共享");
    toggle->setObjectName("screenToggle");
    toggle->setProperty("primary", true);
    controls->addWidget(toggle);
    auto *status = new QLabel;
    status->setObjectName("screenStatus");
    status->setWordWrap(true);
    status->setTextFormat(Qt::PlainText);
    layout->addWidget(status);
    auto *frames = new QListWidget;
    frames->setObjectName("screenFrames");
    frames->setViewMode(QListView::IconMode);
    frames->setMovement(QListView::Static);
    frames->setWrapping(false);
    frames->setIconSize(QSize(128, 76));
    frames->setGridSize(QSize(144, 104));
    frames->setFixedHeight(124);
    frames->setAccessibleName("最近四张变化画面");
    layout->addWidget(frames);
    auto *chat = new QTextBrowser;
    chat->setObjectName("screenTranscript");
    layout->addWidget(chat, 1);
    auto *progress = new QLabel;
    progress->setObjectName("screenProgress");
    progress->setWordWrap(true);
    progress->setTextFormat(Qt::PlainText);
    progress->hide();
    layout->addWidget(progress);
    connect(&model, &ScreenViewModel::progress, this, [progress](const QString &text) {
        progress->setText(text.right(1000));
        progress->setVisible(!text.isEmpty());
    });
    auto *input = new QPlainTextEdit;
    input->setObjectName("screenInput");
    input->setPlaceholderText("结合当前画面提问，可用画面编号指明细节…");
    input->setMaximumHeight(94);
    layout->addWidget(input);
    auto *send = new QPushButton("发送提问");
    send->setObjectName("screenAsk");
    auto *actions = new QHBoxLayout;
    layout->addLayout(actions);
    auto *voice = new QPushButton("语音提问");
    voice->setObjectName("screenVoiceButton");
    auto *voiceStatus = new QLabel;
    voiceStatus->setObjectName("screenVoiceStatus");
    voiceStatus->setWordWrap(true);
    actions->addWidget(voice);
    actions->addWidget(voiceStatus);
    actions->addStretch();
    actions->addWidget(send);
    connect(voice, &QPushButton::clicked, this, [&desktop, &model] {
        if (model.state() == "sharing") desktop.toggleVoice(model.id());
    });
    const auto renderVoice = [voice, voiceStatus, &desktop, &model] {
        const auto &state = desktop.state();
        const auto info = state.voice;
        const bool supported = info.value("supported").toBool();
        const auto phase = info.value("state").toString("stopped");
        const bool active = phase != "stopped";
        const bool ownsVoice = active && !model.id().isEmpty() && info.value("screenSessionId").toString() == model.id();
        voice->setEnabled(supported && state.ready && !state.closing && model.state() == "sharing" &&
                          phase != "stopping" && (ownsVoice || (!active && !model.asking())));
        voice->setText(ownsVoice ? "停止语音" : "语音提问");
        voice->setToolTip(supported ? "用麦克风向当前屏幕对话提问，通过扬声器收听答复。" : "当前平台未提供语音采集。");
        QString hint = !active || model.state() != "sharing" ? "" : !ownsVoice ? "其他对话正在使用麦克风"
                       : phase == "waiting" ? "麦克风已开启 · 等待说话"
                       : phase == "listening" ? "语音已连接"
                       : phase == "connecting" ? "正在连接语音服务…"
                       : phase == "stopping" ? "正在停止语音…" : "正在启动麦克风…";
        if (ownsVoice && model.state() == "sharing" && phase == "listening") {
            const auto reply = DesktopViewModel::voiceReplyHint(info);
            if (!reply.isEmpty()) hint += " · " + reply;
        }
        voiceStatus->setText(hint);
    };
    connect(&desktop, &DesktopViewModel::stateChanged, this, renderVoice);
    connect(&model, &ScreenViewModel::changed, this, renderVoice);
    renderVoice();
    auto *shortcut = new QShortcut(QKeySequence(Qt::CTRL | Qt::Key_Return), input);
    shortcut->setContext(Qt::WidgetWithChildrenShortcut);
    connect(shortcut, &QShortcut::activated, send, &QPushButton::click);
    connect(send, &QPushButton::clicked, this, [&model, input] { model.ask(input->toPlainText()); });
    connect(toggle, &QPushButton::clicked, this, [&model, interval, comparison, context] {
        if (model.state() != "stopped") { model.stop(); return; }
        QSettings settings;
        settings.setValue("screen/seconds", interval->value());
        settings.setValue("screen/comparison", comparison->currentData());
        model.start(qRound(interval->value() * 1000), comparison->currentData().toString(), context->currentData().toString());
    });
    connect(&model, &ScreenViewModel::newSession, this, [frames, chat] { frames->clear(); chat->clear(); });
    connect(&model, &ScreenViewModel::sessionEnded, this, [context] { context->setCurrentIndex(0); });
    connect(&model, &ScreenViewModel::frame, this, [frames](const QJsonObject &data) {
        QPixmap thumbnail;
        if (!thumbnail.loadFromData(QByteArray::fromBase64(data.value("thumbnail").toString().toLatin1()), "PNG")) return;
        if (frames->count() >= 4) delete frames->takeItem(0);
        const auto time = QDateTime::fromString(data.value("capturedAt").toString(), Qt::ISODateWithMs).toLocalTime();
        frames->addItem(new QListWidgetItem(QIcon(thumbnail), QString("#%1 · %2").arg(data.value("id").toInt()).arg(time.toString("HH:mm:ss"))));
        frames->scrollToBottom();
    });
    connect(&model, &ScreenViewModel::message, this, [chat](const QString &who, const QString &text) {
        chat->append("<b>" + who.toHtmlEscaped() + "</b><br>" + text.toHtmlEscaped().replace('\n', "<br>"));
    });
    connect(&model, &ScreenViewModel::accepted, this, [input](const QString &text) {
        if (input->toPlainText() == text) input->clear();
    });
    const auto render = [=, &model] {
        const auto state = model.state();
        const bool stopped = state == "stopped";
        interval->setEnabled(stopped);
        comparison->setEnabled(stopped);
        context->setEnabled(stopped);
        toggle->setEnabled(model.connected() && model.supported() && state != "stopping");
        toggle->setText(stopped ? "开始共享" : state == "starting" ? "取消启动" : "结束共享");
        send->setEnabled(state == "sharing" && !model.asking());
        send->setText(model.asking() ? "正在回复…" : "发送提问");
        const QString hint = stopped ? "开始后采集屏幕，提问时使用最近四张变化画面及已配置的模型。"
                             : state == "starting" ? "正在启动问答模型，等候首张屏幕画面…"
                             : state == "stopping" ? "正在结束共享…"
                             : "正在共享屏幕 · 本轮使用所选的画面上下文";
        status->setText(model.detail().isEmpty() ? hint : model.detail());
        if (stopped) frames->clear();
    };
    connect(&model, &ScreenViewModel::changed, this, render);
    render();
}
