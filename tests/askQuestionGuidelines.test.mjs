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

test("ask_question does not register a long-output policy", () => {
	const ask = loadExtension().find((tool) => tool.name === "ask_question");
	assert.ok(ask, "ask_question tool should be registered");
	assert.doesNotMatch(ask.promptGuidelines.join("\n"), /logs, intermediate file.*task reports/i);
});

test("ask_question guidelines preserve all original type-specific rules", () => {
	const tools = loadExtension();
	const ask = tools.find((t) => t.name === "ask_question");
	const guidelines = ask.promptGuidelines.join("\n");

	// 验证原有的类型规则仍然存在。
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