import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { agentDouble } from "./helpers/piExternalStubs.mjs";
import { createFixture, loadSubagentResumeGraph, seedCompletedForegroundRun } from "./helpers/subagentResumeHarness.mjs";

const graph = await loadSubagentResumeGraph({ realExecution: true });
const { setChildSessionFactory } = await import("../resources/extensions/pideck-q-subagents/src/runs/shared/child-session.ts");
const text = (result) => result.content.map((part) => part.text ?? "").join("\n");

test("completed summaries never reroute evidence to a new provider with the same model id", async (t) => {
	const fixture = createFixture(graph, "changed-provider");
	const executor = graph.createSubagentExecutor(fixture.deps);
	setChildSessionFactory({ async create() {
		let listener;
		const messages = [];
		return {
			messages, modelId: "original/model-a",
			subscribe(callback) { listener = callback; return () => {}; },
			async prompt() {
				const message = { role: "assistant", provider: "original", model: "model-a", content: [{ type: "text", text: "ORIGINAL OUTPUT" }], stopReason: "stop", timestamp: Date.now() };
				messages.push(message);
				listener({ type: "message_end", message });
			},
			async abort() {}, async dispose() {},
		};
	}, async dispose() {} });
	t.after(() => setChildSessionFactory(undefined));
	const call = (params) => executor.executePublic("provider-query", params, new AbortController().signal, undefined, fixture.ctx);
	const original = await call({ agent: "worker", task: "inspect", artifacts: false, output: false, acceptance: false });
	assert.notEqual(original.isError, true, text(original));
	const lookups = [];
	fixture.ctx.modelRegistry.find = (provider, model) => { lookups.push(`${provider}/${model}`); return undefined; };
	fixture.ctx.modelRegistry.getAvailable = () => [{ provider: "replacement", id: "model-a", api: "fixture" }];
	const auth = [];
	fixture.ctx.modelRegistry.getApiKey = async (model) => { auth.push(model.provider); return undefined; };
	const report = await call({ action: "summary", id: original.details.runId, message: "Summarize" });
	assert.match(text(report), /ORIGINAL OUTPUT/);
	assert.deepEqual(auth, []);
	assert.deepEqual(lookups, ["original/model-a"]);
});

test("live summaries exclude provider fallback diagnostics without changing progress notifications", { timeout: 8000 }, async (t) => {
	const fixture = createFixture(graph, "fallback-evidence");
	Object.assign(fixture.discoveredAgents[0], { model: "fixture/main", fallbackModels: ["fixture/next"] });
	fixture.ctx.modelRegistry.getAvailable = () => ["main", "next"].map((id) => ({ provider: "fixture", id, api: "test" }));
	const executor = graph.createSubagentExecutor(fixture.deps);
	let announce, release;
	const ready = new Promise((resolve) => { announce = resolve; });
	const gate = new Promise((resolve) => { release = resolve; });
	let attempts = 0;
	setChildSessionFactory({ async create(launch) {
		const first = ++attempts === 1;
		let listener;
		const messages = [];
		return {
			messages, modelId: launch.model,
			subscribe(callback) { listener = callback; return () => {}; },
			async prompt() {
				if (first) throw new Error("connection reset PRIVATE PROVIDER DIAGNOSTIC");
				const message = { role: "assistant", content: [{ type: "text", text: "SECOND ATTEMPT PROGRESS" }], stopReason: "toolUse", timestamp: Date.now() };
				messages.push(message);
				listener({ type: "message_end", message });
				listener({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: {} });
				announce();
				await gate;
			},
			async abort() { release(); }, async dispose() {},
		};
	}, async dispose() {} });
	t.after(() => { release(); setChildSessionFactory(undefined); });
	const signal = new AbortController().signal;
	const notices = [];
	const original = executor.executePublic("work", { agent: "worker", task: "inspect", artifacts: false, output: false, acceptance: false }, signal,
		(update) => notices.push(...(update.details.progress?.[0]?.recentOutput ?? [])), fixture.ctx);
	try {
		await Promise.race([ready, original]);
		assert.equal(attempts, 2);
		assert.match(notices.join("\n"), /PRIVATE PROVIDER DIAGNOSTIC/);
		const [id] = fixture.state.foregroundControls.keys();
		const report = await executor.executePublic("query", { action: "summary", id, usageBudget: { costUsd: { hard: 1 } } }, signal, undefined, fixture.ctx);
		assert.match(text(report), /SECOND ATTEMPT PROGRESS/);
		assert.doesNotMatch(text(report), /PRIVATE PROVIDER DIAGNOSTIC/);
	} finally { release(); await original; }
});

test("live inference observes actual child progress and is canceled by a stop, never the reverse", { timeout: 8000 }, async (t) => {
	const fixture = createFixture(graph, "live-inference");
	const executor = graph.createSubagentExecutor(fixture.deps);
	let release;
	let announce;
	const started = new Promise((resolve) => { announce = resolve; });
	let observed;
	const inferenceStarted = new Promise((resolve) => { observed = resolve; });
	let childAborted = false;
	let modelAborted = false;
	fixture.ctx.modelRegistry.find = (provider, id) => ({ provider, id, api: "fixture" });
	t.mock.method(agentDouble, "create", () => {
		let done;
		return {
			state: { messages: [] },
			prompt(prompt) { observed(prompt); return new Promise((resolve) => { done = resolve; }); },
			abort() { modelAborted = true; done?.(); },
		};
	});
	setChildSessionFactory({ async create() {
		let listener;
		const messages = [];
		return {
			messages, modelId: "fixture/child",
			subscribe(callback) { listener = callback; return () => {}; },
			async prompt() {
				const message = { role: "assistant", content: [{ type: "text", text: "LIVE EVIDENCE" }], stopReason: "toolUse", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } };
				messages.push(message);
				listener({ type: "message_end", message });
				listener({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: {} });
				announce();
				await new Promise((resolve) => { release = resolve; });
			},
			async abort() { childAborted = true; release?.(); }, async dispose() {},
		};
	}, async dispose() {} });
	t.after(() => { release?.(); setChildSessionFactory(undefined); });
	const call = (params) => executor.executePublic("live-query", params, new AbortController().signal, undefined, fixture.ctx);
	const original = call({ agent: "worker", task: "inspect", artifacts: false, output: false, acceptance: false });
	await started;
	const [id] = fixture.state.foregroundControls.keys();
	const query = call({ action: "summary", id, message: "Current progress" });
	const prompt = await Promise.race([inferenceStarted, query.then(text)]);
	assert.match(prompt, /Current progress/);
	assert.match(prompt, /LIVE EVIDENCE/);
	assert.equal(childAborted, false);
	await call({ action: "interrupt", id });
	await original;
	const result = await query;
	assert.equal(modelAborted, true);
	assert.match(text(result), /LIVE EVIDENCE/);
	assert.equal(agentDouble.create.mock.callCount(), 1);
});

for (const ending of ["success", "file-only", "timeout", "workflow-timeout", "unconfirmed-workflow-timeout", "stop", "unconfirmed-stop", "unconfirmed-agent-end", "observer-failure", "cancel-retry", "no-output", "launch-failure", "early-rejection"]) {
	test(`public native ${ending} returns a terminal summary`, async (t) => {
		const fixture = createFixture(graph, ending);
		const executor = graph.createSubagentExecutor(fixture.deps);
		const owner = new AbortController();
		if (ending === "unconfirmed-agent-end") {
			const schedule = globalThis.setTimeout;
			t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => schedule(callback, delay === 4000 ? 10 : delay, ...args));
		}
		if (ending === "early-rejection") owner.abort();
		if (ending === "cancel-retry") {
			Object.assign(fixture.discoveredAgents[0], { model: "fixture/one", fallbackModels: ["fixture/two"] });
			fixture.ctx.modelRegistry.getAvailable = () => ["one", "two"].map((id) => ({ provider: "fixture", id, api: "test" }));
		}
		let stopped;
		let stopReceipt;
		let launchCount = 0;
		const success = ending === "success" || ending === "file-only";
		const workflow = ending.endsWith("workflow-timeout");
		const unconfirmed = ending.startsWith("unconfirmed-");
		setChildSessionFactory({ async create(launch) {
			launchCount++;
			if (ending === "launch-failure") throw new Error("OFFLINE LAUNCH FAILURE");
			const messages = [];
			let listener;
			let finish;
			return {
				messages,
				modelId: launch.model,
				subscribe(callback) { listener = callback; return () => {}; },
				async prompt() {
					if (ending === "no-output") return;
					if (ending === "cancel-retry") {
						owner.abort();
						throw new Error("connection reset");
					}
					const message = { role: "assistant", content: [{ type: "text", text: "NATIVE CHILD OUTPUT" }], stopReason: success ? "stop" : "toolUse", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } };
					messages.push(message);
					listener({ type: "message_end", message });
					if (success) return;
					if (ending === "observer-failure") throw new Error("CHILD FAILURE AFTER OUTPUT");
					const pending = new Promise((resolve) => { finish = resolve; });
					if (ending === "unconfirmed-agent-end") listener({ type: "agent_end", messages });
					if (ending === "unconfirmed-stop") listener({ type: "tool_execution_start", toolCallId: "pending-read", toolName: "read", args: { path: "fixture.txt" } });
					if (ending === "stop" || ending === "unconfirmed-stop") {
						const runId = [...fixture.state.foregroundControls.keys()][0];
						stopReceipt = executor.executePublic("ui-stop", { action: "interrupt", id: runId }, new AbortController().signal, undefined, fixture.ctx);
					}
					await pending;
				},
				async abort() { stopped = true; if (!unconfirmed) finish?.(); }, async dispose() {},
			};
		}, async dispose() {} });
		t.after(() => setChildSessionFactory(undefined));
		const result = await executor.executePublic("terminal", {
			...(workflow ? {
				workflowScript: 'return runs.run("deadline-child", { agent: "worker", task: "inspect", output: false, acceptance: false });', timeoutMs: 800,
			} : { agent: "worker", task: "inspect", ...(ending === "timeout" ? { timeoutMs: 200 } : {}) }),
			async: false, ...(ending === "file-only" ? { output: "saved.md", outputMode: "file-only" } : { output: false }),
			artifacts: false, acceptance: false,
		}, owner.signal, ending === "observer-failure" ? (update) => {
			if (update.details.progress?.[0]?.status === "failed") throw new Error("OBSERVER FAILURE");
		} : undefined, fixture.ctx);
		if (!workflow && ending !== "early-rejection") {
			const attempts = launchCount;
			const report = await executor.executePublic("retrieve", { action: "summary", id: result.details.runId }, new AbortController().signal, undefined, fixture.ctx);
			assert.notEqual(report.isError, true, text(report));
			if (ending === "file-only") {
				assert.match(text(report), /saved\.md/);
				assert.doesNotMatch(text(report), /NATIVE CHILD OUTPUT/);
			} else if (ending === "launch-failure") assert.match(text(report), /OFFLINE LAUNCH FAILURE/);
			else if (ending === "no-output" || ending === "cancel-retry") assert.match(text(report), /no execution records/i);
			else assert.match(text(report), /NATIVE CHILD OUTPUT/);
			assert.equal(launchCount, attempts);
		}
		if (success) {
			assert.notEqual(result.isError, true, text(result));
			if (ending === "file-only") {
				assert.match(text(result), /Output saved to: .*saved\.md/);
				assert.doesNotMatch(text(result), /NATIVE CHILD OUTPUT/);
				assert.match(readFileSync(result.details.results[0].savedOutputPath, "utf8"), /NATIVE CHILD OUTPUT/);
			} else assert.match(text(result), /NATIVE CHILD OUTPUT/);
			assert.doesNotMatch(text(result), /Recovery Brief/);
			return;
		}
		assert.match(text(result), /Recovery Brief/);
		if (unconfirmed) {
			assert.equal(stopped, true);
			if (workflow) {
				assert.equal(result.details.workflowChildren.inventoryComplete, false);
				assert.match(text(result), /Child exits unconfirmed/);
			} else if (ending === "unconfirmed-stop") assert.notEqual((await stopReceipt).isError, true);
			assert.equal(result.isError, true);
			assert.equal(result.details.results[0].exitUnconfirmed, true);
			assert.notEqual(result.details.results[0].interrupted, true);
			assert.match(text(result), /final state unknown/i);
			assert.doesNotMatch(text(result), /session ended during|Exit code: 1/);
			assert.match(text(result), /NATIVE CHILD OUTPUT/);
			if (!workflow) {
				const { runId } = result.details;
				const child = result.details.results[0];
				writeFileSync(child.sessionFile, "", { flag: "a" });
				const request = (params) => executor.executePublic(`request-${params.action}`, { id: runId, ...params }, new AbortController().signal, undefined, fixture.ctx);
				const status = await request({ action: "status" });
				assert.doesNotMatch(text(status), /Revive:/);
				const resumed = await request({ action: "resume", message: "continue" });
				assert.equal(resumed.isError, true);
				assert.match(text(resumed), /exit.*unconfirmed/i);
				assert.match(text(resumed), /Recovery Brief/);
				const oldRunId = "11111111-1111-4111-8111-111111111111";
				seedCompletedForegroundRun(fixture, { runId: oldRunId });
				fixture.state.foregroundRuns.get(oldRunId).children[0].sessionFile = child.sessionFile;
				const olderStatus = await request({ action: "status", id: oldRunId });
				assert.doesNotMatch(text(olderStatus), /Revive:/);
				const olderResume = await request({ action: "resume", id: oldRunId, message: "continue" });
				assert.match(text(olderResume), /exit.*unconfirmed/i);
				assert.equal(launchCount, 1);
			}
		} else if (ending === "timeout" || ending === "workflow-timeout" || ending === "stop") {
			assert.equal(stopped, true);
			if (ending === "workflow-timeout") assert.match(text(result), /timed out/);
			assert.match(text(result), /NATIVE CHILD OUTPUT/);
			assert.equal(result.details.results[0].recoveryBrief.source, "fallback");
			if (ending === "stop") {
				assert.notEqual((await stopReceipt).isError, true);
				assert.equal(result.details.results[0].interrupted, true);
				assert.notEqual(result.details.results[0].exitUnconfirmed, true);
			}
		} else if (ending === "observer-failure") {
			assert.equal(result.isError, true);
			assert.match(text(result), /CHILD FAILURE AFTER OUTPUT/);
			assert.match(text(result), /NATIVE CHILD OUTPUT/);
			assert.doesNotMatch(text(result), /OBSERVER FAILURE/);
		} else {
			assert.equal(result.isError, true);
			if (ending === "cancel-retry") {
				assert.equal(launchCount, 1);
				assert.match(text(result), /connection reset/);
				assert.deepEqual(result.details.results[0].attemptedModels, ["fixture/one"]);
			}
			assert.match(text(result), /no execution records were captured/i);
			if (ending === "launch-failure") assert.match(text(result), /OFFLINE LAUNCH FAILURE/);
			if (ending === "early-rejection") assert.equal(launchCount, 0);
		}
	});
}
