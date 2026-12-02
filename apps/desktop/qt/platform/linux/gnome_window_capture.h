#pragma once
#include <QJsonObject>

// Optional, independently installed plugin. This client depends only on its
// versioned D-Bus protocol, never on the plugin's source or installation path.
class GnomeWindowCapture {
public:
    static QJsonObject status();
    static QJsonObject capture();
};
