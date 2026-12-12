#include "RuntimeCoordinator.h"

#include "../sessions/SessionCatalogStore.h"
#include "../sessions/SessionIdentity.h"

#include <QDir>
#include <QFileInfo>

namespace runtime {
namespace {

constexpr int kStateTimeoutMs = 30'000;
constexpr int kLongCommandTimeoutMs = 120'000;

} // namespace

bool Coordinator::replacementBlocksLaunch(const CatalogEntry &entry) const
{
    if (m_replacementOrigins.contains(entry.originKey)) return true;
    if (entry.filePath.isEmpty() || entry.source != QLatin1String("pi")) return false;
    for (const auto &pending : m_unidentifiedReplacements) {
        if (entry.projectId == pending.scope.projectId
            && deletionidentity::sameNamespace(entry, pending.scope)
            && !pending.knownOrigins.contains(entry.originKey)) return true;
    }
    return false;
}

/**
 * Reserve, run, and settle a runtime replacement (fork/clone).
 *
 * Port of `SessionRuntimeCoordinator.replaceBoundRuntime`: the reservation happens
 * *before* the pi call so a concurrent prompt cannot dispatch into the process whose
 * identity is being replaced, pending interactive requests are dropped (their process may
 * answer with a brand-new session), and a rejection (`cancelled`) puts the original
 * binding back instead of leaving the session unbound.
 */
void Coordinator::runReplacement(const Target &target, const QString &command,
                                 const QJsonObject &params,
                                 std::function<void(QJsonObject)> done)
{
    AgentSession *session = agent(target.agentId);
    if (!session) {
        done(errorResult(CommandError::of(errorcode::kRuntimeUnavailable,
                                          QStringLiteral("Session runtime is not available"))));
        return;
    }
    const Tab &tab = session->tab();
    if (tab.noSession) {
        done(errorResult(CommandError::of(errorcode::kCommandFailed,
            QStringLiteral("Cannot fork or clone an anonymous (--no-session) runtime"))));
        return;
    }
    // A detached runtime cannot route the terminal events that settle its old turn.
    // Include the optimistic running state between prompt ACK and agent_start.
    if (session->turnActive() || tab.isStreaming || tab.isExecutingTool
        || tab.status == QLatin1String("running") || session->manualCompaction()
        || session->manualCompactionEvent()) {
        done(errorResult(CommandError::of(errorcode::kRuntimeBusy,
            QStringLiteral("Cannot fork or clone while the session runtime is busy"))));
        return;
    }
    // The destination is not known until pi has switched sessions.
    // Resolve ordinary commands narrowly, but do not start an unprovable path change.
    if (deletionBlocksPathChange(target.agentId)) {
        done(errorResult(CommandError::of(errorcode::kRuntimeChanged,
                                          QStringLiteral("Session deletion is in progress"))));
        return;
    }
    // Publish any completed rows before the reservation hides the original target.
    session->liveChannels().flushPendingCompletedRows();
    Bindings::Reservation reservation;
    try {
        reservation = m_bindings.beginReplacement(target.sessionId, target.agentId);
    } catch (const std::exception &failure) {
        done(errorResult(classifyFailure(QString::fromUtf8(failure.what()))));
        return;
    }
    if (!reservation.valid) {
        done(errorResult(CommandError::of(errorcode::kRuntimeChanged,
                                          QStringLiteral("Session runtime binding changed"))));
        return;
    }
    // Stock Pi can persist a branch in its configured session directory before
    // acknowledging the switch. The scanner doesn't expose parentSession for all
    // ordinary forks. Until identity arrives, protect only new Pi file origins in
    // this project and storage namespace; known sessions/drafts are not candidates.
    UnidentifiedReplacement pending;
    pending.scope.projectId = tab.projectId;
    pending.scope.environment = tab.sessionEnvironment;
    pending.scope.wslDistro = tab.wslDistro;
    if (auto *catalog = m_deps.services ? m_deps.services->catalog : nullptr) {
        for (const auto &entry : catalog->listEntries()) {
            if (entry.projectId == pending.scope.projectId && entry.source == QLatin1String("pi")
                && !entry.filePath.isEmpty() && deletionidentity::sameNamespace(entry, pending.scope)) {
                pending.knownOrigins.insert(entry.originKey);
            }
        }
    }
    m_unidentifiedReplacements.insert(target.agentId, std::move(pending));

    // The oracle signals the detach with the *reserved* generation (binding + 1), because
    // that is the identity every later event of this replacement will carry.
    Target detached = reservation.previous;
    detached.runtimeGeneration = reservation.reservedGeneration;
    emitDetach(detached);
    clearPendingUi(target.sessionId);

    const QString agentId = target.agentId;
    session->request(command, params, kLongCommandTimeoutMs,
                     [this, target, agentId, done](bool ok, const QJsonObject &response,
                                                   const QString &error) {
                         if (!ok || !response.value(QStringLiteral("success")).toBool(false)) {
                             // Even a delivered RPC error can follow disposal of the old
                             // session. Only a successful cancellation guarantees no switch.
                             discardFailedReplacement(target);
                             done(errorResult(classifyFailure(
                                 error.isEmpty()
                                     ? response.value(QStringLiteral("error")).toString(
                                           QStringLiteral("%1 failed").arg(QStringLiteral("pi")))
                                     : error)));
                             return;
                         }
                         const QJsonObject data = response.value(QStringLiteral("data")).toObject();
                         if (data.value(QStringLiteral("cancelled")).toBool(false)) {
                             // pi kept the original session: put the binding back, exactly
                             // like the oracle's `restoreRuntimeReplacement`.
                             restoreReplacement(target);
                             done(okResult(QJsonObject{{QStringLiteral("cancelled"), true}}));
                             return;
                         }
                         AgentSession *current = agent(agentId);
                         if (!current || !current->running()) {
                             discardFailedReplacement(target);
                             done(errorResult(CommandError::of(errorcode::kRuntimeUnavailable,
                                 QStringLiteral("Session runtime stopped during replacement"))));
                             return;
                         }
                         if (!data.value(QStringLiteral("sessionFile")).toString().trimmed().isEmpty()
                             && !data.value(QStringLiteral("sessionId")).toString().trimmed().isEmpty()) {
                             refreshAfterReplacement(target, data, data, std::move(done));
                             return;
                         }
                         // Stock Pi returns only {text, cancelled}. Keep the reservation
                         // until get_state proves which session the same process now owns.
                         current->request(QStringLiteral("get_state"), {}, kStateTimeoutMs,
                             [this, target, data, done](bool stateOk, const QJsonObject &state,
                                                        const QString &stateError) {
                                 if (!stateOk || !state.value(QStringLiteral("success")).toBool(false)) {
                                     discardFailedReplacement(target);
                                     done(errorResult(classifyFailure(stateError.isEmpty()
                                         ? state.value(QStringLiteral("error")).toString(
                                               QStringLiteral("pi get_state failed during replacement"))
                                         : stateError)));
                                     return;
                                 }
                                 refreshAfterReplacement(target, data,
                                     state.value(QStringLiteral("data")).toObject(), std::move(done));
                             });
                     });
}

void Coordinator::restoreReplacement(const Target &target)
{
    try {
        // Atomic: drop the reservation and put the original binding back in one step, so no
        // activation can slip into the gap and steal the session.
        AgentSession *session = agent(target.agentId);
        if (!session || !session->running() || m_shutdown) {
            discardFailedReplacement(target);
            return;
        }
        session->tab().runtimeGeneration =
            completeReplacement(target.sessionId, target.agentId, target.sessionId, target.agentId);
    } catch (const std::exception &) {
        discardFailedReplacement(target);
        return;
    }
    m_unidentifiedReplacements.remove(target.agentId);
    emitState();
    tryLoadProjection(target.agentId);
}

// After a possibly successful switch, the old binding is never safe to restore.
void Coordinator::discardFailedReplacement(const Target &target, const QString &originKey)
{
    m_bindings.finishReplacement(target.sessionId, target.agentId);
    if (AgentSession *session = agent(target.agentId)) session->setEventSink({});
    // Reap off the RPC callback stack and preserve the parent catalog row for reopening.
    // Release the launch guard after the queued teardown, not while Pi can still write.
    discardFailedActivation(CatalogEntry{}, target.agentId, false);
    auto release = [this, agentId = target.agentId, originKey]() {
        m_unidentifiedReplacements.remove(agentId);
        if (!originKey.isEmpty()) m_replacementOrigins.remove(originKey);
    };
    if (m_deps.post) m_deps.post(std::move(release));
    else release();
    emitState();
}

void Coordinator::refreshAfterReplacement(const Target &target, const QJsonObject &data,
                                          const QJsonObject &identity,
                                          std::function<void(QJsonObject)> finish)
{
    const QString agentId = target.agentId;
    const auto fail = [&](const CommandError &error) {
        discardFailedReplacement(target);
        finish(errorResult(error));
    };
    AgentSession *session = agent(agentId);
    if (m_shutdown || !session || !session->running()
        || !m_bindings.isReplacingSession(target.sessionId)) {
        fail(CommandError::of(errorcode::kRuntimeUnavailable,
                              QStringLiteral("Session runtime stopped during replacement")));
        return;
    }
    Tab &tab = session->tab();
    const QString basePath = tab.sessionEnvironment == QLatin1String("wsl")
        ? sessionidentity::windowsPathToWslBase(tab.cwd) : resolveProjectPath(tab.projectId);
    const auto pathKey = [&](const QString &path) {
        if (path.isEmpty()) return QString();
        const QString comparable = tab.sessionEnvironment == QLatin1String("wsl")
            ? sessionidentity::windowsPathToWslBase(path) : path;
        return sessionidentity::canonicalizeSessionPath(QDir::cleanPath(comparable),
                                                        tab.sessionEnvironment);
    };
    const auto identityField = [](const QJsonObject &snapshot, const QString &key) {
        const QString value = snapshot.value(key).toString();
        return value.trimmed().isEmpty() ? QString() : value;
    };
    const QString pathField = QStringLiteral("sessionFile");
    const QString idField = QStringLiteral("sessionId");
    const QString ackPath = normalizeSessionPath(identityField(data, pathField), basePath);
    const QString ackId = identityField(data, idField);
    const QString statePath = normalizeSessionPath(identityField(identity, pathField), basePath);
    const QString stateId = identityField(identity, idField);
    const QString sessionPath = statePath.isEmpty() ? ackPath : statePath;
    const QString piSessionId = stateId.isEmpty() ? ackId : stateId;
    const auto samePath = [&](const QString &left, const QString &right) {
        if (left.isEmpty() || right.isEmpty()) return false;
        if (pathKey(left) == pathKey(right)) return true;
        // Check existing native aliases as well. An uncreated child file is valid;
        // an empty canonical result is not a positive match.
        if (tab.sessionEnvironment == QLatin1String("wsl")) return false;
        const QString canonical = QFileInfo(left).canonicalFilePath();
        return !canonical.isEmpty() && pathKey(canonical) == pathKey(QFileInfo(right).canonicalFilePath());
    };
    auto *catalog = m_deps.services ? m_deps.services->catalog : nullptr;
    CatalogEntry parent;
    // Pi can report its planned filename before creating the JSONL. Identity comes
    // from the RPC, not file existence, and must not fall back to a parent field.
    if (!catalog || !catalog->get(target.sessionId, &parent)
        || !sessionidentity::isAbsoluteSessionPath(sessionPath, tab.sessionEnvironment)
        || piSessionId.isEmpty() || piSessionId == tab.piSessionId || piSessionId == parent.piSessionId
        || samePath(sessionPath, tab.sessionPath) || samePath(sessionPath, parent.filePath)
        || (!ackPath.isEmpty() && !samePath(ackPath, sessionPath))
        || (!ackId.isEmpty() && ackId != piSessionId)) {
        fail(CommandError::of(errorcode::kCommandFailed,
                              QStringLiteral("Could not verify a distinct replacement session identity")));
        return;
    }

    QString title = data.value(QStringLiteral("sessionName")).toString();
    if (title.isEmpty()) title = identity.value(QStringLiteral("sessionName")).toString();
    if (title.isEmpty()) title = tab.title;
    CatalogEntry destination;
    try {
        destination = catalog->ensureRuntimeTarget(
            tab.projectId, title, tab.sessionSource.isEmpty() ? QStringLiteral("pi") : tab.sessionSource,
            tab.sessionEnvironment, sessionPath, tab.wslDistro, tab.wslUser, tab.importedSourceId,
            piSessionId, [&](const CatalogEntry &existing) {
                return existing.id != target.sessionId && existing.projectId == tab.projectId
                    && (existing.piSessionId.isEmpty() || existing.piSessionId == piSessionId)
                    && !isSessionBusy(existing.id);
            }, false);
        // Reserve existing UUIDs as before, and also guard the origin of a lazy child:
        // another fork of that origin would otherwise prepare a different UUID.
        if (m_replacementOrigins.contains(destination.originKey)) {
            fail(CommandError::of(errorcode::kRuntimeChanged,
                                  QStringLiteral("Replacement session origin is already reserved")));
            return;
        }
        m_bindings.reserveReplacementDestination(target, destination.id);
        m_replacementOrigins.insert(destination.originKey);
        m_unidentifiedReplacements.remove(agentId);
    } catch (const std::exception &failure) {
        fail(classifyFailure(QString::fromUtf8(failure.what())));
        return;
    }
    // Pi has verified a distinct child. Drop the parent's diagnostics and tool text
    // before processing child events, so a new child error still belongs to the child.
    session->transcript().reset();
    tab.status = QStringLiteral("idle");
    tab.errorKind.clear();
    tab.deckSessionId = destination.id;
    tab.sessionPath = sessionPath;
    tab.piSessionId = piSessionId;
    tab.title = title;
    loadProjection(*session, [this, catalog, target, agentId, destination, data, finish](bool projected) {
        const auto fail = [&](const CommandError &error) {
            discardFailedReplacement(target, destination.originKey);
            finish(errorResult(error));
        };
        AgentSession *latest = agent(agentId);
        if (!projected || m_shutdown || !latest || !latest->running()) {
            fail(CommandError::of(errorcode::kRuntimeUnavailable,
                QStringLiteral("Could not load the replacement runtime transcript")));
            return;
        }
        QString targetSessionId;
        int generation = 0;
        try {
            if (deletionBlocksEntry(destination) || deletionBlocksAgent(agentId)) {
                fail(CommandError::of(errorcode::kRuntimeChanged,
                                      QStringLiteral("Session deletion is in progress")));
                return;
            }
            // No yield between publishing and binding. A scan can supply its own UUID
            // for this origin, but only adopt it with positive Pi identity and no owner.
            const CatalogEntry published = catalog->ensureRuntimeTarget(
                destination.projectId, destination.title, destination.source, destination.environment,
                destination.filePath, destination.wslDistro, destination.wslUser,
                destination.importedSourceId, destination.piSessionId, [&](const CatalogEntry &existing) {
                    const bool reserved = existing.id == destination.id;
                    return existing.id != target.sessionId && existing.projectId == destination.projectId
                        && (existing.piSessionId == destination.piSessionId
                            || (reserved && existing.piSessionId.isEmpty()))
                        && (reserved || !m_bindings.isReplacingSession(existing.id))
                        && !m_bindings.isActivating(existing.id)
                        && m_bindings.agentForSession(existing.id).isEmpty()
                        && !m_bindings.hasLease(existing.id, agentId)
                        && !deletionBlocksEntry(existing);
                }, true, destination.id);
            targetSessionId = published.id;
            generation = completeReplacement(target.sessionId, agentId, targetSessionId, agentId);
        } catch (const std::exception &failure) {
            fail(classifyFailure(QString::fromUtf8(failure.what())));
            return;
        }
        m_replacementOrigins.remove(destination.originKey);
        latest->tab().deckSessionId = targetSessionId;
        latest->tab().runtimeGeneration = generation;
        publishState(*latest);
        QJsonObject value = data;
        value.insert(QStringLiteral("targetSessionId"), targetSessionId);
        value.insert(QStringLiteral("agentId"), agentId);
        value.insert(QStringLiteral("runtimeGeneration"), generation);
        finish(okResult(value));
    });
}

void Coordinator::fork(const QJsonObject &targetJson, const QString &entryId,
                       std::function<void(QJsonObject)> done)
{
    Target resolved;
    CommandError error;
    if (!requireTarget(targetJson, &resolved, &error)) {
        done(errorResult(error));
        return;
    }
    runReplacement(resolved, QStringLiteral("fork"),
                   QJsonObject{{QStringLiteral("entryId"), entryId}}, std::move(done));
}

void Coordinator::clone(const QJsonObject &targetJson, std::function<void(QJsonObject)> done)
{
    Target resolved;
    CommandError error;
    if (!requireTarget(targetJson, &resolved, &error)) {
        done(errorResult(error));
        return;
    }
    runReplacement(resolved, QStringLiteral("clone"), QJsonObject{}, std::move(done));
}

} // namespace runtime
