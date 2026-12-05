#pragma once
#include <QLabel>
#include <QPixmap>
#include <functional>

using ImagePreviewReply = std::function<void(const QImage &, const QString &)>;
void loadPreviewImage(QObject *context, const QString &path, const QString &base64, const QSize &bounds, ImagePreviewReply reply);

class ImagePreview final : public QLabel {
public:
    explicit ImagePreview(QWidget *parent = nullptr);
    void setPreview(const QPixmap &image);
    void clearPreview();
protected:
    void resizeEvent(QResizeEvent *event) override;
private:
    void fitImage();
    QPixmap original_;
};
