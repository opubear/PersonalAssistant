#pragma once
#include <QObject>
#include <QSettings>

class ThemeViewModel final : public QObject {
    Q_OBJECT
  public:
    enum class Mode { System, Light, Dark };
    Q_ENUM(Mode)
    explicit ThemeViewModel(QSettings &settings, bool systemDark, QObject *parent = nullptr);
    Mode mode() const { return mode_; }
    bool dark() const { return mode_ == Mode::Dark || (mode_ == Mode::System && systemDark_); }
    void setMode(Mode mode);
    void setSystemDark(bool dark);
  signals:
    void changed();

  private:
    QSettings &settings_;
    Mode mode_ = Mode::System;
    bool systemDark_;
};
