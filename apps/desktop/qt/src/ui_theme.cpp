#include "ui_theme.h"
#include "viewmodels/theme_view_model.h"
#include <QApplication>
#include <QEvent>
#include <QFont>
#include <QPalette>
#include <QStyleHints>
#include <QStyle>
#include <QWidget>

namespace {
ThemeViewModel *viewModel = nullptr;
bool applying = false;
// Qt 6.4 uses platform palette updates; newer Qt exposes the OS color scheme directly.
class SystemThemeObserver final : public QObject {
  public:
    using QObject::QObject;
    bool eventFilter(QObject *object, QEvent *event) override {
        if (!applying && event->type() == QEvent::ApplicationPaletteChange) {
#if QT_VERSION < QT_VERSION_CHECK(6, 5, 0)
            viewModel->setSystemDark(qApp->palette().color(QPalette::Window).lightness() < 128);
#endif
        }
        return QObject::eventFilter(object, event);
    }
};
void renderTheme(QApplication &app) {
    applying = true;
    const bool dark = viewModel->dark();
    const QString bg = dark ? "#101820" : "#f3f6fa";
    const QString surface = dark ? "#192530" : "#ffffff";
    const QString inset = dark ? "#14202a" : "#f6f8fb";
    const QString border = dark ? "#30414f" : "#dfe6ee";
    const QString text = dark ? "#e6eef5" : "#203347";
    const QString muted = dark ? "#a1b2c2" : "#61758a";
    const QString accent = dark ? "#76dfc6" : "#117d72";
    const QString selection = dark ? "#203f43" : "#e0f3ee";
    const QString warning = dark ? "#f6c583" : "#925415";
    const QString warningBg = dark ? "#443323" : "#fff2dd";
    const QString danger = dark ? "#f5a8a8" : "#ad4444";
    QPalette palette;
    palette.setColor(QPalette::Window, QColor(bg));
    palette.setColor(QPalette::Base, QColor(surface));
    palette.setColor(QPalette::AlternateBase, QColor(inset));
    palette.setColor(QPalette::WindowText, QColor(text));
    palette.setColor(QPalette::Text, QColor(text));
    palette.setColor(QPalette::Button, QColor(surface));
    palette.setColor(QPalette::ButtonText, QColor(text));
    palette.setColor(QPalette::Highlight, QColor(selection));
    palette.setColor(QPalette::HighlightedText, QColor(accent));
    palette.setColor(QPalette::PlaceholderText, QColor(muted));
    palette.setColor(QPalette::ToolTipBase, QColor(surface));
    palette.setColor(QPalette::ToolTipText, QColor(text));
    palette.setColor(QPalette::Link, QColor(accent));
    palette.setColor(QPalette::Disabled, QPalette::Text, QColor(muted));
    palette.setColor(QPalette::Disabled, QPalette::ButtonText, QColor(muted));
    app.setPalette(palette);
    auto css = QString::fromUtf8(R"(
        QWidget { font-size: 14px; color: $text; }
        QMainWindow, QWidget#appShell, QDialog { background: $bg; }
        QLabel { background: transparent; }
        QLabel[role="title"] { font-size: 27px; font-weight: 600; }
        QLabel[role="heading"] { font-size: 18px; font-weight: 600; }
        QLabel[role="muted"] { color: $muted; font-size: 12px; }
        QFrame#navigation { background: $surface; border-right: 1px solid $border; }
        QLabel#brandMark { background: $accent; color: $bg; border-radius: 13px; font-size: 22px; font-weight: 600; }
        QLabel#emptyMark { background: $selected; color: $accent; border-radius: 23px; font-size: 28px; }
        QLabel#emptyTitle { font-size: 26px; font-weight: 600; }
        QLabel[tone] { padding: 7px 11px; border-radius: 8px; font-size: 12px; }
        QLabel[tone="neutral"] { background: $inset; color: $muted; }
        QLabel[tone="success"] { background: $selected; color: $accent; }
        QLabel[tone="warning"] { background: $warningBg; color: $warning; }
        QFrame[role="card"] { background: $surface; border: 1px solid $border; border-radius: 14px; }
        QFrame#sessionBar { background: $surface; border: 0; border-bottom: 1px solid $border; }
        QFrame#composer { background: $surface; border: 1px solid $border; border-radius: 14px; }
        QPushButton { background: $surface; border: 1px solid $border; border-radius: 8px; padding: 9px 13px; }
        QPushButton:hover { background: $selected; border-color: $accent; }
        QPushButton:pressed { background: $selected; }
        QPushButton:focus { border: 1px solid $accent; }
        QPushButton:disabled { color: $muted; background: $inset; }
        QPushButton[primary="true"]:enabled { color: #ffffff; background: #117d72; border-color: #117d72; font-weight: 600; }
        QPushButton[primary="true"]:hover { background: #09685f; }
        QPushButton[quiet="true"] { border-color: transparent; background: transparent; color: $muted; }
        QPushButton[quiet="true"]:hover, QPushButton[quiet="true"]:checked { background: $selected; color: $accent; }
        QPushButton[nav="true"] { text-align: left; padding: 13px 12px; border: 0; background: transparent; color: $muted; }
        QPushButton[nav="true"]:checked, QPushButton[nav="true"]:hover { background: $selected; color: $accent; font-weight: 600; }
        QPushButton[danger="true"]:enabled { color: $danger; }
        QLineEdit, QPlainTextEdit, QTextBrowser, QTreeWidget, QComboBox {
            background: $surface; color: $text; border: 1px solid $border; border-radius: 8px;
            padding: 8px; selection-background-color: $selected; selection-color: $accent;
        }
        QLineEdit:focus, QPlainTextEdit:focus, QComboBox:focus { border-color: $accent; }
        QLineEdit { min-height: 22px; }
        QLineEdit#libraryFilter { background: $inset; }
        QComboBox { padding-right: 24px; min-height: 22px; }
        QComboBox QAbstractItemView { background: $surface; color: $text; selection-background-color: $selected; selection-color: $accent; }
        QPlainTextEdit#messageInput { border: 0; background: transparent; padding: 4px; font-size: 15px; }
        QPlainTextEdit#agentProgress { background: $selected; color: $accent; border: 0; font-size: 12px; }
        QTextBrowser#transcript { border: 0; padding: 22px; font-size: 15px; }
        QPlainTextEdit#originalText, QPlainTextEdit#memoryDetails { border: 0; padding: 12px; }
        QTreeWidget { border: 0; outline: 0; padding: 2px; }
        QTreeWidget::item { min-height: 38px; padding: 4px; border-radius: 7px; }
        QTreeWidget::item:hover { background: $inset; }
        QTreeWidget::item:selected { background: $selected; color: $accent; }
        QHeaderView::section { background: $inset; color: $muted; border: 0; padding: 10px 6px; font-size: 12px; }
        QTabWidget::pane { border: 0; }
        QTabBar::tab { background: transparent; color: $muted; border: 0; padding: 11px 18px; margin: 3px; }
        QTabBar::tab:selected { background: $selected; color: $accent; border-radius: 7px; font-weight: 600; }
        QTabBar::tab:hover { background: $inset; border-radius: 7px; }
        QGroupBox { background: $surface; border: 1px solid $border; border-radius: 10px; margin-top: 24px; padding: 16px 12px 12px; font-weight: 600; }
        QGroupBox::title { subcontrol-origin: margin; subcontrol-position: top left; left: 12px; top: 3px; color: $accent; }
        QScrollArea { border: 0; background: transparent; }
        QScrollArea > QWidget > QWidget { background: transparent; }
        QSplitter::handle { background: transparent; }
        QSplitter::handle:hover { background: $border; border-radius: 2px; }
        QScrollBar:vertical { background: transparent; width: 8px; margin: 2px; }
        QScrollBar::handle:vertical { background: $border; border-radius: 3px; min-height: 30px; }
        QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }
        QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical { background: transparent; }
        QStatusBar { background: $bg; color: $muted; font-size: 12px; padding: 3px 20px; }
        QStatusBar::item { border: 0; }
        QToolTip, QMenu { background: $surface; color: $text; border: 1px solid $border; padding: 7px; }
        QMenu::item:selected { background: $selected; color: $accent; }
    )");
    const QList<QPair<QString, QString>> tokens{{"$warningBg", warningBg},
                                                {"$warning", warning},
                                                {"$selected", selection},
                                                {"$surface", surface},
                                                {"$border", border},
                                                {"$accent", accent},
                                                {"$danger", danger},
                                                {"$muted", muted},
                                                {"$inset", inset},
                                                {"$text", text},
                                                {"$bg", bg}};
    for (const auto &token : tokens)
        css.replace(token.first, token.second);
    app.setStyleSheet(css);
    applying = false;
}
} // namespace
void QiyiUi::applyTheme(QApplication &app) {
    if (viewModel) {
        renderTheme(app);
        return;
    }
    bool systemDark = app.palette().color(QPalette::Window).lightness() < 128;
#if QT_VERSION >= QT_VERSION_CHECK(6, 5, 0)
    systemDark = app.styleHints()->colorScheme() == Qt::ColorScheme::Dark;
#endif
    auto *settings = new QSettings(&app);
    viewModel = new ThemeViewModel(*settings, systemDark, &app);
    auto *observer = new SystemThemeObserver(&app);
    app.installEventFilter(observer);
#if QT_VERSION >= QT_VERSION_CHECK(6, 5, 0)
    QObject::connect(app.styleHints(), &QStyleHints::colorSchemeChanged, viewModel,
                     [](Qt::ColorScheme scheme) { viewModel->setSystemDark(scheme == Qt::ColorScheme::Dark); });
#endif
    app.setStyle("Fusion");
    auto font = app.font();
    font.setPointSize(11);
    app.setFont(font);
    QObject::connect(viewModel, &ThemeViewModel::changed, &app, [&app] { renderTheme(app); });
    renderTheme(app);
}
ThemeViewModel &QiyiUi::theme() {
    return *viewModel;
}
void QiyiUi::setStatusTone(QWidget *widget, const char *tone) {
    widget->setProperty("tone", tone);
    widget->style()->unpolish(widget);
    widget->style()->polish(widget);
}
