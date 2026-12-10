import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { backendTestAvailability, SseClient } from "./helpers/native2BackendHarness.mjs";
import {
	createSuiteProject, messageEnd, messageStart, removeSuiteProject,
	channelEvents, runtimeEnvelopes, slash, startRuntimeBackend, textDelta, waitFor, writeSessionFile,
} from "./helpers/native2RuntimeEvents.mjs";

import { loadGate, makeLevel } from "./helpers/l2_securityGateHarness.mjs";

let project;
const projectId = "fork-identity";
const childText = "assistant response after forking";

async function connect(t, session) {
	const sse = new SseClient(`${session.baseUrl}__pideck/events?token=${encodeURIComponent(session.token)}`);
	await sse.connect();
	t.after(() => sse.close());
	return sse;
}

function messageEnvelope(frame, text) {
	const envelope = frame.payload?.channel === "sessions:runtime-event" && frame.payload.args[0];
	return envelope?.sourceChannel === "agents:message"
		&& JSON.stringify(envelope.payload.messages).includes(text) && envelope;
}

describe("native2 fork runtime identity", { skip: backendTestAvailability().skip }, () => {
before(() => { project = createSuiteProject("pideck-native2-fork-identity-"); });
after(() => removeSuiteProject(project?.root));

test("stock-shaped fork after a failed parent turn sends on the same process before the child file exists", { timeout: 45_000 }, async (t) => {
	const session = await startRuntimeBackend(t, {
		projectId, projectPath: project.projectPath,
		scenario: {
			forkMessages: [{ entryId: "u1", text: "hello" }],
			responses: { get_messages: [
				{ data: { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] } },
				{ data: { messages: [] } }, // fork at the first user message excludes that message
			] },
			turns: [
				{ events: [{ event: { type: "agent_start" } }, { event: { type: "agent_end", messages: [
					{ role: "assistant", content: [], stopReason: "error", errorMessage: "fixture provider failure" },
				] } }, { event: { type: "agent_settled" } }] },
				{ events: [
					{ event: { type: "agent_start" } },
					{ event: { type: "tool_execution_start", toolCallId: "child-tool", toolName: "read", args: { path: "fixture.txt" } } },
					{ event: { type: "tool_execution_end", toolCallId: "child-tool", toolName: "read",
						result: { content: [{ type: "text", text: "child-only tool output" }] }, isError: false } },
					{ event: messageStart("child-answer") }, { event: messageEnd(childText) },
					{ event: { type: "agent_end", messages: [] } }, { event: { type: "agent_settled" } },
				] },
			],
		},
	});
	const sse = await connect(t, session);
	const { record, target } = await session.activate("fork-parent");
	const parentContents = readFileSync(record.filePath);
	await sse.waitFor((frame) => messageEnvelope(frame, '"text":"hello"'));
	assert.equal((await session.prompt(record, "fail this turn", "parent-failure")).payload.result.accepted, true);
	await waitFor(() => channelEvents(sse, record.id, "agents:state").at(-1)?.status === "error");
	await waitFor(() => channelEvents(sse, record.id, "agents:runtime-state").some(({ state }) => state.isStreaming === false));
	const forked = (await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result;
	assert.equal(forked.ok, true, JSON.stringify(forked));
	const child = forked.value;
	assert.equal(child.agentId, target.agentId);
	assert.equal(child.runtimeGeneration, target.runtimeGeneration + 1);

	const sent = (await session.prompt({ id: child.targetSessionId }, "child prompt", "child-turn")).payload.result;
	assert.equal(sent.accepted, true, JSON.stringify(sent));
	assert.equal(sent.agentId, child.agentId, "the first child prompt must not respawn against a missing session file");
	assert.equal(session.fake.readLog().filter(({ kind }) => kind === "spawn").length, 1);
	const delivered = await sse.waitFor((frame) => messageEnvelope(frame, childText));
	const envelope = messageEnvelope(delivered, childText);
	assert.notEqual(envelope.sessionId, record.id, "forked reply was delivered under the parent's catalog UUID");
	assert.equal(envelope.sessionId, child.targetSessionId);
	assert.equal(envelope.agentId, target.agentId);
	assert.equal(envelope.runtimeGeneration, child.runtimeGeneration);
	assert.equal(child.text, "hello");
	assert.equal(child.cancelled, false);

	const tool = messageEnvelope(await sse.waitFor((frame) => messageEnvelope(frame, "child-only tool output")), "child-only tool output");
	assert.equal(tool.sessionId, child.targetSessionId);
	assert.equal(tool.agentId, child.agentId);
	assert.equal(tool.runtimeGeneration, child.runtimeGeneration);
	assert.ok(runtimeEnvelopes(sse, child.targetSessionId).some(({ sourceChannel, payload, agentId, runtimeGeneration }) =>
		sourceChannel === "agents:runtime-state" && payload.state.isExecutingTool === true
		&& agentId === child.agentId && runtimeGeneration === child.runtimeGeneration));

	const childPath = `${record.filePath}.fork.jsonl`;
	// This fake models stock's lazy identity/RPC, not its first-reply disk writer.
	assert.equal(existsSync(childPath), false, "neither this fake nor the sidecar writes child JSONL");
	const rows = (await session.invoke("sessions:catalog-list", [projectId])).payload.result;
	assert.equal(slash(rows.find((row) => row.id === child.targetSessionId)?.filePath), slash(childPath));
	assert.equal(rows.filter((row) => slash(row.filePath) === slash(childPath)).length, 1);
	await sse.waitFor((frame) => {
		const event = frame.payload?.channel === "sessions:runtime-event" && frame.payload.args[0];
		return event?.sessionId === child.targetSessionId && event.sourceChannel === "agents:state"
			&& event.payload.sessionId === `pi-${record.id}-fork`;
	});
	assert.deepEqual(readFileSync(record.filePath), parentContents);
	assert.equal(slash(rows.find((row) => row.id === record.id)?.filePath), slash(record.filePath));
	assert.equal(sse.frames.some((frame) => messageEnvelope(frame, childText)?.sessionId === record.id), false);
	const reopened = (await session.invoke("sessions:runtime-activate", [record.id])).payload.result;
	assert.equal(reopened.ok, true, JSON.stringify(reopened));
	assert.notEqual(reopened.value.agentId, child.agentId);
	assert.equal(slash(reopened.value.sessionPath), slash(record.filePath));
	const restored = messageEnvelope(await sse.waitFor((frame) => {
		const history = messageEnvelope(frame, '"text":"hello"');
		return history?.sessionId === record.id && history.agentId === reopened.value.agentId;
	}), '"text":"hello"');
	assert.equal(restored.payload.messages.filter(({ role, text }) => role === "user" && text === "hello").length, 1);
	assert.doesNotMatch(JSON.stringify(restored.payload.messages), /child-only tool output|assistant response after forking|fixture provider failure/);
	assert.deepEqual(readFileSync(record.filePath), parentContents);
});

test("fork publishes the inherited child history exactly once", async (t) => {
	const first = { role: "user", content: [{ type: "text", text: "hello" }] };
	const second = { role: "user", content: [{ type: "text", text: "branch here" }] };
	const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath, scenario: {
		forkMessages: [{ entryId: "u2", text: "branch here" }],
		responses: {
			get_messages: [{ data: { messages: [first, second] } }, { data: { messages: [first] } }],
			get_commands: { data: { commands: [] }, eventsBeforeReply: [
				{ type: "extension_ui_request", id: "after-fork", method: "input", title: "Continue?" },
			] },
		},
	} });
	const sse = await connect(t, session);
	const { target } = await session.activate("fork-history");
	const forked = (await session.invoke("sessions:runtime-fork", [target, "u2"])).payload.result;
	assert.equal(forked.ok, true, JSON.stringify(forked));
	const { targetSessionId: sessionId, agentId, runtimeGeneration } = forked.value;
	// A subsequent read-only command places a marker on the same ordered SSE stream.
	// This counts all snapshots from the fork without sending a turn or relying on a sleep.
	const commands = await session.invoke("sessions:runtime-commands", [{ sessionId, agentId, runtimeGeneration }]);
	assert.equal(commands.payload.result.ok, true, JSON.stringify(commands.payload.result));
	await waitFor(() => channelEvents(sse, sessionId, "agents:ui-request").some(({ requestId }) => requestId === "after-fork"));
	const snapshots = channelEvents(sse, sessionId, "agents:message");
	assert.equal(snapshots.length, 1, "fork must publish exactly one initial child history snapshot");
	assert.deepEqual(snapshots[0].messages.map(({ text }) => text), ["hello"]);
});

for (const [name, state] of Object.entries({
	"the parent's path": { sessionId: "different" },
	"missing file": { sessionId: "different" },
	"missing ID": { sessionFile: "candidate.jsonl" },
	"the parent's Pi ID": { sessionId: "original-pi-id", sessionFile: "candidate.jsonl" },
	"get_state rejection": { error: "cannot report session identity" },
	"clean process exit": { exitBeforeReply: true, exitCode: 0 },
})) {
	test(`fork fails closed on ${name} and the parent can reopen`, { timeout: 45_000 }, async (t) => {
		const marker = "event while identity is unbound";
		const beforeReply = [messageStart("unbound"), messageEnd(marker)];
		const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath });
		const identity = name === "the parent's path"
			? { ...state, sessionFile: `${slash(session.fixture.sessions)}/./fork-invalid.jsonl` }
			: state;
		writeFileSync(session.fake.scenarioPath, JSON.stringify({
			state: { sessionId: "original-pi-id" },
			replacementState: {
				...(state.error || state.exitBeforeReply ? state : { data: identity }),
				eventsBeforeReply: beforeReply,
			},
		}));
		const sse = await connect(t, session);
		const { record, target } = await session.activate("fork-invalid");
		const failed = (await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result;
		assert.equal(failed.ok, false, JSON.stringify(failed));
		const bound = (await session.invoke("sessions:runtime-list")).payload.result;
		assert.deepEqual(bound, []);
		const rows = (await session.invoke("sessions:catalog-list", [projectId])).payload.result;
		assert.deepEqual(rows.map((row) => [row.id, slash(row.filePath)]), [[record.id, slash(record.filePath)]]);
		const metrics = (await session.invoke("system:process-metrics")).payload.result;
		assert.equal(metrics.agents.some((row) => row.agentId === target.agentId), false);
		if (!state.exitBeforeReply) {
			assert.ok(session.fake.readLog().some((row) => row.kind === "event" && JSON.stringify(row.event).includes(marker)));
		}
		writeFileSync(session.fake.scenarioPath, "{}");
		const reopened = (await session.invoke("sessions:runtime-activate", [record.id])).payload.result;
		assert.equal(reopened.ok, true, JSON.stringify(reopened));
		assert.notEqual(reopened.value.agentId, target.agentId);
		assert.deepEqual(sse.frames.map((frame) => messageEnvelope(frame, marker)).filter(Boolean), []);
	});
}

for (const [name, failure] of [
	["history RPC rejection", { error: "child history unavailable" }],
	["process exit during history RPC", { exitBeforeReply: true, exitCode: 0 }],
]) {
	test(`lazy fork leaves no catalog row after ${name}`, { timeout: 45_000 }, async (t) => {
		const session = await startRuntimeBackend(t, {
			projectId, projectPath: project.projectPath,
			scenario: { responses: { get_messages: [{ data: { messages: [] } }, failure] } },
		});
		const { record, target } = await session.activate("failed-lazy-fork");
		const result = (await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result;
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.equal(existsSync(`${record.filePath}.fork.jsonl`), false);
		const rows = (await session.invoke("sessions:catalog-list", [projectId])).payload.result;
		assert.deepEqual(rows.map(({ id }) => id), [record.id]);
		assert.deepEqual((await session.invoke("sessions:runtime-list")).payload.result, []);
		const reopened = (await session.invoke("sessions:runtime-activate", [record.id])).payload.result;
		assert.equal(reopened.ok, true, JSON.stringify(reopened));
		assert.notEqual(reopened.value.agentId, target.agentId);
	});
}

for (const preexisting of [true, false]) {
	test(`failed projection preserves ${preexisting ? "a preexisting catalog UUID" : "JSONL written by fake Pi at switch"}`, { timeout: 45_000 }, async (t) => {
		const parentName = "persistent-parent";
		const childName = `${parentName}.jsonl.fork`;
		const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath, scenario: {
			responses: {
				fork: { data: { sessionId: childName, sessionName: "uncommitted replacement title" } },
				get_messages: [{ data: { messages: [] } }, { error: "child history unavailable", replyGate: "failed-child-read" }],
			},
			...(preexisting ? {} : { replacementJsonl: [
				{ type: "session", version: 3, id: childName, timestamp: "2026-01-01T00:00:00Z", cwd: project.projectPath },
				{ type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01Z",
					message: { role: "user", content: [{ type: "text", text: "written by fixture, not sidecar" }] } },
			] }),
		} });
		if (preexisting) writeSessionFile(session.fixture.sessions, project.projectPath, childName);
		const { record, target } = await session.activate(parentName);
		const childPath = `${record.filePath}.fork.jsonl`;
		const readChild = async () => (await session.invoke("sessions:catalog-list", [projectId])).payload.result
			.find(({ filePath }) => slash(filePath) === slash(childPath));
		const before = await readChild();
		const beforeContents = preexisting ? readFileSync(childPath) : undefined;
		assert.equal(Boolean(before), preexisting);
		assert.equal(existsSync(childPath), preexisting);
		const replacing = session.invoke("sessions:runtime-fork", [target, "u1"]);
		await waitFor(() => session.fake.commands().filter(({ command }) => command === "get_messages").length === 2);
		const pendingChild = await readChild();
		assert.ok(pendingChild, "ordinary catalog discovery can read the child already on disk");
		const earlyOpen = (await session.invoke("sessions:runtime-activate", [pendingChild.id])).payload.result;
		assert.equal(earlyOpen.ok, false);
		assert.equal(earlyOpen.error.code, "SESSION_RUNTIME_CHANGED");
		assert.equal(session.fake.readLog().filter(({ kind }) => kind === "spawn").length, 1);
		writeFileSync(`${session.fake.scenarioPath}.failed-child-read`, "released");
		const result = (await replacing).payload.result;
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.deepEqual((await session.invoke("sessions:runtime-list")).payload.result, []);
		const after = await readChild();
		assert.equal(after?.id, pendingChild.id, "projection failure preserves the recoverable catalog UUID");
		if (preexisting) {
			assert.equal(after.id, before.id);
			assert.equal(after.title, before.title);
			assert.deepEqual(readFileSync(childPath), beforeContents);
		} else {
			assert.ok(session.fake.readLog().some(({ kind, file }) => kind === "replacement-write" && slash(file) === slash(childPath)));
			assert.match(readFileSync(childPath, "utf8"), /written by fixture, not sidecar/);
		}
	});
}

for (const matching of [true, false]) {
	test(`fork ${matching ? "adopts" : "does not replace"} a ${matching ? "matching" : "conflicting"} UUID discovered during projection`, { timeout: 45_000 }, async (t) => {
		const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath, scenario: {
			responses: { get_messages: [{ data: { messages: [] } }, { data: { messages: [] }, replyGate: "child-projection" }] },
		} });
		const { record, target } = await session.activate("scan-during-projection");
		const replacing = session.invoke("sessions:runtime-fork", [target, "u1"]);
		await waitFor(() => session.fake.commands().filter(({ command }) => command === "get_messages").length === 2);
		const childName = "scan-during-projection.jsonl.fork";
		// Simulate a stock Pi disk write; the real catalog scanner decides the UUID.
		const childPath = writeSessionFile(session.fixture.sessions, project.projectPath, childName);
		const contents = readFileSync(childPath, "utf8").replace(`"id":"${childName}"`,
			`"id":"${matching ? `pi-${record.id}-fork` : "different-pi-session"}"`);
		writeFileSync(childPath, contents);
		const listChild = async () => (await session.invoke("sessions:catalog-list", [projectId])).payload.result
			.filter(({ filePath }) => slash(filePath) === slash(childPath));
		const [scanned] = await listChild();
		assert.ok(scanned);
		writeFileSync(`${session.fake.scenarioPath}.child-projection`, "released");
		const result = (await replacing).payload.result;
		assert.equal(result.ok, matching, JSON.stringify(result));
		const [after, ...duplicates] = await listChild();
		assert.equal(after.id, scanned.id);
		assert.deepEqual(duplicates, []);
		assert.equal(readFileSync(childPath, "utf8"), contents);
		if (!matching) {
			assert.deepEqual(after, scanned);
			assert.deepEqual((await session.invoke("sessions:runtime-list")).payload.result, []);
			return;
		}
		assert.equal(result.value.targetSessionId, scanned.id);
		assert.equal(result.value.agentId, target.agentId);
		assert.equal(result.value.runtimeGeneration, target.runtimeGeneration + 1);
		const sent = (await session.prompt(scanned, "continue the branch", "scanned-child-turn")).payload.result;
		assert.equal(sent.accepted, true, JSON.stringify(sent));
		assert.equal(sent.agentId, target.agentId);
		assert.equal(session.fake.readLog().filter(({ kind }) => kind === "spawn").length, 1);
	});
}

test("fork cannot take over a matching child already owned by another runtime", { timeout: 45_000 }, async (t) => {
	const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath });
	const childPath = join(session.fixture.sessions, "already-bound-child.jsonl");
	writeFileSync(session.fake.scenarioPath, JSON.stringify({
		state: { sessionId: "already-bound-child" },
	}));
	const child = await session.activate("already-bound-child");
	writeFileSync(session.fake.scenarioPath, JSON.stringify({
		state: { sessionId: "fork-parent-pi" },
		replacementState: { data: { sessionId: "already-bound-child", sessionFile: childPath } },
	}));
	const parent = await session.activate("already-bound-fork-parent");
	const contents = readFileSync(childPath);
	const replaced = (await session.invoke("sessions:runtime-fork", [parent.target, "u1"])).payload.result;
	assert.equal(replaced.ok, false, JSON.stringify(replaced));
	const bound = (await session.invoke("sessions:runtime-list")).payload.result;
	assert.deepEqual(bound.map(({ sessionId, agentId, runtimeGeneration }) => ({ sessionId, agentId, runtimeGeneration })),
		[{ sessionId: child.record.id, agentId: child.target.agentId, runtimeGeneration: child.target.runtimeGeneration }]);
	const sent = (await session.prompt(child.record, "still the original runtime", "bound-child-turn")).payload.result;
	assert.equal(sent.accepted, true, JSON.stringify(sent));
	assert.equal(sent.agentId, child.target.agentId);
	assert.equal(session.fake.readLog().filter(({ kind }) => kind === "spawn").length, 2);
	assert.deepEqual(readFileSync(childPath), contents);
});

for (const outcome of ["success", "failed", "cancelled"]) {
	test(`pre-identity ${outcome} replacement guards new candidates, not unrelated runtimes`, { timeout: 45_000 }, async (t) => {
		const otherProject = join(project.root, `other-${outcome}`);
		mkdirSync(otherProject);
		const otherId = `other-${outcome}`;
		const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath,
			additionalProjects: [{ id: otherId, path: otherProject }] });
		const childPath = join(session.fixture.sessions, "pending-identity.jsonl.fork.jsonl");
		writeFileSync(session.fake.scenarioPath, JSON.stringify(outcome === "cancelled"
			? { responses: { fork: { data: { text: "", cancelled: true }, replyGate: "identity" } } }
			: { replacementState: { replyGate: "identity", ...(outcome === "failed"
				? { error: "identity unavailable" } : { data: { sessionId: "pending-identity-child", sessionFile: childPath } }) } }));
		const knownPath = writeSessionFile(session.fixture.sessions, project.projectPath, "known-unrelated");
		const { record, target } = await session.activate("pending-identity");
		const list = async (id = projectId) => (await session.invoke("sessions:catalog-list", [id])).payload.result;
		const rowAt = (rows, path) => rows.find(({ filePath }) => slash(filePath) === slash(path));
		const known = rowAt(await list(), knownPath);
		assert.ok(known);
		const contents = [
			{ type: "session", version: 3, id: "pending-identity-child", timestamp: "2026-01-01T00:00:00Z",
				cwd: project.projectPath, parentSession: slash(record.filePath) },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01Z",
				message: { role: "user", content: [{ type: "text", text: "stock-style branch" }] } },
		].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
		const replacing = session.invoke("sessions:runtime-fork", [target, "u1"]);
		await waitFor(() => outcome === "cancelled"
			? session.fake.commands().some(({ command }) => command === "fork")
			: session.fake.commands().filter(({ command }) => command === "get_state").length === 2);
		// Emulate the stock branch write (or an external new row if Pi cancels).
		writeFileSync(childPath, contents);
		const child = rowAt(await list(), childPath);
		assert.ok(child, "the child is in the real catalog before Pi confirms its identity");
		const otherPath = writeSessionFile(session.fixture.sessions, otherProject, "new-other-project");
		const other = rowAt(await list(otherId), otherPath);
		assert.ok(other);
		const activate = async (id) => (await session.invoke("sessions:runtime-activate", [id])).payload.result;
		try {
			assert.equal((await activate(known.id)).ok, true, "an existing unrelated session in the same project can open");
			assert.equal((await activate(other.id)).ok, true, "a new unrelated session in another project can open");
			const sent = (await session.prompt(child, "too early", "early-child")).payload.result;
			const opened = await activate(child.id);
			assert.equal(opened.ok, false, JSON.stringify(opened));
			assert.equal(opened.error.code, "SESSION_RUNTIME_CHANGED");
			assert.equal(sent.accepted, false, JSON.stringify(sent));
			// The send contract carries a delivery flag only for ambiguous delivery.
			assert.equal(sent.delivery, undefined);
			assert.equal(sent.i18nKey, "diagnostic.promptRejected");
			assert.equal(sent.debugDetails, opened.error.debugDetails);
			assert.equal(session.fake.commands().some(({ command }) => command === "prompt"), false);
			assert.equal(session.fake.readLog().filter(({ kind }) => kind === "spawn").length, 3);
		} finally {
			writeFileSync(`${session.fake.scenarioPath}.identity`, "released");
			await replacing;
		}
		const result = (await replacing).payload.result;
		assert.equal(result.ok, outcome !== "failed", JSON.stringify(result));
		if (outcome === "cancelled") assert.equal(result.value.cancelled, true);
		const reopened = await activate(child.id);
		assert.equal(reopened.ok, true, JSON.stringify(reopened));
		if (outcome === "success") {
			assert.equal(result.value.targetSessionId, child.id);
			assert.equal(reopened.value.agentId, target.agentId);
		} else {
			assert.notEqual(reopened.value.agentId, target.agentId);
		}
	});
}

test("a completed fork can send while another parent's clone still has unknown identity", { timeout: 45_000 }, async (t) => {
	const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath });
	const a = await session.activate("overlap-a");
	const bPath = writeSessionFile(session.fixture.sessions, project.projectPath, "overlap-b");
	const list = async () => (await session.invoke("sessions:catalog-list", [projectId])).payload.result;
	const at = (rows, path) => rows.find(({ filePath }) => slash(filePath) === slash(path));
	const b = at(await list(), bPath);
	const bChildPath = join(session.fixture.sessions, "overlap-b-child.jsonl");
	writeFileSync(session.fake.scenarioPath, JSON.stringify({ bySession: {
		[b.id]: {
			responses: { clone: { replyGate: "b-identity", data: { cancelled: false } } },
			cloneFile: bChildPath,
			replacementState: { data: { sessionFile: bChildPath, sessionId: "overlap-b-child" } },
		},
	} }));
	const openedB = (await session.invoke("sessions:runtime-activate", [b.id])).payload.result;
	assert.equal(openedB.ok, true, JSON.stringify(openedB));
	const cloning = session.invoke("sessions:runtime-clone", [openedB.value]);
	try {
		await waitFor(() => session.fake.commands().some(({ command }) => command === "clone"), 5_000, "B's clone RPC");
		const forked = (await session.invoke("sessions:runtime-fork", [a.target, "u1"])).payload.result;
		assert.equal(forked.ok, true, JSON.stringify(forked));
		assert.equal(forked.value.agentId, a.target.agentId);
		writeSessionFile(session.fixture.sessions, project.projectPath, "overlap-b-child");
		const bChild = at(await list(), bChildPath);
		assert.ok(bChild);
		const early = (await session.invoke("sessions:runtime-activate", [bChild.id])).payload.result;
		assert.equal(early.ok, false, JSON.stringify(early));
		assert.equal(early.error.code, "SESSION_RUNTIME_CHANGED");
		const sent = (await session.prompt({ id: forked.value.targetSessionId }, "continue A before B resolves", "overlap-a-turn")).payload.result;
		assert.equal(sent.accepted, true, JSON.stringify(sent));
		assert.equal(sent.agentId, a.target.agentId);
		assert.equal(session.fake.readLog().filter(({ kind }) => kind === "spawn").length, 2);
	} finally {
		writeFileSync(`${session.fake.scenarioPath}.b-identity`, "released");
		await cloning;
	}
	const cloned = (await cloning).payload.result;
	assert.equal(cloned.ok, true, JSON.stringify(cloned));
	assert.equal(cloned.value.agentId, openedB.value.agentId);
});

test("security hooks follow the verified Pi identity and independent parent/child menu changes", { timeout: 45_000 }, async (t) => {
	const levels = [makeLevel("default"), makeLevel("permitted"), makeLevel("blocked", { toolActions: { read: "deny" } })];
	const session = await startRuntimeBackend(t, { projectId, projectPath: project.projectPath,
		securitySnapshot: { schemaVersion: 1, enabled: true, defaultLevelId: "default", levels, sessionLevels: {} },
		settings: { securityConfig: { enabled: true, defaultLevelId: "default", levels, sessionOverrides: {} } },
	});
	const parent = await session.activate("policy-parent");
	const gateFor = ({ agentId }, parentUUID) => {
		const spawn = session.fake.readLog().filter(({ kind, env }) => kind === "spawn" && env.PIDECK_SESSION_ID === parentUUID).at(-1);
		assert.equal(spawn.env.PIDECK_RUNTIME_SECURITY_ID, agentId);
		return loadGate(spawn.env);
	};
	const gate = await gateFor(parent.target, parent.record.id);
	const event = { toolName: "read", input: { path: "harmless.txt", sessionId: parent.record.id } };
	const context = (id) => ({ cwd: project.projectPath, sessionManager: { getSessionId: () => id } });
	const set = async (id, level) => {
		const result = (await session.invoke("security:set-session-level", [id, level])).payload.result;
		assert.equal(result.ok, true, JSON.stringify(result));
	};
	const assertPolicy = async (gate, piId, level, blocked) => {
		const ctx = context(piId);
		const result = await gate.toolCall(event, ctx);
		assert.equal(result?.block ?? false, blocked, JSON.stringify(result));
		if (blocked) assert.ok(result.reason.includes(`·${level}]`), result.reason);
		const options = { sections: {} };
		gate.beforeAgentStart({ systemPromptOptions: options }, ctx);
		assert.ok(options.sections.pideck_security?.includes(`等级: ${level}）`), JSON.stringify(options));
	};
	await set(parent.record.id, "permitted");
	await assertPolicy(gate, `pi-${parent.record.id}`, "permitted", false);
	const forked = (await session.invoke("sessions:runtime-fork", [parent.target, "u1"])).payload.result;
	assert.equal(forked.ok, true, JSON.stringify(forked));
	assert.equal(forked.value.agentId, parent.target.agentId);
	const child = forked.value.targetSessionId;
	const childPiId = `pi-${parent.record.id}-fork`;
	await set(child, "blocked");
	await assertPolicy(gate, childPiId, "blocked", true);
	assert.match((await gate.toolCall(event, context("unknown-pi-id"))).reason, /SECURITY_POLICY_UNAVAILABLE/);
	assert.match((await gate.toolCall(event, context(`pi-${parent.record.id}`))).reason, /SECURITY_POLICY_UNAVAILABLE/);
	await set(parent.record.id, "blocked");
	const reopened = (await session.invoke("sessions:runtime-activate", [parent.record.id])).payload.result;
	assert.equal(reopened.ok, true, JSON.stringify(reopened));
	const parentGate = await gateFor(reopened.value, parent.record.id);
	await set(child, "permitted");
	await assertPolicy(gate, childPiId, "permitted", false);
	await assertPolicy(parentGate, `pi-${parent.record.id}`, "blocked", true);
	await set(parent.record.id, "permitted");
	await assertPolicy(gate, childPiId, "permitted", false);
	await assertPolicy(parentGate, `pi-${parent.record.id}`, "permitted", false);
});

for (const [caseName, reply] of [
	["cancelled", { data: { text: "", cancelled: true } }],
	["failed", { error: "could not initialize replacement" }],
]) {
	test(`${caseName} fork ${reply.error ? "discards the uncertain runtime before reopening the parent" : "retains the original runtime"}`,  { timeout: 45_000 }, async (t) => {
		const text = "parent still owns this runtime";
		const session = await startRuntimeBackend(t, {
			projectId, projectPath: project.projectPath,
			scenario: {
				responses: { fork: reply },
				turns: [{ events: [{ event: messageStart("parent-answer") }, { event: messageEnd(text) }] }],
			},
		});
		const sse = await connect(t, session);
		const { record, target } = await session.activate("cancelled-fork");
		const result = (await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result;
		if (reply.error) {
			assert.equal(result.ok, false, JSON.stringify(result));
			assert.equal(result.error.code, "SESSION_COMMAND_FAILED");
			// Pi can report an ordinary RPC error after it has disposed the parent.
			// Reopening must start from the original file, not reuse this process.
			assert.deepEqual((await session.invoke("sessions:runtime-list")).payload.result, []);
			const reopened = (await session.invoke("sessions:runtime-activate", [record.id])).payload.result;
			assert.equal(reopened.ok, true, JSON.stringify(reopened));
			assert.notEqual(reopened.value.agentId, target.agentId);
			assert.equal(slash(reopened.value.sessionPath), slash(record.filePath));
			assert.equal((await session.prompt(record, "parent prompt", "reopened-parent-turn")).payload.result.accepted, true);
			const frame = await sse.waitFor((value) => messageEnvelope(value, text));
			assert.equal(messageEnvelope(frame, text).agentId, reopened.value.agentId);
			assert.equal(messageEnvelope(frame, text).sessionId, record.id);
			return;
		} else {
			assert.deepEqual(result, { ok: true, value: { cancelled: true } });
		}
		const forkIndex = session.fake.commands().findIndex((r) => r.command === "fork");
		assert.ok(forkIndex >= 0);
		assert.equal(session.fake.commands().slice(forkIndex + 1).some((r) => r.command === "get_state"), false);
		const bound = (await session.invoke("sessions:runtime-list")).payload.result;
		assert.equal(bound.length, 1);
		assert.equal(bound[0].sessionId, record.id);
		assert.equal(bound[0].agentId, target.agentId);
		assert.equal(bound[0].runtimeGeneration, target.runtimeGeneration + 1);
		assert.equal((await session.prompt(record, "parent prompt", "parent-turn")).payload.result.accepted, true);
		const frame = await sse.waitFor((value) => messageEnvelope(value, text));
		assert.equal(messageEnvelope(frame, text).sessionId, record.id);
	});
}

test("an unfinished turn rejects fork and clone before Pi RPC and still publishes its final reply", { timeout: 45_000 }, async (t) => {
	const finalText = "parent turn finished normally";
	const session = await startRuntimeBackend(t, {
		projectId, projectPath: project.projectPath,
		scenario: {
			responses: {
				fork: { data: { cancelled: true } }, clone: { data: { cancelled: true } },
				// The test releases the terminal events through a separate read-only RPC.
				get_commands: { data: { commands: [] }, eventsBeforeReply: [messageEnd(finalText),
					{ type: "agent_end", messages: [] }, { type: "agent_settled" }] },
			},
			turns: [{ events: [
				{ event: { type: "agent_start" } }, { event: messageStart("in-flight") },
				{ event: textDelta("stream in flight") },
			] }],
		},
	});
	const sse = await connect(t, session);
	const { record, target } = await session.activate("busy-fork");
	assert.equal((await session.prompt(record, "live turn", "live-turn")).payload.result.accepted, true);
	await waitFor(() => channelEvents(sse, record.id, "agents:runtime-state").some(({ state }) => state.isStreaming));
	const forked = (await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result;
	assert.equal(forked.ok, false, JSON.stringify(forked));
	const cloned = (await session.invoke("sessions:runtime-clone", [target])).payload.result;
	assert.equal(cloned.ok, false, JSON.stringify(cloned));
	assert.equal(forked.error.code, "SESSION_RUNTIME_BUSY");
	assert.equal(cloned.error.code, "SESSION_RUNTIME_BUSY");
	assert.equal(session.fake.commands().some(({ command }) => command === "fork" || command === "clone"), false);
	assert.equal((await session.invoke("sessions:runtime-commands", [target])).payload.result.ok, true);
	const frame = await sse.waitFor((value) => messageEnvelope(value, finalText));
	assert.equal(messageEnvelope(frame, finalText).runtimeGeneration, target.runtimeGeneration);
	await waitFor(() => channelEvents(sse, record.id, "agents:state").some(({ status }, i, states) =>
		status === "idle" && states.slice(0, i).some((state) => state.status === "running")));
	assert.deepEqual((await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result,
		{ ok: true, value: { cancelled: true } });
});

test("anonymous --no-session runtime rejects replacement without losing in-memory history", { timeout: 45_000 }, async (t) => {
	const history = "initial in-memory-only transcript";
	const later = "reply from the same anonymous process";
	const session = await startRuntimeBackend(t, {
		projectId, projectPath: project.projectPath,
		scenario: {
			messages: [{ role: "assistant", content: [{ type: "text", text: history }] }],
			turns: [{ events: [{ event: messageStart("anonymous-answer") }, { event: messageEnd(later) }] }],
		},
	});
	const sse = await connect(t, session);
	const { session: record } = (await session.invoke("sessions:create-anonymous", [{ projectId }])).payload.result;
	const activated = (await session.invoke("sessions:runtime-activate", [record.id])).payload.result;
	assert.equal(activated.ok, true, JSON.stringify(activated));
	const target = activated.value;
	assert.ok(session.fake.readLog().some(({ kind, argv }) => kind === "spawn" && argv.includes("--no-session")));
	await sse.waitFor((frame) => messageEnvelope(frame, history));
	for (const [operation, args] of [["fork", [target, "u1"]], ["clone", [target]]]) {
		const replaced = (await session.invoke(`sessions:runtime-${operation}`, args)).payload.result;
		assert.equal(replaced.ok, false, JSON.stringify(replaced));
		assert.match(replaced.error.debugDetails, /anonymous|no-session/i);
	}
	assert.equal(session.fake.commands().some(({ command }) => command === "fork" || command === "clone"), false);
	assert.equal((await session.prompt(record, "still here", "anonymous-continues")).payload.result.accepted, true);
	const reply = messageEnvelope(await sse.waitFor((frame) => messageEnvelope(frame, later)), later);
	assert.ok(reply.payload.messages.some(({ text }) => text === history));
	assert.equal(reply.agentId, target.agentId);
	assert.equal(reply.runtimeGeneration, target.runtimeGeneration);
});

test("a persistent draft can fork before either JSONL exists", { timeout: 45_000 }, async (t) => {
	const childPath = join(project.projectPath, "lazy-child.jsonl");
	const session = await startRuntimeBackend(t, {
		projectId, projectPath: project.projectPath, scenario: { forkFile: childPath },
	});
	const draft = (await session.invoke("sessions:catalog-create-draft", [{ projectId }])).payload.result;
	assert.equal(draft.filePath ?? "", "");
	assert.notEqual(draft.noSession, true);
	const activated = (await session.invoke("sessions:runtime-activate", [draft.id])).payload.result;
	assert.equal(activated.ok, true, JSON.stringify(activated));
	assert.equal(activated.value.sessionPath ?? "", "");
	const spawn = session.fake.readLog().find(({ kind }) => kind === "spawn");
	assert.ok(spawn);
	assert.equal(spawn.argv.includes("--no-session"), false);
	const forked = (await session.invoke("sessions:runtime-fork", [activated.value, "u1"])).payload.result;
	assert.equal(forked.ok, true, JSON.stringify(forked));
	assert.notEqual(forked.value.targetSessionId, draft.id);
	assert.equal(existsSync(childPath), false);
});

test("a legacy fork acknowledgement with a complete child identity preserves its fields", { timeout: 45_000 }, async (t) => {
	const legacy = { text: "legacy text", cancelled: false, sessionFile: join(project.projectPath, "legacy-child.jsonl"),
		sessionId: "legacy-pi-id", sessionName: "legacy child title" };
	const session = await startRuntimeBackend(t, {
		projectId, projectPath: project.projectPath,
		scenario: { responses: { fork: { data: legacy } } },
	});
	const { record, target } = await session.activate("legacy-fork");
	const forked = (await session.invoke("sessions:runtime-fork", [target, "u1"])).payload.result;
	assert.equal(forked.ok, true, JSON.stringify(forked));
	const { targetSessionId, agentId, runtimeGeneration, ...data } = forked.value;
	assert.notEqual(targetSessionId, record.id);
	assert.equal(agentId, target.agentId);
	assert.equal(runtimeGeneration, target.runtimeGeneration + 1);
	assert.deepEqual(data, legacy);
});
});
