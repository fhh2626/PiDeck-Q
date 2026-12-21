import assert from "node:assert/strict";
import test from "node:test";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

/** Reuse a ready anonymous runtime and control only the send acknowledgement. */
function setup(result) {
	const notices = [];
	const session = Symbol("session");
	const noop = () => {};
	const { useAskPanel } = loadTsCommonJs("src/renderer/src/hooks/useAskPanel.ts", { stubs: {
		react: { useCallback: fn => fn },
		jotai: {
			useAtom: atom => [atom === session ? "anon" : false, noop],
			useStore: () => ({ get: () => ({ status: "idle" }) }),
		},
		"../atoms/ask-panel-atoms": { askPanelSessionIdAtom: session },
		"../atoms/session-atoms": {},
		"../atoms/session-selectors": { sessionRuntimeBySessionIdAtomFamily: id => id },
		"../desktopApi": { desktopApi: { sessions: { sendPrompt: async () => result } } },
		"../utils/notice": { showNotice: message => notices.push(message) },
		"../i18n": { translateI18nDescriptor: (value, fallback) => value.i18nKey ?? fallback },
	} });
	return { panel: useAskPanel(), notices };
}

test("a stopped parallel ask reports definite rejection and requests draft recovery", async () => {
	const { panel, notices } = setup({ accepted: false, delivery: "rejected", i18nKey: "app.sessionSendCancelled", error: "stopped" });
	let restored = false;
	assert.equal(await panel.sendToAsk("project", "question", () => { restored = true; }), false);
	assert.deepEqual(notices, ["app.sessionSendCancelled"]);
	assert.equal(restored, true);
});

for (const accepted of [false, true]) {
	test(`parallel ask does not restore a ${accepted ? "delivered" : "possibly delivered"} prompt`, async () => {
		const { panel, notices } = setup(accepted ? { accepted } : { accepted, delivery: "unknown", error: "unknown" });
		let restored = false;
		assert.equal(await panel.sendToAsk("project", "question", () => { restored = true; }), accepted);
		assert.equal(restored, false);
		assert.deepEqual(notices, accepted ? [] : ["unknown"]);
	});
}
