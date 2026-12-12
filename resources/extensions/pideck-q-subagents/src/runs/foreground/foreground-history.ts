import * as fs from "node:fs";
import * as path from "node:path";
import type { ForegroundResumeChild, ForegroundResumeRun, ForegroundRunControl, SubagentState } from "../../shared/types.ts";
import { DIRS } from "../../shared/types.ts";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import { utf8Tail } from "../../shared/utf8.ts";
import { validateAcceptanceInput } from "../shared/acceptance.ts";
import { validateModelResponseAliases } from "../../shared/model-response-aliases.ts";
import { canonicalSessionId } from "../shared/session-lease.ts";

export const MAX_REMEMBERED_FOREGROUND_RUNS = 50;
const HISTORY_VERSION = 1;
const MAX_INLINE_OUTPUT_BYTES = 64 * 1024;
const MAX_RESUME_CONTRACT_BYTES = 64 * 1024;

interface ForegroundHistoryIndex {
	version: 1;
	runs: ForegroundResumeRun[];
	/** Only for summary lookup. Never expose a crashed host's launch as resumable. */
	incomplete?: ForegroundResumeRun[];
}

function historyPath(resultsDir: string): string {
	return path.join(resultsDir, "foreground-history.json");
}

function boundedTail(value: string): string {
	return utf8Tail(value, MAX_INLINE_OUTPUT_BYTES).text;
}

function compactChild(child: ForegroundResumeChild): ForegroundResumeChild {
	const fileOnly = child.outputMode === "file-only" && child.savedOutputPath;
	return {
		agent: child.agent,
		index: child.index,
		...(child.sessionName ? { sessionName: child.sessionName } : {}),
		...(child.context ? { context: child.context } : {}),
		...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
		...(child.model ? { model: child.model } : {}),
		...(child.thinking ? { thinking: child.thinking } : {}),
		status: child.status,
		...(child.activityState ? { activityState: child.activityState } : {}),
		...(child.lastActivityAt !== undefined ? { lastActivityAt: child.lastActivityAt } : {}),
		...(child.currentTool ? { currentTool: child.currentTool } : {}),
		...(child.currentToolStartedAt !== undefined ? { currentToolStartedAt: child.currentToolStartedAt } : {}),
		...(child.currentPath ? { currentPath: child.currentPath } : {}),
		...(child.turnCount !== undefined ? { turnCount: child.turnCount } : {}),
		...(child.tokens !== undefined ? { tokens: child.tokens } : {}),
		...(child.toolCount !== undefined ? { toolCount: child.toolCount } : {}),
		...(child.exitUnconfirmed ? { exitUnconfirmed: true } : {}),
		...(child.exitCode !== undefined ? { exitCode: child.exitCode } : {}),
		...(child.error ? { error: child.error } : {}),
		// A delivery failure can outlive the artifact. Keep a bounded copy of the public answer,
		// not a prompt, arbitrary output file, or a file-only body.
		...(!fileOnly && typeof child.finalOutput === "string" && child.finalOutput ? { finalOutput: boundedTail(child.finalOutput) } : {}),
		...(!fileOnly && typeof child.summaryBrief === "string" && child.summaryBrief ? { summaryBrief: boundedTail(child.summaryBrief) } : {}),
		...(child.summaryTimedOut ? { summaryTimedOut: true } : {}),
		...(child.summaryModelAllowed === true ? { summaryModelAllowed: true } : {}),
		...(child.summaryModel ? { summaryModel: child.summaryModel } : {}),
		...(child.outputState ? { outputState: child.outputState } : {}),
		...(child.outputMode ? { outputMode: child.outputMode } : {}),
		...(child.savedOutputPath ? { savedOutputPath: child.savedOutputPath } : {}),
		...(child.outputSaveError ? { outputSaveError: child.outputSaveError } : {}),
		...(child.artifactPaths ? { artifactPaths: child.artifactPaths } : {}),
		...(child.transcriptPath ? { transcriptPath: child.transcriptPath } : {}),
		...(child.transcriptError ? { transcriptError: child.transcriptError } : {}),
		...(child.acceptance ? { acceptance: child.acceptance } : {}),
		...(child.resumeContract ? { resumeContract: child.resumeContract } : {}),
		...(child.launchContractDigest ? { launchContractDigest: child.launchContractDigest } : {}),
		...(child.extensionBindings ? { extensionBindings: child.extensionBindings } : {}),
		...(child.capabilityCeiling ? { capabilityCeiling: child.capabilityCeiling } : {}),
		...(child.updatedAt !== undefined ? { updatedAt: child.updatedAt } : {}),
	};
}

function isRestorableForegroundStatus(status: unknown): status is ForegroundResumeChild["status"] {
	return status === "completed" || status === "failed" || status === "paused" || status === "stopped";
}

function isRestorableResumeContract(value: unknown): boolean {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	try {
		if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_RESUME_CONTRACT_BYTES) return false;
		validateModelResponseAliases((value as ForegroundResumeChild["resumeContract"])?.modelResponseAliases);
	} catch {
		return false;
	}
	const contract = value as NonNullable<ForegroundResumeChild["resumeContract"]>;
	if (Object.keys(contract).some((key) => !["modelResponseAliases", "outputSchema", "agentContract", "acceptance", "output", "outputMode"].includes(key))) return false;
	if (contract.outputSchema !== undefined && (!contract.outputSchema || typeof contract.outputSchema !== "object" || Array.isArray(contract.outputSchema))) return false;
	if (contract.agentContract !== undefined && (!contract.agentContract || typeof contract.agentContract !== "object" || Array.isArray(contract.agentContract) || contract.agentContract.version !== 1)) return false;
	if (validateAcceptanceInput(contract.acceptance).length > 0) return false;
	if (contract.output !== undefined && typeof contract.output !== "string" && typeof contract.output !== "boolean") return false;
	return contract.outputMode === undefined || contract.outputMode === "inline" || contract.outputMode === "file-only";
}

function compactRun(run: ForegroundResumeRun): ForegroundResumeRun | undefined {
	if (!run.sessionId) return undefined;
	if (run.children.length === 0 || !run.children.every((child) => isRestorableForegroundStatus(child.status) && isRestorableResumeContract(child.resumeContract))) return undefined;
	return {
		runId: run.runId,
		mode: run.mode,
		cwd: run.cwd,
		sessionId: run.sessionId,
		updatedAt: run.updatedAt,
		children: run.children.map(compactChild),
	};
}

function readIndex(resultsDir: string): ForegroundHistoryIndex {
	const filePath = historyPath(resultsDir);
	if (!fs.existsSync(filePath)) return { version: HISTORY_VERSION, runs: [] };
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { version: HISTORY_VERSION, runs: [] };
		const record = parsed as Partial<ForegroundHistoryIndex>;
		if (record.version !== HISTORY_VERSION || !Array.isArray(record.runs)) return { version: HISTORY_VERSION, runs: [] };
		return { version: HISTORY_VERSION, runs: record.runs.filter(isRestorableRun),
			incomplete: Array.isArray(record.incomplete) ? record.incomplete.filter(isRestorableRun) : [] };
	} catch {
		return { version: HISTORY_VERSION, runs: [] };
	}
}

function isRestorableRun(value: unknown): value is ForegroundResumeRun {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const run = value as Partial<ForegroundResumeRun>;
	return typeof run.runId === "string" && Boolean(run.runId)
		&& (run.mode === "single" || run.mode === "parallel" || run.mode === "chain")
		&& typeof run.cwd === "string" && Boolean(run.cwd)
		&& typeof run.sessionId === "string" && Boolean(run.sessionId)
		&& typeof run.updatedAt === "number" && Number.isFinite(run.updatedAt)
		&& Array.isArray(run.children)
		&& run.children.length > 0
		&& run.children.every((child) => Boolean(child && typeof child === "object" && !Array.isArray(child)
			&& typeof (child as Partial<ForegroundResumeChild>).agent === "string"
			&& typeof (child as Partial<ForegroundResumeChild>).index === "number"
			&& isRestorableResumeContract((child as Partial<ForegroundResumeChild>).resumeContract)
			&& isRestorableForegroundStatus((child as Partial<ForegroundResumeChild>).status)));
}

function sortAndBound(runs: ForegroundResumeRun[], limit: number): ForegroundResumeRun[] {
	return [...runs].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, limit);
}

/** Earlier run IDs can refer to the same child transcript as an unconfirmed revival. */
export function hasUnconfirmedForegroundExit(state: SubagentState, child: ForegroundResumeChild): boolean {
	if (child.exitUnconfirmed) return true;
	if (!child.sessionFile) return false;
	const canonical = (file: string) => {
		try { return canonicalSessionId(file); } catch { return undefined; }
	};
	const target = canonical(child.sessionFile);
	for (const run of state.foregroundRuns?.values() ?? []) {
		if (run.sessionId !== state.currentSessionId) continue;
		if (run.children.some((other) => other.exitUnconfirmed && other.sessionFile
			&& (other.sessionFile === child.sessionFile || (target && canonical(other.sessionFile) === target)))) return true;
	}
	return false;
}

/** A thrown execution has no reliable terminal receipt. Keep only a diagnostic checkpoint,
 * never a session file or a launch contract that could enable recovery as a writer. */
export function rememberIncompleteSummary(state: SubagentState, control: ForegroundRunControl, reason: unknown): void {
	if (!control.sessionId || !control.activeChildren?.size || state.foregroundRuns?.has(control.runId)) return;
	const error = boundedTail(reason instanceof Error ? reason.message : String(reason));
	state.incompleteSummaryRuns ??= new Map();
	state.incompleteSummaryRuns.set(control.runId, {
		runId: control.runId, sessionId: control.sessionId, cwd: control.cwd ?? state.baseCwd, updatedAt: Date.now(), mode: control.mode,
		children: [...control.activeChildren.values()].map((child) => ({
			agent: child.agent, index: child.index, status: "failed", exitUnconfirmed: true, error,
			...(child.outputMode ? { outputMode: child.outputMode } : {}),
			...(child.toolCount ? { toolCount: child.toolCount } : {}),
			...(child.outputMode !== "file-only" && child.summaryProgress ? { finalOutput: child.summaryProgress } : {}),
		})),
	});
	if (state.incompleteSummaryRuns.size > MAX_REMEMBERED_FOREGROUND_RUNS) {
		state.incompleteSummaryRuns = new Map(sortAndBound([...state.incompleteSummaryRuns.values()], MAX_REMEMBERED_FOREGROUND_RUNS).map((row) => [row.runId, row]));
	}
}

export function persistForegroundRunHistory(state: SubagentState, options: { resultsDir?: string; limit?: number } = {}): void {
	const resultsDir = options.resultsDir ?? DIRS.results;
	const limit = options.limit ?? MAX_REMEMBERED_FOREGROUND_RUNS;
	const existing = readIndex(resultsDir);
	const merged = new Map(existing.runs.map((run) => [run.runId, run]));
	for (const run of state.foregroundRuns?.values() ?? []) {
		const compact = compactRun(run);
		if (compact) merged.set(compact.runId, compact);
	}
	const runs = sortAndBound([...merged.values()], limit);
	// Persist only enough identity to locate a run-specific transcript, not an
	// effective prompt, session lease, output body, or a reusable launch contract.
	const incomplete = new Map(existing.incomplete?.map((run) => [run.runId, run]));
	for (const control of state.foregroundControls.values()) {
		if (!control.sessionId || !control.activeChildren?.size) continue;
		incomplete.set(control.runId, {
			runId: control.runId, sessionId: control.sessionId, mode: control.mode,
			cwd: control.cwd ?? state.baseCwd, updatedAt: control.updatedAt,
			children: [...control.activeChildren.values()].map(({ agent, index, outputMode }) => ({
				agent, index, outputMode, status: "failed", exitUnconfirmed: true,
			})),
		});
	}
	for (const [id, record] of state.incompleteSummaryRuns ?? []) {
		if (record.children.some((child) => child.error) && (!incomplete.has(id) || state.foregroundControls.has(id))) incomplete.set(id, record);
	}
	for (const id of merged.keys()) incomplete.delete(id);
	writePrivateAtomicJson(historyPath(resultsDir), { version: HISTORY_VERSION, runs, incomplete: sortAndBound([...incomplete.values()], limit) });
}

export function restoreForegroundRunHistory(state: SubagentState, options: { resultsDir?: string; sessionId?: string | null; limit?: number } = {}): number {
	const sessionId = options.sessionId ?? state.currentSessionId;
	if (!sessionId) return 0;
	const index = readIndex(options.resultsDir ?? DIRS.results);
	const incomplete = sortAndBound((index.incomplete ?? []).filter((run) => run.sessionId === sessionId), options.limit ?? MAX_REMEMBERED_FOREGROUND_RUNS);
	state.incompleteSummaryRuns = new Map(incomplete.map((run) => [run.runId, run]));
	const runs = sortAndBound(index.runs.filter((run) => run.sessionId === sessionId), options.limit ?? MAX_REMEMBERED_FOREGROUND_RUNS);
	state.foregroundRuns ??= new Map();
	let restored = 0;
	for (const run of runs) {
		if (state.foregroundRuns.has(run.runId)) continue;
		state.foregroundRuns.set(run.runId, run);
		restored += 1;
	}
	return restored;
}
