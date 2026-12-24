#pragma once

#include "WslEnvironment.h"

#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QStringList>
#include <QTimer>

#include <memory>

struct ChannelServices;

/**
 * Backend startup tasks (port of src/main/backend/backendStartupTasks.ts).
 *
 * Everything the Node sidecar starts once, in the oracle's order, because each step
 * depends on the previous one:
 *
 *  1. publish the already loaded project snapshot with the environment filter
 *     (`projects:changed`) — never reload it here: `createBackend` loaded projects before
 *     the catalog migration, and a reload could overwrite an early edit;
 *  2. first-launch external-editor detection (independent of WSL);
 *  3. resolve the WSL environment *once* and apply it to the scanner / skills / prompts /
 *     extensions / pi-config owners;
 *  4. migrate legacy built-in extensions and fill existing pi `settings.json` defaults;
 *  5. prewarm project session catalogs.
 *
 * A failure in any step is logged and never stops the others: a broken WSL distro must not
 * hide every skill and prompt behind an error dialog.
 */
class BackendStartupTasks : public QObject {
public:
    struct Deps {
        ChannelServices *services = nullptr;
        /** `<userData>`: desktop `settings.json` and the project catalog live here. */
        QString userDataDir;
        /** App version, used for the versioned legacy-backup directory. */
        QString version;
        /** Local session root, restored when no WSL environment applies. */
        QString localSessionsDir;
    };

    explicit BackendStartupTasks(Deps deps, QObject *parent = nullptr);
    ~BackendStartupTasks() override;

    /** Kick off the ordered work; returns immediately (WSL resolution is asynchronous). */
    void start();

    /** Cancel pending work (timers). Idempotent; called during shutdown. */
    void stop();

private:
    void logInfo(const QString &scope, const QString &message, const QJsonObject &detail = {});
    void logWarn(const QString &scope, const QString &message, const QJsonObject &detail = {});
    QJsonObject readSettings() const;

    /** Step 1: the startup `projects:changed` frame with the visibility filter. */
    void publishStartupProjects();
    /** Step 2: detect editors only when the user has none configured. */
    void detectExternalEditors();
    /** Merge one detection result into settings (main thread). */
    void applyDetectedEditors(const QJsonArray &detected);
    /** Step 4: stale/legacy built-in extension cleanup for every agent directory. */
    void runLegacyMigration();
    /** Fill existing pi settings files, reusing a cached version hint when available. */
    void ensurePiSettingsDefaults(const QString &piVersion);
    /**
     * Warm each project in the background and push `sessions:catalog-refreshed` after
     * each merge. Leave a gap for foreground reads even when a scan took seconds.
     */
    void prewarmCatalogScans();
    /** Submit at most one startup scan to the shared domain worker. */
    void prewarmNextProject();

    /** Fill pi's settings.json defaults without overwriting user values. */
    void ensurePiSettingsDefaultsNow();
    /** Local + WSL agent directories (`agentDirsOf`). */
    QStringList agentDirs() const;
    QString settingsPath() const;

    Deps m_deps;
    QTimer m_prewarmTimer;
    QStringList m_prewarmProjects;
    /** Detection runs on its own thread; only used to avoid a second run. */
    bool m_editorDetectionStarted = false;
    bool m_started = false;
    bool m_stopped = false;
};
