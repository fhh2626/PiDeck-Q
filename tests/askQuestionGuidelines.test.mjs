/**
 * ask_question 扩展的 promptGuidelines 守护测试。
 *
 * guidelines 是工具元数据的一部分，会经 change-pi-prompt 注入 system prompt 的
 * 「Additional tool and extension guidance」节。本测试断言关键规则存在且顺序正确，
 * 防止未来误删或改坏导致模型收不到指令。
 *
 * 测行为不测实现：从公开的工具注册接口断言 guidelines 内容，不断言内部私有函数。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

function loadExtension() {
	const mod = loadTsCommonJs("resources/extensions/pideck-q-ask-question.ts", {
		stubs: {
			"@earendil-works/pi-ai": { StringEnum: (values) => ({ enum: values }) },
			"typebox": { Type: new Proxy({}, { get: (_t, key) => (...args) => ({ [key]: args }) }) },
		},
	});
	const tools = [];
	mod.default({
		registerTool: (d) => tools.push(d),
		registerCommand: () => {},
		on: () => {},
		getAllTools: () => tools,
	});
	return tools;
}

// 用户选定的长输出策略文案，逐字锁定，防止语义被悄悄改坏。
const LONG_OUTPUT_RULE = "Output logs, intermediate files, and task reports in chat by default. When the content is too long to display, ask the user via `ask_question` whether to print it or save it in the current directory; never write to other system directories.";

test("ask_question registers with the long-output policy at the expected position", () => {
	const tools = loadExtension();
	const ask = tools.find((t) => t.name === "ask_question");
	assert.ok(ask, "ask_question tool should be registered");
	const guidelines = ask.promptGuidelines;
	assert.ok(Array.isArray(guidelines) && guidelines.length > 0, "guidelines should be a non-empty array");

	// 第一条是 IMPORTANT RULE（用户输入必须用 ask_question）
	assert.match(guidelines[0], /IMPORTANT RULE.*ask_question/i);

	// 第二条是长输出策略，逐字比对，任何增删改都会触发失败
	assert.equal(guidelines[1], LONG_OUTPUT_RULE, "long-output policy must match the user-approved wording exactly");

	// 第三条开始是原有的类型选择规则
	assert.match(guidelines[2], /Use type:select/i);
});

test("ask_question guidelines preserve all original type-specific rules", () => {
	const tools = loadExtension();
	const ask = tools.find((t) => t.name === "ask_question");
	const guidelines = ask.promptGuidelines.join("\n");

	// 验证所有原有的类型规则仍然存在（按顺序）
	assert.match(guidelines, /Use type:select with options/i);
	assert.match(guidelines, /Use type:confirm when you need a yes\/no decision/i);
	assert.match(guidelines, /Use type:input for short free-text responses/i);
	assert.match(guidelines, /For multiple related questions, pass a questions array/i);
	assert.match(guidelines, /Set allowOther:false on a select question/i);
	assert.match(guidelines, /For batch questions, set review:true/i);
});

test("ask_question tool description remains unchanged", () => {
	const tools = loadExtension();
	const ask = tools.find((t) => t.name === "ask_question");
	assert.equal(ask.label, "Ask Question");
	assert.match(ask.description, /Ask the user to provide input, make a selection, or confirm an action/i);
	assert.match(ask.promptSnippet, /Ask the user a question/i);
});