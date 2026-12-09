import assert from "node:assert/strict";
import test from "node:test";
import { createStore } from "jotai/vanilla";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

const retention = loadTsCommonJs("src/renderer/src/atoms/session-message-cache-retention.ts");
const atoms = loadTsCommonJs("src/renderer/src/atoms/session-atoms.ts", {
	stubs: { "./session-message-cache-retention": retention },
});
const { setSessionTimelineMountedAtom, retainSessionMessageCacheIds } = retention;
const { SESSION_MESSAGE_CACHE_LIMIT: limit, cacheSessionMessagesAtom, sessionMessagesCacheAtom, sessionMessageLruAtom } = atoms;

function write(store, id) {
	store.set(cacheSessionMessagesAtom, {
		sessionId: id, source: "disk",
		messages: [{ id: `${id}-q`, role: "user", text: "Fixture question", timestamp: 1 }],
	});
}

function mount(store, id) {
	store.set(setSessionTimelineMountedAtom, { sessionId: id, mounted: true });
	return () => store.set(setSessionTimelineMountedAtom, { sessionId: id, mounted: false });
}

function fill(store, prefix) {
	for (let i = 0; i < limit; i++) write(store, `${prefix}-${i}`);
}

test("mounted entries share the cache budget with the most recent unmounted sessions", () => {
	const store = createStore();
	write(store, "foreground");
	write(store, "split");
	mount(store, "foreground");
	mount(store, "split");
	fill(store, "background");
	const lru = store.get(sessionMessageLruAtom);
	assert.deepEqual([...lru], ["background-7", "background-6", "background-5", "background-4", "background-3", "background-2", "split", "foreground"]);
	assert.equal(Object.keys(store.get(sessionMessagesCacheAtom)).length, limit);
});

test("closing one view does not evict a shared session until its last view unmounts", () => {
	const store = createStore();
	write(store, "shared");
	const unmountPane = mount(store, "shared");
	const unmountPreview = mount(store, "shared");
	unmountPreview();
	fill(store, "with-pane");
	assert.ok(store.get(sessionMessagesCacheAtom).shared);
	unmountPane();
	write(store, "after-unmount");
	assert.equal(store.get(sessionMessagesCacheAtom).shared, undefined);
});

test("cache protection is scoped to the Jotai store", () => {
	const visibleStore = createStore();
	const otherStore = createStore();
	mount(visibleStore, "shared");
	write(otherStore, "shared");
	fill(otherStore, "background");
	assert.equal(otherStore.get(sessionMessagesCacheAtom).shared, undefined);
});

test("a mounted session without a cache entry does not reserve an unused slot", () => {
	const recent = ["a", "b", "c"];
	assert.deepEqual([...retainSessionMessageCacheIds(recent, new Map([["cold", 1]]), 2)], ["a", "b"]);
});
