import assert from "node:assert/strict";
import test from "node:test";
import { hangingFetch, loadNativeTransport, okJsonResponse } from "./helpers/l1b_nativeTransportHarness.mjs";

const BASE_URL = "http://127.0.0.1:1234/";
/** 与生产 NATIVE_READ_RPC_TIMEOUT_MS 对应；只读 RPC 的截止时间是用户可感知的契约。 */
const READ_TIMEOUT_MS = 60_000;
const WINDOW_VISIBILITY_TIMEOUT_MS = 5_000;

/** 使用常规截止时间的只读通道；短截止时间的通道单独断言。 */
const READONLY_CHANNEL_KEYS = [
	"projectsList",
	"sessionsCatalogList",
	"sessionsCatalogListArchived",
	"sessionsCatalogReadMessages",
	"sessionsCatalogReadMessagePage",
	"sessionsCatalogReadProcessEvents",
	"sessionsCatalogReadReferenceMessages",
	"sessionsCatalogReadMessageFullText",
	"filesList",
	"filesReadContent",
	"filesReadBase64",
	"filesReadBase64External",
];

function createTransport(harness) {
	const transport = new harness.NativeDesktopTransport(BASE_URL, "secret");
	return transport;
}

const CATCHUP_DELAY_MS = 400;
const HEARTBEAT_INTERVAL_MS = 3_000;
const RECOVERY_GRACE_MS = 5_000;
const GENERATION = "generation-a";

function createStalledEventRecovery() {
	let now = 10_000;
	const harness = loadNativeTransport({ now: () => now });
	const transport = new harness.NativeDesktopTransport(BASE_URL, "secret", { initialEventSeq: 10 });
	const emit = (source, seq, channel, ...args) => source.onmessage({
		lastEventId: String(seq), data: JSON.stringify({ channel, args }),
	});
	const heartbeat = () => transport.handleHeartbeat({ eventSeq: 13, eventSourceGeneration: GENERATION });
	const tickCatchup = () => {
		now += CATCHUP_DELAY_MS;
		const [timer] = harness.pendingTimers(CATCHUP_DELAY_MS);
		assert.ok(timer, "expected a scheduled catch-up check");
		harness.fireTimer(timer);
	};
	emit(harness.eventSources[0], 11, "native.eventChannelReady", { eventSeq: 11, eventSourceGeneration: GENERATION });
	transport.activateAfter(10);
	const advance = (ms) => { now += ms; };
	return { harness, transport, emit, heartbeat, tickCatchup, advance };
}

test("a later heartbeat does not tear down a fresh SSE replay before its first complete frame", () => {
	const { harness, transport, emit, heartbeat, tickCatchup, advance } = createStalledEventRecovery();
	const seen = [];
	const channel = harness.ipcChannels.sessionsRuntimeEvent;
	transport.subscribe(channel, (event) => seen.push(event));
	try {
		advance(2 * HEARTBEAT_INTERVAL_MS); // The old cursor has stopped advancing.
		heartbeat();
		tickCatchup();
		const [original, replay] = harness.eventSources;
		assert.equal(original.closed, true);
		assert.ok(replay);
		const replayUrl = new URL(replay.url);
		assert.equal(replayUrl.searchParams.get("lastEventId"), "11");
		assert.equal(replayUrl.searchParams.get("token"), "secret");

		advance(HEARTBEAT_INTERVAL_MS - CATCHUP_DELAY_MS);
		heartbeat();
		tickCatchup();
		assert.equal(replay.closed, false, "the replacement must have time to finish its first large frame");
		emit(replay, 12, channel, { order: 12 });
		emit(replay, 13, channel, { order: 13 });
		emit(replay, 13, "native.eventChannelReady", { eventSeq: 13, eventSourceGeneration: GENERATION });
		assert.deepEqual(seen.map((event) => event.order), [12, 13]);
		assert.equal(transport.getLastEventSeq(), 13);
		assert.equal(harness.pendingTimers(CATCHUP_DELAY_MS).length, 0);
		assert.equal(harness.eventSources.length, 2);
	} finally {
		transport.dispose();
	}
});

test("a replacement SSE replay that makes no progress is retried after a bounded grace", () => {
	const { harness, transport, heartbeat, tickCatchup, advance } = createStalledEventRecovery();
	try {
		advance(2 * HEARTBEAT_INTERVAL_MS);
		heartbeat();
		tickCatchup();
		const replay = harness.eventSources[1];
		assert.ok(replay);

		advance(HEARTBEAT_INTERVAL_MS - CATCHUP_DELAY_MS);
		heartbeat();
		for (let elapsed = HEARTBEAT_INTERVAL_MS; elapsed < RECOVERY_GRACE_MS; elapsed += CATCHUP_DELAY_MS) {
			tickCatchup();
			assert.equal(replay.closed, false, `replay was closed after only ${elapsed} ms`);
		}
		tickCatchup();
		assert.equal(replay.closed, true);
		assert.equal(harness.eventSources.length, 3);
		assert.equal(new URL(harness.eventSources[2].url).searchParams.get("lastEventId"), "11");
	} finally {
		transport.dispose();
	}
});

test("automatic EventSource replay survives a lagging heartbeat before its first frame", () => {
	const { harness, transport, emit, heartbeat, tickCatchup, advance } = createStalledEventRecovery();
	try {
		const [source] = harness.eventSources;
		advance(6_000);
		source.readyState = 0;
		source.onerror();
		advance(3_000);
		source.readyState = 1;
		source.onopen?.();
		heartbeat();
		tickCatchup();
		assert.equal(source.closed, false);
		emit(source, 13, "native.eventChannelReady", { eventSeq: 13 });
		assert.equal(transport.getLastEventSeq(), 13);
	} finally {
		transport.dispose();
	}
});

test("an unchanged replay cursor gets a longer but bounded next attempt", () => {
	const { harness, transport, emit, heartbeat, tickCatchup, advance } = createStalledEventRecovery();
	try {
		advance(6_000);
		heartbeat();
		tickCatchup();
		const first = harness.eventSources[1];
		advance(5_000);
		heartbeat();
		tickCatchup();
		assert.equal(first.closed, true);
		const second = harness.eventSources[2];
		assert.equal(new URL(second.url).searchParams.get("lastEventId"), "11");
		advance(6_000);
		heartbeat();
		tickCatchup();
		assert.equal(second.closed, false, "a valid first frame can take longer than the initial grace");
		emit(second, 13, "native.eventChannelReady", { eventSeq: 13 });
		assert.equal(transport.getLastEventSeq(), 13);
	} finally {
		transport.dispose();
	}
});

test("startup fallback retries and reports health even with a matching heartbeat cursor", async () => {
	let now = 10_000;
	const harness = loadNativeTransport({ now: () => now });
	const health = [];
	const transport = new harness.NativeDesktopTransport(BASE_URL, "secret", {
		initialEventSeq: 11, initialEventSourceGeneration: GENERATION,
		onEventChannelHealthChange: (healthy) => health.push(healthy),
	});
	try {
		harness.fireTimer(harness.pendingTimers(8_000)[0]);
		await assert.rejects(transport.ready(), /timed out/);
		transport.reconnect(); // Boot fallback.
		const fallback = harness.eventSources[1];
		fallback.onopen?.(); // HTTP open isn't the application ready marker.
		transport.handleHeartbeat({ eventSeq: 11, eventSourceGeneration: GENERATION });
		const [deadline] = harness.pendingTimers(8_000);
		assert.ok(deadline, "fallback needs an independent ready deadline");
		now += 8_000;
		harness.fireTimer(deadline);
		assert.equal(fallback.closed, true);
		assert.deepEqual(health, [false]);
		harness.eventSources[2].onmessage({ lastEventId: "11", data: JSON.stringify({ channel: "native.eventChannelReady", args: [] }) });
		assert.deepEqual(health, [false, true]);
		assert.equal(harness.timers.filter((timer) => !timer.cleared && !timer.fired).length, 0);
	} finally {
		transport.dispose();
	}
});

test("bounded read RPC aborts the in-flight fetch and reports a timeout naming the channel", async () => {
	const harness = loadNativeTransport();
	harness.setFetch(hangingFetch());
	const transport = createTransport(harness);
	const channel = harness.ipcChannels.sessionsCatalogList;

	const pending = transport.invoke(channel, "p1");
	const [deadline] = harness.pendingTimers(READ_TIMEOUT_MS);
	assert.ok(deadline, "read RPC must arm a 60s deadline");
	assert.equal(harness.fetchCalls[0].init.signal.aborted, false);

	harness.fireTimer(deadline);
	assert.equal(harness.fetchCalls[0].init.signal.aborted, true, "deadline must abort the request");
	await assert.rejects(pending, new RegExp(`Native RPC timed out after ${READ_TIMEOUT_MS}ms: ${channel}`));
	transport.dispose();
});

test("window visibility RPC aborts an unresponsive request after its short deadline", async () => {
	const harness = loadNativeTransport();
	harness.setFetch(hangingFetch());
	const transport = createTransport(harness);
	const channel = harness.ipcChannels.appWindowIsVisible;

	const pending = transport.invoke(channel);
	const [deadline] = harness.pendingTimers(WINDOW_VISIBILITY_TIMEOUT_MS);
	assert.ok(deadline, "visibility recovery must not wait on a hung request");
	harness.fireTimer(deadline);
	assert.equal(harness.fetchCalls[0].init.signal.aborted, true);
	await assert.rejects(pending, new RegExp(`Native RPC timed out after ${WINDOW_VISIBILITY_TIMEOUT_MS}ms: ${channel}`));
	transport.dispose();
});

test("bounded RPC clears its deadline timer after a successful response", async () => {
	const harness = loadNativeTransport();
	harness.setFetch(async () => okJsonResponse(["x"]));
	const transport = createTransport(harness);

	const result = await transport.invoke(harness.ipcChannels.projectsList);
	assert.deepEqual(Array.from(result), ["x"]);
	const deadlines = harness.timers.filter((t) => t.ms === READ_TIMEOUT_MS);
	assert.equal(deadlines.length, 1);
	assert.equal(deadlines[0].cleared, true, "finished call must not leave a live deadline timer");
	transport.dispose();
});

test("bounded RPC clears its deadline timer when the request fails", async () => {
	const harness = loadNativeTransport();
	harness.setFetch(async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: { message: "boom" } }) }));
	const transport = createTransport(harness);

	await assert.rejects(transport.invoke(harness.ipcChannels.filesList, "/x"), /boom/);
	const deadlines = harness.timers.filter((t) => t.ms === READ_TIMEOUT_MS);
	assert.equal(deadlines.length, 1);
	assert.equal(deadlines[0].cleared, true);
	transport.dispose();
});

test("non-timeout failures keep their own error instead of a timeout message", async () => {
	const harness = loadNativeTransport();
	harness.setFetch(async () => {
		throw new Error("connection refused");
	});
	const transport = createTransport(harness);
	await assert.rejects(transport.invoke(harness.ipcChannels.projectsList), /connection refused/);
	transport.dispose();
});

test("mutating RPC is never bounded: no deadline timer, no abort", async () => {
	const harness = loadNativeTransport();
	harness.setFetch(async () => okJsonResponse(true));
	const transport = createTransport(harness);

	await transport.invoke(harness.ipcChannels.sessionsCatalogDelete, "s1");
	assert.equal(harness.timers.filter((t) => t.ms === READ_TIMEOUT_MS).length, 0);
	assert.equal(harness.fetchCalls[0].init.signal.aborted, false);
	transport.dispose();
});

test("nativeRpcTimeoutMs bounds exactly the explicit read-only allowlist", () => {
	const harness = loadNativeTransport();
	for (const key of READONLY_CHANNEL_KEYS) {
		const channel = harness.ipcChannels[key];
		assert.equal(typeof channel, "string", `unknown channel key ${key}`);
		assert.equal(harness.nativeRpcTimeoutMs(channel), READ_TIMEOUT_MS, key);
	}
	assert.equal(
		harness.nativeRpcTimeoutMs(harness.ipcChannels.nativeClipboardSnapshot),
		harness.NATIVE_CLIPBOARD_SNAPSHOT_TIMEOUT_MS,
	);
	assert.equal(harness.NATIVE_CLIPBOARD_SNAPSHOT_TIMEOUT_MS, 5_000);
	assert.equal(harness.nativeRpcTimeoutMs(harness.ipcChannels.appWindowIsVisible), WINDOW_VISIBILITY_TIMEOUT_MS);
});

test("only allowlisted channels are bounded; every other channel in the contract stays unbounded", () => {
	// 遍历全部 IPC 通道而不只是同前缀的几条：把一个写操作（如 projects:remove）加进只读超时白名单，
	// 会让本地 abort 把“结果不明的变更”报成普通失败，必须在这里被发现。
	const harness = loadNativeTransport();
	const bounded = new Map([
		...READONLY_CHANNEL_KEYS.map((key) => [harness.ipcChannels[key], READ_TIMEOUT_MS]),
		[harness.ipcChannels.nativeClipboardSnapshot, harness.NATIVE_CLIPBOARD_SNAPSHOT_TIMEOUT_MS],
		[harness.ipcChannels.appWindowIsVisible, WINDOW_VISIBILITY_TIMEOUT_MS],
	]);
	const channels = Object.values(harness.ipcChannels);
	assert.ok(channels.length > 50, "the contract should contain the full channel set");
	for (const channel of channels) {
		assert.equal(
			harness.nativeRpcTimeoutMs(channel),
			bounded.get(channel),
			`${channel} must ${bounded.has(channel) ? "be bounded" : "stay unbounded"}`,
		);
	}
	assert.equal(harness.nativeRpcTimeoutMs("unknown:channel"), undefined);
});