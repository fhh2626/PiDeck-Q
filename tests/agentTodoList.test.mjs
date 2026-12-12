import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";
import { twMerge } from "tailwind-merge";

function compile(filePath, stubs = {}) {
	const source = readFileSync(filePath, "utf8");
	const output = ts.transpileModule(source, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
			esModuleInterop: true,
			jsx: ts.JsxEmit.ReactJSX,
		},
		fileName: filePath,
	}).outputText;
	const module = { exports: {} };
	const localRequire = (specifier) => stubs[specifier] ?? {};
	vm.runInNewContext(output, {
		module,
		exports: module.exports,
		require: localRequire,
		console,
	}, { filename: filePath });
	return module.exports;
}

const todoListPath = "src/renderer/src/components/agents/todo-list.tsx";
const parserPath = "src/renderer/src/components/session/agentTodoParser.ts";

test("embedded TodoList renders completed items without a second accordion click", () => {
	const jsx = (type, props) => ({ type, props });
	const openChanges = [];
	const { TodoList } = compile(todoListPath, {
		"react/jsx-runtime": { jsx, jsxs: jsx },
		react: {
			useCallback: (fn) => fn,
			useEffect: (effect) => effect(),
			useId: () => "todo-test",
			useLayoutEffect: () => {},
			useRef: () => ({ current: null }),
			useState: (initial) => [initial, () => {}],
		},
		"motion/react": { motion: { li: "motion.li", span: "motion.span", svg: "motion.svg", circle: "motion.circle", path: "motion.path" }, AnimatePresence: "AnimatePresence", useReducedMotion: () => true },
		"lucide-react": { ChevronDown: "ChevronDown", ListTodo: "ListTodo" },
		"@/components/agents/agent-disclosure": { AgentDisclosure: "AgentDisclosure" },
		"@/components/motion/action-swap-roll": { ActionSwapRollText: "ActionSwapRollText" },
		"@/i18n": { t: (key) => key },
		"@/lib/ease": {},
		"@/lib/utils": { cn: twMerge },
	});
	const tree = TodoList({ items: [{ id: "done", title: "completed task", detail: "done today", status: "completed" }], title: "Plan", compact: true, embedded: true, defaultOpen: false, onOpenChange: (open) => openChanges.push(open) });
	assert.deepEqual(openChanges, [], "completed items must not trigger the internal collapse callback in a Popover");
	const nodes = [];
	function visit(node, into) {
		if (Array.isArray(node)) return node.forEach((child) => visit(child, into));
		if (!node || typeof node !== "object") return;
		if ("type" in node) into.push(node);
		visit(node.props?.children, into);
	}
	visit(tree, nodes);
	assert.equal(nodes.some((node) => node.type === "button"), false, "the Popover must not contain another expandable header");
	const region = nodes.find((node) => node.type === "AgentDisclosure");
	assert.equal(region?.props.open, true, "completed items remain visible even if the accordion would be closed");
	assert.equal(region?.props["aria-labelledby"], undefined, "a headerless region must not reference a missing trigger");
	assert.equal(region?.props["aria-label"], "Plan", "the embedded Plan region uses its visible chip title, not a generic TODO label");
	assert.equal(nodes.find((node) => node.type === "section")?.props["aria-label"], "Plan", "the surrounding section must not announce a conflicting generic label");
	const nonText = TodoList({ items: [], title: jsx("strong", { children: "Plan" }), embedded: true });
	const fallbackNodes = [];
	visit(nonText, fallbackNodes);
	assert.equal(fallbackNodes.find((node) => node.type === "AgentDisclosure")?.props["aria-label"], "app.todoListAriaLabel", "non-text titles fall back to the existing translated label");
	assert.equal(fallbackNodes.find((node) => node.type === "section")?.props["aria-label"], "app.todoListAriaLabel");
	// The merge must preserve both type size and status color on the rendered text.
	for (const [text, token, color] of [
		["completed task", "--text-widget-item", "text-muted-foreground/60"],
		["done today", "--text-widget-detail", "text-muted-foreground/55"],
	]) {
		const span = nodes.find((node) => node.type === "span" && node.props.children === text);
		const classes = span.props.className.split(" ");
		assert.ok(classes.includes(`text-[length:var(${token})]`), `missing size for ${text}`);
		assert.ok(classes.includes(color), `missing status color for ${text}`);
	}

	const standalone = TodoList({ items: [{ id: "done", title: "completed task", status: "completed" }], defaultOpen: false });
	const standaloneNodes = [];
	visit(standalone, standaloneNodes);
	assert.ok(standaloneNodes.some((node) => node.type === "button"), "standalone BeUI lists retain their accordion trigger");
	const standaloneRegion = standaloneNodes.find((node) => node.type === "AgentDisclosure");
	assert.equal(standaloneRegion?.props.open, false);
	assert.equal(standaloneRegion?.props["aria-labelledby"], "todo-test-trigger", "standalone lists retain their trigger as the region label");
	assert.equal(standaloneRegion?.props["aria-label"], undefined);
	assert.equal(standaloneNodes.find((node) => node.type === "section")?.props["aria-label"], "app.todoListAriaLabel");
});

function loadParser() {
	return compile(parserPath, {});
}

test("parser maps widget lines to official TodoItem status shape", () => {
	const { parseAgentTodoItems } = loadParser();
	// 旧版 pi-deck-todo 扩展输出（分组标题 + 带 #id 的条目）：parser 保持向后兼容
	const items = parseAgentTodoItems([
		"── 待办 ──",
		"☐ #1 修复登录页样式",
		"◐ #2 重构请求层",
		"── 已完成 ──",
		"☑ #3 审查 PR",
	]);
	assert.equal(items.length, 3);
	assert.equal(items[0].title, "修复登录页样式");
	assert.equal(items[0].status, "pending");
	assert.equal(items[1].title, "重构请求层");
	assert.equal(items[1].status, "in-progress");
	assert.equal(items[2].title, "审查 PR");
	assert.equal(items[2].status, "completed");
});

test("parser skips collapsed summaries, plan progress lines and section headers", () => {
	const { parseAgentTodoItems } = loadParser();
	// todo 折叠态只回一行 "2/4"
	assert.equal(parseAgentTodoItems(["2/4"]).length, 0);
	// plan 扩展首行 "计划进度 1/3" 不是列表项
	const plan = parseAgentTodoItems([
		"计划进度 1/3",
		"☑ 1. 设计 schema",
		"☐ 2. 实现迁移",
	]);
	assert.equal(plan.length, 2);
	// 标题行与空行不产生 pending 项（旧实现会误解析成列表项）
	assert.equal(parseAgentTodoItems(["── 待办 ──", "   ", ""]).length, 0);
});

test("parser strips todo #ids and plan numbering from titles", () => {
	const { parseAgentTodoItems } = loadParser();
	const todo = parseAgentTodoItems(["☐ #7 写文档"]);
	assert.equal(todo[0].title, "写文档");
	const plan = parseAgentTodoItems(["☐ 12. 发版"]);
	assert.equal(plan[0].title, "发版");
	// 只有标记没有正文的行不产生列表项
	assert.equal(parseAgentTodoItems(["☑"]).length, 0);
});

test("parser preserves insertion order for completed items (2027-01 widget contract)", () => {
	const { parseAgentTodoItems } = loadParser();
	// pi-deck-todo 扩展新输出：无分组标题，按插入顺序带 ☐/☑ 标记，完成项不沉底
	const items = parseAgentTodoItems([
		"☐ #1 设计 schema",
		"☑ #2 写文档",
		"☐ #3 补测试",
	]);
	// 完成项在原位：顺序与 widget 行一致，不做任何分组重排
	assert.equal(items.length, 3);
	assert.equal(items[0].title, "设计 schema");
	assert.equal(items[0].status, "pending");
	assert.equal(items[1].title, "写文档");
	assert.equal(items[1].status, "completed");
	assert.equal(items[2].title, "补测试");
	assert.equal(items[2].status, "pending");
	assert.equal(items[1].id, "写文档");
});

test("parser ids are stable across status toggles and line insertions", () => {
	const { parseAgentTodoItems } = loadParser();
	const pending = parseAgentTodoItems(["☐ #1 修复登录页样式", "☐ #2 补测试"]);
	const completed = parseAgentTodoItems(["☑ #1 修复登录页样式", "☐ #2 补测试"]);
	// 状态切换：id 不变（状态图标动画依赖同 key 元素）
	assert.equal(completed[0].id, pending[0].id);
	// 行插入（新任务置顶）：既有项 id 不变
	const inserted = parseAgentTodoItems(["☐ #3 新任务", "☑ #1 修复登录页样式", "☐ #2 补测试"]);
	assert.equal(inserted[1].id, completed[0].id);
	// 同标题消歧：出现两次时第二个 id 带序号，不会 key 冲突
	const dup = parseAgentTodoItems(["☐ 写文档", "☐ 写文档"]);
	assert.notEqual(dup[0].id, dup[1].id);
});
