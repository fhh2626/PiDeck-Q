import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

function loadTsModule(path, fileName, requireStub) {
  const output = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(output, {
    module,
    exports: module.exports,
    JSON,
    Object,
    Set,
    Map,
    require: requireStub,
  }, { filename: fileName });
  return module.exports;
}

function loadExpandedProjectsModule() {
  return loadTsModule(
    "src/renderer/src/utils/sidebarExpandedProjects.ts",
    "sidebarExpandedProjects.ts",
    (specifier) => {
      throw new Error(`Unexpected import: ${specifier}`);
    },
  );
}

function loadControllerModule() {
  return loadTsModule(
    "src/renderer/src/hooks/useSidebarController.ts",
    "useSidebarController.ts",
    (specifier) => {
      if (specifier === "react") return {};
      if (specifier === "jotai") return {};
      if (specifier === "../atoms") return {};
      if (specifier === "../utils/sidebarExpandedProjects") return loadExpandedProjectsModule();
      throw new Error(`Unexpected import: ${specifier}`);
    },
  );
}

test("source filters preserve all sources until the user narrows a project", () => {
  const { filterSidebarSessions, serializeSidebarSourceFilters, readSidebarSourceFilters } = loadControllerModule();
  const sessions = [{ source: "pi" }, { source: "codex" }, { source: "claude" }];
  assert.equal(filterSidebarSessions(sessions, null).length, 3);
  assert.deepEqual(
    filterSidebarSessions(sessions, new Set(["codex"])),
    [{ source: "codex" }],
  );
  const saved = new Map();
  const storage = { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  storage.setItem("pideck-session-source-filter", serializeSidebarSourceFilters({ project: new Set(["pi", "codex"]) }));
  assert.deepEqual([...readSidebarSourceFilters(storage).project], ["pi", "codex"]);
});

test("runtime context authorization uses the record binding instead of a same-path agent", () => {
  const { getBoundSidebarRuntimeAgent } = loadControllerModule();
  const catalog = {
    runtimeBySessionId: {
      "session-a": { agentId: "stale", status: "running" },
      "session-b": { agentId: "detached", status: "detached" },
      "session-c": { agentId: "live", status: "running" },
    },
    agents: [
      { id: "stale", status: "closed", sessionPath: "C:/same.jsonl" },
      { id: "same-path-but-unbound", status: "running", sessionPath: "C:/same.jsonl" },
      { id: "detached", status: "running", sessionPath: "C:/other.jsonl" },
      { id: "live", status: "running", sessionPath: "C:/live.jsonl" },
    ],
  };
  assert.equal(getBoundSidebarRuntimeAgent(catalog, "session-a"), undefined);
  assert.equal(getBoundSidebarRuntimeAgent(catalog, "session-b"), undefined);
  assert.equal(getBoundSidebarRuntimeAgent(catalog, "session-c").id, "live");
});

test("interrupted error runtimes stay closeable instead of falling back to delete-only", () => {
  const { getBoundSidebarRuntimeAgent, hasLiveSidebarRuntime } = loadControllerModule();
  assert.equal(hasLiveSidebarRuntime({ agentId: "broken", status: "error" }), true);
  assert.equal(hasLiveSidebarRuntime({ agentId: "gone", status: "closed" }), false);
  assert.equal(hasLiveSidebarRuntime({ agentId: "gone", status: "detached" }), false);
  const catalog = {
    runtimeBySessionId: {
      "session-error": { agentId: "broken", status: "error" },
      "session-closed": { agentId: "gone", status: "closed" },
    },
    agents: [
      { id: "broken", status: "error", sessionPath: "C:/broken.jsonl" },
      { id: "gone", status: "closed", sessionPath: "C:/gone.jsonl" },
    ],
  };
  assert.equal(getBoundSidebarRuntimeAgent(catalog, "session-error").id, "broken");
  assert.equal(getBoundSidebarRuntimeAgent(catalog, "session-closed"), undefined);
});

test("request gate rejects stale menu results after a newer request or close", () => {
  const { createSidebarRequestGate } = loadControllerModule();
  const gate = createSidebarRequestGate();
  const menuA = gate.beginMenu();
  const menuB = gate.beginMenu();
  assert.equal(gate.isCurrentMenu(menuA), false);
  assert.equal(gate.isCurrentMenu(menuB), true);
  gate.cancelMenu();
  assert.equal(gate.isCurrentMenu(menuB), false);
});
