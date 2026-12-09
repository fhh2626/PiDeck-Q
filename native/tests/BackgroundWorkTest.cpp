#include "BackgroundWork.h"

#include <QCoreApplication>
#include <QElapsedTimer>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSemaphore>
#include <QThread>
#include <QTimer>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <new>
#include <thread>

namespace {

struct State {
    QSemaphore domainStarted;
    QSemaphore readStarted;
    QSemaphore domainRelease;
    QSemaphore readRelease;
    QSemaphore probeStarted;
    QSemaphore probeRelease;
    QSemaphore mutationsFinished;
    QJsonArray mutationOrder;
    std::atomic<bool> released{false};
    std::atomic<int> queuedBodies{0};
    std::atomic<int> completions{0};
    bool readBeforeRelease = false;
    bool ownerContinuation = false;
};

/** Hold the domain worker while a read completes, then observe mutation FIFO order. */
QJsonObject isolation(QCoreApplication &app)
{
    const auto state = std::make_shared<State>();
    background::runBlocking([state]() -> QJsonValue {
        state->domainStarted.release();
        state->domainRelease.acquire();
        state->mutationOrder.append(1);
        return 1;
    }, [](background::Outcome) {});
    const bool started = state->domainStarted.tryAcquire(1, 5'000);
    background::runBlocking([state]() -> QJsonValue {
        state->mutationOrder.append(2);
        return 2;
    }, [](background::Outcome) {});
    background::runBlocking([state]() -> QJsonValue {
        state->mutationOrder.append(3);
        state->mutationsFinished.release();
        return 3;
    }, [](background::Outcome) {});
    QElapsedTimer elapsed;
    elapsed.start();
    background::runInteractiveRead([]() -> QJsonValue { return QStringLiteral("document"); },
        [state, &app](background::Outcome outcome) {
            state->readBeforeRelease = outcome.ok && outcome.value == QJsonValue(QStringLiteral("document"))
                && !state->released.load();
            state->ownerContinuation = QThread::currentThread() == app.thread();
            app.quit();
        });
    QTimer::singleShot(2'000, &app, &QCoreApplication::quit);
    app.exec();
    const qint64 readElapsed = elapsed.elapsed();
    state->released.store(true);
    state->domainRelease.release();
    const bool mutationsFinished = state->mutationsFinished.tryAcquire(1, 5'000);
    const bool drained = background::drainAndStop(5'000);
    return {{QStringLiteral("domainStarted"), started}, {QStringLiteral("readBeforeRelease"), state->readBeforeRelease},
        {QStringLiteral("ownerContinuation"), state->ownerContinuation}, {QStringLiteral("readElapsedMs"), readElapsed},
        {QStringLiteral("mutationsFinished"), mutationsFinished}, {QStringLiteral("mutationOrder"), state->mutationOrder},
        {QStringLiteral("drained"), drained}};
}

/** Hold editor discovery while both live queues finish, then inject the dump's exception type. */
QJsonObject probeFailure(QCoreApplication &app)
{
    const auto state = std::make_shared<State>();
    QJsonObject result;
    background::runStartupProbe([state]() -> QJsonValue {
        state->probeStarted.release();
        state->probeRelease.acquire();
        throw std::bad_alloc();
    }, [&result, &app](background::Outcome outcome) {
        result.insert(QStringLiteral("probeReportedFailure"), !outcome.ok && !outcome.error.isEmpty());
        result.insert(QStringLiteral("probeSettledOnOwner"), QThread::currentThread() == app.thread());
        app.quit();
    });
    const bool started = state->probeStarted.tryAcquire(1, 5'000);
    const auto complete = [state, &result, started](const QString &key, background::Outcome outcome) {
        result.insert(key, started && outcome.ok && !state->released.load());
        if (result.contains(QStringLiteral("readWhileProbeBlocked"))
            && result.contains(QStringLiteral("domainWhileProbeBlocked"))) {
            if (!state->released.exchange(true)) state->probeRelease.release();
        }
    };
    background::runInteractiveRead([] { return QJsonValue(true); }, [complete](background::Outcome outcome) {
        complete(QStringLiteral("readWhileProbeBlocked"), outcome);
    });
    background::runBlocking([] { return QJsonValue(true); }, [complete](background::Outcome outcome) {
        complete(QStringLiteral("domainWhileProbeBlocked"), outcome);
    });
    QTimer::singleShot(5'000, &app, &QCoreApplication::quit);
    app.exec();
    if (!state->released.exchange(true)) state->probeRelease.release();
    result.insert(QStringLiteral("drained"), background::drainAndStop(5'000));
    return result;
}

/** Stop all queues before waiting for any worker, using one shared drain budget. */
QJsonObject shutdown(bool timeout)
{
    const auto state = std::make_shared<State>();
    const auto completed = [state](background::Outcome) { state->completions.fetch_add(1); };
    background::runBlocking([state]() -> QJsonValue {
        state->domainStarted.release();
        state->domainRelease.acquire();
        return 1;
    }, completed);
    background::runInteractiveRead([state]() -> QJsonValue {
        state->readStarted.release();
        state->readRelease.acquire();
        return 2;
    }, completed);
    background::runStartupProbe([state]() -> QJsonValue {
        state->probeStarted.release();
        state->probeRelease.acquire();
        return 3;
    }, completed);
    const bool domainStarted = state->domainStarted.tryAcquire(1, 5'000);
    const bool readStarted = state->readStarted.tryAcquire(1, 5'000);
    const bool probeStarted = state->probeStarted.tryAcquire(1, 5'000);
    const auto queued = [state]() -> QJsonValue { state->queuedBodies.fetch_add(1); return 0; };
    background::runBlocking(queued, completed);
    background::runInteractiveRead(queued, completed);
    background::runStartupProbe(queued, completed);
    std::thread release([state, timeout] {
        // The read finishes before the domain task. A drain that stops the read
        // queue only after joining the domain worker would execute its queued body.
        std::this_thread::sleep_for(std::chrono::milliseconds(timeout ? 1'000 : 25));
        state->readRelease.release();
        state->probeRelease.release();
        if (!timeout) std::this_thread::sleep_for(std::chrono::milliseconds(225));
        state->domainRelease.release();
    });
    QElapsedTimer timer;
    timer.start();
    const bool drained = background::drainAndStop(timeout ? 200 : 2'000);
    const qint64 elapsed = timer.elapsed();
    timer.restart();
    const bool secondDrain = background::drainAndStop(2'000);
    const qint64 secondElapsed = timer.elapsed();
    release.join();
    QCoreApplication::processEvents();
    return {{QStringLiteral("domainStarted"), domainStarted}, {QStringLiteral("readStarted"), readStarted},
        {QStringLiteral("probeStarted"), probeStarted}, {QStringLiteral("drained"), drained}, {QStringLiteral("abandoned"), background::abandoned()},
        {QStringLiteral("elapsedMs"), elapsed}, {QStringLiteral("secondDrain"), secondDrain},
        {QStringLiteral("secondElapsedMs"), secondElapsed},
        {QStringLiteral("queuedBodies"), state->queuedBodies.load()}, {QStringLiteral("completions"), state->completions.load()}};
}

struct FailingProbeSubmission {
    FailingProbeSubmission() = default;
    FailingProbeSubmission(const FailingProbeSubmission &) { throw std::bad_alloc(); }
    QJsonValue operator()() const { return true; }
};

/** Conversion to the queued callable may itself allocate, before the worker can catch it. */
QJsonObject probeSubmissionFailure()
{
    const FailingProbeSubmission task;
    bool escaped = false;
    bool accepted = true;
    try {
        accepted = background::runStartupProbe(task, [](background::Outcome) {});
    } catch (const std::bad_alloc &) {
        escaped = true;
    }
    return {{QStringLiteral("escaped"), escaped}, {QStringLiteral("accepted"), accepted},
        {QStringLiteral("drained"), background::drainAndStop(1'000)}};
}

/** With the other lanes idle, only the startup probe can exhaust the deadline. */
QJsonObject probeOnlyTimeout()
{
    const auto state = std::make_shared<State>();
    const auto completed = [state](background::Outcome) { state->completions.fetch_add(1); };
    background::runStartupProbe([state]() -> QJsonValue {
        state->probeStarted.release();
        state->probeRelease.acquire();
        return true;
    }, completed);
    const bool started = state->probeStarted.tryAcquire(1, 5'000);
    background::runStartupProbe([state]() -> QJsonValue { state->queuedBodies.fetch_add(1); return true; }, completed);
    QElapsedTimer timer;
    timer.start();
    const bool drained = background::drainAndStop(100);
    const qint64 elapsed = timer.restart();
    const bool secondDrain = background::drainAndStop(300);
    const qint64 secondElapsed = timer.elapsed();
    state->probeRelease.release();
    QCoreApplication::processEvents();
    return {{QStringLiteral("probeStarted"), started}, {QStringLiteral("drained"), drained},
        {QStringLiteral("abandoned"), background::abandoned()}, {QStringLiteral("secondDrain"), secondDrain},
        {QStringLiteral("elapsedMs"), elapsed}, {QStringLiteral("secondElapsedMs"), secondElapsed},
        {QStringLiteral("queuedBodies"), state->queuedBodies.load()}, {QStringLiteral("completions"), state->completions.load()}};
}

} // namespace

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const QString mode = app.arguments().value(1, QStringLiteral("isolation"));
    QJsonObject result;
    if (mode == QLatin1String("isolation")) result = isolation(app);
    else if (mode == QLatin1String("probe-failure")) result = probeFailure(app);
    else if (mode == QLatin1String("probe-submission-failure")) result = probeSubmissionFailure();
    else if (mode == QLatin1String("probe-only-timeout")) result = probeOnlyTimeout();
    else result = shutdown(mode == QLatin1String("timeout"));
    const QByteArray output = QJsonDocument(result).toJson(QJsonDocument::Compact);
    std::fwrite(output.constData(), 1, size_t(output.size()), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
    // The production shutdown contract forbids destructors after an abandoned drain.
    if (background::abandoned()) std::_Exit(0);
    return 0;
}
