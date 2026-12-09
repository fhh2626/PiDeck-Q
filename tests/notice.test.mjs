import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(readFileSync("src/renderer/src/utils/notice.ts", "utf8"), {
	compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function noticeHarness() {
	const shown = [];
	const records = [];
	const display = (variant) => (text, options) => shown.push({ variant, text, options });
	const toast = Object.assign(display("default"), {
		error: display("error"), warning: display("warning"), info: display("info"),
	});
	let now = 1_000;
	const exports = {};
	vm.runInNewContext(outputText, {
		exports,
		Date: { now: () => now },
		require: (id) => id === "sonner" ? { toast } : { t: (key) => key },
	}, { filename: "notice.ts" });
	exports.setToasterReady(true);
	return { ...exports, shown, records, advance: (ms) => { now += ms; } };
}

test("displayed warnings and errors report a stable source without leaking notice text", () => {
	const h = noticeHarness();
	h.setNoticeReporter((level, detail) => h.records.push({ level, detail }));
	h.showNotice("private prompt or URL?token=secret", 3000, "warning", "private job title", undefined, {
		source: "extension.notification",
	});
	h.showNotice("ordinary info", 1500, "info");
	h.showNotice("other sensitive text", 3000, "error");
	assert.equal(h.shown.length, 3);
	assert.equal(h.records.length, 2);
	assert.equal(h.records[0].level, "warn");
	assert.equal(h.records[0].detail.source, "extension.notification");
	assert.equal(h.records[1].level, "error");
	assert.doesNotMatch(JSON.stringify(h.records), /private|token=|secret|sensitive/);
});

test("identical transient runtime errors coalesce briefly without hiding distinct errors", () => {
	const h = noticeHarness();
	h.setNoticeReporter((level) => h.records.push(level));
	const options = { source: "renderer.uncaught-error", coalesceKey: "private first origin" };
	const first = h.showNotice("same error", 6000, "error", undefined, undefined, options);
	h.advance(150);
	assert.equal(h.showNotice("same error", 6000, "error", undefined, undefined, options), first);
	assert.notEqual(h.showNotice("same error", 6000, "error", undefined, undefined, {
		...options, coalesceKey: "private second origin",
	}), first);
	const unknown = { source: options.source };
	assert.notEqual(h.showNotice("unknown origin", 6000, "error", undefined, undefined, unknown),
		h.showNotice("unknown origin", 6000, "error", undefined, undefined, unknown));
	assert.equal(h.shown.length, 4);
	h.advance(7000);
	h.showNotice("same error", 6000, "error", undefined, undefined, options);
	assert.equal(h.shown.length, 5);
	assert.equal(h.records.length, 5);
});

test("persistent notices and notices with actions remain independently addressable", () => {
	const h = noticeHarness();
	const options = { source: "renderer.uncaught-error", coalesceKey: "firstOperation" };
	for (let i = 0; i < 2; i++) {
		h.showNotice("persistent", Infinity, "error", undefined, undefined, options);
		h.showNotice("actionable", 6000, "error", undefined, { action: { label: "Retry" } }, options);
	}
	assert.equal(h.shown.length, 4);
});

test("known slow-abort and extension-conflict warnings are attributed to their producers", () => {
	const bridge = readFileSync("src/renderer/src/hooks/useSessionRuntimeBridge.ts", "utf8");
	const extensions = readFileSync("src/renderer/src/config/ExtensionsTab.tsx", "utf8");
	assert.match(bridge, /notice\.i18nKey === "app\.abortSlow"\s*\? \{ source: "runtime\.abort-slow" \}/);
	assert.match(extensions, /t\("config\.extensionConflict"[\s\S]*?"warning",\s*undefined,\s*undefined,\s*\{ source: "settings\.extension-conflict" \}/);
});

test("a failed notice reporter does not block the notice", () => {
	const h = noticeHarness();
	h.setNoticeReporter(() => { throw new Error("transport unavailable"); });
	h.showNotice("remains visible", 3000, "warning");
	assert.equal(h.shown.length, 1);
});
