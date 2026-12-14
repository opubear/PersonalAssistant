#pragma once
#include <QJsonObject>
#include <QPointer>
#include <QWidget>

class QDialog;
class QLabel;
class QListWidget;
class QListWidgetItem;
class QPlainTextEdit;

class ScreenInputView final : public QWidget {
  public:
    explicit ScreenInputView(QWidget *parent = nullptr);
    void addInput(const QJsonObject &input);
    void setResult(const QJsonObject &result);
    void clear();

  private:
    void showSelected();
    void showDescription(const QJsonObject &input);
    void openImage(QListWidgetItem *item);
    QListWidget *history_, *images_;
    QLabel *descriptionTitle_;
    QPlainTextEdit *description_;
    QPointer<QDialog> original_;
    quint64 selection_ = 0;
};
