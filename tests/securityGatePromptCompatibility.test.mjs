import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piFixtureFileUrl } from "../scripts/pi-compatibility-fixture.mjs";
import { registerPromptExtension } from "../resources/extensions/pideck-q-change-pi-prompt/runtime.ts";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

const hint = "当前会话启用了桌面端安全管理（等级: 严格）。";
const policyStart = "Show logs, intermediate file contents, and task reports in chat by default.";

/** Register the real gate against an in-memory policy without changing the process environment. */
async function loadGate() {
	const snapshot = {
		schemaVersion: 1, enabled: true, defaultLevelId: "strict", sessionLevels: {},
		levels: [{
			id: "strict", name: "严格", description: "Test policy", toolActions: {},
			defaultAction: "deny", pathPolicy: "workspace", protectSensitivePaths: true,
			denyBashPatterns: [], denyPowerShellPatterns: [], customAllowDirs: [], denyDirs: [],
		}],
	};
	const gate = loadTsCommonJs("resources/extensions/pi-deck-security-gate.ts", {
		globals: { process: { env: { PIDECK_SECURITY_CONFIG: "fixture-policy.json" } } },
		stubs: { "node:fs": { existsSync: () => true, readFileSync: () => JSON.stringify(snapshot) } },
	});
	const handlers = new Map();
	await gate.default({ on: (name, handler) => handlers.set(name, [handler]) });
	return { path: "security-gate", handlers };
}

test("Pi's prompt hooks compose the desktop security hint and the long-output policy", async (t) => {
	const { ExtensionRunner } = await import(piFixtureFileUrl("dist/core/extensions/runner.js"));
	const { buildSystemPrompt } = await import(piFixtureFileUrl("dist/core/system-prompt.js"));
	const dir = await mkdtemp(join(tmpdir(), "pideck-security-prompt-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const gate = await loadGate();
	const optimizer = { path: "change-pi-prompt", handlers: new Map() };
	registerPromptExtension({
		on: (name, handler) => optimizer.handlers.set(name, [handler]),
		registerCommand() {},
		getAllTools: () => [],
		getActiveTools: () => ["read"],
	}, dir);
	for (const extensions of [[gate, optimizer], [optimizer, gate]]) {
		const runner = new ExtensionRunner(extensions, {}, dir);
		const errors = [];
		runner.onError((error) => errors.push(error));
		const result = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "Test" }, {
			cwd: dir, selectedTools: ["read"], toolSnippets: { read: "Read file contents" },
			appendSystemPrompt: "Keep the user's own instructions.",
		});
		assert.deepEqual(errors, []);
		const prompt = buildSystemPrompt(result.systemPromptOptions);
		assert.equal(prompt.split(hint).length - 1, 1);
		assert.ok(prompt.includes("文件读写仅限工作目录"));
		assert.ok(prompt.includes("Keep the user's own instructions."));
		assert.equal(prompt.split(policyStart).length - 1, 1);
	}
});

test("security hint still appends to a full prompt on legacy hosts", async () => {
	const gate = await loadGate();
	const [handler] = gate.handlers.get("before_agent_start");
	const custom = "A custom prompt on a host without mutable prompt sections.";
	const result = await handler({}, { getSystemPrompt: () => custom });
	assert.ok(result.systemPrompt.startsWith(`${custom}\n\n${hint}`));
});
