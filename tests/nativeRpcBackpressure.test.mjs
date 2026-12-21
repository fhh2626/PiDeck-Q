import assert from "node:assert/strict";
import test from "node:test";
import { loadNativeTransport, okJsonResponse } from "./helpers/l1b_nativeTransportHarness.mjs";

/** Keep the HTTP response body pending, even after fetch has returned its headers. */
function slowServer(t) {
	const harness = loadNativeTransport();
	const transport = new harness.NativeDesktopTransport("http://127.0.0.1:1234/", "test");
	t.after(() => transport.dispose());
	const requests = [];
	harness.setFetch(async (_, init) => {
		const { channel, args } = JSON.parse(init.body);
		const { promise, resolve, reject } = Promise.withResolvers();
		requests.push({ channel, id: args[0], finish: (result = args[0]) => resolve(okJsonResponse(result).json()), reject });
		return { ok: true, status: 200, json: () => promise };
	});
	const read = (id) => transport.invoke(harness.ipcChannels.sessionsCatalogReadMessagePage, id);
	return { harness, transport, requests, read, ipc: harness.ipcChannels };
}

test("slow history reads leave room for sending, stopping, SSE and a heartbeat on six HTTP/1.1 connections", async (t) => {
	const { transport, requests, read, ipc } = slowServer(t);
	const reads = [1, 2, 3, 4, 5].map(read);
	await new Promise(setImmediate);
	assert.deepEqual(requests.map(r => r.id), [1, 2]);
	const send = transport.invoke(ipc.sessionsSendPrompt, "send");
	const stop = transport.invoke(ipc.sessionsRuntimeAbort, "abort");
	const reply = transport.invoke(ipc.sessionsUiResponse, "reply");
	assert.deepEqual(requests.map(r => r.id), [1, 2, "send", "abort"]);
	requests[3].finish();
	await stop;
	assert.equal(requests[4].id, "reply");
	requests[4].finish();
	requests[2].finish();
	await Promise.all([send, reply]);
	for (const [index, pending] of reads.entries()) {
		requests.find(r => r.id === index + 1).finish();
		assert.equal(await pending, index + 1);
	}
	assert.deepEqual(requests.map(r => r.id), [1, 2, "send", "abort", "reply", 3, 4, 5]);
});

for (const key of ["nativeClipboardSnapshot", "appWindowIsVisible", "stopAgent"]) {
	test(`${key} uses the free fourth slot during slow history and Git work without exceeding the RPC limit`, async (t) => {
		const { harness, transport, requests, read, ipc } = slowServer(t);
		const busy = [read(1), read(2), transport.invoke(ipc.gitFetch, "project")];
		const priority = key === "stopAgent" ? transport.invoke(ipc.stopAgent, "agent") : transport.invoke(ipc[key]);
		const stop = transport.invoke(ipc.sessionsRuntimeStop, "session");
		const completed = Promise.allSettled([...busy, priority, stop]);
		assert.equal(requests.length, 4);
		assert.equal(requests[3].channel, ipc[key]);
		requests[3].finish();
		await priority;
		assert.equal(harness.pendingTimers(5_000).length, 0);
		assert.equal(requests[4].channel, ipc.sessionsRuntimeStop);
		for (const request of [requests[0], requests[1], requests[2], requests[4]]) request.finish();
		for (const result of await completed) assert.equal(result.status, "fulfilled");
	});
}

const target = { sessionId: "A", agentId: "agent-A", runtimeGeneration: 1 };
const prompt = { sessionId: "A", requestId: "request-A", message: "hello" };

for (const key of ["sessionsRuntimeStop", "sessionsRuntimeAbort", "stopAgent"]) {
	test(`${key} cannot leave an earlier queued prompt to reactivate a stopped session`, async (t) => {
		const { transport, requests, read, ipc } = slowServer(t);
		if (key === "stopAgent") {
			const metrics = transport.invoke(ipc.processMetrics);
			requests.shift().finish({ agents: [target] });
			await metrics;
		}
		const busy = [read(1), read(2), transport.invoke(ipc.gitFetch, "project")];
		const send = transport.invoke(ipc.sessionsSendPrompt, prompt);
		const warm = transport.invoke(ipc.sessionsRuntimeActivate, target.sessionId);
		const other = transport.invoke(ipc.sessionsSendPrompt, { ...prompt, sessionId: "B" });
		const stop = transport.invoke(ipc[key], key === "stopAgent" ? target.agentId : target);
		const results = Promise.allSettled([send, warm, other, ...busy]);
		assert.equal(requests[3].channel, ipc[key]);
		requests[2].finish();
		await busy[2];
		assert.equal(requests[4].id.sessionId, "B", "only unrelated work may pass the pending stop");
		requests[3].finish(key === "stopAgent" ? null : { ok: true });
		await stop;
		for (const i of [0, 1, 4]) requests[i].finish();
		const [sent, activated] = await results;
		assert.equal(sent.value.delivery, "rejected");
		assert.equal(sent.value.accepted, false);
		assert.equal(sent.value.requestId, prompt.requestId);
		assert.equal(activated.value.ok, false);
		assert.equal(requests.length, 5);
	});
}

test("a stale stop that the backend rejects does not discard the queued prompt", async (t) => {
	const { transport, requests, read, ipc } = slowServer(t);
	const busy = [read(1), read(2), transport.invoke(ipc.gitFetch, "project")];
	const send = transport.invoke(ipc.sessionsSendPrompt, prompt);
	const stop = transport.invoke(ipc.sessionsRuntimeStop, target);
	requests[2].finish();
	await busy[2];
	assert.equal(requests.length, 4);
	requests[3].finish({ ok: false, error: { code: "SESSION_RUNTIME_CHANGED" } });
	await stop;
	assert.equal(requests[4].id.requestId, prompt.requestId);
	requests[4].finish({ accepted: true });
	assert.equal((await send).accepted, true);
	for (const i of [0, 1]) requests[i].finish();
	await Promise.all(busy);
});

test("a queued read keeps its original deadline and never reaches the server after timeout", async (t) => {
	const { harness, requests, read } = slowServer(t);
	const first = read(1), second = read(2), expired = read(3), next = read(4);
	harness.fireTimer(harness.pendingTimers(60_000)[2]);
	assert.equal(requests.length, 2);
	await assert.rejects(expired, /timed out after 60000ms/);
	requests[0].reject(new Error("disconnected"));
	await assert.rejects(first, /non-JSON response/);
	assert.deepEqual(requests.map(r => r.id), [1, 2, 4]);
	requests[1].finish();
	requests[2].finish();
	await Promise.all([second, next]);
	assert.equal(harness.pendingTimers(60_000).length, 0);
});

test("dispose rejects queued work without sending it or replaying in-flight mutations", async (t) => {
	const { transport, requests, ipc } = slowServer(t);
	const sends = [1, 2, 3, 4].map(id => transport.invoke(ipc.sessionsSendPrompt, id));
	transport.dispose();
	assert.equal(requests.length, 3);
	await assert.rejects(sends.pop(), /disposed/);
	for (const request of requests) request.finish();
	assert.deepEqual(await Promise.all(sends), [1, 2, 3]);
	assert.equal(requests.length, 3);
});
