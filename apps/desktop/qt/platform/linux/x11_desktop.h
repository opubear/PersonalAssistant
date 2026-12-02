#pragma once
#include <QObject>
#include <QJsonObject>
#include <functional>

class X11Desktop : public QObject {
public:
    explicit X11Desktop(QObject *parent = nullptr);
    ~X11Desktop() override;
    bool available() const;
    bool captureAvailable() const;
    QJsonObject focusedWindow();
    QJsonObject capture(const QString &window);
    void watchShortcut(const std::function<void(const QJsonObject &)> &emitRecord);
private:
    struct Native;
    Native *native_;
};
