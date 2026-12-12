import assert from "node:assert/strict";
import test from "node:test";
import { createStore } from "jotai/vanilla";
import { selectAtom } from "jotai/utils";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

// Load the production timeline helpers once. No hook or IPC is needed for geometry.
const { restoreTimelineAnchor, isTimelineAtBottom, resolveTimelineTopCompensation, hasMoreRuntimeHistory } =
  loadTsCommonJs("src/renderer/src/hooks/useSessionTimelineController.ts", {
    stubs: {
      "../atoms": {},
      "../desktopApi": {},
      "../i18n": { t: (key) => key },
      "../utils/notice": {},
      "../utils/sessionCommands": {},
    },
  });

test("timeline pagination restores the load-more anchor instead of jumping the viewport", () => {
  assert.equal(restoreTimelineAnchor(240, 600), 840);
  assert.equal(restoreTimelineAnchor(0, 0), 0);
});

test("timeline auto-scroll only sticks while the reader remains near the bottom", () => {
  assert.equal(isTimelineAtBottom(980, 1100, 120), true);
  assert.equal(isTimelineAtBottom(700, 1100, 120), false);
});

test("background Session cache changes retain the selected timeline slice", () => {
  const { sessionMessagesCacheAtom } = loadTsCommonJs("src/renderer/src/atoms/session-atoms.ts");
  const store = createStore();
  const currentMessages = [{ id: "current" }];
  const selectedMessages = selectAtom(
    sessionMessagesCacheAtom,
    (cache) => cache.current?.messages,
    Object.is,
  );
  store.set(sessionMessagesCacheAtom, {
    current: { messages: currentMessages },
    background: { messages: [{ id: "old" }] },
  });
  const before = store.get(selectedMessages);
  store.set(sessionMessagesCacheAtom, {
    current: { messages: currentMessages },
    background: { messages: [{ id: "new" }] },
  });
  assert.equal(store.get(selectedMessages), before);
});

test("load-more compensation also compensates at the very top so the viewport does not change screen", () => {
  assert.equal(resolveTimelineTopCompensation(0, 600), 600);
  assert.equal(resolveTimelineTopCompensation(8, 600), 608);
  assert.equal(resolveTimelineTopCompensation(240, 600), 840);
  assert.equal(resolveTimelineTopCompensation(9, -100), -91);
  assert.equal(resolveTimelineTopCompensation(240, 0), 240);
});

test("runtime history still has more after a cursor-less slide-out prefix", () => {
  const history = { messages: [{ id: "h1" }], nextBefore: null };
  assert.equal(hasMoreRuntimeHistory({ source: "runtime", windowStart: 18, windowStartFilePos: 24, history }), true);
  assert.equal(hasMoreRuntimeHistory({ source: "runtime", windowStart: 18, history }), true);
  assert.equal(hasMoreRuntimeHistory({ source: "runtime", windowStart: 18, history: { ...history, nextBefore: 12 } }), true);
  assert.equal(hasMoreRuntimeHistory({ source: "runtime", windowStart: 0, windowStartFilePos: 24, history }), true);
  assert.equal(hasMoreRuntimeHistory({ source: "runtime", windowStart: 0, windowStartFilePos: 0 }), false);
  assert.equal(hasMoreRuntimeHistory({ source: "disk", windowStart: 18 }), false);
});
