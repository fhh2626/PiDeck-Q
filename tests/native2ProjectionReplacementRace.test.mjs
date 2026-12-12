import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { backendTestAvailability, SseClient } from "./helpers/native2BackendHarness.mjs";
import {
	channelEvents, createSuiteProject, removeSuiteProject, runtimeEnvelopes,
	slash, startRuntimeBackend, waitFor, writeSessionFile,
} from "./helpers/native2RuntimeEvents.mjs";

const availability = backendTestAvailability();
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
const entryReply = { data: { entries: [], leafId: null } };
const commandCount = (session, name) => session.fake.commands().filter((event) => event.command === name).length;

function releaseReply(session, gate) {
	writeFileSync(`${session.fake.scenarioPath}.${gate}`, "released");
}

describe("native2 projection replacement races", { skip: availability.skip }, () => {
	let root;
	let projectPath;
	before(() => { ({ root, projectPath } = createSuiteProject("pideck-projection-replacement-")); });
	after(() => removeSuiteProject(root));

	for (const identityFirst of [true, false]) {
		test(`child identity is discovered ${identityFirst ? "before" : "after"} the old projection's entries reply`, { timeout: 25_000 }, async (t) => {
			const projectId = `projection-replacement-${identityFirst}`;
			const parentName = `replacement-${identityFirst}`;
			const childName = `${parentName}.jsonl.clone`;
			const session = await startRuntimeBackend(t, {
				projectPath, projectId,
				scenario: {
					turns: [{ events: [{ event: { type: "auto_compaction_end" } }, { event: { type: "agent_settled" } }] }],
					responses: {
						clone: { data: { sessionId: childName }, ...(identityFirst ? {} : { replyGate: "clone" }) },
						get_messages: [
							{ data: { messages: [assistant("parent snapshot")] } },
							{ data: { messages: [assistant("superseded snapshot")] } },
							{ data: { messages: [assistant("current snapshot")] } },
						],
						get_entries: [entryReply, { ...entryReply, replyGate: "old-entries", eventsBeforeReply: [{ type: "old_entries_reply" }] },
							{ ...entryReply, replyGate: "child-entries" }],
					},
				},
			});
			// A preexisting catalog destination must remain reserved during the read, even
			// though new lazy destinations are no longer published until the read succeeds.
			const childPath = writeSessionFile(session.fixture.sessions, projectPath, childName);
			const { record, target } = await session.activate(parentName);
			const rows = (await session.invoke("sessions:catalog-list", [projectId])).payload.result;
			const child = rows.find((row) => slash(row.filePath) === slash(childPath));
			assert.ok(child);
			const sse = new SseClient(`${session.baseUrl}__pideck/events?token=${encodeURIComponent(session.token)}`);
			await sse.connect(); t.after(() => sse.close());
			// A settled parent may still have an auto-compaction refresh on the wire.
			assert.equal((await session.prompt(record, "trigger compaction", "compaction")).payload.result.accepted, true);
			await waitFor(() => commandCount(session, "get_entries") === 2, 10_000, "held parent entries");
			await waitFor(() => channelEvents(sse, record.id, "agents:state").at(-1)?.status === "idle");
			const replacing = session.invoke("sessions:runtime-clone", [target]);
			await waitFor(() => commandCount(session, "clone") === 1, 10_000, "replacement RPC");

			if (identityFirst) {
				await waitFor(() => {
					const rpc = session.fake.commands();
					return rpc.slice(rpc.findIndex(({ command }) => command === "clone") + 1)
						.some(({ command }) => command === "get_state");
				}, 10_000, "child identity request");
				releaseReply(session, "old-entries");
			} else {
				// Wait for the old reply on the fake's stdout before allowing Pi to ACK.
				releaseReply(session, "old-entries");
				await waitFor(() => session.fake.readLog().some(({ kind, event }) => kind === "event" && event.type === "old_entries_reply"));
				assert.equal(commandCount(session, "get_messages"), 2, "no read during the unknown-identity interval");
				releaseReply(session, "clone");
			}

			await waitFor(() => commandCount(session, "get_entries") === 3, 10_000, "held child entries");
			assert.deepEqual((await session.invoke("sessions:runtime-list")).payload.result, []);
			const childTarget = { sessionId: child.id, agentId: target.agentId, runtimeGeneration: target.runtimeGeneration + 1 };
			assert.equal((await session.invoke("sessions:runtime-clone", [childTarget])).payload.result.ok, false);
			assert.equal((await session.invoke("sessions:runtime-activate", [child.id])).payload.result.ok, false);
			assert.equal((await session.prompt(child, "too early", "unready-prompt")).payload.result.accepted, false);
			assert.equal(commandCount(session, "clone"), 1);
			assert.equal(commandCount(session, "prompt"), 1);
			releaseReply(session, "child-entries");

			const replacement = (await replacing).payload.result;
			assert.equal(replacement.ok, true, JSON.stringify(replacement));
			assert.equal(replacement.value.targetSessionId, child.id);
			assert.equal(replacement.value.agentId, childTarget.agentId);
			assert.equal(replacement.value.runtimeGeneration, childTarget.runtimeGeneration);
			assert.equal(commandCount(session, "get_messages"), 3);
			await waitFor(() => channelEvents(sse, child.id, "agents:message").some(({ messages }) =>
				messages.some(({ text }) => text === "current snapshot")));
			for (const sessionId of [record.id, child.id]) {
				const messages = runtimeEnvelopes(sse, sessionId).filter(({ sourceChannel }) => sourceChannel === "agents:message");
				assert.ok(messages.every(({ payload }) => payload.messages.every(({ text }) => text !== "superseded snapshot")));
				if (sessionId === child.id) {
					assert.equal(messages.at(-1).runtimeGeneration, childTarget.runtimeGeneration);
					assert.ok(messages.every(({ payload }) => payload.messages.every(({ text }) => text !== "parent snapshot")));
				}
			}
			const state = await session.invoke("sessions:runtime-state", [childTarget]);
			assert.equal(state.payload.result.ok, true, "the successful replacement remains addressable");
		});
	}
});
