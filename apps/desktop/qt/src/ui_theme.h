#pragma once
class QApplication;
class QWidget;
class ThemeViewModel;
namespace QiyiUi {
void applyTheme(QApplication &app);
ThemeViewModel &theme();
void setStatusTone(QWidget *widget, const char *tone);
} // namespace QiyiUi
