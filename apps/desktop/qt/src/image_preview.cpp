#include "image_preview.h"
#include <QBuffer>
#include <QCoreApplication>
#include <QFutureWatcher>
#include <QImageReader>
#include <QPointer>
#include <QResizeEvent>
#include <QThreadPool>
#include <QtConcurrentRun>

void loadPreviewImage(QObject *context, const QString &path, const QString &base64, const QSize &bounds, ImagePreviewReply reply) {
    static QPointer<QThreadPool> decoders;
    if (!decoders) {
        auto *app = QCoreApplication::instance();
        auto *pool = new QThreadPool(app);
        pool->setMaxThreadCount(2);
        QObject::connect(app, &QCoreApplication::aboutToQuit, pool, [pool] { pool->waitForDone(); });
        decoders = pool;
    }
    using Result = std::pair<QImage, QString>;
    auto *watcher = new QFutureWatcher<Result>(context);
    QObject::connect(watcher, &QFutureWatcher<Result>::finished, context, [watcher, reply = std::move(reply)] {
        const auto [image, error] = watcher->result();
        watcher->deleteLater();
        reply(image, error);
    });
    watcher->setFuture(QtConcurrent::run(decoders.data(), [path, base64, bounds]() -> Result {
        QBuffer buffer;
        QImageReader reader;
        if (path.isEmpty()) {
            buffer.setData(QByteArray::fromBase64(base64.toLatin1()));
            buffer.open(QIODevice::ReadOnly);
            reader.setDevice(&buffer);
        } else reader.setFileName(path);
        reader.setAutoTransform(true);
        const auto size = reader.size();
        if (!size.isEmpty() && !bounds.isEmpty() && (size.width() > bounds.width() || size.height() > bounds.height()))
            reader.setScaledSize(size.scaled(bounds, Qt::KeepAspectRatio).expandedTo({1, 1}));
        auto image = reader.read();
        const auto error = image.isNull() ? reader.errorString() : QString{};
        return {std::move(image), error};
    }));
}

ImagePreview::ImagePreview(QWidget *parent) : QLabel(parent) {
    setAlignment(Qt::AlignCenter);
    setTextFormat(Qt::PlainText);
    setMinimumSize(1, 100);
    // The viewport controls the size; a large original must not force horizontal scrolling.
    setSizePolicy(QSizePolicy::Ignored, QSizePolicy::Expanding);
}

void ImagePreview::setPreview(const QPixmap &image) {
    original_ = image;
    if (original_.isNull()) clear();
    else fitImage();
}

void ImagePreview::clearPreview() {
    original_ = {};
    clear();
}

void ImagePreview::resizeEvent(QResizeEvent *event) {
    QLabel::resizeEvent(event);
    fitImage();
}

void ImagePreview::fitImage() {
    if (original_.isNull()) return;
    const auto ratio = devicePixelRatioF();
    auto scaled = original_.scaled(contentsRect().size() * ratio, Qt::KeepAspectRatio, Qt::SmoothTransformation);
    scaled.setDevicePixelRatio(ratio);
    setPixmap(scaled);
}
