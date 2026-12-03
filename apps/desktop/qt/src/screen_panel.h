#pragma once
#include <QWidget>

class ScreenViewModel;
class DesktopViewModel;

class ScreenPanel final : public QWidget {
  public:
    ScreenPanel(ScreenViewModel &model, DesktopViewModel &desktop, QWidget *parent = nullptr);
};
