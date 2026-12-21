import { ipcChannels } from "../../../shared/ipc";
import type { SessionCommandResult, SendSessionPromptResult } from "../../../shared/types/session";

// WebView2 allows six HTTP/1.1 connections per origin. Keep one for the SSE
// stream and one for heartbeats, even when every RPC is waiting on the backend.
const MAX_RPC = 4;
const MAX_REGULAR = MAX_RPC - 1;
const MAX_BULK_READS = MAX_REGULAR - 1;
const CONTROL_CHANNELS: ReadonlySet<string> = new Set([
	ipcChannels.sessionsUiResponse,
	ipcChannels.sessionsRuntimeAbort,
	ipcChannels.sessionsRuntimeStop,
	ipcChannels.stopAgent,
	ipcChannels.appWindowClose,
	// Both host reads expire after five seconds, including queue time. Let them
	// use a free control slot when long-running domain work fills the other three.
	ipcChannels.nativeClipboardSnapshot,
	ipcChannels.appWindowIsVisible,
]);

type Kind = "control" | "read" | "regular";
interface WaitingRpc {
	kind: Kind;
	startsSession?: string;
	supersede: () => void;
	start: () => void;
	cancel: () => void;
}

/** Read only the identifiers needed for ordering, never keep the prompt or its images. */
function sessionIdOf(input: unknown): string | undefined {
	return input && typeof input === "object" && "sessionId" in input && typeof input.sessionId === "string"
		? input.sessionId : undefined;
}

/** Per-page admission control. Slow reads cannot occupy the send or stop slots. */
export class NativeRpcQueue {
	private readonly waiting: WaitingRpc[] = [];
	private readonly active = { control: 0, read: 0, regular: 0 };

	private readonly stopping = new Map<string, number>();
	private readonly monitorSessions = new Map<string, string>();

	/** Hold the slot until the body is consumed, not merely until headers arrive. */
	async run(channel: string, input: unknown, bulkRead: boolean, signal: AbortSignal, request: () => Promise<unknown>): Promise<unknown> {
		const kind = CONTROL_CHANNELS.has(channel) ? "control" : bulkRead ? "read" : "regular";
		const sessionId = sessionIdOf(input);
		const stop = channel === ipcChannels.stopAgent && typeof input === "string" ? this.monitorSessions.get(input)
			: channel === ipcChannels.sessionsRuntimeStop || channel === ipcChannels.sessionsRuntimeAbort ? sessionId : undefined;
		const startsSession = channel === ipcChannels.sessionsRuntimeActivate && typeof input === "string" ? input
			: channel === ipcChannels.sessionsSendPrompt || channel === ipcChannels.sessionsRuntimeRestart ? sessionId : undefined;
		const requestId = input && typeof input === "object" && "requestId" in input ? input.requestId : undefined;
		// A control RPC may pass older queued prompts. Freeze only that session until the
		// backend checks the runtime generation. Failed/stale stops must not lose work.
		const earlier = stop ? this.waiting.filter(item => item.startsSession === stop) : [];
		if (stop) this.stopping.set(stop, (this.stopping.get(stop) ?? 0) + 1);
		try {
			const result = await this.admit(kind, startsSession, signal, request, () => {
				// A thrown transport error means delivery unknown. These requests never
				// left the page, so report definite rejection to restore the draft.
				if (channel === ipcChannels.sessionsSendPrompt && sessionId && typeof requestId === "string") {
					return { sessionId, requestId, accepted: false, delivery: "rejected", error: "Session stopped",
						i18nKey: "app.sessionSendCancelled" } satisfies SendSessionPromptResult;
				}
				return { ok: false, error: { code: "SESSION_RUNTIME_UNAVAILABLE" } } satisfies SessionCommandResult<never>;
			});
			if (channel === ipcChannels.processMetrics) this.rememberMonitorSessions(result);
			if (stop && (channel === ipcChannels.stopAgent || (result && typeof result === "object" && "ok" in result && result.ok === true))) {
				for (const item of earlier) item.supersede();
			}
			return result;
		} finally {
			if (stop) {
				const count = this.stopping.get(stop) ?? 1;
				if (count > 1) this.stopping.set(stop, count - 1);
				else this.stopping.delete(stop);
				this.drain();
			}
		}
	}

	/** The process monitor stops by agent ID, using the binding from its displayed snapshot. */
	private rememberMonitorSessions(result: unknown): void {
		if (!result || typeof result !== "object" || !("agents" in result) || !Array.isArray(result.agents)) return;
		this.monitorSessions.clear();
		for (const agent of result.agents) {
			const id = sessionIdOf(agent);
			if (id && typeof agent.agentId === "string") this.monitorSessions.set(agent.agentId, id);
		}
	}

	/** Keep queued work cancellable while waiting for capacity or a pending stop. */
	private admit(kind: Kind, startsSession: string | undefined, signal: AbortSignal, request: () => Promise<unknown>,
		supersededResult: () => unknown): Promise<unknown> {
		if (this.canStart(kind, startsSession)) return this.execute(kind, request);
		return new Promise((resolve, reject) => {
			const pending: WaitingRpc = {
				kind, startsSession,
				supersede: () => {
					const index = this.waiting.indexOf(pending);
					if (index < 0) return;
					this.waiting.splice(index, 1);
					signal.removeEventListener("abort", pending.cancel);
					resolve(supersededResult());
				},
				start: () => {
					signal.removeEventListener("abort", pending.cancel);
					resolve(this.execute(kind, request));
				},
				cancel: () => {
					signal.removeEventListener("abort", pending.cancel);
					this.waiting.splice(this.waiting.indexOf(pending), 1);
					reject(signal.aborted ? signal.reason : new Error("Native desktop transport is disposed"));
				},
			};
			this.waiting.push(pending);
			signal.addEventListener("abort", pending.cancel, { once: true });
		});
	}

	private canStart(kind: Kind, startsSession?: string): boolean {
		if (startsSession && this.stopping.has(startsSession)) return false;
		const { read, regular, control } = this.active;
		if (read + regular + control >= MAX_RPC) return false;
		if (kind === "control") return true;
		return read + regular < MAX_REGULAR && (kind !== "read" || read < MAX_BULK_READS);
	}

	/** Release on every outcome. Start the oldest eligible request without blocking controls behind reads. */
	private async execute<T>(kind: Kind, request: () => Promise<T>): Promise<T> {
		this.active[kind]++;
		try {
			return await request();
		} finally {
			this.active[kind]--;
			this.drain();
		}
	}

	/** A failed stop can release multiple waiting requests at once. */
	private drain(): void {
		while (this.waiting.length) {
			const next = this.waiting.findIndex(item => this.canStart(item.kind, item.startsSession));
			if (next < 0) return;
			this.waiting.splice(next, 1)[0].start();
		}
	}

	/** Never send queued commands after teardown. Already dispatched writes may have taken effect. */
	dispose(): void {
		for (const pending of [...this.waiting]) pending.cancel();
	}
}
