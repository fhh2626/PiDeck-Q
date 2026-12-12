import assert from "node:assert/strict";
import test from "node:test";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

const {
	buildSidebarSessionDeleteConfirm,
	buildDraftSessionDeleteConfirm,
} = loadTsCommonJs("src/renderer/src/components/sidebar/sidebarDeleteConfirm.ts");

test("buildSidebarSessionDeleteConfirm 生产函数：无子会话、有子会话与确认执行语义", () => {
	let executed = false;
	let cleared = false;
	const mockT = (key, params) => `${key}:${JSON.stringify(params ?? {})}`;

	// 1. 无子会话
	const cfgNoChild = buildSidebarSessionDeleteConfirm({
		session: { name: "主会话", filePath: "/path/to/main.jsonl" },
		childCount: 0,
		t: mockT,
		clearConfirm: () => { cleared = true; },
		onExecuteDelete: () => { executed = true; },
	});
	assert.equal(cfgNoChild.danger, true);
	assert.match(cfgNoChild.message, /drawer\.sessionDeleteBody/);
	assert.doesNotMatch(cfgNoChild.message, /drawer\.sessionDeleteBodyWithChildren/);
	assert.equal(executed, false, "unconfirmed must not execute delete");

	// 执行确认
	cfgNoChild.onConfirm();
	assert.equal(cleared, true, "onConfirm must clear confirmation overlay");
	assert.equal(executed, true, "onConfirm must execute deletion");

	// 2. 有 3 个子会话
	const cfgWithChildren = buildSidebarSessionDeleteConfirm({
		session: { name: "带子会话的主会话", filePath: "/path/to/parent.jsonl" },
		childCount: 3,
		t: mockT,
		clearConfirm: () => {},
		onExecuteDelete: () => {},
	});
	assert.match(cfgWithChildren.message, /drawer\.sessionDeleteBodyWithChildren/);
	assert.match(cfgWithChildren.message, /"count":3/);
});

test("buildDraftSessionDeleteConfirm 生产函数：草稿确认文案与确认执行语义", () => {
	let executed = false;
	let cleared = false;
	const mockT = (key, params) => `${key}:${JSON.stringify(params ?? {})}`;

	const cfgDraft = buildDraftSessionDeleteConfirm({
		session: { title: "未命名草稿" },
		t: mockT,
		clearConfirm: () => { cleared = true; },
		onExecuteDelete: () => { executed = true; },
	});
	assert.equal(cfgDraft.danger, true);
	assert.match(cfgDraft.message, /drawer\.sessionDeleteBody/);
	assert.match(cfgDraft.message, /未命名草稿/);

	assert.equal(executed, false);
	cfgDraft.onConfirm();
	assert.equal(cleared, true);
	assert.equal(executed, true);
});
