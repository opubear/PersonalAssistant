#include "theme_view_model.h"

ThemeViewModel::ThemeViewModel(QSettings &settings, bool systemDark, QObject *parent)
    : QObject(parent), settings_(settings), systemDark_(systemDark) {
    const auto saved = settings.value("appearance/theme", "system").toString();
    if (saved == "light")
        mode_ = Mode::Light;
    if (saved == "dark")
        mode_ = Mode::Dark;
}
void ThemeViewModel::setMode(Mode mode) {
    if (mode_ == mode)
        return;
    mode_ = mode;
    settings_.setValue("appearance/theme", mode == Mode::Light ? "light" : mode == Mode::Dark ? "dark" : "system");
    emit changed();
}
void ThemeViewModel::setSystemDark(bool dark) {
    if (systemDark_ == dark)
        return;
    systemDark_ = dark;
    if (mode_ == Mode::System)
        emit changed();
}
