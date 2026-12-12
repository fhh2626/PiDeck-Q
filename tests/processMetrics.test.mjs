import assert from "node:assert/strict";
import test from "node:test";
import { formatBytes, formatMb } from "../src/shared/formatBytes.ts";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

test("formatBytes: human readable units", () => {
	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(512), "512 B");
	assert.equal(formatBytes(1024), "1.0 KB");
	assert.equal(formatBytes(1048576), "1.0 MB");
	assert.equal(formatBytes(1073741824), "1.00 GB");
	assert.equal(formatBytes(-1), "-");
	assert.equal(formatBytes(Number.NaN), "-");
});

test("formatMb: fixed MB unit for process monitor", () => {
	assert.equal(formatMb(0), "0.0 MB");
	assert.equal(formatMb(1048576), "1.0 MB");
	assert.equal(formatMb(524288), "0.5 MB");
	assert.equal(formatMb(123456789), "117.7 MB");
	assert.equal(formatMb(-1), "-");
	assert.equal(formatMb(Number.NaN), "-");
});

test("process monitor resolves translated labels in both locales", () => {
	const { zhCN } = loadTsCommonJs("src/renderer/src/i18n/rendererCopy.zh-CN.ts");
	const { enUS } = loadTsCommonJs("src/renderer/src/i18n/rendererCopy.en-US.ts");
	const { setI18nLocale, t } = loadTsCommonJs("src/renderer/src/i18n.ts", {
		stubs: { "./i18n/rendererCopy.zh-CN": { zhCN }, "./i18n/rendererCopy.en-US": { enUS } },
	});
	const keys = [
		"settings.tabs.process",
		"config.process.refresh",
		"config.process.agentCount",
		"config.process.agentTotal",
		"config.process.sampledAt",
		"config.process.agentSection",
		"config.process.empty",
		"config.process.loadFailed",
		"config.process.column.memory",
		"config.process.column.agentId",
		"config.process.column.session",
		"config.process.column.action",
		"config.process.stop",
		"config.process.stopConfirm",
		"config.process.stopped",
		"config.process.stopFailed",
	];
	for (const [locale, dictionary] of [["zh-CN", zhCN], ["en-US", enUS]]) {
		setI18nLocale(locale);
		for (const key of keys) {
			// t() falls back to English when the selected translation is absent.
			assert.ok(dictionary[key]?.trim(), `${locale} missing ${key}`);
			assert.equal(t(key), dictionary[key], `${locale} incorrect ${key}`);
		}
	}
});
