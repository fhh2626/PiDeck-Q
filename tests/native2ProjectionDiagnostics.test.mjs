import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { backendTestAvailability, SseClient } from "./helpers/native2BackendHarness.mjs";
import {
	channelEvents, createSuiteProject, removeSuiteProject, startRuntimeBackend, waitFor,
} from "./helpers/native2RuntimeEvents.mjs";

const entryReply = { data: { entries: [], leafId: null } };
const targetOf = (runtime) => ({ sessionId: runtime.sessionId, agentId: runtime.agentId, runtimeGeneration: runtime.runtimeGeneration });
const failed = (errorMessage) => ({ role: "assistant", content: [], stopReason: "error", errorMessage });
const count = (session, name) => session.fake.commands().filter((row) => row.command === name).length;

describe("native2 projection diagnostic ownership", { skip: backendTestAvailability().skip }, () => {
	let root;
	let projectPath;
	before(() => { ({ root, projectPath } = createSuiteProject("pideck-projection-diagnostics-")); });
	after(() => removeSuiteProject(root));

	const cases = ["anchored", "unanchored", "removed"].flatMap((mode) =>
		["task", "user"].map((boundary) => ({ mode, boundary })));
	for (const { mode, boundary } of cases) {
		test(`projection preserves diagnostic turn ownership: ${mode}/${boundary}`, async (t) => {
			const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
			const entries = (ids) => ({ data: { entries: ids.map((id, index) => ({
				type: "message", id, parentId: index ? ids[index - 1] : null,
				message: user(id === "u1" ? "first" : "second"),
			})), leafId: ids.at(-1) ?? null } });
			const initialEntries = mode === "unanchored" ? entryReply : entries(["u1"]);
			const finalMessages = mode === "removed" ? [user("second")] : [user("first"), user("second")];
			const finalEntries = entries(mode === "removed" ? ["u2"] : ["u1", "u2"]);
			const session = await startRuntimeBackend(t, { projectPath, projectId: `anchor-${mode}-${boundary}`, scenario: {
				responses: {
					get_messages: [{ data: { messages: [user("first")] } }, { data: { messages: finalMessages } }, { data: { messages: finalMessages } }],
					get_entries: [initialEntries, { ...finalEntries, replyGate: "anchor" }, finalEntries],
					get_commands: { data: { commands: [] }, eventsBeforeReply: [
						{ type: "agent_end", messages: [failed("anchor failure")] },
						...(boundary === "task" ? [
							{ type: "message_end", message: { role: "custom", type: "custom_message", customType: "pi-deck-todo-task-start", display: true, content: "second task" } },
						] : [{ type: "agent_start" }]),
					] },
				},
			} });
			const { record, target } = await session.activate(`anchor-${mode}`);
			const sse = new SseClient(`${session.baseUrl}__pideck/events?token=${encodeURIComponent(session.token)}`);
			await sse.connect(); t.after(() => sse.close());
			const pending = session.invoke("sessions:runtime-compact", [targetOf(target)]);
			await waitFor(() => count(session, "get_entries") === 2);
			await session.invoke("sessions:runtime-commands", [targetOf(target)]);
			await waitFor(() => channelEvents(sse, record.id, "agents:message").some((p) => p.messages.some((r) => r.meta?.debugDetails === "anchor failure")));
			if (boundary === "task") {
				await waitFor(() => channelEvents(sse, record.id, "agents:message").some((p) => p.messages.some((r) => r.meta?.type === "todoTask" && r.text === "second task")));
			} else {
				// A queued follow-up has reopened the same runtime. Without agent_start,
				// activation correctly replaces an error-state runtime instead of reusing it.
				const sent = await session.prompt(record, "second", "later-live-user");
				assert.equal(sent.payload.result.accepted, true, JSON.stringify(sent.payload));
				await waitFor(() => channelEvents(sse, record.id, "agents:message").some((p) =>
					p.messages.some((r) => r.role === "user" && r.meta?.optimisticRequestId === "later-live-user")));
			}
			writeFileSync(`${session.fake.scenarioPath}.anchor`, "released");
			const result = (await pending).payload.result;
			assert.equal(result.ok, true, JSON.stringify(result));
			await waitFor(() => channelEvents(sse, record.id, "agents:message").some((p) => p.messages.some((r) => r.meta?.entryId === "u2")));
			const rows = channelEvents(sse, record.id, "agents:message").at(-1).messages;
			const diagnostic = rows.findIndex((r) => r.meta?.debugDetails === "anchor failure");
			if (mode === "anchored") {
				assert.ok(diagnostic > rows.findIndex((r) => r.meta?.entryId === "u1"));
				assert.ok(diagnostic < rows.findIndex((r) => r.meta?.entryId === "u2"));
			} else assert.equal(diagnostic, -1, "unidentifiable or removed origin must not migrate to the next turn");
		});
	}

	test("coalesced replacement keeps its own later diagnostic without importing the old session's error", async (t) => {
		// Coalesce a published parent's auto-compaction read with its child's initial
		// projection, rather than sending a second clone to an unready child.
		const session = await startRuntimeBackend(t, {
			projectPath, projectId: "diagnostic-ownership",
			scenario: { responses: {

				get_messages: [
					{ data: { messages: [] } },
					{ data: { messages: [{ role: "user", content: [{ type: "text", text: "first snapshot" }] }] } },
					{ data: { messages: [{ role: "user", content: [{ type: "text", text: "second snapshot" }] }] } },
				],
				get_entries: [
					entryReply, { ...entryReply, replyGate: "first-diagnostic-entries" },
					{ ...entryReply, eventsBeforeReply: [{ type: "agent_end", messages: [failed("new provider failure")] }] },
					entryReply,
				],
				get_commands: { data: { commands: [] }, eventsBeforeReply: [
					{ type: "agent_end", messages: [failed("old provider failure")] },
					{ type: "auto_compaction_end" },
				] },
			} },
		});
		const { record, target } = await session.activate("original");
		const sse = new SseClient(`${session.baseUrl}__pideck/events?token=${encodeURIComponent(session.token)}`);
		await sse.connect(); t.after(() => sse.close());
		await session.invoke("sessions:runtime-commands", [targetOf(target)]);
		await waitFor(() => count(session, "get_entries") === 2);
		await waitFor(() => channelEvents(sse, record.id, "agents:message").some((payload) =>
			payload.messages.some((row) => row.meta?.debugDetails === "old provider failure")));

		const replacing = session.invoke("sessions:runtime-clone", [targetOf(target)]);
		await waitFor(() => count(session, "get_state") >= 2 && count(session, "clone") === 1);
		writeFileSync(`${session.fake.scenarioPath}.first-diagnostic-entries`, "released");
		const result = (await replacing).payload.result;
		assert.equal(result.ok, true, JSON.stringify(result));
		const childId = result.value.targetSessionId;
		assert.notEqual(childId, record.id);
		assert.equal(count(session, "get_messages"), 4, "the child's diagnostic invalidated its first read");
		await waitFor(() => channelEvents(sse, childId, "agents:message").some((payload) =>
			payload.messages.some((row) => row.text === "second snapshot")));
		const rows = channelEvents(sse, childId, "agents:message").at(-1).messages;
		assert.equal(rows.filter((row) => row.meta?.debugDetails === "old provider failure").length, 0,
			"a new binding must not inherit local diagnostics from an older refresh ticket");
		assert.equal(rows.filter((row) => row.meta?.debugDetails === "new provider failure").length, 1,
			"the current binding's diagnostic must survive its own retry exactly once");
	});
});
