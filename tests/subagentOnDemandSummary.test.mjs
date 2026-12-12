import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { agentDouble } from "./helpers/piExternalStubs.mjs";
import { completedResult, createFixture, loadSubagentResumeGraph, resetDoubles, runSyncCalls, seedCompletedForegroundRun, setRunSyncBehavior } from "./helpers/subagentResumeHarness.mjs";

const graph = await loadSubagentResumeGraph();
const { persistForegroundRunHistory, restoreForegroundRunHistory } = await import("../resources/extensions/pideck-q-subagents/src/runs/foreground/foreground-history.ts");
const { getArtifactsDir, getArtifactPaths } = await import("../resources/extensions/pideck-q-subagents/src/shared/artifacts.ts");
const id = "11111111-1111-4111-8111-111111111111";
const text = (result) => result.content.map((part) => part.text ?? "").join("\n");
function setup(label) {
	resetDoubles();
	const f = createFixture(graph, label);
	f.state.currentSessionId = f.parentSessionFile;
	const executor = graph.createSubagentExecutor(f.deps);
	const call = (params, ctx = f.ctx, signal = new AbortController().signal) => executor.executePublic(`test-${label}`, params, signal, undefined, ctx);
	return { f, call, summary: (runId, extra = {}) => call({ action: "summary", id: runId, ...extra }) };
}
function reload(f) {
	const options = { resultsDir: path.join(f.dir, "history"), sessionId: f.parentSessionFile };
	persistForegroundRunHistory(f.state, options);
	f.state.foregroundRuns.clear();
	assert.equal(restoreForegroundRunHistory(f.state, options), 1);
}

test("summary returns the original answer for the owning parent without a new launch", async () => {
	const { f, summary } = setup("remembered");
	seedCompletedForegroundRun(f, { runId: id });
	f.deps.discoverAgents = () => { throw new Error("Invalid defaultModel must not block read-only retrieval"); };
	const before = JSON.stringify(f.state.foregroundRuns.get(id));
	const result = await summary(id.slice(0, 10));
	assert.notEqual(result.isError, true, text(result));
	assert.match(text(result), /seed output/);
	assert.equal(result.details.runId, id);
	assert.deepEqual(result.details.results, []);
	assert.equal(JSON.stringify(f.state.foregroundRuns.get(id)), before);
	assert.equal(runSyncCalls.length, 0);
});

for (const status of ["stopped", "paused", "timedOut", "exitUnconfirmed", "failed"]) {
	test(`a missed ${status} notice is recoverable after history reload without resuming`, async () => {
		const { f, call, summary } = setup(status);
		setRunSyncBehavior(() => completedResult(f, {
			exitCode: 1, error: "PARTIAL ERROR", finalOutput: "PARTIAL OUTPUT", model: "test/worker",
			...(status === "failed" ? {} : { [status === "paused" ? "interrupted" : status]: true }),
			recoveryBrief: { source: "fallback", text: "LAST KNOWN EVIDENCE" },
		}));
		const original = await call({ agent: "worker", task: "inspect", output: false, acceptance: false });
		reload(f);
		let lookup = 0;
		f.ctx.modelRegistry.find = () => { lookup++; return undefined; };
		const result = await summary(original.details.runId, status === "failed" ? {} : { message: "Focus on tests" });
		assert.notEqual(result.isError, true, text(result));
		assert.match(text(result), /LAST KNOWN EVIDENCE/);
		assert.match(text(result), /PARTIAL OUTPUT/);
		if (status === "exitUnconfirmed") assert.match(text(result), /exit unconfirmed/i);
		if (status === "timedOut") assert.match(text(result), /timed out/i);
		assert.equal(lookup, 0);
		assert.equal(runSyncCalls.length, 1);
	});
}

test("a live summary neither waits for completion nor interrupts, steers or starts another writer", async () => {
	const { f, call, summary } = setup("live");
	let release;
	let announce;
	const started = new Promise((resolve) => { announce = resolve; });
	setRunSyncBehavior(({ options }) => new Promise((resolve) => {
		release = () => resolve(completedResult(f, { finalOutput: "FINAL REPORT" }));
		announce(options);
	}));
	const original = call({ agent: "worker", task: "inspect", artifacts: false, output: false });
	const options = await started;
	try {
		const control = f.state.foregroundControls.get(options.runId);
		const child = control.activeChildren.get(0);
		Object.assign(child, { currentTool: "read", toolCount: 3, tokens: 45 });
		const result = await summary(options.runId);
		assert.notEqual(result.isError, true, text(result));
		assert.match(text(result), /running/i);
		assert.match(text(result), /read/);
		assert.match(text(result), /3 tool/);
		assert.equal(options.signal.aborted, false);
		assert.equal(f.state.foregroundControls.get(options.runId), control);
	} finally { release(); await original; }
	assert.match(text(await summary(options.runId)), /FINAL REPORT/);
	assert.equal(runSyncCalls.length, 1);
});

test("summary refuses foreign sessions, ambiguous prefixes, invalid indexes and arbitrary paths", async () => {
	const { f, summary } = setup("isolation");
	seedCompletedForegroundRun(f, { runId: id });
	const foreign = `${id}x`;
	seedCompletedForegroundRun(f, { runId: foreign });
	assert.equal((await summary(id.slice(0, 8))).isError, true);
	f.state.foregroundRuns.get(foreign).sessionId = "different-session";
	for (const [target, extra] of [[foreign], [id, { index: 5 }], [id, { dir: f.dir }], [" "]]) {
		const result = await summary(target, extra);
		assert.equal(result.isError, true);
		assert.doesNotMatch(text(result), /seed output/);
	}
	assert.equal(runSyncCalls.length, 0);
});

test("file-only summaries never read or inline the saved body", async () => {
	const { f, summary } = setup("file-only");
	seedCompletedForegroundRun(f, { runId: id });
	const output = path.join(f.dir, "result.md");
	fs.writeFileSync(output, "SECRET SAVED BODY");
	Object.assign(f.state.foregroundRuns.get(id).children[0], { outputMode: "file-only", savedOutputPath: output, finalOutput: "DO NOT INLINE" });
	const result = await summary(id, { message: "what changed?" });
	assert.match(text(result), /result\.md/);
	assert.doesNotMatch(text(result), /DO NOT INLINE|SECRET SAVED BODY/);
});

test("a failed file-only run keeps its failure reason without inlining its private output", async () => {
	const { f, summary } = setup("saved-failure");
	seedCompletedForegroundRun(f, { runId: id });
	const child = f.state.foregroundRuns.get(id).children[0];
	Object.assign(child, { status: "failed", error: "ACCEPTANCE NOT MET", outputMode: "file-only", savedOutputPath: path.join(f.dir, "saved.md"), finalOutput: "PRIVATE OUTPUT" });
	reload(f);
	const result = await summary(id);
	assert.match(text(result), /ACCEPTANCE NOT MET/);
	assert.match(text(result), /saved\.md/);
	assert.doesNotMatch(text(result), /PRIVATE OUTPUT/);
});

test("the launching session can query a thrown run before reopening, without granting resume", async () => {
	const { f, call, summary } = setup("throw-before-record");
	let runId;
	setRunSyncBehavior(({ options }) => {
		runId = options.runId;
		throw new Error("EXECUTION PIPELINE STOPPED");
	});
	const original = await call({ agent: "worker", task: "inspect", output: false });
	assert.equal(original.isError, true);
	assert.ok(runId);
	assert.equal(f.state.foregroundControls.has(runId), false);
	const result = await summary(runId);
	assert.notEqual(result.isError, true, text(result));
	assert.match(text(result), /exit unconfirmed/i);
	assert.match(text(result), /EXECUTION PIPELINE STOPPED/);
	assert.equal(f.state.foregroundRuns.has(runId), false);
	assert.equal(runSyncCalls.length, 1);
});

for (const mode of ["single", "resume", "workflow"]) {
	test(`${mode} exception receipt identifies the queryable child and reports its recorded work`, async () => {
		const { f, call, summary } = setup(`exception-${mode}`);
		if (mode === "resume") seedCompletedForegroundRun(f, { runId: id });
		setRunSyncBehavior(({ options }) => {
			const active = f.state.foregroundControls.get(options.runId).activeChildren.get(0);
			Object.assign(active, { toolCount: 2, summaryProgress: "VERIFIED STEP" });
			throw new Error("HOST LOST CHILD");
		});
		const receipt = await call(mode === "resume" ? { action: "resume", id, message: "continue" }
			: mode === "workflow" ? { workflowScript: 'const child = await runs.run("audit", {agent:"worker",task:"inspect",output:false}); return child.runId;' }
			: { agent: "worker", task: "inspect", output: false });
		assert.match(text(receipt), /HOST LOST CHILD/);
		assert.match(text(receipt), /VERIFIED STEP/);
		assert.doesNotMatch(text(receipt), /no execution records/i);
		const runId = mode === "workflow" ? receipt.details.workflowChildren.children.find((row) => row.childId === "audit")?.runId : receipt.details.runId;
		assert.ok(runId && runId !== id && text(receipt).includes(runId));
		const report = await summary(runId);
		assert.match(text(report), /VERIFIED STEP/);
		assert.match(text(report), /unconfirmed/i);
		assert.equal(runSyncCalls.length, 1);
	});
}

test("a legacy artifact-backed answer is read only from the owning run's standard output path", async () => {
	const { f, summary } = setup("legacy");
	seedCompletedForegroundRun(f, { runId: id });
	const child = f.state.foregroundRuns.get(id).children[0];
	f.state.parentSessionFile = f.parentSessionFile;
	const root = getArtifactsDir(f.parentSessionFile, f.projectDir, f.state.artifactDirPreference);
	fs.mkdirSync(root, { recursive: true });
	child.artifactPaths = getArtifactPaths(root, id, child.agent, 0);
	child.finalOutput = undefined;
	fs.writeFileSync(child.artifactPaths.outputPath, "LEGACY ANSWER");
	assert.match(text(await summary(id)), /LEGACY ANSWER/);
	fs.writeFileSync(f.childSessionFile, "UNRELATED FILE BODY");
	child.artifactPaths.outputPath = f.childSessionFile;
	assert.doesNotMatch(text(await summary(id)), /UNRELATED FILE BODY/);
});

test("a parent reloaded before a terminal receipt can read the last run-specific transcript, not resume the run", async () => {
	const { f, call } = setup("missing-receipt");
	let release;
	let started;
	const ready = new Promise((resolve) => { started = resolve; });
	setRunSyncBehavior(({ options }) => new Promise((resolve) => {
		release = () => resolve(completedResult(f));
		started(options);
	}));
	const original = call({ agent: "worker", task: "inspect", output: false, artifacts: true });
	const options = await ready;
	try {
		const runId = options.runId;
		const dir = getArtifactsDir(f.parentSessionFile, f.projectDir, f.state.artifactDirPreference);
		fs.mkdirSync(dir, { recursive: true });
		const transcript = getArtifactPaths(dir, runId, "worker", 0).transcriptPath;
		fs.writeFileSync(transcript, [
			{ recordType: "message", role: "user", text: "PRIVATE PROMPT" },
			{ recordType: "message", role: "assistant", text: "OBSERVED ACTIVITY" },
		].map((record) => JSON.stringify(record)).join("\n") + "\n");
		const state = { ...f.state, foregroundRuns: new Map(), foregroundControls: new Map(), parentSessionFile: f.parentSessionFile };
		restoreForegroundRunHistory(state, { sessionId: f.parentSessionFile });
		const reopened = graph.createSubagentExecutor({ ...f.deps, state });
		const result = await reopened.executePublic("recover", { action: "summary", id: runId }, new AbortController().signal, undefined, f.ctx);
		assert.notEqual(result.isError, true, text(result));
		assert.match(text(result), /exit unconfirmed/i);
		assert.match(text(result), /OBSERVED ACTIVITY/);
		assert.doesNotMatch(text(result), /PRIVATE PROMPT/);
		assert.equal(state.foregroundRuns.has(runId), false, "checkpoints never become resumable records");
		assert.equal(runSyncCalls.length, 1);
	} finally { release(); await original; }
});

test("a focused summary uses one budgeted tool-free request and charges only its own usage", async (t) => {
	const { f, call, summary } = setup("focused");
	setRunSyncBehavior(() => completedResult(f, { finalOutput: "THE ORIGINAL ANSWER", model: "test/child" }));
	const original = await call({ agent: "worker", task: "inspect", output: false });
	const runId = original.details.runId;
	let prompt;
	let agentOptions;
	let streamOptions;
	f.ctx.modelRegistry.find = (provider, modelId) => ({ provider, id: modelId, api: "fixture" });
	f.ctx.modelRegistry.getRegisteredProviderConfig = () => ({ api: "fixture", streamSimple(_model, _context, options) { streamOptions = options; } });
	t.mock.method(agentDouble, "create", (options) => {
		agentOptions = options;
		return {
			state: { messages: [] }, abort() {},
			async prompt(input) {
				prompt = input;
				options.streamFn(options.initialState.model, {}, {});
				this.state.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "FOCUSED RESULT" }], usage: { input: 20, output: 5, cost: { total: 0.01 } } });
			},
		};
	});
	const result = await summary(runId, { message: "Tests only" });
	assert.match(text(result), /FOCUSED RESULT/);
	assert.match(prompt, /Tests only/);
	assert.match(prompt, /THE ORIGINAL ANSWER/);
	assert.equal(agentOptions.initialState.model.id, "child");
	assert.deepEqual(agentOptions.initialState.tools, []);
	assert.equal((await agentOptions.beforeToolCall()).block, true);
	assert.equal(streamOptions.maxTokens, 1200);
	assert.equal(result.usage.totalTokens, 25);
	assert.equal(result.usage.cost.total, 0.01);
	assert.match(text(await summary(runId)), /THE ORIGINAL ANSWER/);
	assert.equal(agentDouble.create.mock.callCount(), 1);
	assert.equal(runSyncCalls.length, 1);
});

test("a parent switch during inference never publishes the old report into the new session", async (t) => {
	const { f, call, summary } = setup("switch-during-summary");
	setRunSyncBehavior(() => completedResult(f, { finalOutput: "PRIVATE ORIGINAL", model: "test/child" }));
	const original = await call({ agent: "worker", task: "inspect", output: false });
	f.ctx.modelRegistry.find = () => ({ provider: "test", id: "child", api: "fixture" });
	t.mock.method(agentDouble, "create", () => ({
		state: { messages: [] }, abort() {},
		async prompt() {
			f.state.currentSessionId = null;
			this.state.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "PRIVATE GENERATED" }] });
		},
	}));
	const reply = await summary(original.details.runId, { message: "Summarize" });
	assert.equal(reply.isError, true);
	assert.doesNotMatch(text(reply), /PRIVATE/);
});

test("a provider failure returns recorded facts, not credentials or a replacement run", async () => {
	const { f, call, summary } = setup("offline");
	setRunSyncBehavior(() => completedResult(f, { finalOutput: "AVAILABLE FACTS", model: "test/child" }));
	const original = await call({ agent: "worker", task: "inspect", output: false });
	let lookedUp = false;
	f.ctx.modelRegistry.find = () => { lookedUp = true; throw new Error("PRIVATE PROVIDER DIAGNOSTIC"); };
	const result = await summary(original.details.runId, { message: "Tests only" });
	assert.equal(lookedUp, true);
	assert.match(text(result), /AVAILABLE FACTS/);
	assert.doesNotMatch(text(result), /PRIVATE PROVIDER DIAGNOSTIC/);
	assert.equal(runSyncCalls.length, 1);
});

test("budgeted retained runs remain local-only even after reload", async () => {
	const { f, call, summary } = setup("budgeted");
	setRunSyncBehavior(() => completedResult(f, { finalOutput: "LOCAL EVIDENCE", model: "test/child" }));
	const original = await call({ agent: "worker", task: "inspect", output: false, usageBudget: { costUsd: { hard: 1 } } });
	reload(f);
	let calls = 0;
	f.ctx.modelRegistry.find = () => { calls++; return undefined; };
	const result = await summary(original.details.runId, { message: "Tests only" });
	assert.equal(calls, 0);
	assert.match(text(result), /LOCAL EVIDENCE/);
});

test("a focused request never starts inference from a launch error with no activity", async () => {
	const { f, call, summary } = setup("no-activity-focus");
	setRunSyncBehavior(() => completedResult(f, {
		exitCode: 1, error: "OFFLINE LAUNCH ERROR", finalOutput: undefined, model: "fixture/child",
		recoveryBrief: { source: "fallback", reason: "no-recorded-activity", text: "No execution records were captured." },
	}));
	const original = await call({ agent: "worker", task: "inspect", output: false });
	reload(f);
	let lookedUp = false;
	f.ctx.modelRegistry.find = () => { lookedUp = true; return undefined; };
	const result = await summary(original.details.runId, { message: "What tests passed?" });
	assert.match(text(result), /OFFLINE LAUNCH ERROR/);
	assert.match(text(result), /no execution records/i);
	assert.equal(lookedUp, false);
});

test("a recorded tool result survives a transcript-only checkpoint", async () => {
	const { f, summary } = setup("tool-result");
	seedCompletedForegroundRun(f, { runId: id });
	const child = f.state.foregroundRuns.get(id).children[0];
	Object.assign(child, { finalOutput: undefined, status: "failed", exitUnconfirmed: true });
	f.state.parentSessionFile = f.parentSessionFile;
	const root = getArtifactsDir(f.parentSessionFile, f.projectDir, f.state.artifactDirPreference);
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(getArtifactPaths(root, id, child.agent, 0).transcriptPath, JSON.stringify({
		recordType: "message", role: "toolResult", toolName: "bash", text: "23 TESTS PASSED",
	}) + "\n");
	const result = await summary(id);
	assert.match(text(result), /23 TESTS PASSED/);
	assert.match(text(result), /exit unconfirmed/i);
});

test("a transcript-only summary includes failure details after the tool output heading", async () => {
	const { f, summary } = setup("tool-error-body");
	seedCompletedForegroundRun(f, { runId: id });
	const child = f.state.foregroundRuns.get(id).children[0];
	Object.assign(child, { finalOutput: undefined, status: "failed", exitUnconfirmed: true });
	f.state.parentSessionFile = f.parentSessionFile;
	const root = getArtifactsDir(f.parentSessionFile, f.projectDir, f.state.artifactDirPreference);
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(getArtifactPaths(root, id, child.agent, 0).transcriptPath, JSON.stringify({
		recordType: "message", role: "toolResult", toolName: "bash", isError: true, text: "Test run\nFAIL: missing dependency",
	}) + "\n");
	const result = await summary(id);
	assert.match(text(result), /Tool bash: error/);
	assert.match(text(result), /FAIL: missing dependency/);
});

test("live progress after the transcript fills is not hidden behind an old checkpoint", async () => {
	const { createChildTranscriptWriter } = await import("../resources/extensions/pideck-q-subagents/src/shared/child-transcript.ts");
	const { f, summary } = setup("filled-transcript");
	f.state.parentSessionFile = f.parentSessionFile;
	const root = getArtifactsDir(f.parentSessionFile, f.projectDir, f.state.artifactDirPreference);
	const { transcriptPath } = getArtifactPaths(root, id, "worker", 0);
	const writer = createChildTranscriptWriter({ transcriptPath, runId: id, agent: "worker", childIndex: 0, cwd: f.projectDir, source: "foreground", maxBytes: 2048 });
	const write = (value) => writer.writeChildEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: value }] } });
	write("INITIAL CHECK");
	write("x".repeat(3000));
	write("FINAL CHECK FAILED");
	const file = fs.readFileSync(transcriptPath, "utf8");
	assert.match(file, /"recordType":"truncated"/);
	assert.doesNotMatch(file, /FINAL CHECK FAILED/);
	const activeChildren = new Map([[0, { agent: "worker", index: 0, summaryProgress: "FINAL CHECK FAILED" }]]);
	f.state.foregroundControls.set(id, { runId: id, sessionId: f.parentSessionFile, activeChildren });
	const result = await summary(id);
	assert.match(text(result), /INITIAL CHECK/);
	assert.match(text(result), /FINAL CHECK FAILED/);
});

test("a live summary keeps captured progress between child teardown and final receipt", async () => {
	const { f, summary } = setup("during-teardown");
	const scope = new AbortController();
	const activeChildren = new Map([[0, { agent: "worker", index: 0, summaryProgress: "RECORDED PROGRESS", liveSummary: () => ({ model: "fixture/child", signal: scope.signal }) }]]);
	f.state.foregroundControls.set(id, { runId: id, sessionId: f.parentSessionFile, activeChildren });
	f.ctx.modelRegistry.find = () => { scope.abort(); activeChildren.clear(); return undefined; };
	const result = await summary(id);
	assert.notEqual(result.isError, true, text(result));
	assert.match(text(result), /RECORDED PROGRESS/);
	assert.doesNotMatch(text(result), /launch pending|no execution records/i);
});

test("a child without recorded activity does not invent progress", async () => {
	const { f, summary } = setup("empty");
	seedCompletedForegroundRun(f, { runId: id });
	Object.assign(f.state.foregroundRuns.get(id).children[0], { status: "failed", finalOutput: undefined, error: "cannot start" });
	const result = await summary(id);
	assert.match(text(result), /cannot start/);
	assert.match(text(result), /no execution records/i);
});

test("runs.summary reads an observed child by key and returns a string, never another run", async () => {
	const { f, call } = setup("workflow");
	setRunSyncBehavior(() => completedResult(f, { finalOutput: "CHECKPOINT" }));
	const result = await call({ workflowScript: 'await runs.run("audit", { agent: "worker", task: "inspect", output: false }); const snapshot = await runs.summary("audit"); return { snapshot };' });
	assert.notEqual(result.isError, true, text(result));
	assert.match(result.details.workflow.value.snapshot, /CHECKPOINT/);
	assert.equal(runSyncCalls.length, 1);
});

test("a workflow can inspect a still-pending launch and must still observe its final answer", { timeout: 8000 }, async () => {
	const { f, call } = setup("workflow-live");
	let release;
	const blocked = new Promise((resolve) => { release = resolve; });
	setRunSyncBehavior(async ({ task }) => {
		if (task.startsWith("original task")) await blocked;
		if (task.startsWith("release")) release();
		return completedResult(f, { finalOutput: task });
	});
	try {
		const result = await call({
			workflowScript: `const work = runs.run("audit", {agent:"worker",task:"original task",output:false});
				await runs.run("barrier", {agent:"worker",task:"barrier",output:false});
				const report = await runs.summary("audit");
				await runs.run("release", {agent:"worker",task:"release",output:false});
				const done = await work; return { report, output:done.output };`,
			timeoutMs: 3000,
		});
		assert.notEqual(result.isError, true, text(result));
		assert.match(result.details.workflow.value.report, /running, snapshot only/);
		assert.match(result.details.workflow.value.output, /original task/);
		assert.equal(runSyncCalls.length, 3);
	} finally { release(); }
});

test("runs.summary cannot address unrelated keys or raw run IDs", async () => {
	const { f, call } = setup("workflow-foreign");
	seedCompletedForegroundRun(f, { runId: id });
	const result = await call({ workflowScript: `return runs.summary("${id}");` });
	assert.equal(result.isError, true);
	assert.match(text(result), /prior.*launch/i);
	assert.doesNotMatch(text(result), /seed output/);
});
