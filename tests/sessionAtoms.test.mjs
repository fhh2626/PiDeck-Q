import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";
import { createStore } from "jotai/vanilla";

const nodeRequire = createRequire(import.meta.url);

function compileModule(filePath, imports = {}) {
  const source = readFileSync(filePath, "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: filePath,
  }).outputText;
  const module = { exports: {} };
  const localRequire = (specifier) => imports[specifier] ?? nodeRequire(specifier);
  vm.runInNewContext(output, {
    module,
    exports: module.exports,
    require: localRequire,
    console,
    Date,
    Set,
  }, { filename: filePath });
  return module.exports;
}

function loadAtoms() {
  const runtimeState = compileModule("src/renderer/src/utils/agentRuntimeState.ts");
  const sessionRecordIdentity = compileModule("src/renderer/src/utils/sessionRecordIdentity.ts");
  const messageFingerprint = compileModule("src/shared/messageFingerprint.ts");
  const sessions = compileModule("src/renderer/src/atoms/session-atoms.ts", {
    "./session-model-references": loadTsCommonJs("src/renderer/src/atoms/session-model-references.ts"),
    "./timelineRuntimeRecovery": loadTsCommonJs("src/renderer/src/atoms/timelineRuntimeRecovery.ts"),
    "./session-message-cache-retention": loadTsCommonJs("src/renderer/src/atoms/session-message-cache-retention.ts"),
    "../utils/agentRuntimeState": runtimeState,
    "../utils/optimisticUserReconciliation": compileModule(
      "src/renderer/src/utils/optimisticUserReconciliation.ts",
    ),
    "../utils/sessionRecordIdentity": sessionRecordIdentity,
    "../../../shared/messageFingerprint": messageFingerprint,
    "../utils/historyTurnWindow": compileModule("src/renderer/src/utils/historyTurnWindow.ts"),
  });
  const composer = compileModule("src/renderer/src/atoms/composer-atoms.ts", {
    "./session-atoms": sessions,
  });
  return { ...sessions, ...composer };
}

function session(id, projectId = "project-1", overrides = {}) {
  return {
    id,
    projectId,
    title: id,
    source: "pi",
    environment: "native",
    preview: "",
    messageCount: 0,
    status: "draft",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("stores catalog records and selection by stable session ID", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.replaceProjectSessionsAtom, {
    projectId: "project-1",
    sessions: [session("session-a"), session("session-b")],
  });
  store.set(atoms.currentSessionIdAtom, "session-b");
  assert.equal(store.get(atoms.currentSessionAtom).id, "session-b");
  assert.equal(store.get(atoms.sessionIdsByProjectAtom)["project-1"].join(","), "session-a,session-b");
});
test("keeps catalog atom identities stable when polling returns equivalent records", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.replaceProjectSessionsAtom, {
    projectId: "project-1",
    sessions: [session("session-a"), session("session-b")],
  });
  const recordsBefore = store.get(atoms.sessionRecordsAtom);
  const idsBefore = store.get(atoms.sessionIdsByProjectAtom);

  // Session scanners allocate fresh objects on every poll; equal values must not redraw the sidebar.
  store.set(atoms.replaceProjectSessionsAtom, {
    projectId: "project-1",
    sessions: [session("session-a"), session("session-b")],
  });

  assert.equal(store.get(atoms.sessionRecordsAtom), recordsBefore);
  assert.equal(store.get(atoms.sessionIdsByProjectAtom), idsBefore);

  store.set(atoms.replaceProjectSessionsAtom, {
    projectId: "project-1",
    sessions: [session("session-a"), session("session-b", "project-1", { updatedAt: 2 })],
  });
  assert.notEqual(store.get(atoms.sessionRecordsAtom), recordsBefore);
  assert.notEqual(store.get(atoms.sessionIdsByProjectAtom), idsBefore);
});
test("keeps only the 8 most recently written session message caches", () => {
  const atoms = loadAtoms();
  const store = createStore();
  for (let index = 0; index < 9; index += 1) {
    store.set(atoms.cacheSessionMessagesAtom, {
      sessionId: `session-${index}`,
      messages: [{ id: `message-${index}`, role: "user", text: String(index) }],
      source: "disk",
    });
  }
  const cache = store.get(atoms.sessionMessagesCacheAtom);
  assert.equal(Object.keys(cache).length, 8);
  assert.equal(cache["session-0"], undefined);
  assert.equal(cache["session-8"].messages[0].text, "8");
});

test("does not let a stale disk write clobber a live runtime cache", () => {
  // A runtime→disk overwrite with fewer messages than currently cached is
  // treated as stale (e.g. anonymous sessions where disk always returns []).
  // This prevents the switch-back-empty-disk bug from wiping runtime messages.
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{ id: "runtime", role: "assistant", text: "live" }],
    source: "runtime",
    pageState: { hasMoreOld: false, hasMoreNew: false, loaded: "all" },
  });
  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{ id: "disk", role: "assistant", text: "stale" }],
    source: "disk",
    expectedRevision: 0,
  });
  assert.equal(applied, false);
  assert.equal(
    store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages[0].text,
    "live",
  );
});

test("does not let a richer disk page replace an authoritative runtime cache", () => {
  // The runtime window is the live source of truth. Historical disk pages must
  // be prepended through the dedicated paging atoms instead of changing source
  // to disk, otherwise later runtime deltas would be discarded.
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-b",
    messages: [{ id: "r1", role: "assistant", text: "live" }],
    source: "runtime",
  });
  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-b",
    messages: [
      { id: "d1", role: "user", text: "old" },
      { id: "r1", role: "assistant", text: "live" },
    ],
      source: "disk",
      expectedRevision: 0,
  });
  assert.equal(applied, false);
  assert.equal(
    store.get(atoms.sessionMessagesCacheAtom)["session-b"].messages.length,
    1,
  );
});

test("rejects a late disk page continuation whose revision does not match", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-c",
    messages: [{ id: "m1", role: "user", text: "v1" }],
    source: "disk",
    revision: 2,
  });
  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-c",
    messages: [{ id: "m1", role: "user", text: "v0" }],
    source: "disk",
    expectedRevision: 1,
  });
  assert.equal(applied, false);
  assert.equal(
    store.get(atoms.sessionMessagesCacheAtom)["session-c"].messages[0].text,
    "v1",
  );
});

test("a cold optimistic bubble does not block the initial disk page", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const local = {
    id: "request-1",
    role: "user",
    text: "hello",
    timestamp: 2_000,
    meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
  };
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [local],
    source: "runtime",
  });

  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{ id: "disk-1", role: "user", text: "old", timestamp: 1_000 }],
    source: "disk",
    expectedRevision: 0,
    page: { total: 1, nextBefore: null },
  });

  assert.equal(applied, true);
  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "disk");
  assert.deepEqual([...entry.messages.map((message) => message.id)], ["disk-1", "request-1"]);
  assert.equal(entry.messages[1].meta?.optimisticPending, true);
  assert.deepEqual(entry.page, { total: 1, nextBefore: null });
});

test("a discarded local bubble does not block the initial disk page", () => {
  const atoms = loadAtoms();
  const store = createStore();
  // 模拟发送在磁盘首页返回前失败：乐观气泡被 discard，只留下一个空 runtime 条目。
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [],
    source: "runtime",
  });

  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{ id: "disk-1", role: "user", text: "old", timestamp: 1_000 }],
    source: "disk",
    expectedRevision: 0,
    page: { total: 1, nextBefore: null },
  });

  assert.equal(applied, true);
  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "disk");
  assert.deepEqual([...entry.messages.map((message) => message.id)], ["disk-1"]);
});

test("a cold optimistic bubble is removed when the initial disk page already has its host row", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{
      id: "request-1",
      role: "user",
      text: "hello",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    }],
    source: "runtime",
  });

  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{
      id: "host-1",
      role: "user",
      text: "hello",
      timestamp: 2_100,
      meta: { optimisticRequestId: "request-1" },
    }],
    source: "disk",
    expectedRevision: 0,
    page: { total: 1, nextBefore: null },
  });

  assert.equal(applied, true);
  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "disk");
  assert.deepEqual([...entry.messages.map((message) => message.id)], ["host-1"]);
});

test("anonymous session switch-back does not wipe runtime messages via empty disk write", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "anon-42",
    messages: [{ id: "m1", role: "user", text: "hi" }],
    source: "runtime",
    revision: 1,
    pageState: { hasMoreOld: false, hasMoreNew: false, loaded: "all" },
  });
  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "anon-42",
    messages: [],
    source: "disk",
    expectedRevision: 1,
  });
  assert.equal(applied, false);
  assert.deepEqual(
    store.get(atoms.sessionMessagesCacheAtom)["anon-42"].messages,
    [{ id: "m1", role: "user", text: "hi" }],
  );
});

test("routes runtime payloads into session-keyed messages and state", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:state",
    payload: { id: "agent-a", status: "running" },
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", messages: [{ id: "m1", role: "user", text: "hello" }] },
  });
  const runtime = store.get(atoms.sessionRuntimeByIdAtom)["session-a"];
  assert.equal(runtime.agentId, "agent-a");
  assert.equal(runtime.status, "running");
  assert.equal(
    store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages[0].text,
    "hello",
  );
});

test("ignores late events from an older runtime generation", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-old",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      messages: [{ id: "old", role: "assistant", text: "old runtime" }],
    },
  });
  store.set(atoms.bindSessionRuntimeAtom, {
    sessionId: "session-a",
    agentId: "agent-new",
    runtimeGeneration: 2,
    status: "idle",
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-old",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      messages: [{ id: "late", role: "assistant", text: "late old runtime" }],
    },
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-old",
    runtimeGeneration: 2,
    sourceChannel: "agents:state",
    payload: { status: "closed" },
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-new",
    runtimeGeneration: 2,
    sourceChannel: "agents:message",
    payload: {
      messages: [{ id: "new", role: "assistant", text: "new runtime" }],
    },
  });

  const runtime = store.get(atoms.sessionRuntimeByIdAtom)["session-a"];
  const messages = store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages;
  assert.equal(runtime.agentId, "agent-new");
  assert.equal(runtime.runtimeGeneration, 2);
  assert.equal(runtime.status, "idle");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "new runtime");
});

test("anonymous detach clears its record and rejects a late catalog refresh", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const anonymous = session("anonymous-1", "project-1", {
    noSession: true,
    status: "active",
  });
  store.set(atoms.replaceProjectSessionsAtom, {
    projectId: "project-1",
    sessions: [anonymous],
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: anonymous.id,
    agentId: "anonymous-agent",
    runtimeGeneration: 1,
    sourceChannel: "agents:state",
    payload: {
      id: "anonymous-agent",
      projectId: "project-1",
      cwd: "C:/project",
      status: "idle",
      createdAt: 1,
      noSession: true,
    },
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    kind: "detach",
    sessionId: anonymous.id,
    agentId: "anonymous-agent",
    runtimeGeneration: 1,
    sourceChannel: "sessions:runtime-detach",
    payload: null,
  });
  assert.equal(store.get(atoms.sessionRecordsAtom)[anonymous.id], undefined);
  assert.equal(store.get(atoms.discardedTransientSessionIdsAtom).has(anonymous.id), true);

  store.set(atoms.replaceProjectSessionsAtom, {
    projectId: "project-1",
    sessions: [anonymous],
  });
  assert.equal(store.get(atoms.sessionRecordsAtom)[anonymous.id], undefined);
  assert.deepEqual(store.get(atoms.sessionIdsByProjectAtom)["project-1"], []);
});

test("incremental message flush merges tail upserts and discards non-contiguous deltas", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const readMessages = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages;

  // 1) 全量基线（终态校准形态）
  emit({ agentId: "agent-a", messages: [
    { id: "m1", role: "user", text: "q" },
    { id: "m2", role: "assistant", text: "a" },
  ] });
  assert.equal(readMessages().length, 2);

  // 2) 纯 append：upsertFrom == 旧长度 → 尾部追加
  emit({ agentId: "agent-a", upsertFrom: 2, totalLength: 3, messages: [
    { id: "m3", role: "tool", text: "tool" },
  ] });
  // vm realm 数组与字面量数组原型不同，deepStrictEqual 会误判，展开为本 realm 数组再比
  assert.deepEqual([...readMessages().map((m) => m.id)], ["m1", "m2", "m3"]);

  // 3) 尾部替换：upsertFrom < 旧长度 → 从该处起覆盖（流式 delta 形态）
  emit({ agentId: "agent-a", upsertFrom: 2, totalLength: 3, messages: [
    { id: "m3", role: "tool", text: "tool-done" },
  ] });
  assert.equal(readMessages()[2].text, "tool-done");
  assert.equal(readMessages().length, 3);

  // 4) 长度不连续（upsertFrom > 旧长度，漏了事件）→ 丢弃，等终态全量
  emit({ agentId: "agent-a", upsertFrom: 9, totalLength: 10, messages: [
    { id: "m10", role: "assistant", text: "lost" },
  ] });
  assert.equal(readMessages().length, 3, "non-contiguous upsert must be discarded");
  // 丢弃不是终点：必须留下待补信号，让 timeline 请求一次全量（不再等整轮结束）。
  assert.equal(
    store.get(atoms.sessionMessageResyncRequestAtom)["session-a"],
    1,
    "discarding an incremental update must request a full resync",
  );
  // 连续多次丢弃只记一个信号（不发两个 token 让 timeline 重复打 IPC）。
  emit({ agentId: "agent-a", upsertFrom: 9, totalLength: 10, messages: [
    { id: "m10", role: "assistant", text: "lost-again" },
  ] });
  assert.equal(store.get(atoms.sessionMessageResyncRequestAtom)["session-a"], 1);

  // 5) totalLength 校验失败（本地合并后与主进程不一致）→ 丢弃
  emit({ agentId: "agent-a", upsertFrom: 2, totalLength: 99, messages: [
    { id: "m3", role: "tool", text: "bad" },
  ] });
  assert.equal(readMessages()[2].text, "tool-done", "totalLength mismatch must be discarded");

  // 6) 终态全量校准：一次 full 覆盖所有中间态（旧消息 m3 进 slidingOut，清理后只留全量消息）
  emit({ agentId: "agent-a", messages: [
    { id: "m1", role: "user", text: "q" },
    { id: "m2", role: "assistant", text: "final" },
  ] });
  // 全量已落地：待补信号必须清掉，否则这一会话以后丢增量都不会再请求补发。
  assert.equal(
    store.get(atoms.sessionMessageResyncRequestAtom)["session-a"],
    undefined,
    "a full flush must clear the resync request for that session",
  );
  // 清除后再次丢增量 → 重新亮起信号（不是一次性开关）。
  emit({ agentId: "agent-a", upsertFrom: 9, totalLength: 10, messages: [
    { id: "m10", role: "assistant", text: "lost-after-full" },
  ] });
  assert.equal(store.get(atoms.sessionMessageResyncRequestAtom)["session-a"], 1);

  // 另一条丢弃分支（offset 有效但长度校验不过）也要留下信号。
  store.set(atoms.sessionMessageResyncRequestAtom, {});
  emit({ agentId: "agent-a", upsertFrom: 1, totalLength: 5, messages: [
    { id: "m2", role: "assistant", text: "length-mismatch" },
  ] });
  assert.equal(
    store.get(atoms.sessionMessageResyncRequestAtom)["session-a"],
    1,
    "totalLength-mismatch discards must also request a resync",
  );

  assert.equal(readMessages().find((m) => m.id === "m3")?.meta?.slidingOut, true);
  store.set(atoms.removeSessionSlidingOutMessagesAtom, {
    sessionId: "session-a",
    messageIds: ["m3"],
  });
  assert.deepEqual([...readMessages().map((m) => m.text)], ["q", "final"]);
});

test("incremental upsert is ignored while cache holds disk-sourced messages", () => {
  const atoms = loadAtoms();
  const store = createStore();
  // 磁盘分页来源的缓存（激活前磁盘加载）：runtime 增量不可合入，防止错乱
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{ id: "d1", role: "user", text: "disk" }],
    source: "disk",
    page: { total: 1, nextBefore: null },
  });
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", upsertFrom: 0, totalLength: 2, messages: [
      { id: "r1", role: "user", text: "runtime" },
      { id: "r2", role: "assistant", text: "runtime-a" },
    ] },
  });
  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "disk", "disk entry must not be clobbered by runtime upsert");
  assert.equal(entry.messages.length, 1);
  // 磁盘来源下增量被忽略同样是「失序」：一样要留下待补信号（否则这套会话永不补发）。
  assert.equal(store.get(atoms.sessionMessageResyncRequestAtom)["session-a"], 1);

  // 随后的全量（激活完成）可以正常接管
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", messages: [
      { id: "r1", role: "user", text: "runtime" },
    ] },
  });
  const next = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(next.source, "runtime");
  assert.equal(next.messages[0].text, "runtime");
  assert.equal(
    store.get(atoms.sessionMessageResyncRequestAtom)["session-a"],
    undefined,
    "the runtime full flush must clear the pending resync request",
  );
});

test("isolates composer state and only clears the submitted snapshot", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.setSessionDraftAtom, { sessionId: "session-a", value: "first" });
  store.set(atoms.setSessionDraftAtom, { sessionId: "session-b", value: "second" });
  store.set(atoms.currentSessionIdAtom, "session-a");
  assert.equal(store.get(atoms.currentSessionDraftAtom), "first");

  store.set(atoms.setSessionDraftAtom, { sessionId: "session-a", value: "new edit" });
  store.set(atoms.clearSessionComposerSnapshotAtom, {
    sessionId: "session-a",
    draft: "first",
    attachments: [],
  });
  assert.equal(store.get(atoms.sessionDraftByIdAtom)["session-a"], "new edit");
  assert.equal(store.get(atoms.sessionDraftByIdAtom)["session-b"], "second");
});

test("windowed full snapshot stores segment with windowStart and merges later upserts by window offset", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 窗口化全量：主进程数组 5 条，窗口起点 2 → 只下发 [2..5)
  emit({ agentId: "agent-a", windowStart: 2, totalLength: 5, messages: [
    { id: "m3", role: "user", text: "q3" },
    { id: "m4", role: "assistant", text: "a3" },
    { id: "m5", role: "assistant", text: "tail" },
  ] });
  assert.equal(entry().windowStart, 2);
  assert.equal(entry().messages.length, 3);

  // 流式增量：upsertFrom=4 是绝对下标 → 窗口偏移 2，尾部替换；W+len===T 校验
  emit({ agentId: "agent-a", upsertFrom: 4, totalLength: 5, messages: [
    { id: "m5", role: "assistant", text: "tail-longer" },
  ] });
  assert.equal(entry().messages[2].text, "tail-longer");
  assert.equal(entry().messages.length, 3);

  // append 新消息：upsertFrom=5（绝对）→ offset 3 → 追加
  emit({ agentId: "agent-a", upsertFrom: 5, totalLength: 6, messages: [
    { id: "m6", role: "tool", text: "tool" },
  ] });
  assert.deepEqual([...entry().messages.map((m) => m.id)], ["m3", "m4", "m5", "m6"]);

  // 非法偏移（upsertFrom < windowStart）→ 丢弃，等窗口化全量校准
  emit({ agentId: "agent-a", upsertFrom: 1, totalLength: 6, messages: [
    { id: "m2", role: "assistant", text: "out-of-window" },
  ] });
  assert.equal(entry().messages.length, 4, "upsert before window start must be discarded");
});

test("windowed full reconciles disk history prefix and preserves it across compaction", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 基线：窗口段 + disk 前缀（前缀尾部 e3 与即将到达的窗口段首部重叠）
  emit({ agentId: "agent-a", windowStart: 2, totalLength: 4, fileVersion: "100:2000", messages: [
    { id: "r1", role: "user", text: "q", meta: { entryId: "e3" } },
    { id: "r2", role: "assistant", text: "a", meta: { entryId: "e4" } },
  ] });
  store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [
        { id: "h1", role: "user", text: "old-q", meta: { entryId: "e1" } },
        { id: "h2", role: "assistant", text: "old-a", meta: { entryId: "e2" } },
        { id: "h3", role: "user", text: "dup-q", meta: { entryId: "e3" } },
      ],
      total: 4,
      nextBefore: 1,
      indexVersion: "100:2000",
    },
  });
  // 接缝去重：e3 在窗口段已存在（运行时权威）→ 前缀只剩 e1/e2
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["e1", "e2"]);

  // 窗口右移（新一轮对话后重载）：窗口段首部 e2 与前缀尾部重叠 → 前缀收缩为 e1
  emit({ agentId: "agent-a", windowStart: 3, totalLength: 6, fileVersion: "100:2000", messages: [
    { id: "r0", role: "assistant", text: "old-a", meta: { entryId: "e2" } },
    { id: "r1", role: "user", text: "q", meta: { entryId: "e3" } },
    { id: "r2", role: "assistant", text: "a", meta: { entryId: "e4" } },
  ] });
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["e1"]);

  // 压缩改写 JSONL：fileVersion 变化，但压缩只改变上下文边界，已加载前缀必须保留。
  // 同一条保留的回复仍使用 e4。相同文本但不同 entryId 是另一条持久消息。
  emit({ agentId: "agent-a", windowStart: 1, totalLength: 3, fileVersion: "200:800", messages: [
    { id: "c1", role: "user", text: "after-compaction", meta: { entryId: "n1" } },
    { id: "c2", role: "assistant", text: "a", meta: { entryId: "e4" } },
  ], preserveHistory: true, stickyHistory: true });
  assert.deepEqual(
    [...entry().history.messages.map((m) => m.meta.entryId)],
    ["e1", "e2", "e3"],
    "compaction moves messages no longer covered by the canonical window into history",
  );
  assert.equal(entry().windowStart, 1);
});

test("compaction full flush keeps the previous runtime answer and a history cursor", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({
    agentId: "agent-a",
    windowStart: 2,
    totalLength: 4,
    fileVersion: "100:2000",
    windowStartFilePos: 2,
    messages: [
      { id: "r1", role: "user", text: "old question", meta: { entryId: "e3" } },
      { id: "r2", role: "assistant", text: "previous answer", meta: { entryId: "e4" } },
    ],
  });

  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 3,
    fileVersion: "200:800",
    windowStartFilePos: 2,
    preserveHistory: true,
    stickyHistory: true,
    messages: [
      { id: "summary", role: "system", text: "compacted", meta: { type: "compaction" } },
      { id: "n1", role: "user", text: "kept question", meta: { entryId: "n1" } },
      { id: "n2", role: "assistant", text: "kept answer", meta: { entryId: "n2" } },
    ],
    slideOut: [
      { id: "r1", role: "user", text: "old question", meta: { entryId: "e3" } },
      { id: "r2", role: "assistant", text: "previous answer", meta: { entryId: "e4" } },
    ],
  });

  assert.deepEqual(
    [...entry().history.messages.map((message) => message.text)],
    ["old question", "previous answer"],
  );
  assert.equal(entry().history.nextBefore, 2, "compaction must retain the numeric history cursor");
  assert.equal(entry().history.sticky, true);
  assert.equal(entry().messages[0].text, "compacted");
});

test("compaction does not duplicate retained messages when projection ids change", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({
    agentId: "agent-a",
    windowStart: 0,
    totalLength: 2,
    fileVersion: "100:2000",
    messages: [
      { id: "old-q", role: "user", text: "same question", timestamp: 2_000_000 },
      { id: "old-a", role: "assistant", text: "same answer", timestamp: 2_000_000 },
    ],
  });
  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 3,
    fileVersion: "200:800",
    preserveHistory: true,
    stickyHistory: true,
    messages: [
      { id: "summary", role: "system", text: "compacted", timestamp: 2_000_001, meta: { type: "compaction" } },
      { id: "new-q", role: "user", text: "same question", timestamp: 2_000_000, meta: { entryId: "new-e1" } },
      { id: "new-a", role: "assistant", text: "same answer", timestamp: 2_000_000, meta: { entryId: "new-e2" } },
    ],
    slideOut: [
      { id: "old-q", role: "user", text: "same question", timestamp: 2_000_000 },
      { id: "old-a", role: "assistant", text: "same answer", timestamp: 2_000_000 },
    ],
  });

  assert.equal(entry().history, undefined, "old copies are fully covered by the new projection");
  assert.deepEqual([...entry().messages.map((message) => message.text)], [
    "compacted",
    "same question",
    "same answer",
  ]);
});

test("sticky compaction history survives the first bottom-clear timer, then clears after a normal full flush", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 2,
    fileVersion: "100:2000",
    preserveHistory: true,
    stickyHistory: true,
    messages: [{ id: "new", role: "assistant", text: "new answer", timestamp: 2_000_000 }],
    slideOut: [{ id: "old", role: "user", text: "old question", timestamp: 2_000_000 }],
  });
  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-a"), false);
  assert.equal(entry().history.sticky, true);

  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 2,
    fileVersion: "100:2000",
    preserveHistory: true,
    messages: [{ id: "new", role: "assistant", text: "new answer", timestamp: 2_000_000 }],
  });
  assert.equal(entry().history.sticky, undefined);
  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-a"), true);
  assert.equal(entry().history, undefined);
});

test("edit/delete fileVersion drop stale history even when the prefix has no version", () => {
  // 用户上滚补历史后，前缀可能还没带上 indexVersion。
  // 编辑/删除改了 JSONL 却只下发尾部 3 轮时，无 version 的旧前缀会把窗外旧文本继续拼回去，
  // 表现为「编辑了不刷新，再编一条才看到」。
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({ agentId: "agent-a", windowStart: 2, totalLength: 4, fileVersion: "100:2000", messages: [
    { id: "r1", role: "user", text: "q", meta: { entryId: "e3" } },
    { id: "r2", role: "assistant", text: "a", meta: { entryId: "e4" } },
  ] });
  store.set(atoms.sessionMessagesCacheAtom, {
    ...store.get(atoms.sessionMessagesCacheAtom),
    "session-a": {
      ...entry(),
      history: {
        messages: [
          { id: "h1", role: "user", text: "old-q", meta: { entryId: "e1" } },
          { id: "h2", role: "assistant", text: "old-a", meta: { entryId: "e2" } },
        ],
        nextBefore: null,
      },
    },
  });

  // 编辑落在窗口外：全量 flush 仍只带尾部 3 轮。旧前缀没有 version 时，
  // 不能继续按 entryId 拼回去，否则窗外那条永远是编辑前的文本。
  emit({ agentId: "agent-a", windowStart: 2, totalLength: 4, fileVersion: "200:2100", messages: [
    { id: "r1", role: "user", text: "q", meta: { entryId: "e3" } },
    { id: "r2", role: "assistant", text: "a", meta: { entryId: "e4" } },
  ] });
  assert.equal(entry().history, undefined, "versionless prefix must not survive a new fileVersion");
  assert.equal(
    entry().messages.some((message) => message.text === "old-a"),
    false,
    "stale edited text must not remain in the spliced timeline",
  );
});

test("incremental upsert offset accounts for leading compaction cards (H1 regression)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 压缩会话：主进程数组 = [摘要卡片, q1..a8, q9..q12]（16 条），窗口起点 9（q9 起尾部 3 轮）；
  // 全量载荷 = [卡片, q9..q12 段]（8 条）→ 本地布局 [卡片, 段]，cardCount 由全量推导 = 1
  emit({ agentId: "agent-a", windowStart: 9, totalLength: 16, messages: [
    { id: "sum", role: "system", text: "compacted", meta: { type: "compaction" } },
    { id: "m9", role: "user", text: "q9" },
    { id: "m10", role: "assistant", text: "a9" },
    { id: "m11", role: "user", text: "q10" },
    { id: "m12", role: "assistant", text: "a10" },
    { id: "m13", role: "user", text: "q11" },
    { id: "m14", role: "assistant", text: "a11" },
    { id: "m15", role: "user", text: "q12" },
  ] });
  assert.equal(entry().cardCount, 1);
  assert.deepEqual([...entry().messages.map((m) => m.id)],
    ["sum", "m9", "m10", "m11", "m12", "m13", "m14", "m15"]);

  // 流式增量改写尾部：upsertFrom=14（main 绝对下标，m14 起）→ 本地偏移 = 14 − 9 + 卡片(1) = 6；
  // 修复前偏移 = 5：q11（m13）连同 m14/m15 一起被替换切掉（长度恒等式 W+len===T 恰好抵消）
  emit({ agentId: "agent-a", upsertFrom: 14, totalLength: 16, messages: [
    { id: "m14", role: "assistant", text: "a11-streaming" },
    { id: "m15", role: "user", text: "q12" },
  ] });
  assert.deepEqual([...entry().messages.map((m) => m.id)],
    ["sum", "m9", "m10", "m11", "m12", "m13", "m14", "m15"]);
  assert.equal(entry().messages[6].text, "a11-streaming", "q11 不得被静默切掉");

  // append 新消息：upsertFrom=16（绝对）→ 本地偏移 8 → 追加
  emit({ agentId: "agent-a", upsertFrom: 16, totalLength: 17, messages: [
    { id: "m16", role: "assistant", text: "a12" },
  ] });
  assert.deepEqual([...entry().messages.map((m) => m.id)],
    ["sum", "m9", "m10", "m11", "m12", "m13", "m14", "m15", "m16"]);
});

test("full flush merges trim slide-out turns into the history prefix (H2 regression)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 基线：窗口段 [e5..e9]（main 数组 [m1..m9] 窗口起点 4）+ disk 前缀 [e1..e4]
  emit({ agentId: "agent-a", windowStart: 4, totalLength: 9, messages: [
    { id: "m5", role: "user", text: "q3", meta: { entryId: "e5" } },
    { id: "m6", role: "assistant", text: "a3", meta: { entryId: "e6" } },
    { id: "m7", role: "user", text: "q4", meta: { entryId: "e7" } },
    { id: "m8", role: "assistant", text: "a4", meta: { entryId: "e8" } },
    { id: "m9", role: "user", text: "q5", meta: { entryId: "e9" } },
  ] });
  store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [
        { id: "h1", role: "user", text: "q1", meta: { entryId: "e1" } },
        { id: "h2", role: "assistant", text: "a1", meta: { entryId: "e2" } },
        { id: "h3", role: "user", text: "q2", meta: { entryId: "e3" } },
        { id: "h4", role: "assistant", text: "a2", meta: { entryId: "e4" } },
      ],
      total: 9,
      nextBefore: 1,
      indexVersion: "100:2000",
    },
  });
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)],
    ["e1", "e2", "e3", "e4"]);

  // trim 窗口右移：新窗口起点 7（旧空间）→ 滑出 [e5, e6]（q3/a3）随全量 flush 下发
  emit({ agentId: "agent-a", windowStart: 7, totalLength: 9, slideOut: [
    { id: "m5", role: "user", text: "q3", meta: { entryId: "e5" } },
    { id: "m6", role: "assistant", text: "a3", meta: { entryId: "e6" } },
  ], messages: [
    { id: "m7", role: "user", text: "q4", meta: { entryId: "e7" } },
    { id: "m8", role: "assistant", text: "a4", meta: { entryId: "e8" } },
    { id: "m9", role: "user", text: "q5", meta: { entryId: "e9" } },
  ] });
  // 前缀 = 旧前缀 + 滑出轮 → e1..e6 连续无洞；窗口段 = [e7..e9]
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)],
    ["e1", "e2", "e3", "e4", "e5", "e6"]);
  assert.deepEqual([...entry().messages.map((m) => m.meta.entryId)], ["e7", "e8", "e9"]);
  assert.equal(entry().windowStart, 7);

  // 滑出轮与窗口段重叠的防御去重：slideOut 尾部与段首部同 entryId → 前缀只留一份
  emit({ agentId: "agent-a", windowStart: 8, totalLength: 9, slideOut: [
    { id: "m7", role: "user", text: "q4", meta: { entryId: "e7" } },
  ], messages: [
    { id: "m8", role: "assistant", text: "a4", meta: { entryId: "e8" } },
    { id: "m9", role: "user", text: "q5", meta: { entryId: "e9" } },
  ] });
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)],
    ["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
  assert.deepEqual([...entry().messages.map((m) => m.meta.entryId)], ["e8", "e9"]);

  // 压缩改写 + 滑出轮：文件版本变化 → 旧前缀整段失效，仅以滑出轮重建前缀
  emit({ agentId: "agent-a", windowStart: 1, totalLength: 3, fileVersion: "200:800", slideOut: [
    { id: "m1", role: "user", text: "kept", meta: { entryId: "n1" } },
  ], messages: [
    { id: "c1", role: "user", text: "after-compaction", meta: { entryId: "n2" } },
  ] });
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["n1"]);
});

test("window slide-out keeps an older identical assistant reply even without a distinct timestamp", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({
    agentId: "agent-a",
    windowStart: 0,
    totalLength: 4,
    fileVersion: "100:2000",
    messages: [
      { id: "u1", role: "user", text: "继续", timestamp: 2_000_000, meta: { entryId: "e1" } },
      { id: "a1", role: "assistant", text: "好的。", timestamp: 2_000_000, meta: { entryId: "e2" } },
      { id: "u2", role: "user", text: "继续", timestamp: 2_000_000, meta: { entryId: "e3" } },
      { id: "a2", role: "assistant", text: "好的。", timestamp: 2_000_000, meta: { entryId: "e4" } },
    ],
  });

  emit({
    agentId: "agent-a",
    windowStart: 2,
    totalLength: 4,
    fileVersion: "100:2000",
    slideOut: [
      { id: "u1", role: "user", text: "继续", timestamp: 2_000_000, meta: { entryId: "e1" } },
      { id: "a1", role: "assistant", text: "好的。", timestamp: 2_000_000, meta: { entryId: "e2" } },
    ],
    messages: [
      { id: "u2", role: "user", text: "继续", timestamp: 2_000_000, meta: { entryId: "e3" } },
      { id: "a2", role: "assistant", text: "好的。", timestamp: 2_000_000, meta: { entryId: "e4" } },
    ],
  });

  assert.deepEqual(
    [...entry().history.messages.map((m) => m.meta.entryId)],
    ["e1", "e2"],
  );
  assert.deepEqual(
    [...entry().messages.map((m) => m.meta.entryId)],
    ["e3", "e4"],
  );
  assert.equal(
    entry().history.nextBefore,
    null,
    "slide-out without a file cursor stays unknown, not exhausted",
  );
  assert.equal(entry().history.exhausted, undefined);
});

test("cursor-less slide-out history still accepts a first history page", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      windowStart: 2,
      totalLength: 4,
      slideOut: [
        { id: "u1", role: "user", text: "old", meta: { entryId: "e1" } },
      ],
      messages: [
        { id: "u2", role: "user", text: "q", meta: { entryId: "e3" } },
        { id: "a2", role: "assistant", text: "a", meta: { entryId: "e4" } },
      ],
    },
  });
  assert.equal(entry().history.nextBefore, null, "unknown cursor stays null");
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [{ id: "h0", role: "user", text: "older", meta: { entryId: "e0" } }],
      total: 24,
      nextBefore: 12,
      indexVersion: "1:1",
    },
  }), true);
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["e0", "e1"]);
  assert.equal(entry().history.nextBefore, 12);
});

test("slide-out history keeps the file cursor when windowStartFilePos is present", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      windowStart: 2,
      totalLength: 4,
      windowStartFilePos: 24,
      slideOut: [
        { id: "u1", role: "user", text: "old", meta: { entryId: "e1" } },
      ],
      messages: [
        { id: "u2", role: "user", text: "q", meta: { entryId: "e3" } },
        { id: "a2", role: "assistant", text: "a", meta: { entryId: "e4" } },
      ],
    },
  });
  assert.equal(entry().history.nextBefore, 24);
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: 24,
    page: {
      messages: [{ id: "h0", role: "user", text: "older", meta: { entryId: "e0" } }],
      total: 24,
      nextBefore: 12,
      indexVersion: "1:1",
    },
  }), true);
  assert.equal(entry().history.nextBefore, 12);
});

test("empty exhausted history page keeps the top marker so the load button can hide", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      windowStart: 2,
      totalLength: 4,
      messages: [
        { id: "u2", role: "user", text: "q", meta: { entryId: "e3" } },
        { id: "a2", role: "assistant", text: "a", meta: { entryId: "e4" } },
      ],
    },
  });
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [
        { id: "u2", role: "user", text: "q", meta: { entryId: "e3" } },
      ],
      total: 4,
      nextBefore: null,
      indexVersion: "1:1",
    },
  }), true);
  assert.equal(entry().history.messages.length, 0);
  assert.equal(entry().history.nextBefore, null);
  assert.equal(entry().history.exhausted, true);
});

test("prependSessionHistoryPageAtom guards revision and cursor continuity, dedupes against segment", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", windowStart: 2, totalLength: 4, messages: [
      { id: "r1", role: "user", text: "q", meta: { entryId: "e3" } },
      { id: "r2", role: "assistant", text: "a", meta: { entryId: "e4" } },
    ] },
  });

  // revision 不符 → 拒绝
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: 999,
    before: undefined,
    page: { messages: [{ id: "x", role: "user", text: "x" }], total: 4, nextBefore: 0 },
  }), false);
  assert.equal(entry().history, undefined);

  // 首次加载：建立前缀（与窗口段去重：e3 已在段内，不入前缀）
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [
        { id: "h1", role: "user", text: "q1", meta: { entryId: "e1" } },
        { id: "h3", role: "user", text: "q3", meta: { entryId: "e3" } },
      ],
      total: 4,
      nextBefore: 1,
      indexVersion: "100:2000",
    },
  }), true);
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["e1"]);
  assert.equal(entry().history.nextBefore, 1);

  // 游标不连续（before 与当前 nextBefore 不符）→ 拒绝
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: 0,
    page: { messages: [{ id: "h0", role: "user", text: "q0" }], total: 4, nextBefore: null },
  }), false);

  // 续页：游标连续 → prepend
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: 1,
    page: {
      messages: [{ id: "h0", role: "user", text: "q0", meta: { entryId: "e0" } }],
      total: 4,
      nextBefore: null,
      indexVersion: "100:2000",
    },
  }), true);
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["e0", "e1"]);
  assert.equal(entry().history.nextBefore, null);
});

test("saveSessionScrollAnchorAtom: per-session anchor save/clear with out-of-order protection", () => {
  const store = createStore();
  const atoms = loadAtoms();
  const anchor = (savedAt, messageId = "m1") => ({
    messageId,
    offsetTop: 120,
    visibleCount: 240,
    savedAt,
  });

  // 初始无锚点
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"], undefined);

  // 保存锚点
  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-a", anchor: anchor(100) });
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"].messageId, "m1");

  // 更早的保存（savedAt 更小）不得覆盖更新的锚点（乱序滚动事件保护）
  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-a", anchor: anchor(50, "m-stale") });
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"].messageId, "m1");

  // 更新的保存正常覆盖
  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-a", anchor: anchor(150, "m2") });
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"].messageId, "m2");

  // 不同会话互不干扰
  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-b", anchor: anchor(80, "mb") });
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"].messageId, "m2");
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-b"].messageId, "mb");

  // 传 null 清除（在底部跟流切走 → 切回继续跟底）
  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-a", anchor: null });
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"], undefined);
  // 清除不误伤其他会话
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-b"].messageId, "mb");
});

test("saveSessionScrollAnchorAtom: identical content skips write (stable reference for subscribers)", () => {
  const store = createStore();
  const atoms = loadAtoms();
  const anchor = (savedAt) => ({
    messageId: "m1",
    offsetTop: 120,
    visibleCount: 240,
    savedAt,
  });

  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-a", anchor: anchor(100) });
  const first = store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"];
  assert.equal(first.messageId, "m1");

  // 内容相同（仅 savedAt 不同）：引用必须保持稳定，订阅者零重渲染
  store.set(atoms.saveSessionScrollAnchorAtom, { sessionId: "session-a", anchor: anchor(200) });
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"], first);

  // 内容变化（offsetTop 不同）：正常覆盖
  store.set(atoms.saveSessionScrollAnchorAtom, {
    sessionId: "session-a",
    anchor: { messageId: "m1", offsetTop: 300, visibleCount: 240, savedAt: 300 },
  });
  assert.notEqual(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"], first);
  assert.equal(store.get(atoms.sessionScrollAnchorByIdAtom)["session-a"].offsetTop, 300);
});

test("clearSessionHistoryAtom drops browsed history on bottom-settle, keeps runtime window", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    messages: [{ id: "w1", role: "user", text: "window", meta: { entryId: "e9" } }],
    source: "runtime",
    windowStart: 0,
    history: {
      messages: [{ id: "h1", role: "user", text: "history", meta: { entryId: "e1" } }],
      nextBefore: 0,
      nextBeforeEntryId: "e1",
    },
  });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  assert.ok(entry().history, "history present before clear");
  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-a"), true);
  assert.equal(entry().history, undefined, "history cleared");
  assert.equal(entry().messages.length, 1, "runtime window segment kept");
  assert.equal(entry().messages[0].id, "w1");

  // 幂等：无 history 时返回 false
  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-a"), false);
});

test("clearSessionHistoryAtom ignores disk-source caches", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-b",
    messages: [{ id: "d1", role: "user", text: "disk" }],
    source: "disk",
    page: { total: 1, nextBefore: null },
  });
  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-b"), false);
  assert.equal(store.get(atoms.sessionMessagesCacheAtom)["session-b"].messages.length, 1);
});

test("windowed full flush stores windowStartFilePos and preserves it through prepend/clear", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 窗口化全量携带文件消息下标游标（大历史 skipEntries 路径的数值锚点）
  emit({ agentId: "agent-a", windowStart: 18, totalLength: 24, windowStartFilePos: 24, messages: [
    { id: "q13", role: "user", text: "q13" },
    { id: "a13", role: "assistant", text: "a13" },
  ] });
  assert.equal(entry().windowStartFilePos, 24);

  // 增量 flush 不携带该字段 → 保留旧值
  emit({ agentId: "agent-a", upsertFrom: 20, totalLength: 24, messages: [
    { id: "tail", role: "assistant", text: "tail" },
  ] });
  assert.equal(entry().windowStartFilePos, 24);

  // prepend 历史页与回底清理都不丢游标
  store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: { messages: [{ id: "h1", role: "user", text: "old" }], total: 24, nextBefore: 12, indexVersion: "1:1" },
  });
  store.set(atoms.clearSessionHistoryAtom, "session-a");
  assert.equal(entry().windowStartFilePos, 24, "clear must not drop the numeric cursor");
});

test("late continuation page after bottom-settle clear is rejected; fresh first page still applies", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", windowStart: 2, totalLength: 4, messages: [
      { id: "r1", role: "user", text: "q", meta: { entryId: "e3" } },
      { id: "r2", role: "assistant", text: "a", meta: { entryId: "e4" } },
    ] },
  });
  // 先建立历史前缀（before=undefined 首次页）
  store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [{ id: "h1", role: "user", text: "q1", meta: { entryId: "e1" } }],
      total: 4,
      nextBefore: 1,
      indexVersion: "100:2000",
    },
  });
  assert.ok(entry().history);

  // 回底清理触发（1.5s 定时器）→ history 清空
  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-a"), true);
  assert.equal(entry().history, undefined);

  // 迟到的续页（before=1，旧游标）必须被拒绝，不得复活 history
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: 1,
    page: { messages: [{ id: "h0", role: "user", text: "q0" }], total: 4, nextBefore: null, indexVersion: "100:2000" },
  }), false);
  assert.equal(entry().history, undefined, "late continuation page must not resurrect history");

  // 用户再次上翻的合法首次页（before=undefined）仍可建立前缀
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [{ id: "h2", role: "user", text: "q2", meta: { entryId: "e2" } }],
      total: 4,
      nextBefore: 2,
      indexVersion: "100:2000",
    },
  }), true);
  assert.equal(entry().history.messages.length, 1);
});

test("restart-style full flush with a new fileVersion keeps already shown history", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: payload.agentId ?? "agent-a",
      runtimeGeneration: payload.runtimeGeneration ?? 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({
    agentId: "agent-a",
    windowStart: 2,
    totalLength: 4,
    fileVersion: "100:2000",
    messages: [
      { id: "r1", role: "user", text: "中间问题", meta: { entryId: "e3" } },
      { id: "r2", role: "assistant", text: "中间回答", meta: { entryId: "e4" } },
    ],
  });
  store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [
        { id: "h1", role: "user", text: "最早问题", meta: { entryId: "e1" } },
        { id: "h2", role: "assistant", text: "最早回答", meta: { entryId: "e2" } },
      ],
      total: 4,
      nextBefore: 1,
      indexVersion: "100:2000",
    },
  });

  emit({
    agentId: "agent-b",
    runtimeGeneration: 2,
    windowStart: 2,
    totalLength: 4,
    fileVersion: "101:2100",
    preserveHistory: true,
    stickyHistory: true,
    messages: [
      { id: "n1", role: "user", text: "最新问题", meta: { entryId: "e5" } },
      { id: "n2", role: "assistant", text: "最新回答", meta: { entryId: "e6" } },
    ],
  });

  assert.deepEqual(
    [...entry().history.messages.map((message) => message.meta.entryId)],
    ["e1", "e2", "e3", "e4"],
  );
  assert.deepEqual(
    [...entry().messages.map((message) => message.meta.entryId)],
    ["e5", "e6"],
  );
});

test("incremental flush inherits the numeric cursor while a windowed full without it clears the stale one (2026-12)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  emit({ agentId: "agent-a", windowStart: 0, totalLength: 2, windowStartFilePos: 7, messages: [
    { id: "r1", role: "user", text: "q" },
    { id: "r2", role: "assistant", text: "a" },
  ] });
  assert.equal(entry().windowStartFilePos, 7);

  // 增量 flush 不携带该字段：窗口起点未变，必须继承旧游标（不得被改写成 undefined）
  emit({ agentId: "agent-a", upsertFrom: 1, totalLength: 3, messages: [
    { id: "r3", role: "assistant", text: "tail" },
  ] });
  assert.equal(entry().windowStartFilePos, 7, "incremental must inherit the cursor");

  // 窗口化全量缺字段：窗口起点可能已变，旧数值游标失效，必须清除
  emit({ agentId: "agent-a", windowStart: 1, totalLength: 3, messages: [
    { id: "r2", role: "assistant", text: "a" },
    { id: "r3", role: "assistant", text: "tail" },
  ] });
  assert.equal(entry().windowStartFilePos, undefined, "full without the field must clear it");
});

test("version drift rejects the continuation page and keeps the loaded prefix intact (2026-12)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", windowStart: 2, totalLength: 4, messages: [
      { id: "r1", role: "user", text: "q", meta: { entryId: "e5" } },
    ] },
  });
  store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: undefined,
    page: {
      messages: [
        { id: "h1", role: "user", text: "mid-q", meta: { entryId: "e3" } },
        { id: "h2", role: "assistant", text: "mid-a", meta: { entryId: "e4" } },
      ],
      total: 4,
      nextBefore: 2,
      indexVersion: "100:2000",
    },
  });
  assert.deepEqual([...entry().history.messages.map((m) => m.meta.entryId)], ["e3", "e4"]);

  // 压缩重写文件：续页返回新版本。旧实现会把已加载中间段丢掉、以单页重建前缀（断层）。
  assert.equal(store.set(atoms.prependSessionHistoryPageAtom, {
    sessionId: "session-a",
    expectedRevision: entry().revision,
    before: 2,
    page: {
      messages: [{ id: "h0", role: "user", text: "older", meta: { entryId: "e1" } }],
      total: 4,
      nextBefore: 1,
      indexVersion: "200:800",
    },
  }), false, "version drift must reject the page instead of replacing the prefix");
  assert.deepEqual(
    [...entry().history.messages.map((m) => m.meta.entryId)],
    ["e3", "e4"],
    "rejected page must not drop or replace the loaded middle prefix",
  );
});

test("compaction-retained keys survive a normal explicit full flush but not an explicit reset (2026-12)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 窗口 = 压缩保留段（e3/e4），压缩前上一窗口 e1/e2 转入历史并记入保留集
  emit({ agentId: "agent-a", windowStart: 2, totalLength: 4, fileVersion: "100:2000", messages: [
    { id: "r1", role: "user", text: "old question", meta: { entryId: "e3" } },
    { id: "r2", role: "assistant", text: "old answer", meta: { entryId: "e4" } },
  ] });
  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 3,
    fileVersion: "200:800",
    preserveHistory: true,
    stickyHistory: true,
    messages: [
      { id: "summary", role: "system", text: "compacted", meta: { type: "compaction" } },
      { id: "n1", role: "user", text: "kept", meta: { entryId: "n1" } },
    ],
    slideOut: [
      { id: "r1", role: "user", text: "old question", meta: { entryId: "e3" } },
    ],
  });
  assert.deepEqual(
    [...(entry().history.compactionRetainedKeys ?? [])],
    ["e:e3", "e:e4"],
    "compaction must record the retained window as keys",
  );

  // 下一次普通全量（显式声明保留）：sticky 被清但保留集必须仍在——这正是本次修复的行为。
  const retainedBefore = [...(entry().history.compactionRetainedKeys ?? [])];
  assert.ok(retainedBefore.length > 0);
  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 3,
    fileVersion: "200:800",
    preserveHistory: true,
    messages: [{ id: "n1", role: "user", text: "kept", meta: { entryId: "n1" } }],
  });
  assert.equal(entry().history.sticky, undefined);
  assert.deepEqual(
    [...entry().history.compactionRetainedKeys],
    retainedBefore,
    "a normal full flush must not drop the compaction-retained keys",
  );

  // 显式 preserveHistory:false（编辑/删除/重发）即便文件版本相同也清空保留集
  emit({
    agentId: "agent-a",
    windowStart: 1,
    totalLength: 3,
    fileVersion: "200:800",
    preserveHistory: false,
    messages: [{ id: "n1", role: "user", text: "kept", meta: { entryId: "n1" } }],
  });
  assert.equal(entry().history, undefined, "explicit reset must drop history and retained keys");
});

test("compaction retained keys cap at the most recent 50 user turns (2026-12)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const emit = (payload) =>
    store.set(atoms.applySessionRuntimeEventAtom, {
      sessionId: "session-a",
      agentId: "agent-a",
      runtimeGeneration: 1,
      sourceChannel: "agents:message",
      payload,
    });
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];

  // 上一运行窗口含 60 轮：压缩保留集必须只取最近的 50 轮连续后缀，不无界增长
  const previousWindow = [];
  for (let turn = 1; turn <= 60; turn += 1) {
    previousWindow.push({ id: `u${turn}`, role: "user", text: `q${turn}`, meta: { entryId: `u${turn}` } });
    previousWindow.push({ id: `a${turn}`, role: "assistant", text: `a${turn}`, meta: { entryId: `a${turn}` } });
  }
  emit({
    agentId: "agent-a",
    windowStart: previousWindow.length,
    totalLength: previousWindow.length + 2,
    fileVersion: "100:2000",
    messages: previousWindow,
  });
  emit({
    agentId: "agent-a",
    windowStart: 0,
    totalLength: 2,
    fileVersion: "200:800",
    preserveHistory: true,
    stickyHistory: true,
    messages: [{ id: "n1", role: "user", text: "kept", meta: { entryId: "n1" } }],
  });

  const retained = [...(entry().history.compactionRetainedKeys ?? [])];
  const userKeys = retained.filter((key) => /^e:u\d+$/.test(key));
  assert.equal(userKeys.length, 50, "retained set must hold exactly the most recent 50 user turns");
  // 最近 50 轮的窗口自第 11 轮开始（60 轮窗口的尾部 50 轮）
  assert.equal(userKeys[0], "e:u11");
  assert.equal(userKeys[userKeys.length - 1], "e:u60");
  // 更早的轮次不在保留集中（回底释放后可重读）
  assert.equal(retained.includes("e:u10"), false);
});

test("bottom-clear frees browsed pages but keeps the compaction-retained tail (2026-12)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  const entry = () => store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "agent-a", windowStart: 1, totalLength: 3, fileVersion: "200:800", messages: [
      { id: "n1", role: "user", text: "kept", meta: { entryId: "n1" } },
    ] },
  });
  store.set(atoms.sessionMessagesCacheAtom, {
    ...store.get(atoms.sessionMessagesCacheAtom),
    "session-a": {
      ...entry(),
      history: {
        messages: [
          { id: "h0", role: "user", text: "browsed", meta: { entryId: "e0" } },
          { id: "h1", role: "user", text: "retained-q", meta: { entryId: "e1" } },
          { id: "h2", role: "assistant", text: "retained-a", meta: { entryId: "e2" } },
        ],
        nextBefore: 0,
        version: "200:800",
        compactionRetainedKeys: ["e:e1", "e:e2"],
      },
    },
  });

  assert.equal(store.set(atoms.clearSessionHistoryAtom, "session-a"), true);
  assert.deepEqual(
    [...entry().history.messages.map((m) => m.meta.entryId)],
    ["e1", "e2"],
    "only the retained turns stay; browsed pages are released",
  );
  assert.equal(entry().history.nextBefore, null, "released cursor must reset for re-reads");
  assert.deepEqual([...entry().history.compactionRetainedKeys], ["e:e1", "e:e2"]);
});

test("version-drift prefix replace drops messages already shown in the window and a second summary card (2026-12)", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.sessionMessagesCacheAtom, {
    "session-drift": {
      sessionId: "session-drift",
      source: "runtime",
      revision: 3,
      messages: [
        { id: "agent-meta-1", agentId: "agent", role: "system", text: "window summary", timestamp: 1000, meta: { type: "compaction", compactionId: "same-compaction" } },
        { id: "w1", role: "user", text: "window", meta: { entryId: "e5" } },
      ],
      windowStart: 4,
    },
  });

  const applied = store.set(atoms.replaceHistoryPrefixAfterVersionDriftAtom, {
    sessionId: "session-drift",
    expectedRevision: 3,
    page: {
      messages: [
        // 同一压缩事件的投影 id/正文可能不同，窗口是权威副本；不能把不同事件也当作重复。
        { id: "file-summary", agentId: "session-drift", role: "system", text: "file summary", timestamp: 1000, meta: { type: "compaction", compactionId: "same-compaction" } },
        // 与窗口同一 entryId，页中的副本必须丢弃。
        { id: "dup", role: "assistant", text: "dup", meta: { entryId: "e5" } },
        { id: "keep", role: "user", text: "keep", meta: { entryId: "keep" } },
      ],
      total: 10,
      nextBefore: 4,
      indexVersion: "200:800",
    },
  });

  assert.equal(applied, true);
  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-drift"];
  assert.deepEqual(
    Array.from(entry.history.messages, (message) => message.meta.entryId),
    ["keep"],
  );
  assert.equal(
    entry.history.messages.some(
      (message) => message.role === "system" && message.meta?.type === "compaction",
    ),
    false,
    "prefix must not carry a second summary card",
  );
  assert.equal(entry.history.nextBefore, 4);
  assert.equal(entry.history.version, "200:800");
  assert.equal(entry.revision, 3, "the replace path does not bump the revision");
});

test("pending optimistic bubble survives a snapshot that predates the authoritative user", () => {
  const atoms = loadAtoms();
  const previous = [
    {
      id: "request-1",
      role: "user",
      text: "hello",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    },
    { id: "old-answer", role: "assistant", text: "old", timestamp: 1_000 },
  ];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(
    previous,
    [previous[1]],
  );

  const local = merged.find((message) => message.id === "request-1");
  assert.ok(local, "pending optimistic bubble must not be dropped by an older snapshot");
  assert.notEqual(local.meta?.slidingOut, true, "pending bubble must not start a slide-out animation");
});

test("settled optimistic bubble follows the normal slide-out cleanup path", () => {
  const atoms = loadAtoms();
  const previous = [
    {
      id: "request-1",
      role: "user",
      text: "hello",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1" },
    },
    { id: "old-answer", role: "assistant", text: "old", timestamp: 1_000 },
  ];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(
    previous,
    [previous[1]],
  );

  assert.equal(
    merged.find((message) => message.id === "request-1")?.meta?.slidingOut,
    true,
  );
});

test("pending optimistic bubble also survives an empty full snapshot", () => {
  const atoms = loadAtoms();
  const previous = [
    {
      id: "request-1",
      role: "user",
      text: "hello",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true, slidingOut: true },
    },
  ];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(previous, []);

  assert.equal(merged.length, 1);
  assert.notEqual(merged[0].meta?.slidingOut, true, "a previously mis-marked pending bubble must be released");
});

test("incremental tail update preserves a pending optimistic bubble appended after the runtime messages", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [
      { id: "u1", role: "user", text: "question", timestamp: 1_000 },
      { id: "a1", role: "assistant", text: "partial", timestamp: 1_100 },
      {
        id: "request-1",
        role: "user",
        text: "follow up",
        timestamp: 1_200,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
    ],
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      totalLength: 2,
      upsertFrom: 1,
      windowStart: 0,
      messages: [{ id: "a1", role: "assistant", text: "complete", timestamp: 1_100 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.messages.find((message) => message.id === "a1")?.text, "complete");
  assert.ok(
    entry.messages.find((message) => message.id === "request-1"),
    "pending bubble must survive an incremental update of the previous turn",
  );
});

test("incremental authoritative user still retires the matching pending bubble", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [
      { id: "u1", role: "user", text: "question", timestamp: 1_000 },
      { id: "a1", role: "assistant", text: "partial", timestamp: 1_100 },
      {
        id: "request-1",
        role: "user",
        text: "follow up",
        timestamp: 1_200,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
    ],
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      totalLength: 3,
      upsertFrom: 0,
      windowStart: 0,
      messages: [
        { id: "u1", role: "user", text: "question", timestamp: 1_000 },
        { id: "a1", role: "assistant", text: "partial", timestamp: 1_100 },
        {
          id: "main-entry",
          role: "user",
          text: "follow up",
          timestamp: 1_200,
          meta: { optimisticRequestId: "request-1" },
        },
      ],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.messages.some((message) => message.id === "request-1"), false);
  assert.ok(entry.messages.some((message) => message.id === "main-entry"));
});

test("a binding-changed full snapshot keeps a pending optimistic bubble despite a stale cache agentId", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    agentId: "old-agent",
    messages: [
      {
        id: "request-1",
        role: "user",
        text: "hello",
        timestamp: 2_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
    ],
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      windowStart: 0,
      totalLength: 1,
      messages: [{ id: "old-answer", role: "assistant", text: "old", timestamp: 1_000 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.ok(
    entry.messages.find((message) => message.id === "request-1"),
    "a new runtime activation snapshot must not erase the local send before it reaches the host",
  );
});

test("a pending optimistic bubble is placed before a newer assistant reply", () => {
  const atoms = loadAtoms();
  const previous = [
    { id: "u1", role: "user", text: "q", timestamp: 1_000 },
    {
      id: "request-1",
      role: "user",
      text: "follow-up",
      timestamp: 3_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    },
  ];
  const canonical = [
    previous[0],
    { id: "a2", role: "assistant", text: "reply", timestamp: 4_000 },
  ];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(previous, canonical);
  assert.deepEqual([...merged.map((message) => message.id)], ["u1", "request-1", "a2"]);
});

test("a full snapshot keeps a pending bubble before the reply it triggered", () => {
  const atoms = loadAtoms();
  const previous = [
    { id: "u1", role: "user", text: "q", timestamp: 1_000 },
    {
      id: "request-1",
      role: "user",
      text: "follow-up",
      timestamp: 3_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    },
    { id: "a2", role: "assistant", text: "reply", timestamp: 4_000 },
  ];
  const canonical = [previous[0], previous[2]];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(previous, canonical);
  assert.deepEqual(
    [...merged.map((message) => message.id)],
    ["u1", "request-1", "a2"],
    "the reply must remain after the user message that triggered it",
  );
});

test("a pending optimistic bubble stays after an older canonical message", () => {
  const atoms = loadAtoms();
  const previous = [
    { id: "u1", role: "user", text: "q", timestamp: 1_000 },
    {
      id: "request-1",
      role: "user",
      text: "follow-up",
      timestamp: 3_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    },
  ];
  const canonical = [
    previous[0],
    { id: "a2", role: "assistant", text: "old reply", timestamp: 2_000 },
  ];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(previous, canonical);
  assert.deepEqual([...merged.map((message) => message.id)], ["u1", "a2", "request-1"]);
});

test("an incremental reply is inserted after the pending optimistic bubble, not before it", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [
      { id: "u1", role: "user", text: "q", timestamp: 1_000 },
      { id: "a1", role: "assistant", text: "answer", timestamp: 1_500 },
      {
        id: "request-1",
        role: "user",
        text: "follow-up",
        timestamp: 3_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
    ],
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      upsertFrom: 2,
      totalLength: 3,
      messages: [{ id: "a2", role: "assistant", text: "reply", timestamp: 4_000 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.deepEqual([...entry.messages.map((message) => message.id)], ["u1", "a1", "request-1", "a2"]);
});

test("disk-sourced cache keeps an optimistic bubble until a runtime full snapshot takes over", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    messages: [{ id: "d1", role: "user", text: "disk", timestamp: 1_000 }],
    page: { total: 1, nextBefore: null },
    agentId: "old-agent",
  });
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    messages: [
      { id: "d1", role: "user", text: "disk", timestamp: 1_000 },
      {
        id: "request-1",
        role: "user",
        text: "hello",
        timestamp: 2_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
    ],
    page: { total: 1, nextBefore: null },
  });

  // runtime 启动后的第一条增量不能按 runtime 下标切磁盘分页。
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "new-agent",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "new-agent", upsertFrom: 0, totalLength: 1, messages: [
      { id: "r1", role: "user", text: "runtime", timestamp: 2_500 },
    ] },
  });
  let entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "disk");
  assert.deepEqual([...entry.messages.map((message) => message.id)], ["d1", "request-1"]);

  // 全量接管时接回 pending，不能让磁盘页和本地发送一起消失。
  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "new-agent",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: { agentId: "new-agent", messages: [
      { id: "r1", role: "user", text: "runtime", timestamp: 2_500 },
    ] },
  });
  entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "runtime");
  assert.deepEqual([...entry.messages.map((message) => message.id)], ["request-1", "r1"]);
});

test("a binding-changed full snapshot keeps a pending bubble before an existing reply", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    agentId: "old-agent",
    messages: [
      {
        id: "request-1",
        role: "user",
        text: "follow-up",
        timestamp: 3_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
      { id: "a1", role: "assistant", text: "reply", timestamp: 4_000 },
    ],
    windowStart: 0,
    cardCount: 0,
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "new-agent",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "new-agent",
      messages: [{ id: "a1", role: "assistant", text: "reply", timestamp: 4_000 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.source, "runtime");
  assert.deepEqual(
    [...entry.messages.map((message) => message.id)],
    ["request-1", "a1"],
    "binding handoff must not move the local user bubble behind its reply",
  );
});

test("a pending bubble is dropped when its authoritative user already lives in history", () => {
  const atoms = loadAtoms();
  const previous = [
    {
      id: "host-user",
      role: "user",
      text: "hello",
      timestamp: 2_000,
      meta: { optimisticRequestId: "request-1" },
    },
    {
      id: "request-1",
      role: "user",
      text: "hello",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    },
    { id: "a2", role: "assistant", text: "reply", timestamp: 3_000 },
  ];
  const canonical = [
    previous[0],
    previous[2],
  ];

  const merged = atoms.mergeCanonicalSnapshotWithSlidingOut(
    previous,
    canonical,
    undefined,
    new Set(["request-1"]),
  );
  assert.equal(merged.some((message) => message.id === "request-1"), false);
});

test("an optimistic disk append advances revision so a stale disk page cannot overwrite it", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    messages: [{ id: "d1", role: "user", text: "disk", timestamp: 1_000 }],
    page: { total: 1, nextBefore: null },
  });
  const revisionBefore = store.get(atoms.sessionMessagesCacheAtom)["session-a"].revision;

  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    optimistic: true,
    messages: [{ id: "request-1", role: "user", text: "local", timestamp: 2_000 }],
    page: { total: 1, nextBefore: null },
  });
  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    expectedRevision: revisionBefore,
    messages: [{ id: "stale", role: "user", text: "stale", timestamp: 3_000 }],
    page: { total: 1, nextBefore: null },
  });

  assert.equal(applied, false);
  assert.equal(
    store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages[0].id,
    "request-1",
  );
});

test("a pending bubble is dropped when the host user is already in the history prefix", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [
      {
        id: "request-1",
        role: "user",
        text: "hello",
        timestamp: 2_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
    ],
    history: {
      messages: [{
        id: "host-user",
        role: "user",
        text: "hello",
        timestamp: 2_000,
        meta: { optimisticRequestId: "request-1" },
      }],
      nextBefore: 10,
    },
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      messages: [{ id: "a2", role: "assistant", text: "reply", timestamp: 3_000 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.messages.some((message) => message.id === "request-1"), false);
  assert.equal(entry.history?.messages[0].id, "host-user");
});

test("a disk snapshot cannot overwrite a pending optimistic bubble even at the same revision", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    messages: [{
      id: "request-1",
      role: "user",
      text: "local",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    }],
    page: { total: 1, nextBefore: null },
  });
  const revision = store.get(atoms.sessionMessagesCacheAtom)["session-a"].revision;

  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    expectedRevision: revision,
    messages: [{ id: "stale", role: "user", text: "disk", timestamp: 1_000 }],
    page: { total: 1, nextBefore: null },
  });

  assert.equal(applied, false);
  assert.equal(store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages[0].id, "request-1");
});

test("settling a disk-sourced pending bubble can still write the cache", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    messages: [{
      id: "request-1",
      role: "user",
      text: "local",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    }],
    page: { total: 1, nextBefore: null },
  });

  const applied = store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "disk",
    optimistic: true,
    messages: [{
      id: "request-1",
      role: "user",
      text: "local",
      timestamp: 2_000,
      meta: { optimistic: true, optimisticRequestId: "request-1" },
    }],
    page: { total: 1, nextBefore: null },
  });

  assert.equal(applied, true);
  assert.equal(
    store.get(atoms.sessionMessagesCacheAtom)["session-a"].messages[0].meta?.optimisticPending,
    undefined,
  );
});

test("an incremental update maps around a pending bubble that sits before the upsert offset", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [
      {
        id: "request-1",
        role: "user",
        text: "follow-up",
        timestamp: 3_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
      { id: "a1", role: "assistant", text: "answer", timestamp: 1_000 },
      { id: "a2", role: "assistant", text: "older", timestamp: 2_000 },
    ],
    windowStart: 0,
    cardCount: 0,
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      upsertFrom: 1,
      totalLength: 2,
      messages: [{ id: "a2", role: "assistant", text: "newer", timestamp: 4_000 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.deepEqual(
    [...entry.messages.map((message) => message.id)],
    ["a1", "request-1", "a2"],
    "the runtime message before the pending bubble must survive the offset remap",
  );
});

test("an incremental append keeps a pending bubble before a reply already in the prefix", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [
      { id: "u1", role: "user", text: "q", timestamp: 1_000 },
      {
        id: "request-1",
        role: "user",
        text: "follow-up",
        timestamp: 3_000,
        meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
      },
      { id: "a1", role: "assistant", text: "answer", timestamp: 4_000 },
    ],
    windowStart: 0,
    cardCount: 0,
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      upsertFrom: 2,
      totalLength: 3,
      messages: [{ id: "a2", role: "assistant", text: "more", timestamp: 5_000 }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.deepEqual(
    [...entry.messages.map((message) => message.id)],
    ["u1", "request-1", "a1", "a2"],
    "a prefix reply that comes after the pending bubble must not jump ahead of it",
  );
});

test("an incremental payload may reuse the local optimistic id for the authoritative row", () => {
  const atoms = loadAtoms();
  const store = createStore();
  store.set(atoms.cacheSessionMessagesAtom, {
    sessionId: "session-a",
    source: "runtime",
    messages: [{
      id: "request-1",
      role: "user",
      text: "hello",
      timestamp: 1_000,
      meta: { optimistic: true, optimisticRequestId: "request-1", optimisticPending: true },
    }],
    windowStart: 0,
    cardCount: 0,
  });

  store.set(atoms.applySessionRuntimeEventAtom, {
    sessionId: "session-a",
    agentId: "agent-a",
    runtimeGeneration: 1,
    sourceChannel: "agents:message",
    payload: {
      agentId: "agent-a",
      upsertFrom: 0,
      totalLength: 1,
      messages: [{
        id: "request-1",
        role: "user",
        text: "hello",
        timestamp: 1_000,
        meta: { optimisticRequestId: "request-1" },
      }],
    },
  });

  const entry = store.get(atoms.sessionMessagesCacheAtom)["session-a"];
  assert.equal(entry.messages.length, 1);
  assert.equal(entry.messages[0].meta?.optimistic, undefined);
  assert.equal(entry.messages[0].meta?.optimisticRequestId, "request-1");
});
