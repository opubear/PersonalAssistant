#include "screen_panel.h"
#include "screen_input_view.h"
#include "viewmodels/desktop_view_model.h"
#include "viewmodels/screen_view_model.h"
#include <QComboBox>
#include <QDateTime>
#include <QDoubleSpinBox>
#include <QGroupBox>
#include <QHBoxLayout>
#include <QJsonArray>
#include <QLabel>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSettings>
#include <QShortcut>
#include <QSpinBox>
#include <QTextBrowser>
#include <QVBoxLayout>

namespace {
QString durationText(const QJsonValue &value) {
    if (!value.isDouble()) return QStringLiteral("—");
    const double ms = value.toDouble();
    if (ms >= 1000) return QString::number(ms / 1000, 'f', 2) + " s";
    return QString::number(ms, 'f', 2) + " ms";
}

QString timingLine(const QJsonObject &data) {
    const auto timestamp = QDateTime::fromString(data.value("at").toString(), Qt::ISODateWithMs);
    const auto time = timestamp.toLocalTime().toString("HH:mm:ss.zzz");
    const auto frameId = data.value("frameId");
    if (!frameId.isDouble())
        return QString("%1 · 画面无变化 · 差异计算 %2").arg(time, durationText(data.value("comparisonMs")));
    const auto frame = QString("画面 #%1").arg(frameId.toInt());
    if (data.value("kind") == "summary") {
        QString upload;
        if (data.value("uploadKind") == "full") upload = " · 完整帧";
        if (data.value("uploadKind") == "regions") {
            QStringList positions;
            for (const auto &item : data.value("regions").toArray()) {
                const auto rect = item.toObject();
                positions << QString("(%1, %2) %3×%4").arg(rect.value("x").toInt()).arg(rect.value("y").toInt())
                                 .arg(rect.value("width").toInt()).arg(rect.value("height").toInt());
            }
            upload = " · 局部 " + positions.join("、");
        }
        return QString("%1 · %2 · %3 读图至概述 %4")
            .arg(time, frame, data.value("reader").toString(), durationText(data.value("readMs"))) + upload;
    }
    const auto interval = data.value("intervalMs");
    const auto gap = interval.isDouble() ? durationText(interval) : QStringLiteral("首张");
    return QString("%1 · %2 · 采纳间隔 %3 · 差异计算 %4")
        .arg(time, frame, gap, durationText(data.value("comparisonMs")));
}
}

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
    context->addItem("概述优先 · 全屏读图", "summary");
    context->addItem("直接发送原图（全屏）", "direct");
    context->addItem("局部上传 · 连续读图", "incremental");
    comparison->setCurrentIndex(qMax(0, comparison->findData(QSettings().value("screen/comparison", "balanced"))));
    controls->addWidget(comparison);
    controls->addStretch();
    auto *toggle = new QPushButton("开始共享");
    toggle->setObjectName("screenToggle");
    toggle->setProperty("primary", true);
    controls->addWidget(toggle);
    auto *uploads = new QHBoxLayout;
    layout->addLayout(uploads);
    uploads->addWidget(new QLabel("画面策略"));
    uploads->addWidget(context);
    auto *cadenceLabel = new QLabel("完整帧间隔");
    auto *cadence = new QSpinBox;
    cadence->setObjectName("screenFullFrameInterval");
    cadence->setAccessibleName("完整帧间隔");
    cadence->setRange(1, 100);
    cadence->setSuffix(" 次上传");
    cadence->setValue(QSettings().value("screen/fullFrameInterval", 5).toInt());
    cadence->setToolTip("首帧发送全屏。设为 5 时，随后每 5 次画面上传发送一张完整帧。");
    uploads->addWidget(cadenceLabel);
    uploads->addWidget(cadence);
    uploads->addStretch();
    const auto showCadence = [context, cadence, cadenceLabel] {
        const bool incremental = context->currentData() == "incremental";
        cadence->setVisible(incremental);
        cadenceLabel->setVisible(incremental);
        context->setToolTip(incremental
            ? "同一读图会话依次接收完整帧和带位置的局部帧。API 读图使用限时图片文件，在替换完整帧或结束共享时清理。"
            : "");
    };
    connect(context, &QComboBox::currentIndexChanged, this, showCadence);
    showCadence();
    auto *status = new QLabel;
    status->setObjectName("screenStatus");
    status->setWordWrap(true);
    status->setTextFormat(Qt::PlainText);
    layout->addWidget(status);
    auto *frames = new ScreenInputView;
    layout->addWidget(frames);
    connect(&model, &ScreenViewModel::imageInput, frames, &ScreenInputView::addInput);
    connect(&model, &ScreenViewModel::imageResult, frames, &ScreenInputView::setResult);
    auto *timingGroup = new QGroupBox("调试耗时");
    auto *timingLayout = new QVBoxLayout(timingGroup);
    auto *timingLog = new QPlainTextEdit;
    timingLog->setObjectName("screenTimingLog");
    timingLog->setAccessibleName("截图和读图耗时");
    timingLog->setReadOnly(true);
    timingLog->setMaximumBlockCount(300);
    timingLog->setFixedHeight(timingLog->fontMetrics().lineSpacing() * 3 + 14);
    timingLayout->addWidget(timingLog);
    layout->addWidget(timingGroup);
    timingGroup->hide();
    connect(&model, &ScreenViewModel::timing, this, [timingGroup, timingLog](const QJsonObject &data) {
        timingLog->appendPlainText(timingLine(data));
        timingGroup->show();
    });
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
    connect(toggle, &QPushButton::clicked, this, [&model, interval, comparison, context, cadence] {
        if (model.state() != "stopped") { model.stop(); return; }
        QSettings settings;
        settings.setValue("screen/seconds", interval->value());
        settings.setValue("screen/comparison", comparison->currentData());
        settings.setValue("screen/fullFrameInterval", cadence->value());
        model.start(qRound(interval->value() * 1000), comparison->currentData().toString(),
                    context->currentData().toString(), cadence->value());
    });
    connect(&model, &ScreenViewModel::newSession, this, [frames, chat, timingLog, timingGroup] {
        frames->clear();
        chat->clear();
        timingLog->clear();
        timingGroup->hide();
    });
    connect(&model, &ScreenViewModel::sessionEnded, this, [context] { context->setCurrentIndex(0); });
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
        cadence->setEnabled(stopped);
        toggle->setEnabled(model.connected() && model.supported() && state != "stopping");
        toggle->setText(stopped ? "开始共享" : state == "starting" ? "取消启动" : "结束共享");
        send->setEnabled(state == "sharing" && !model.asking());
        send->setText(model.asking() ? "正在回复…" : "发送提问");
        const QString hint = stopped ? "开始后采集屏幕，提问时使用最近四张变化画面及已配置的模型。"
                             : state == "starting" ? "正在启动问答模型，等候首张屏幕画面…"
                             : state == "stopping" ? "正在结束共享…"
                             : context->currentData() == "direct" ? "正在共享屏幕 · 提问后显示发给问答模型的原图"
                             : "正在共享屏幕 · 图片发送后显示，读图完成后附上描述";
        status->setText(model.detail().isEmpty() ? hint : model.detail());
        if (stopped) frames->clear();
    };
    connect(&model, &ScreenViewModel::changed, this, render);
    render();
}
