#include "backend_client.h"
#include <QJsonDocument>

BackendClient::BackendClient(QObject *parent) : BackendGateway(parent) {
    shutdownDeadline_.setSingleShot(true);
    shutdownDeadline_.setInterval(6000);
    connect(&shutdownDeadline_, &QTimer::timeout, this, [this] {
        if (closing_ && isRunning()) process_.kill();
    });
    connect(&process_, &QProcess::readyReadStandardOutput, this, &BackendClient::consume);
    connect(&process_, &QProcess::readyReadStandardError, this, [this] {
        diagnostics_ += process_.readAllStandardError();
        diagnostics_ = diagnostics_.right(8192);
    });
    connect(&process_, &QProcess::started, this, [this] {
        if (closing_) return;
        request("initialize", {}, [this](const QJsonValue &value, const QString &error) {
            if (closing_) return;
            if (!error.isEmpty()) { emit disconnected(error); shutdown(); return; }
            const auto initial = value.toObject();
            if (initial.value("protocolVersion").toInt() != 1) {
                emit disconnected("后端接口版本不兼容，请重新构建。");
                shutdown();
                return;
            }
            emit connected(initial);
        });
    });
    connect(&process_, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
        if (error != QProcess::FailedToStart) return;
        shutdownDeadline_.stop();
        const auto message = "无法启动后端：" + process_.errorString();
        failPending(message);
        if (!closing_) emit disconnected(message);
        emit stopped();
    });
    connect(&process_, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this, [this](int code, QProcess::ExitStatus) {
        shutdownDeadline_.stop();
        consume();
        const auto message = QString("后端已退出（%1）。\n%2").arg(code).arg(QString::fromUtf8(diagnostics_));
        failPending(message);
        if (!closing_) emit disconnected(message);
        emit stopped();
    });
}

BackendClient::~BackendClient() {
    process_.disconnect(this);
    pending_.clear();
    if (process_.state() != QProcess::NotRunning) {
        process_.kill();
        process_.waitForFinished(1000);
    }
}

void BackendClient::start(const QString &executable, const QString &directory, bool hotkey, const QStringList &prefix) {
    if (process_.state() != QProcess::NotRunning) return;
    closing_ = false;
    invalid_ = false;
    ++processRevision_;
    consumed_ = scanned_ = 0;
    buffer_.clear(); diagnostics_.clear();
    QStringList arguments = prefix;
    arguments << "--directory" << directory;
    if (!hotkey) arguments << "--no-hotkey";
    process_.setWorkingDirectory(directory);
    process_.start(executable, arguments);
}

bool BackendClient::isRunning() const { return process_.state() != QProcess::NotRunning; }

void BackendClient::request(const QString &method, const QJsonObject &params, Reply reply) {
    if (process_.state() != QProcess::Running || closing_) {
        if (reply) reply({}, "后端未连接。");
        return;
    }
    const auto id = QString::number(++sequence_);
    pending_.insert(id, std::move(reply));
    const auto record = QJsonDocument(QJsonObject{{"id", id}, {"method", method}, {"params", params}}).toJson(QJsonDocument::Compact) + '\n';
    if (process_.write(record) == -1) {
        const auto callback = pending_.take(id);
        if (callback) callback({}, process_.errorString());
    }
}

void BackendClient::consume() {
    if (invalid_) { process_.readAllStandardOutput(); return; }
    buffer_ += process_.readAllStandardOutput();
    const qsizetype maxFrame = 64 * 1024 * 1024;
    const auto invalidate = [this](const QString &message) {
        invalid_ = true;
        buffer_.clear();
        shutdown();
        failPending(message);
        emit disconnected(message);
    };
    const auto revision = processRevision_;
    qsizetype newline;
    while (!invalid_ && processRevision_ == revision && (newline = buffer_.indexOf('\n', scanned_)) >= 0) {
        if (newline - consumed_ > maxFrame) { invalidate("后端单条数据超过限制，连接已停止。"); return; }
        const auto line = buffer_.mid(consumed_, newline - consumed_);
        // A callback can enter a nested event loop. A nested consume must resume
        // at the next record, including records already in this batch.
        consumed_ = scanned_ = newline + 1;
        if (line.trimmed().isEmpty()) continue;
        QJsonParseError error;
        const auto document = QJsonDocument::fromJson(line, &error);
        if (error.error != QJsonParseError::NoError || !document.isObject()) {
            invalidate("后端返回了无效数据：" + error.errorString());
            return;
        }
        const auto record = document.object();
        if (record.contains("event")) {
            const auto name = record.value("event").toString();
            if (name == "screenCleanupProgress") {
                if (shutdownDeadline_.isActive()) shutdownDeadline_.start();
            } else emit eventReceived(name, record.value("data").toObject());
        } else {
            const auto callback = pending_.take(record.value("id").toString());
            if (callback) callback(record.value("result"), record.value("error").toObject().value("message").toString());
        }
    }
    if (invalid_ || processRevision_ != revision) return;
    if (consumed_) buffer_.remove(0, consumed_);
    consumed_ = 0;
    scanned_ = buffer_.size();
    if (scanned_ > maxFrame) invalidate("后端单条数据超过限制，连接已停止。");
}

void BackendClient::failPending(const QString &reason) {
    auto callbacks = std::move(pending_);
    pending_.clear();
    for (const auto &callback : callbacks) if (callback) callback({}, reason);
}

void BackendClient::shutdown() {
    if (closing_) return;
    if (process_.state() == QProcess::Running && !invalid_) request("shutdown", {});
    closing_ = true;
    shutdownDeadline_.start();
    process_.closeWriteChannel();
}
