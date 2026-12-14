#include "screen_input_view.h"
#include "image_preview.h"
#include <QDateTime>
#include <QDialog>
#include <QGridLayout>
#include <QJsonArray>
#include <QLabel>
#include <QListWidget>
#include <QPlainTextEdit>
#include <QScrollArea>
#include <QSignalBlocker>
#include <QVBoxLayout>

namespace {
QString bounds(const QJsonObject &rect) {
    return QString("(%1, %2) %3×%4").arg(rect.value("x").toInt()).arg(rect.value("y").toInt())
        .arg(rect.value("width").toInt()).arg(rect.value("height").toInt());
}

QString inputLabel(const QJsonObject &input) {
    const auto images = input.value("images").toArray();
    const auto first = images.first().toObject();
    const auto frame = QString("#%1").arg(first.value("frameId").toInt());
    if (input.value("source") == "tool") return frame + " · 按需原图";
    if (input.value("source") == "direct")
        return images.size() == 1 ? frame + " · 直接发送" : QString("直接发送 · %1 张").arg(images.size());
    return frame + (first.value("rect").isObject() ? QString(" · 局部 ×%1").arg(images.size()) : " · 完整帧");
}
}

ScreenInputView::ScreenInputView(QWidget *parent) : QWidget(parent) {
    auto *layout = new QGridLayout(this);
    layout->setContentsMargins(0, 0, 0, 0);
    layout->setVerticalSpacing(3);
    layout->addWidget(new QLabel("最近上传"), 0, 0);
    layout->addWidget(new QLabel("发给 AI 的图片"), 0, 1);
    descriptionTitle_ = new QLabel("AI 描述");
    layout->addWidget(descriptionTitle_, 0, 2);

    history_ = new QListWidget;
    history_->setObjectName("screenFrames");
    history_->setAccessibleName("最近四次图片上传");
    history_->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    history_->setFixedWidth(history_->fontMetrics().horizontalAdvance("#9999 · 按需原图") + 28);
    layout->addWidget(history_, 1, 0);

    images_ = new QListWidget;
    images_->setObjectName("screenInputImages");
    images_->setAccessibleName("发给 AI 的图片，激活可查看原图");
    images_->setViewMode(QListView::IconMode);
    images_->setMovement(QListView::Static);
    images_->setFlow(QListView::LeftToRight);
    images_->setWrapping(false);
    images_->setSpacing(2);
    images_->setIconSize({146, 78});
    images_->setVerticalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    layout->addWidget(images_, 1, 1);
    description_ = new QPlainTextEdit;
    description_->setObjectName("screenInputDescription");
    description_->setAccessibleName("AI 描述");
    description_->setPlaceholderText("等待发送图片…");
    description_->setReadOnly(true);
    layout->addWidget(description_, 1, 2);
    layout->setColumnStretch(1, 6);
    layout->setColumnStretch(2, 5);
    setFixedHeight(78 + 3 * fontMetrics().lineSpacing() + 24);

    connect(history_, &QListWidget::currentRowChanged, this, [this] { showSelected(); });
    connect(images_, &QListWidget::itemActivated, this, &ScreenInputView::openImage);
}

void ScreenInputView::addInput(const QJsonObject &input) {
    const auto images = input.value("images").toArray();
    if (images.isEmpty()) return;
    const auto *selected = history_->currentItem();
    const bool follow = !selected || selected == history_->item(history_->count() - 1)
                        || (history_->count() == 4 && selected == history_->item(0));
    {
        const QSignalBlocker block(history_);
        if (history_->count() >= 4) delete history_->takeItem(0);
        auto *item = new QListWidgetItem(inputLabel(input), history_);
        item->setData(Qt::UserRole, input);
        const auto time = QDateTime::fromString(images.first().toObject().value("capturedAt").toString(), Qt::ISODateWithMs);
        item->setToolTip(time.toLocalTime().toString("HH:mm:ss") + " · " + item->text());
        if (follow) history_->setCurrentItem(item);
    }
    if (follow) showSelected();
}

void ScreenInputView::setResult(const QJsonObject &result) {
    for (int i = 0; i < history_->count(); ++i) {
        auto *item = history_->item(i);
        auto input = item->data(Qt::UserRole).toJsonObject();
        if (input.value("inputId") != result.value("inputId")) continue;
        input.insert("result", result);
        item->setData(Qt::UserRole, input);
        if (item == history_->currentItem()) showDescription(input);
        return;
    }
}

void ScreenInputView::showDescription(const QJsonObject &input) {
    const bool reader = input.value("source") == "reader";
    const auto title = reader ? QStringLiteral("AI 描述") : QStringLiteral("本轮问答回复");
    descriptionTitle_->setText(title);
    description_->setAccessibleName(title);
    const auto result = input.value("result").toObject();
    QString text;
    if (result.contains("error")) text = "读取失败：" + result.value("error").toString();
    else if (result.contains("description")) text = result.value("description").toString();
    else text = reader ? "正在读图…" : "正在等待问答回复…";
    const auto question = input.value("question").toString();
    if (!question.isEmpty()) text = "提问：" + question + "\n\n" + text;
    description_->setPlainText(text);
}

void ScreenInputView::showSelected() {
    const auto selection = ++selection_;
    images_->clear();
    const auto *selected = history_->currentItem();
    if (!selected) {
        descriptionTitle_->setText("AI 描述");
        description_->setAccessibleName("AI 描述");
        description_->clear();
        return;
    }
    const auto input = selected->data(Qt::UserRole).toJsonObject();
    showDescription(input);
    const auto images = input.value("images").toArray();
    for (int index = 0; index < images.size(); ++index) {
        const auto image = images[index].toObject();
        const auto rect = image.value("rect");
        const auto label = rect.isObject() ? QString("局部 %1 · %2").arg(index + 1).arg(bounds(rect.toObject()))
                                           : QString("完整帧 #%1").arg(image.value("frameId").toInt());
        auto *item = new QListWidgetItem(label, images_);
        item->setSizeHint({qMax(152, images_->fontMetrics().horizontalAdvance(label) + 10), 82 + fontMetrics().lineSpacing()});
        item->setData(Qt::UserRole, image.value("path").toString());
        item->setToolTip(rect.isObject()
            ? QString("画面 #%1 · 原点在屏幕左上角\n变化范围 %2\n实际裁图 %3\n双击查看原图")
                .arg(image.value("frameId").toInt()).arg(bounds(image.value("change").toObject()), bounds(rect.toObject()))
            : label + " · 双击查看原图");
        loadPreviewImage(this, item->data(Qt::UserRole).toString(), {}, images_->iconSize() * devicePixelRatioF(),
                         [this, selection, index](const QImage &decoded, const QString &error) {
            if (selection != selection_) return;
            auto *tile = images_->item(index);
            if (decoded.isNull()) {
                tile->setText("图片加载失败");
                tile->setToolTip(error);
            } else tile->setIcon(QIcon(QPixmap::fromImage(decoded)));
        });
    }
}

void ScreenInputView::openImage(QListWidgetItem *item) {
    if (original_) original_->close();
    auto *dialog = new QDialog(this);
    original_ = dialog;
    dialog->setAttribute(Qt::WA_DeleteOnClose);
    dialog->setWindowTitle(item->text());
    auto *layout = new QVBoxLayout(dialog);
    auto *scroll = new QScrollArea;
    scroll->setAlignment(Qt::AlignCenter);
    auto *pixels = new QLabel;
    pixels->setTextFormat(Qt::PlainText);
    scroll->setWidget(pixels);
    layout->addWidget(scroll);
    dialog->resize(window()->size() * 0.8);
    dialog->show();
    loadPreviewImage(dialog, item->data(Qt::UserRole).toString(), {}, {}, [pixels](const QImage &image, const QString &error) {
        if (image.isNull()) pixels->setText(error);
        else pixels->setPixmap(QPixmap::fromImage(image));
        pixels->adjustSize();
    });
}

void ScreenInputView::clear() {
    if (original_) original_->close();
    const QSignalBlocker block(history_);
    history_->clear();
    showSelected();
}
