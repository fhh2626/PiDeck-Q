import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DIRS } from "../../shared/types.ts";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";

interface ForegroundCompletionMessage {
	customType: "subagent-notify" | "subagent-workflow-complete";
	content: string;
	display: true;
}

const MAX_MESSAGE_LENGTH = 256_000;
const MAX_FILE_BYTES = MAX_MESSAGE_LENGTH * 6 + 4096;
// Reentrant drains share claim state, even when they belong to different sessions.
const activeClaims = new Set<string>();
const acceptedClaims = new Set<string>();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Match equivalent paths without conflating the different files created by a fork. */
function sessionKey(sessionId: string): string {
	if (!path.isAbsolute(sessionId)) return sessionId;
	let canonical = path.resolve(sessionId);
	try { canonical = fs.realpathSync.native(canonical); } catch { /* The owner might not have persisted its first entry yet. */ }
	return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

const sessionDir = (resultsDir: string, key: string) => path.join(resultsDir, "foreground-completions", digest(key));

/** Retain an undelivered summary for the exact Pi session, never a successor or fork. */
export function deferForegroundCompletion(sessionId: string, key: string, message: ForegroundCompletionMessage, resultsDir = DIRS.results): void {
	const content = message.content.length <= MAX_MESSAGE_LENGTH ? message.content
		: `${message.content.slice(0, MAX_MESSAGE_LENGTH)}\n[Deferred summary truncated; inspect the retained run for details.]`;
	const owner = sessionKey(sessionId);
	writePrivateAtomicJson(path.join(sessionDir(resultsDir, owner), `${digest(key)}.json`), {
		sessionId: owner, message: { ...message, content },
	});
}

/** Replay only records owned by the active session, without opening a model turn. */
export function deliverDeferredForegroundCompletions(pi: Pick<ExtensionAPI, "sendMessage">, sessionId: string, resultsDir = DIRS.results, failed = new Set<string>()): void {
	const owner = sessionKey(sessionId);
	const dir = sessionDir(resultsDir, owner);
	let files: string[];
	try { files = fs.readdirSync(dir); }
	catch { return; }
	for (const file of files) {
		const staleClaim = /^([a-f0-9]{64}\.json)\.sending-(\d+)$/.exec(file);
		if (staleClaim) {
			const pendingFile = staleClaim[1]!;
			if (failed.has(pendingFile)) continue;
			const claim = path.join(dir, file);
			const pid = Number(staleClaim[2]);
			if (!Number.isSafeInteger(pid) || pid <= 0) continue;
			if (pid === process.pid) {
				if (activeClaims.has(claim)) continue;
				if (acceptedClaims.has(claim)) {
					removeAcceptedClaim(claim, pendingFile, failed);
					continue;
				}
			} else {
				// Never reclaim from another process unless the OS confirms it is gone.
				try {
					process.kill(pid, 0);
					// Exit may not change the directory. Recheck with the same backoff as a locked claim.
					failed.add(pendingFile);
					continue;
				} catch (error) {
					if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ESRCH") {
						failed.add(pendingFile);
						continue;
					}
				}
			}
			const pending = path.join(dir, pendingFile);
			try {
				if (!fs.existsSync(pending)) fs.renameSync(claim, pending);
			} catch {
				if (fs.existsSync(claim)) failed.add(pendingFile);
			}
		}
	}
	try { files = fs.readdirSync(dir); } catch { return; }
	for (const file of files) {
		if (!/^[a-f0-9]{64}\.json$/.test(file) || failed.has(file)) continue;
		const filename = path.join(dir, file);
		const claim = `${filename}.sending-${process.pid}`;
		// Claim before sending so two hosts cannot replay the same pending record.
		if (activeClaims.has(claim) || acceptedClaims.has(claim)) continue;
		try { fs.renameSync(filename, claim); } catch {
			if (fs.existsSync(filename)) failed.add(file);
			continue;
		}
		activeClaims.add(claim);
		try {
			const stat = fs.lstatSync(claim);
			if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
			const data: unknown = JSON.parse(fs.readFileSync(claim, "utf8"));
			if (!data || typeof data !== "object" || !("sessionId" in data) || data.sessionId !== owner || !("message" in data)) continue;
			const message = data.message;
			if (!message || typeof message !== "object" || !("content" in message) || typeof message.content !== "string"
				|| !("customType" in message) || (message.customType !== "subagent-notify" && message.customType !== "subagent-workflow-complete")) continue;
			pi.sendMessage({ customType: message.customType, content: message.content, display: true }, { triggerTurn: false });
		} catch {
			// The next drain can recover this claim even if a file lock prevents a restore now.
			failed.add(file);
			try { fs.renameSync(claim, filename); } catch { /* Leave the record at its claim path. */ }
		} finally {
			activeClaims.delete(claim);
			if (!failed.has(file)) {
				acceptedClaims.add(claim);
				removeAcceptedClaim(claim, file, failed);
			}
		}
	}
}

/** Retrying cleanup after the host accepted a message must never send it again. */
function removeAcceptedClaim(claim: string, file: string, failed: Set<string>): void {
	try {
		fs.rmSync(claim, { force: true });
		acceptedClaims.delete(claim);
	} catch {
		failed.add(file);
	}
}

/** Watch only the active owner's directory, including results queued by an older runtime. */
export function watchDeferredForegroundCompletions(pi: Pick<ExtensionAPI, "sendMessage">, sessionId: string, stillOwnsSession: () => boolean, resultsDir = DIRS.results): () => void {
	const failed = new Set<string>();
	const initialRetryMs = 200;
	let delay = initialRetryMs;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const drain = () => {
		if (closed || !stillOwnsSession()) return;
		deliverDeferredForegroundCompletions(pi, sessionId, resultsDir, failed);
		if (!failed.size) {
			delay = initialRetryMs;
			return;
		}
		if (retry) return;
		// Watch events from restoring a claim cannot spin on a failing sender.
		// Retry with capped backoff while the same session remains active.
		retry = setTimeout(() => {
			retry = undefined;
			failed.clear();
			drain();
		}, delay);
		retry.unref();
		delay = Math.min(delay * 2, 30_000);
	};
	let watcher: fs.FSWatcher | undefined;
	try {
		const dir = sessionDir(resultsDir, sessionKey(sessionId));
		fs.mkdirSync(dir, { recursive: true });
		watcher = fs.watch(dir, { persistent: false }, (_event, file) => {
			if (!file || file.endsWith(".json")) drain();
		});
		watcher.on("error", () => watcher?.close());
	} catch { /* A host without a usable watcher can still deliver on session startup. */ }
	// Watch before reading so there is no gap between startup and subscribing.
	drain();
	return () => {
		closed = true;
		clearTimeout(retry);
		watcher?.close();
	};
}

/** Publish an already formatted workflow summary, or defer if its owner is inactive. */
export function publishWorkflowCompletion(pi: Pick<ExtensionAPI, "sendMessage">, activeSessionId: string | null | undefined, sessionId: string, key: string, content: string, triggerTurn: boolean): void {
	const message = { customType: "subagent-workflow-complete", content, display: true } as const;
	if (sessionId === activeSessionId && pi.sendMessage) {
		try { pi.sendMessage(message, { triggerTurn }); return; }
		catch { /* Preserve the summary for the owner if the live send fails. */ }
	}
	deferForegroundCompletion(sessionId, key, message);
}
