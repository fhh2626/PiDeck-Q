import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { atom, useAtomValue, useSetAtom, useStore } from "jotai";
import { selectAtom } from "jotai/utils";
import { desktopApi } from "../desktopApi";
import type { AgentRuntimeState, ChatMessage, SessionHistoryMutationProjection, SessionRuntimeTarget } from "../../../shared/types";
import {
	cacheSessionMessagesAtom,
	clearSessionHistoryAtom,
	countUserTurns,
	MIN_DISPLAY_TURNS,
	filterOptimisticallyDeletedMessages,
	optimisticDeletedIdsBySessionIdAtomFamily,
	prependSessionHistoryPageAtom,
	prependSessionMessagePageAtom,
	releaseSessionHistoryAtom,
	replaceSessionHistoryAfterMutationAtom,
	replaceHistoryPrefixAfterVersionDriftAtom,
	sessionMessagesCacheAtom,
	sessionMessageCacheBySessionIdAtomFamily,
	sessionMessageLoadStateBySessionIdAtomFamily,
	sessionMessageResyncRequestAtom,
	sessionRuntimeByIdAtom,
	sessionRuntimeBySessionIdAtomFamily,
	saveSessionScrollAnchorAtom,
	sessionScrollAnchorByIdAtom,
	setSessionMessageLoadStateAtom,
	touchSessionMessagesAtom,
	type SessionMessageCacheEntry,
	type SessionScrollAnchor,
} from "../atoms";
import { t } from "../i18n";
import { showNotice } from "../utils/notice";
import { toSessionRuntimeTarget } from "../utils/sessionCommands";
import type { MessageScrollerScrollApi } from "../components/agents/message-scroller";
import {
  TIMELINE_SCROLLED_MAX_ITEMS,
  TIMELINE_SCROLLED_TURN_LIMIT,
  TIMELINE_WINDOW_EXPAND_STEP,
} from "../components/session/timeline/turnRenderWindow";
import {
  anchorRowId,
  resolveAnchorMessageId,
  resolveAnchorRestore,
  resolveAnchorRow,
} from "./timelineScrollAnchor";

/** 滚动接近顶部自动加载历史的阈值（px，2026-11 轮次模型）：
 *  贴顶（≤8px）才触发翻页——「滑到底才翻」，避免在顶部附近任何滚动都连翻历史页。
 *  仅用于「是否触发翻页」，不得再当作「顶部不补偿」阈值：贴顶也必须补偿。 */
export const HISTORY_AUTO_LOAD_THRESHOLD = 8;
/** 翻页冷却（ms）：加载完成后立即再滚到顶不连翻，需停顿后重新触发（防惯性滚动连翻多页）。 */
const HISTORY_AUTO_LOAD_COOLDOWN_MS = 300;

let nextLoadSequence = 0;
/** 会话加载请求序号（防迟到响应串台）。键按 sessionId 累积，LRU 裁剪防无界增长（2026-10）。 */
const latestLoadBySession = new Map<string, number>();
const LATEST_LOAD_LRU_LIMIT = 20;
function trackLatestLoad(sessionId: string, sequence: number) {
	latestLoadBySession.set(sessionId, sequence);
	if (latestLoadBySession.size <= LATEST_LOAD_LRU_LIMIT) return;
	// 超限：删最早 set 的键（Map 迭代序 = 插入序）
	const oldest = latestLoadBySession.keys().next().value;
	if (oldest !== undefined) latestLoadBySession.delete(oldest);
}
/** sessionId 为空时的占位 atom：恒 undefined（无会话不订缓存条目）。 */
const NO_CACHE_ENTRY_ATOM = atom(undefined);
const NO_LOAD_STATE_ATOM = atom(undefined);

// 用户主动向上滚超过此阈值后停止自动跟底。值设很小是为了让用户稍微滚一点就能挣脱自动滚动，
// 避免流式消息频繁触发 ResizeObserver/MutationObserver 把用户弹回底部造成"颤抖"。
const BOTTOM_THRESHOLD = 16;
const LEGACY_OWNER_KEY = "legacy";
/**
 * 保底显示轮数差额（2026-12 用户要求：运行中会话至少显示 50 轮）。
 * 返回需要补的轮数，0 表示不补；取值范围 0..MIN_DISPLAY_TURNS
 * （两边都为 0 轮时最大，等于服务端单页上限 50，调用方无需再截断）。
 * - busy（正在加载历史页/首屏或上滚补页）时不补，避免并发补页互相顶掉。
 * - 没有更早历史（hasMore=false）时不补，补也是空页。
 * - 已满足下限时返回 0。
 * 调用方按实际状态缓存尝试键（同 revision + 前缀长度只试一次），避免请求循环。
 */
export function resolveMinimumHistoryTopUp(input: {
	historyTurns: number;
	windowTurns: number;
	hasMore: boolean;
	busy: boolean;
}): number {
	if (input.busy || !input.hasMore) return 0;
	const missingTurns = MIN_DISPLAY_TURNS - (input.historyTurns + input.windowTurns);
	return missingTurns > 0 ? missingTurns : 0;
}

/**
 * 历史页初始读取轮数（2026-12 统一 50 轮）：首屏显示最近 50 轮对话，
 * 与主进程 DISPLAY_WINDOW_TURNS / 渲染挂载窗口同一口径。
 * 轮次起点对齐 user 消息；工具调用不额外占轮数。
 */
export const INITIAL_HISTORY_TURN_PAGE_SIZE = 50;
/** runtime 窗口会话「加载更多对话」的单页轮数（与主进程 DEFAULT_TURN_PAGE_SIZE 对齐） */
export const RUNTIME_HISTORY_TURN_PAGE_SIZE = 3;
/**
 * 版本漂移重建的安全页数上限：压缩后从当前接缝重读到旧前缀深度；
 * 超出说明文件被持续改写，放弃本次重建（保留旧前缀，下次滚动再试）。
 */
export const HISTORY_REBUILD_MAX_PAGES = 20;

/** Ordinary stream updates can advance the cache revision without invalidating a history read. */
function ownsHistoryRead(start: SessionMessageCacheEntry, current: SessionMessageCacheEntry | undefined) {
  return current?.source === "runtime" && current.agentId === start.agentId && current.historyReset === start.historyReset;
}

/** A usable page may return after its runtime detached or reused the same agent id. */
function historyReadTarget(store: ReturnType<typeof useStore>, sessionId: string): SessionRuntimeTarget | undefined {
  const runtime = store.get(sessionRuntimeByIdAtom)[sessionId];
  if (!runtime?.agentId || runtime.status === "detached" || runtime.status === "closed") return undefined;
  return { sessionId, agentId: runtime.agentId, runtimeGeneration: runtime.runtimeGeneration };
}

function historyReadTargetCurrent(store: ReturnType<typeof useStore>, expected?: SessionRuntimeTarget) {
  if (!expected) return true;
  const current = historyReadTarget(store, expected.sessionId);
  return current?.agentId === expected.agentId && current.runtimeGeneration === expected.runtimeGeneration;
}

/**
 * 增量续页遇到文件版本漂移（压缩改写）时，从当前 runtime 接缝重新读取一批连续页，
 * 恢复到早先已加载的深度。
 *
 * 为什么不能沿用旧做法（把旧前缀整段丢掉、以单页作新起点）：
 * 用户已加载的中间段会直接消失，表现为「更早几条 + 最新几条、中间没了」。
 * 重建期间旧前缀保持不动；任何一页失败/版本再变/会话卸载就整体放弃，不落地部分结果。
 */
export async function rebuildHistoryPrefixAfterVersionDrift(deps: {
  sessionId: string;
  sequence: number;
  store: ReturnType<typeof useStore>;
  targetTurnCount: number;
  anchorFilePos?: number;
  /** 陈旧判定（默认按 per-session 加载序号）；测试可注入以驱动失败路径。 */
  isCurrent?: () => boolean;
}): Promise<boolean> {
  const { sessionId, sequence, store, targetTurnCount, anchorFilePos } = deps;
  const isCurrent = deps.isCurrent ?? (() => latestLoadBySession.get(sessionId) === sequence);
  const entryAtStart = store.get(sessionMessagesCacheAtom)[sessionId];
  if (!entryAtStart || entryAtStart.source !== "runtime") return false;
  const target = historyReadTarget(store, sessionId);
  const anchorMessage = entryAtStart.messages.find((m) => typeof m.meta?.entryId === "string");
  const anchorEntryId = typeof anchorMessage?.meta?.entryId === "string"
    ? anchorMessage.meta.entryId
    : undefined;
  // 接缝游标优先级（不可交换）：显式 anchorFilePos > 窗口 entryId > 缓存里的 windowStartFilePos。
  // 大历史窗口（skipEntries）消息可能整体缺 entryId：续页时调用方不传 anchorFilePos，
  // 若这里只用窗口 entryId 会直接放弃重建，表现为「压缩后旧前缀永久陈旧」。
  // 注意不能用 windowStartFilePos 压过 entryId——那会把普通会话也改成数值游标。
  let cursor: { requestBefore?: number; anchorEntryId?: string };
  if (typeof anchorFilePos === "number") {
    cursor = { requestBefore: anchorFilePos };
  } else if (anchorEntryId !== undefined) {
    cursor = { anchorEntryId };
  } else if (typeof entryAtStart.windowStartFilePos === "number") {
    cursor = { requestBefore: entryAtStart.windowStartFilePos };
  } else {
    return false;
  }

  const pages: Awaited<ReturnType<typeof readRuntimeHistoryTurnPage>>[] = [];
  let turns = 0;
  // 版本锚定：第一页的 indexVersion 就是重建后的权威版本；后续页必须一致，
  // 否则文件又在改写，继续读会把两个版本的消息拼在一起。
  let rebuildVersion: string | undefined;
  try {
    for (let page = 0; page < HISTORY_REBUILD_MAX_PAGES && turns < targetTurnCount; page += 1) {
      if (!isCurrent()) return false;
      const result = await readRuntimeHistoryTurnPage(sessionId, RUNTIME_HISTORY_TURN_PAGE_SIZE, cursor);
      if (!isCurrent()) return false;
      const latest = store.get(sessionMessagesCacheAtom)[sessionId];
      if (!historyReadTargetCurrent(store, target) || !ownsHistoryRead(entryAtStart, latest)) return false;
      if (rebuildVersion === undefined) {
        rebuildVersion = result.indexVersion;
      } else if (result.indexVersion !== rebuildVersion) {
        return false;
      }
      pages.push(result);
      for (const message of result.messages) {
        if (message.role === "user") turns += 1;
      }
      // 到顶（nextBefore === null）：重建后的前缀本身就是完整的，停止继续读
      if (result.nextBefore === null) break;
      cursor = result.nextBeforeEntryId
        ? { anchorEntryId: result.nextBeforeEntryId }
        : { requestBefore: result.nextBefore };
    }
  } catch {
    // 读页失败（IPC/会话已卸载/索引异常）：保留旧前缀，下次滚动再重建。
    // 不能把异常抛给调用链——那里只负责触发，没有局部错误处理。
    return false;
  }
  if (pages.length === 0) return false;

  // 原子替换：一次性把新前缀交给 atom（携带 expectedRevision 防止等待期间被别的写入抢先）。
  const currentEntry = store.get(sessionMessagesCacheAtom)[sessionId];
  if (!currentEntry || currentEntry.source !== "runtime") return false;
  // 读页从接缝往更早推进：pages[0] 最靠近窗口（最新），末页最老。
  // 前缀数组必须按「旧 → 新」排列（渲染是 [...history.messages, ...窗口]），
  // 因此反转页序后拼接；页内消息已是旧到新，不要反转页内顺序。
  const oldestPage = pages[pages.length - 1];
  const chronologicalMessages = [...pages].reverse().flatMap((item) => item.messages);
  const applied = store.set(replaceHistoryPrefixAfterVersionDriftAtom, {
    sessionId,
    expectedRevision: currentEntry.revision,
    page: {
      messages: chronologicalMessages,
      total: pages[0].total,
      // 续页游标取最老页（反转前数组末项）：反转后末项是最新页，其 nextBefore 指向本段中间。
      nextBefore: oldestPage.nextBefore,
      ...(oldestPage.nextBeforeEntryId
        ? { nextBeforeEntryId: oldestPage.nextBeforeEntryId }
        : {}),
      indexVersion: rebuildVersion,
    },
  });
  return applied;
}

/**
 * runtime 窗口会话的磁盘轮次页读取（2026-11 mutation 历史刷新抽出）：
 * 「正常加载更多」与「编辑/删除成功后的历史重读」共用同一 API 调用与锚点参数形状，
 * 避免两条路径各自复制一份 readRecordMessagePage 调用后行为漂移。
 * beforeEntryId：页最旧条目 entryId（续页游标）；requestBefore：数值游标兜底
 * （windowStartFilePos 场景）。两者都缺省时读首页。
 */
export function readRuntimeHistoryTurnPage(
	sessionId: string,
	pageSize: number,
	params: { requestBefore?: number; anchorEntryId?: string } = {},
) {
	const { requestBefore, anchorEntryId } = params;
	return desktopApi.sessions.readRecordMessagePage(
		sessionId,
		requestBefore,
		pageSize,
		{ unit: "turn", beforeEntryId: anchorEntryId },
	);
}

type Tagged<T> = { ownerKey: string; value: T };
type TimelineAnchor = { height: number; top: number };

/**
 * 锚点读取结果。三态而不是 `SessionScrollAnchor | null`：
 * 命中测试失败（unresolved）与「在底部」（at-bottom → 应清除锚点）必须分开，
 * 否则一次量不到就会把用户正在看的位置抹掉。
 */
import type { TimelineViewportAdapter, AnchorReading } from "../components/session/timeline/TimelineViewportAdapter";
export type { TimelineViewportAdapter, AnchorReading };

export function isTimelineAtBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): boolean {
  return scrollHeight - scrollTop - clientHeight < BOTTOM_THRESHOLD;
}

export function restoreTimelineAnchor(previousTop: number, heightDelta: number): number {
  return previousTop + heightDelta;
}

/** 顶部补偿（数据 prepend / turn 窗口扩大共用）：
 *  前插或窗口扩大后，始终用高度差把当前阅读位置留在原地——视口里的消息不换屏，
 *  新加载/展开的内容接在上方。贴顶（scrollTop ≤ HISTORY_AUTO_LOAD_THRESHOLD）同样要加，
 *  把 scrollTop 留在 0 会让新内容直接占住当前屏。
 *  返回补偿后的 scrollTop。 */
export function resolveTimelineTopCompensation(
  previousTop: number,
  heightDelta: number,
): number {
  return restoreTimelineAnchor(previousTop, heightDelta);
}

export function matchesTimelineOwner(
  taggedOwnerKey: string,
  currentOwnerKey: string,
): boolean {
  return taggedOwnerKey === currentOwnerKey;
}

export function isSessionRuntimeBusy(
  status: string | undefined,
  state: AgentRuntimeState | undefined,
): boolean {
  // idle/error/closed 是停止的权威边沿；旧 runtime-state 可能稍后到达，
  // 不能让滞后的 isStreaming/isExecutingTool 把页面继续显示为运行中。
  if (status === "idle" || status === "error" || status === "closed" || status === "detached") return false;
  return Boolean(status === "running" || state?.isStreaming || state?.isExecutingTool);
}

/** 用户主动发送才算「正在启动」。输入预热也会把 runtime 打成 starting，但不能锁输入框。 */
export function isUserFacingSessionStart(sendStatus: string | undefined): boolean {
  return sendStatus === "activating";
}

export function deriveSessionSurfaceRuntime(
  messageCount: number,
  messageLoadStatus: string | undefined,
  sendStatus: string | undefined,
  runtimeStatus: string | undefined,
  runtimeState: AgentRuntimeState | undefined,
  hasCachedEntry?: boolean,
) {
  const activating = isUserFacingSessionStart(sendStatus);
  const status = activating ? "starting" : runtimeStatus;
  return {
    status,
    isLoading: messageCount === 0 && (
      messageLoadStatus === "loading" ||
      // 挂载首帧 loadState 尚未写入（passive effect 在 paint 后才置 loading），
      // undefined 一律视为加载中——否则有历史的会话会被误判为「空会话」，
      // 闪出 SessionStartSurface 起始页（打开/切回大会话闪屏根因）。
      messageLoadStatus === undefined ||
      // ready 但缓存条目不存在（从未写入或被 LRU 淘汰）＝ disk 读取结果尚未到达
      // （cacheMessages 对 disk 读取无论空/非空都会创建条目）：必须钉在骨架屏。
      // 缓存条目已存在（即使 messages 为空）说明 disk 已返回——空会话显示起始页
      // 是合法终态，不会进入加载死循环。读取失败（error）不在此列。
      // 预热/发送 activating 不能再钉骨架：空会话应留在起始页，避免「输入一半整页闪骨架」。
      (messageLoadStatus === "ready" && !hasCachedEntry)
    ),
    isStarting: activating,
    isBusy: activating || sendStatus === "sending" || isSessionRuntimeBusy(status, runtimeState),
  };
}

export function canLoadSessionTimelineMore(isStarting: boolean, messageCount: number): boolean {
  // 只在初始加载（无消息）时隐藏按钮；runtime 创建期间已有消息则不隐藏
  return !(isStarting && messageCount === 0);
}

/**
 * runtime 窗口会话是否还能再补更早的历史。
 * slideOut 合成的 history 常只有消息、没有真实分页游标（nextBefore 会被写成 null），
 * 不能据此判定「已经到顶」——否则长会话滚到顶既不显示更早消息，也不出现加载按钮。
 */
export function hasMoreRuntimeHistory(entry: {
  source?: string;
  windowStart?: number;
  windowStartFilePos?: number;
  history?: {
    nextBefore: number | null;
    nextBeforeEntryId?: string | null;
    exhausted?: boolean;
  };
} | undefined): boolean {
  if (!entry || entry.source !== "runtime") return false;
  if (entry.history?.exhausted) return false;
  if (entry.history) {
    if (entry.history.nextBefore !== null) return true;
    if (typeof entry.history.nextBeforeEntryId === "string" && entry.history.nextBeforeEntryId) {
      return true;
    }
    // 只有 slideOut 合成出的前缀：游标未知。窗口起点或文件游标 >0 仍说明前面还有历史。
    return (entry.windowStart ?? 0) > 0 || (typeof entry.windowStartFilePos === "number" && entry.windowStartFilePos > 0);
  }
  return (entry.windowStart ?? 0) > 0 || (typeof entry.windowStartFilePos === "number" && entry.windowStartFilePos > 0);
}

export function isLatestTimelineRunBusy(
  isAgentBusy: boolean,
  index: number,
  runCount: number,
): boolean {
  return isAgentBusy && index === runCount - 1;
}

/** 编辑/删除成功后的历史重读快照：await 前捕获，固定原 session 与已加载深度。 */
export type HistoryMutationRefreshSnapshot = {
	sessionId: string;
	expectedMutationSequence: number;
	target?: SessionRuntimeTarget;
	loadedHistoryTurnCount: number;
	loadedHistoryMessageCount: number;
	anchorMessageId?: string;
};

// ── 编辑/删除成功后的历史重读（2026-11 mutation 刷新路径）──
// 根因：旧消息通常已进入 cache.history.messages，后端重发的 runtime 全量只刷窗口段；
// fileVersion 兑底要等下一次全量 flush 才生效，用户看到的是残留旧文案。
// 修复：mutation 成功后按「修改前已加载轮数」重读历史页，一次性原子替换 history 前缀。

/** 发放给 mutation 快照的递增序号 */
const issuedMutationSequenceBySession = new Map<string, number>();
/** 当前已确认成功并处于活跃状态的 mutation sequence（只有成功 mutation 才能占用此代际） */
const activeMutationSequenceBySession = new Map<string, number>();

/** 计算 history.messages 覆盖的轮数：复用渲染层 agent-run 分组的同一约定
 * （user 消息 = 轮次起点），与主进程 findTurnPageStart / 轮次分页口径一致。 */
export function countLoadedHistoryTurns(historyMessages: ChatMessage[]): number {
	let turns = 0;
	for (const message of historyMessages) {
		if (message.role === "user") turns += 1;
	}
	// 无 user 消息的开头碎片也算一轮（与 findTurnPageStart 的「开头碎片归入首轮」一致）
	return turns > 0 ? turns : (historyMessages.length > 0 ? 1 : 0);
}

/**
 * mutation 发起前捕获刷新快照：固定 sessionId + 当前 revision + 已加载深度。
 * 必须在 await 前调用——API 等待期间切走 session 后仍能正确刷新原会话。
 * 未加载任何历史（或非 runtime 缓存）时返回 null：跳过重读，后端 immediate emit 已足够。
 */
export function captureHistoryMutationRefresh(
	store: ReturnType<typeof useStore>,
	sessionId: string | undefined,
): HistoryMutationRefreshSnapshot | null {
	if (!sessionId) return null;
	const entry = store.get(sessionMessagesCacheAtom)[sessionId];
	if (!entry || entry.source !== "runtime") return null;
	if (!entry.history || entry.history.messages.length === 0) return null;
	// 锚点行 id：优先当前滚动锚点；删除锚点本身时由 refresh 完成后找替代锚点。
	const anchor = store.get(sessionScrollAnchorByIdAtom)[sessionId] ?? undefined;
	const nextSequence = (issuedMutationSequenceBySession.get(sessionId) ?? 0) + 1;
	issuedMutationSequenceBySession.set(sessionId, nextSequence);
	// 注意：此处仅发放快照序号，不写 entry.mutationSequence，也不更新 activeMutationSequence；
	// 只有 mutation API 真正成功并进入 refreshHistoryAfterMutation 时才激活该 sequence。
	return {
		sessionId,
		expectedMutationSequence: nextSequence,
		target: historyReadTarget(store, sessionId),
		loadedHistoryTurnCount: countLoadedHistoryTurns(entry.history.messages),
		loadedHistoryMessageCount: entry.history.messages.length,
		anchorMessageId: anchor?.messageId,
	};
}

/**
 * mutation 成功后的历史重读：从新的 runtime/history 接缝重新建立分页，
 * 连续读到不低于修改前深度（或到顶），一次性原子替换。全程不写中间态 UI。
 *
 * 乱序保护：per-session sequence + expectedRevision 双守卫（atom 内再验一次）。
 * 失败处理：编辑/删除本身已成功，不清 runtime 数据、不报「操作失败」，
 * 只清掉可能陈旧的历史前缀并提示重新上翻（下次读取必然从新文件获取）。
 */
export async function refreshHistoryAfterMutation(
	deps: { store: ReturnType<typeof useStore> },
	snapshot: HistoryMutationRefreshSnapshot | null,
	projection?: SessionHistoryMutationProjection | void,
): Promise<void> {
	if (!snapshot) return;
	const { store } = deps;
	const { sessionId } = snapshot;
	if (!historyReadTargetCurrent(store, snapshot.target)) return;

	// 若已有更新的 mutation 成功激活，此较旧 mutation 视为过时直接放弃
	const currentActive = activeMutationSequenceBySession.get(sessionId) ?? 0;
	if (snapshot.expectedMutationSequence < currentActive) return;

	// 激活本 mutation sequence，并写入 cache entry 供后续 runtime flush 继承
	activeMutationSequenceBySession.set(sessionId, snapshot.expectedMutationSequence);
	const entryAtStart = store.get(sessionMessagesCacheAtom)[sessionId];
	if (entryAtStart?.source !== "runtime") return;
	store.set(sessionMessagesCacheAtom, {
		...store.get(sessionMessagesCacheAtom),
		[sessionId]: {
			...entryAtStart,
			mutationSequence: snapshot.expectedMutationSequence,
		},
	});

	const expectedRevision = projection?.historyMutationRevision;
	let readStart = entryAtStart;
	if (expectedRevision !== undefined && (readStart.historyMutationRevision ?? 0) < expectedRevision) {
		const projected = await waitForHistoryMutationProjection(store, snapshot, entryAtStart.agentId, expectedRevision);
		if (!projected) return;
		readStart = projected;
	}
	const firstResult = await rereadHistoryAfterMutation(store, snapshot, readStart);
	if (firstResult === "retry") {
		const latest = store.get(sessionMessagesCacheAtom)[sessionId];
		// The HTTP completion can overtake its SSE replacement. Discard the pages
		// from the old seam and retry once at the current seam, unless superseded.
		if (latest?.source === "runtime" && latest.agentId === entryAtStart.agentId
			&& latest.mutationSequence === snapshot.expectedMutationSequence
			&& activeMutationSequenceBySession.get(sessionId) === snapshot.expectedMutationSequence) {
			await rereadHistoryAfterMutation(store, snapshot, latest);
		}
	}
}

/** RPC and SSE are independent. Never start a reread on the old seam while SSE catches up. */
function waitForHistoryMutationProjection(
	store: ReturnType<typeof useStore>,
	{ sessionId, expectedMutationSequence, target }: HistoryMutationRefreshSnapshot,
	agentId: string | undefined,
	expectedRevision: number,
): Promise<SessionMessageCacheEntry | undefined> {
	const entryAtom = sessionMessageCacheBySessionIdAtomFamily(sessionId);
	return new Promise((resolve) => {
		let settled = false;
		const finish = (entry?: SessionMessageCacheEntry) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribeEntry();
			unsubscribeRuntime?.();
			resolve(entry);
		};
		const check = () => {
			const entry = store.get(entryAtom);
			if (!historyReadTargetCurrent(store, target) || entry?.source !== "runtime"
				|| entry.agentId !== agentId || entry.mutationSequence !== expectedMutationSequence) {
				finish();
			} else if ((entry.historyMutationRevision ?? 0) >= expectedRevision) {
				finish(entry);
			}
		};
		const timer = setTimeout(() => {
			showNotice(t("message.mutationHistoryRefreshFailed"), 5000, "warning", undefined, undefined, {
				source: "session.mutation-history-refresh-timeout",
			});
			finish();
		}, 5_000);
		const unsubscribeEntry = store.sub(entryAtom, check);
		const unsubscribeRuntime = target ? store.sub(sessionRuntimeBySessionIdAtomFamily(sessionId), check) : undefined;
		check();
	});
}

/** Reads one continuous prefix against the window that owned the starting cursor. */
async function rereadHistoryAfterMutation(
	store: ReturnType<typeof useStore>,
	snapshot: HistoryMutationRefreshSnapshot,
	entryAtStart: SessionMessageCacheEntry,
): Promise<"retry" | void> {
	const { sessionId, target } = snapshot;
	if (!historyReadTargetCurrent(store, target)) return;
	try {
		// 首页锚点：以当前 runtime 窗口首条有 entryId 的消息为锚（接缝）。
		const anchorMessage = entryAtStart.messages.find(
			(m) => typeof m.meta?.entryId === "string",
		);
		const anchorEntryId = typeof anchorMessage?.meta?.entryId === "string"
			? anchorMessage.meta.entryId
			: undefined;
		const anchorFilePos = !anchorEntryId && typeof entryAtStart.windowStartFilePos === "number"
			? entryAtStart.windowStartFilePos
			: undefined;
		if (!anchorEntryId && anchorFilePos === undefined) throw new Error("no-history-anchor");

		const freshPages: Awaited<ReturnType<typeof readRuntimeHistoryTurnPage>>[] = [];
		let freshTurns = 0;
		let exhausted = false;
		// 续页游标来自新读取到的页（不能继承旧缓存的 nextBefore/nextBeforeEntryId）
		let cursor: { requestBefore?: number; anchorEntryId?: string } = anchorFilePos !== undefined
			? { requestBefore: anchorFilePos }
			: { anchorEntryId };
		while (freshTurns < snapshot.loadedHistoryTurnCount && !exhausted) {
			if (activeMutationSequenceBySession.get(sessionId) !== snapshot.expectedMutationSequence) return;
			const page = await readRuntimeHistoryTurnPage(sessionId, RUNTIME_HISTORY_TURN_PAGE_SIZE, cursor);
			if (!historyReadTargetCurrent(store, target) || activeMutationSequenceBySession.get(sessionId) !== snapshot.expectedMutationSequence) return;
			if (!ownsHistoryRead(entryAtStart, store.get(sessionMessagesCacheAtom)[sessionId])) return "retry";
			freshPages.push(page);
			for (const message of page.messages) {
				if (message.role === "user") freshTurns += 1;
			}
			if (page.nextBefore === null) {
				exhausted = true;
			} else if (page.nextBeforeEntryId) {
				cursor = { anchorEntryId: page.nextBeforeEntryId };
			} else {
				cursor = { requestBefore: page.nextBefore };
			}
		}

		if (activeMutationSequenceBySession.get(sessionId) !== snapshot.expectedMutationSequence) return;

		// 时间顺序合并（每页内部已有序、页间由旧到新）：直接拼接。
		const merged = freshPages.flatMap((page) => page.messages);
		const lastPage = freshPages[freshPages.length - 1];
		const applied = store.set(replaceSessionHistoryAfterMutationAtom, {
			sessionId,
			expectedMutationSequence: snapshot.expectedMutationSequence,
			messages: merged,
			nextBefore: lastPage?.nextBefore ?? null,
			nextBeforeEntryId: lastPage?.nextBeforeEntryId,
			exhausted,
			version: lastPage?.indexVersion,
		});
		if (applied) {
			// 锚点维护：原锚点消息仍在 → 不动（滚动位置自然保持）；
			// 锚点被删 → 用新历史中最接近窗口接缝的存活消息替代，避免下次恢复失败。
			const anchorId = snapshot.anchorMessageId;
			if (anchorId && !merged.some((m) => m.id === anchorId)) {
				const replacement = [...merged].reverse().find((m) => m.id);
				store.set(saveSessionScrollAnchorAtom, {
					sessionId,
					anchor: replacement ? {
						messageId: replacement.id,
						offsetTop: 0,
						visibleCount: 0,
						savedAt: Date.now(),
					} : null,
				});
			}
		}
	} catch {
		// 防御：若当前 entry 已被更新的成功 mutation 接管，不得清空新 mutation 刚刷好的历史
		const entry = store.get(sessionMessagesCacheAtom)[sessionId];
		if (!historyReadTargetCurrent(store, target) || entry?.mutationSequence !== snapshot.expectedMutationSequence ||
			activeMutationSequenceBySession.get(sessionId) !== snapshot.expectedMutationSequence) return;
		if (!ownsHistoryRead(entryAtStart, entry)) return "retry";

		if (entry.history) {
			store.set(clearSessionHistoryAtom, sessionId);
		}
		showNotice(t("message.mutationHistoryRefreshFailed"), 5000, "warning", undefined, undefined, {
			source: "session.mutation-history-refresh-failed",
		});
	}
}

export type SessionTimelineController = {
  timelineRef: RefObject<HTMLElement | null>;
  messages: ChatMessage[];
	visibleMessages: ChatMessage[];
	totalMessageCount: number;
	hasMoreMessages: boolean;
  /** 下一次「加载更多」触发 disk 轮次分页（渲染窗口已耗尽且窗口前还有历史） */
  nextLoadIsHistory: boolean;
  isLoadingMoreMessages: boolean;
  loadMoreMessages: () => void;
  /** 是否有已登记、尚未消费的历史前置锚点（turn 窗口本帧不要再做第二次补偿）。 */
  hasPendingLoadMoreAnchor: () => boolean;
  /** 刷新待消费锚点的高度/位置基线（只改基线，不动 scrollTop）：
   *  加载等待期间底部流式增高不应被算进历史前置的补偿量。 */
  refreshLoadMoreAnchorBaseline: () => void;
  /** 标记一次程序化滚动（turn 窗口展开补偿等组件内补偿用），抑制自动加载监听。 */
  markProgrammaticScroll: () => void;
  /** 当前视口锚点快照（不订阅、不触发渲染）：渲染层在列表变短时据此把正在看的
   *  那一行放回原处。未成功读取过时为 unresolved，调用方不得凭它猜位置。 */
  peekViewportAnchor: () => AnchorReading;
  jumpToMessage: (messageId: string) => void;
  scrollToBottom: () => void;
  beforeOptimisticAppend: (sessionId: string) => void;
  /** 滚动回调（MessageScroller viewport 接线）：维护会话切换的滚动锚点。 */
  handleTimelineScroll: () => void;
  autoScroll: boolean;
  showScrollToBottom: boolean;
  /** 由 MessageScroller 汇报用户是否仍在实时尾部，避免两套滚动监听互相抢占。 */
  setAutoScrollFromScroller: (following: boolean) => void;
  /**
   * 挂到 MessageScroller 的 stick-to-bottom 引擎 API（回底弹簧）。
   * 未挂上时 scrollToBottom 退化为原生 scrollTo。
   */
  /** 注册由 useVirtualTimeline 暴露的适配器 */
  registerViewportAdapter?: (adapter: TimelineViewportAdapter) => () => void;
  scrollerScrollApiRef: RefObject<MessageScrollerScrollApi | null>;
  /** 上滚查看历史时的渲染窗口轮数（贴底时渲染层用 TIMELINE_MOUNTED_TURN_LIMIT，忽略此值）。
   *  2026-08 黑屏治理：历史不再全量放开挂载，窗口随「显示更早」逐步扩大。 */
  scrolledWindowTurns: number;
  /** 上滚查看历史时的展示条目预算上限。 */
  scrolledWindowItems: number;
  /** 扩大上滚渲染窗口（+TIMELINE_WINDOW_EXPAND_STEP 轮）；数据翻页仍由滚动到顶自动加载负责。 */
  expandWindow: () => void;
  /** 编辑/删除发起前捕获刷新快照：await 前调用，固定原 sessionId/revision/已加载深度。 */
  captureHistoryMutationRefresh: (sessionId: string | undefined) => HistoryMutationRefreshSnapshot | null;
  /** mutation 成功后的历史重读 + 原子替换（编辑/删除共用同一路径）。null 快照直接跳过。 */
  refreshHistoryAfterMutation: (snapshot: HistoryMutationRefreshSnapshot | null, projection?: SessionHistoryMutationProjection | void) => Promise<void>;
};

export function useSessionTimelineController(options: {
  sessionId?: string;
  messages?: ChatMessage[];
  /** 初始历史页轮数（unit=turn；缺省最近 50 轮对话） */
  initialPageSize?: number;
  /** 「加载更多」单页轮数（unit=turn；缺省 3 轮） */
  pageSize?: number;
}): SessionTimelineController {
  const ownerKey = options.sessionId ?? LEGACY_OWNER_KEY;
  const timelineRef = useRef<HTMLElement | null>(null);
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  // 切换恢复时读滚动锚点快照用（不订阅：恢复后滚动写 atom 不打扰已恢复的视口）
  const store = useStore();
  const cacheSliceAtom = useMemo(
    () => selectAtom(
      sessionMessagesCacheAtom,
      (cache) => options.sessionId ? cache[options.sessionId]?.messages : undefined,
      Object.is,
    ),
    [options.sessionId],
  );
  const cachedMessages = useAtomValue(cacheSliceAtom);
  // 增量合并失序的补发信号：按会话订阅（只取本会话的值），
  // 其它会话请求补发不该让本栏重渲染。
  const resyncSliceAtom = useMemo(
    () => selectAtom(
      sessionMessageResyncRequestAtom,
      (map) => (options.sessionId ? map[options.sessionId] ?? 0 : 0),
      Object.is,
    ),
    [options.sessionId],
  );
  const resyncToken = useAtomValue(resyncSliceAtom);
  // 本会话当前绑定：只取这两个字段作为 effect 依赖（runtime 迟到时补发请求不丢）。
  const resyncRuntime = useAtomValue(
    sessionRuntimeBySessionIdAtomFamily(options.sessionId ?? ""),
  );
  // 乐观删除：确认删除后立即从视图里藏起将被删的消息段（缓存原样保留，失败可恢复）；
  // 只订本会话的隐藏集合，其它会话删除不会让本栏重算。
  const hiddenDeletionIds = useAtomValue(
    optimisticDeletedIdsBySessionIdAtomFamily(options.sessionId ?? ""),
  );
  const sourceMessages = options.messages ?? cachedMessages;
  const messages = useMemo(
    () => filterOptimisticallyDeletedMessages(sourceMessages ?? [], hiddenDeletionIds),
    [hiddenDeletionIds, sourceMessages],
  );
  const controllerEnabled = options.sessionId !== undefined && options.messages === undefined;

  // ── 会话切换滚动位置保持（状态即真相）──
  // 滚动节流直接写 per-session atom（内容不变跳过 → 引用稳定 → 零订阅重渲染）；
  // 恢复 = 切换时从 atom 读一次快照执行，不订阅（后续滚动写 atom 不打扰已恢复的视口）。
  const saveScrollAnchor = useSetAtom(saveSessionScrollAnchorAtom);
  // undefined means no valid sample yet. Only null clears a stored anchor.
  const currentAnchorRef = useRef<SessionScrollAnchor | null | undefined>(undefined);
  const scrollAnchorFrameRef = useRef<number | undefined>(undefined);
  const scrollSaveTimerRef = useRef<number | undefined>(undefined);
  // 锚点行被渲染窗口裁掉时的扩窗找回：待恢复锚点 + 已扩窗次数（上限在纯策略里）。
  const pendingAnchorRestoreRef = useRef<Tagged<SessionScrollAnchor> | undefined>(undefined);
  const anchorWideningsRef = useRef(0);
  // 最近一次成功的锚点读取结果（resolved 的行 + 偏移，或 at-bottom）：渲染层在列表
  // 变短时用它把正在看的那一行放回原处，因此需要行 id 与它距视口顶的偏移。
  const anchorReadingRef = useRef<AnchorReading>({ status: "unresolved" });

  /**
   * 读当前视口锚点（纯读取，不落盘）。
   * 规则：在底部跟流 → at-bottom（切回继续跟底）；查看历史 → resolved
   * 「视口顶部的第一条消息行 + 距视口顶偏移 + 分页窗口」。
   *
   * 长会话拖动治理：锚点行用命中测试取，不再遍历 [data-message-id] 逐行量矩形。
   * unresolved = 命中测试不可用/屏顶被骨架或浮层占住，调用方保留上一次锚点。
   * 这里不得退回全表扫描，否则拖动时每帧仍是一次 O(挂载行数) 的强制布局。
   */
  const readCurrentAnchor = useCallback((departing = false): AnchorReading => {
    // Until a pending restore finishes, the initial viewport is not reader intent.
    if (pendingAnchorRestoreRef.current?.ownerKey === ownerKeyRef.current) return { status: "unresolved" };
    const followIntent = scrollerScrollApiRef.current?.isFollowing?.();
    const adapter = viewportAdapterRef.current;
    if (adapter) {
      const virtReading = adapter.captureReadingAnchor({ samplePendingScroll: departing, following: followIntent });
      anchorReadingRef.current = virtReading;
      return virtReading;
    }

    const timeline = timelineRef.current;
    if (!timeline) return { status: "unresolved" };
    if (followIntent ?? isTimelineAtBottom(timeline.scrollTop, timeline.scrollHeight, timeline.clientHeight)) {
      const atBottom: AnchorReading = { status: "at-bottom" };
      anchorReadingRef.current = atBottom;
      return atBottom;
    }
    const viewportRect = timeline.getBoundingClientRect();
    const row = resolveAnchorRow(timeline, viewportRect.top);
    if (!row) return { status: "unresolved" };
    const messageId = anchorRowId(row);
    if (!messageId) return { status: "unresolved" };
    const rect = row.getBoundingClientRect();
    const reading: AnchorReading = {
      status: "resolved",
      anchor: {
        messageId,
        offsetTop: rect.top - viewportRect.top,
        visibleCount: 0,
        savedAt: Date.now(),
      },
    };
    anchorReadingRef.current = reading;
    return reading;
  }, []);

  /** 把当前锚点写入 atom（节流）。内容未变化由 atom 侧跳过，引用保持稳定。 */
  const persistCurrentAnchor = useCallback((sessionId: string) => {
    scrollSaveTimerRef.current = undefined;
    const anchor = currentAnchorRef.current;
    if (anchor !== undefined) saveScrollAnchor({ sessionId, anchor });
  }, [saveScrollAnchor]);

  /** 透传给 MessageScroller viewport 的滚动回调（SessionMessageTimeline 接线）。
   *
   * rAF 合并高频滚动 + 250ms 节流落盘的结构不变：cleanup 落盘依赖 ref 的新鲜度
   * （切走时 DOM 可能已是新会话的行，不能现场量），所以不能只在 250ms 里算。
   * 变的是单次成本：旧实现每帧遍历 [data-message-id] 逐行量矩形（O(挂载行数) 强制
   * 布局，长会话拖动卡顿根因），现在只做一次命中测试 + 量容器和该行共两个矩形。 */
  const handleTimelineScroll = useCallback(() => {
    const sessionId = ownerKeyRef.current;
    if (!sessionId || sessionId === LEGACY_OWNER_KEY) return;
    if (scrollAnchorFrameRef.current != null) return;
    scrollAnchorFrameRef.current = requestAnimationFrame(() => {
      scrollAnchorFrameRef.current = undefined;
      // 回调执行时若已切走（ownerKeyRef 已更新），丢弃——旧会话状态由 cleanup 落盘。
      if (ownerKeyRef.current !== sessionId) return;
      const reading = readCurrentAnchor();
      // unresolved 不覆盖已有锚点：宁可继续记住刚才在看的那一行，也不因为一次
      // 命中失败（屏顶被骨架/浮层占住）把用户位置弄丢。
      if (reading.status !== "unresolved") {
        currentAnchorRef.current = reading.status === "resolved" ? reading.anchor : null;
      }
      // 节流写 atom：只排一个 timer，期间连续滚动不重复写；
      // 内容未变时 atom 侧跳过（引用稳定，订阅者零重渲染）。
      if (reading.status === "unresolved" || scrollSaveTimerRef.current != null) return;
      scrollSaveTimerRef.current = window.setTimeout(() => {
        persistCurrentAnchor(sessionId);
      }, 250);
    });
  }, [persistCurrentAnchor, readCurrentAnchor]);

  // ── Load messages from disk when sessionId changes ──
	// 只订本会话缓存条目（family selectAtom 隔离）：其它会话的消息到达/分页不拖着重渲染本栏。
	const cachedEntry = useAtomValue(
		options.sessionId
			? sessionMessageCacheBySessionIdAtomFamily(options.sessionId)
			: NO_CACHE_ENTRY_ATOM,
	);
	const cacheMessages = useSetAtom(cacheSessionMessagesAtom);
	const prependMessagePage = useSetAtom(prependSessionMessagePageAtom);
	const prependHistoryPage = useSetAtom(prependSessionHistoryPageAtom);
  const setLoadState = useSetAtom(setSessionMessageLoadStateAtom);
  const touchMessages = useSetAtom(touchSessionMessagesAtom);
  const loadState = useAtomValue(
    options.sessionId
      ? sessionMessageLoadStateBySessionIdAtomFamily(options.sessionId)
      : NO_LOAD_STATE_ATOM,
  );
  const lastLoadedSessionRef = useRef<string | undefined>(undefined);

	// useLayoutEffect 而非 useEffect：loading 状态必须在首帧 paint 之前写入，
	// 否则被动 effect 先于 loading 绘制一帧「空会话」→ 有历史的会话会闪出起始页。
	useLayoutEffect(() => {
    const sessionId = options.sessionId;
    if (!sessionId) return;
    const previouslyLoaded = lastLoadedSessionRef.current === sessionId;
    // 已加载且缓存条目仍在 → 跳过（正常运行路径）。
    if (previouslyLoaded && cachedEntry) return;

    // 已挂载会话的磁盘首页失败后，不要每帧重新 set loading。
    // LRU 淘汰导致 cachedEntry 变 undefined 时仍允许自愈重试。
    const currentStatus = loadState?.status;
    if (previouslyLoaded && currentStatus === "error") {
      return;
    }
    if (previouslyLoaded && currentStatus === "loading") {
      return;
    }
    lastLoadedSessionRef.current = sessionId;

    const entry = cachedEntry;
    const sequence = ++nextLoadSequence;
    trackLatestLoad(sessionId, sequence);
    const expectedRevision = entry?.revision ?? 0;
    if (entry) touchMessages(sessionId);
    setLoadState({ sessionId, state: { status: "loading" } });

		void desktopApi.sessions
			// 轮次模型（2026-12 统一 50 轮）：首屏按「最近 50 个用户轮次」读取，
			// unit=turn 使页边界永远对齐完整轮次；更早历史由「加载更多」每次 3 轮补齐。
			.readRecordMessagePage(
				sessionId,
				undefined,
				options.initialPageSize ?? INITIAL_HISTORY_TURN_PAGE_SIZE,
				{ unit: "turn" },
			)
			.then((page: { messages: ChatMessage[]; total: number; nextBefore: number | null }) => {
				if (latestLoadBySession.get(sessionId) !== sequence) return;
				cacheMessages({
					sessionId,
					messages: page.messages,
					source: "disk",
					expectedRevision,
					page: { total: page.total, nextBefore: page.nextBefore },
				});
        setLoadState({ sessionId, state: { status: "ready" } });
      })
      .catch((error: unknown) => {
        if (latestLoadBySession.get(sessionId) !== sequence) return;
        setLoadState({
          sessionId,
          state: {
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          },
        });
      });
  }, [options.sessionId, cachedEntry, loadState]);

	const diskPage = controllerEnabled && cachedEntry?.source === "disk"
		? cachedEntry.page
		: undefined;
	// ── 激活显示窗口（2026-08 激活分页）──
	// runtime 窗口会话：显示数组 = disk 历史前缀（轮次页 prepend）+ 运行时窗口段。
	// 前缀与窗口段是两个下标空间，仅在渲染层按顺序拼接，合并/去重由 atoms 保证。
	const runtimeHistory = controllerEnabled && cachedEntry?.source === "runtime"
		? cachedEntry.history
		: undefined;
	const combinedMessages = useMemo(
		() => (runtimeHistory
			? [...filterOptimisticallyDeletedMessages(runtimeHistory.messages, hiddenDeletionIds), ...messages]
			: messages),
		[hiddenDeletionIds, runtimeHistory, messages],
	);
	// 窗口前还有历史可加载：已加载前缀看游标，未加载看窗口起点（>0 说明激活时被截断）
	const historyHasMore = controllerEnabled && hasMoreRuntimeHistory(cachedEntry);
	// 2026-11 轮次模型：不再按 100 条分页器切片，显示数组 = 已加载全部（历史前缀 + 运行时窗口段）。
	// 内存预算由主进程 50 轮缓存 + 回底临时历史清理承担，渲染层不再有第二道条数窗口。
	const visibleMessages = combinedMessages;
	const [isLoadingMessagePage, setIsLoadingMessagePage] = useState(false);
  const [autoScroll, setAutoScroll] = useState(() => {
    // 会话切换滚动位置保持：切回有锚点的会话时，初始就不跟底（不在底部）。
    // 若初始 true，MessageScroller 的 followOutput layout effect 会在恢复前滚底，
    // 造成「先滚到底再纠正」的闪跳（引擎在途动画由 restoreAt 取消，但初始值仍应正确）。
    const sessionId = options.sessionId;
    if (!sessionId) return true;
    return !store.get(sessionScrollAnchorByIdAtom)[sessionId];
  });
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // 与 autoScroll 初始值保持一致（有锚点的会话首帧即不跟底），避免首帧 ref/state 不一致
  const autoScrollRef = useRef(autoScroll);
  const programmaticScrollRef = useRef(false);
  // 程序化滚动的抑制标记如果没人消费（位置没变、不派发 scroll），要在下一帧清掉。
  // 会话切走时必须取消，避免晚到的清理把新会话刚立上的标记抹掉。
  const programmaticScrollClearRef = useRef<number | undefined>(undefined);
  const scrollerScrollApiRef = useRef<MessageScrollerScrollApi | null>(null);
  const viewportAdapterRef = useRef<TimelineViewportAdapter | null>(null);
  const registerViewportAdapter = useCallback((adapter: TimelineViewportAdapter) => {
    viewportAdapterRef.current = adapter;
    return () => {
      if (viewportAdapterRef.current === adapter) {
        viewportAdapterRef.current = null;
      }
    };
  }, []);
  const loadMoreAnchorRef = useRef<Tagged<TimelineAnchor> | undefined>(undefined);
  const pendingJumpRef = useRef<Tagged<string> | undefined>(undefined);
  const highlightTimersRef = useRef(new Map<number, number>());
  // ── 上滚渲染窗口（2026-08 黑屏治理）──
  // 贴底时渲染层固定用 50 轮小窗口；上滚看历史用此窗口（初始 50 轮，
  // 「显示更早」按钮逐步扩大）。回底 = 新的浏览周期，窗口重置回基础大小。
  const [scrolledWindowTurns, setScrolledWindowTurns] = useState(TIMELINE_SCROLLED_TURN_LIMIT);
  const [scrolledWindowItems, setScrolledWindowItems] = useState(TIMELINE_SCROLLED_MAX_ITEMS);
  const expandWindow = useCallback(() => {
    // 跟底状态（内容短于视口、按钮可见）下点击「显示更早」：先解锁跟随，
    // 否则 turnWindowTurns 恒取贴底窗口 50 轮，扩大 scrolledWindowTurns 不生效，
    // 按钮点击表现为无反应（2026-02 修复）。
    if (autoScrollRef.current) {
      autoScrollRef.current = false;
      setAutoScroll(false);
      setShowScrollToBottom(true);
    }
    setScrolledWindowTurns((prev) => prev + TIMELINE_WINDOW_EXPAND_STEP);
    setScrolledWindowItems((prev) => prev + TIMELINE_SCROLLED_MAX_ITEMS);
  }, []);
  useEffect(() => {
    if (!autoScroll) return;
    setScrolledWindowTurns(TIMELINE_SCROLLED_TURN_LIMIT);
    setScrolledWindowItems(TIMELINE_SCROLLED_MAX_ITEMS);
  }, [autoScroll]);

  const clearHighlightTimers = useCallback(() => {
    for (const timer of highlightTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    highlightTimersRef.current.clear();
  }, []);

  const highlightMessage = useCallback((element: HTMLElement, expectedOwnerKey: string) => {
    if (ownerKeyRef.current !== expectedOwnerKey) return;
    element.classList.remove("message-jump-highlight");
    void element.offsetWidth;
    element.classList.add("message-jump-highlight");
    const timer = window.setTimeout(() => {
      highlightTimersRef.current.delete(timer);
      if (ownerKeyRef.current === expectedOwnerKey) {
        element.classList.remove("message-jump-highlight");
      }
    }, 2000);
    highlightTimersRef.current.set(timer, timer);
  }, []);

  /**
   * 尝试把视口对齐到 pendingAnchorRestoreRef 登记的锚点行（可重入）。
   *
   * 结局由 resolveAnchorRestore 决定：行已挂载 → 精确对齐；数据还没落地 → 等下一帧；
   * 行仍在数据里但被渲染窗口裁掉 → 扩窗后等下一轮重试；行确实已从数据消失（或扩窗到
   * 上限）→ 贴窗口顶部兜底。不能猜位置：那正是「信息流跳到以前的消息」的来源。
   * 返回 true 表示本轮恢复已结束（已对齐或已兜底）。
   */
  const attemptAnchorRestore = useCallback((requestOwnerKey: string): boolean => {
    const pending = pendingAnchorRestoreRef.current;
    if (!pending || pending.ownerKey !== requestOwnerKey) return true;
    // 已切到别的会话：旧会话的恢复尝试直接作废（pending 由下一次切换重新登记）。
    if (ownerKeyRef.current !== requestOwnerKey) {
      pendingAnchorRestoreRef.current = undefined;
      return true;
    }
    const timeline = timelineRef.current;
    if (!timeline) return false;
    const saved = pending.value;
    const messageId = resolveAnchorMessageId(saved, combinedMessages);
    const anchor = messageId && messageId !== saved.messageId ? { ...saved, messageId } : saved;
    const canUseId = messageId !== undefined || !saved.identity;

    // 若 Adapter 已挂载且包含该消息，优先通过虚拟 Adapter 纯几何对齐
    if (canUseId && viewportAdapterRef.current?.containsMessage(anchor.messageId)) {
      autoScrollRef.current = false;
      setAutoScroll(false);
      setShowScrollToBottom(true);
      viewportAdapterRef.current.restoreMessage(anchor.messageId, anchor.offsetTop, {
        keepReading: true, offsetBottom: anchor.offsetBottom,
      });
      currentAnchorRef.current = anchor;
      anchorReadingRef.current = { status: "resolved", anchor };
      pendingAnchorRestoreRef.current = undefined;
      return true;
    }

    const anchorRow = canUseId ? timeline.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(anchor.messageId)}"]`,
    ) : null;
    const rowBox = anchorRow?.getBoundingClientRect();
    // 行在 DOM 里但不可见（折叠正文被卸载 / display:none 时矩形全零）一律当未挂载：
    // 拿全零矩形对齐会算出接近 0 的 scrollTop，就是「跳到以前的消息」。
    const rowMounted = Boolean(rowBox && (rowBox.height > 0 || rowBox.width > 0));
    const step = resolveAnchorRestore({
      rowMounted,
      // 「有缓存条目」= 读取已返回（即使空会话），与起始页判定同一约定；
      // 不能用 combinedMessages.length>0：空会话的旧锚点会被当成「还在加载」永远等待。
      dataLoaded: cachedEntry !== undefined,
      stillInData: messageId !== undefined,
      widenings: anchorWideningsRef.current,
    });
    if (step === "wait-for-data") return false;
    // 查看历史期间不得跟流：新消息到达不拽走用户，只让「回到底部」按钮保持亮起。
    autoScrollRef.current = false;
    setAutoScroll(false);
    setShowScrollToBottom(true);
    // 位置没变就不立抑制标记：没有 scroll 事件时标记会一直为 true，
    // 下一次用户滚到顶会被自动翻页监听吞掉。变了则事件先消费标记，rAF 只清残留。
    const writeProgrammaticScrollTop = (write: () => void) => {
      const before = timeline.scrollTop;
      // Even without movement, the engine must cancel following and its animation.
      if (programmaticScrollClearRef.current != null) {
        cancelAnimationFrame(programmaticScrollClearRef.current);
        programmaticScrollClearRef.current = undefined;
      }
      programmaticScrollRef.current = true;
      write();
      if (timeline.scrollTop === before) {
        programmaticScrollRef.current = false;
        return;
      }
      programmaticScrollClearRef.current = requestAnimationFrame(() => {
        programmaticScrollClearRef.current = undefined;
        programmaticScrollRef.current = false;
      });
    };
    if (step === "restore" && anchorRow && rowBox) {
      // 行顶在内容中的位置：rect 差 + 当前 scrollTop（含负偏移语义，不在此处夹零）。
      const elTop =
        rowBox.top - timeline.getBoundingClientRect().top + timeline.scrollTop;
      // 原子恢复：定位 + 解锁锁底 + 取消在途动画一次完成。
      // busy 会话的 ResizeObserver（instant 贴底）看到 isAtBottom=false 不再拽回。
      const api = scrollerScrollApiRef.current;
      // 夹零只作用于最终落点：offsetTop 允许为负（锚点行顶在视口上方），截断它会把
      // 行顶对齐视口顶、整体偏下（高大行偏差明显）。
      const topOffset = anchor.offsetBottom === undefined ? anchor.offsetTop : anchor.offsetBottom - rowBox.height;
      const targetTop = Math.max(0, elTop - topOffset);
      writeProgrammaticScrollTop(() => {
        if (api?.restoreAt) {
          api.restoreAt(targetTop, { forceReading: true });
        } else {
          // 引擎未挂上（会话切换首帧等）时回退原生定位
          timeline.scrollTop = targetTop;
        }
      });
      // 恢复后的位置即当前锚点：即使恢复后用户未滚动就切走，
      // cleanup 落盘的也是这份锚点（而不是误判为底部/空）。
      currentAnchorRef.current = anchor;
      // 快照同步成 resolved：恢复后的视口顶部就是这个锚点行，
      // 下一次窗口变短补偿不必等一次真实滚动才有锚点可用。
      anchorReadingRef.current = { status: "resolved", anchor };
      pendingAnchorRestoreRef.current = undefined;
      return true;
    }
    if (step === "widen") {
      // 消息仍在数据里、只是被窗口裁掉：扩窗找回它，重试 effect 随窗口变化再对齐。
      anchorWideningsRef.current += 1;
      expandWindow();
      return false;
    }
    // 已不在数据里或扩窗到上限：贴窗口顶部。窗口是尾部 N 轮，锚点不在窗口里只能
    // 意味着它比窗口最旧一行更旧：贴顶差几轮、贴底差几十轮，且顶部「显示更早」仍可上溯。
    // Clear the invalid anchor. The next sample may record the new passage at
    // the window top, but must not restore the removed row on another visit.
    pendingAnchorRestoreRef.current = undefined;
    currentAnchorRef.current = null;
    writeProgrammaticScrollTop(() => {
      timeline.scrollTop = 0;
    });
    return true;
  }, [cachedEntry, combinedMessages, expandWindow]);

  // 扩窗/数据/窗口变化后重试恢复：锚点行一旦挂载就结束本轮尝试，不要停在窗口顶部。
  // 窗口轮数与条目上限存在 ref 里、不进 attemptAnchorRestore 的依赖，因此这里显式
  // 列入 deps；pendingAnchorRestoreRef 命中即清空，重复渲染没有副作用。
  useEffect(() => {
    if (!controllerEnabled) return;
    const pending = pendingAnchorRestoreRef.current;
    if (!pending || pending.ownerKey !== ownerKey) return;
    attemptAnchorRestore(pending.ownerKey);
  }, [
    attemptAnchorRestore,
    combinedMessages,
    controllerEnabled,
    ownerKey,
    scrolledWindowItems,
    scrolledWindowTurns,
    visibleMessages.length,
  ]);

  /** 当前视口锚点快照（未成功读取过时为 unresolved，调用方不得凭它猜位置）。 */
  const peekViewportAnchor = useCallback((): AnchorReading => anchorReadingRef.current, []);

  const cancelPendingNavigation = useCallback(() => {
    // An explicit destination supersedes older navigation waiting for history.
    pendingAnchorRestoreRef.current = undefined;
    pendingJumpRef.current = undefined;
  }, []);

  const scrollToBottom = useCallback(() => {
    const requestOwnerKey = ownerKey;
    if (ownerKeyRef.current !== requestOwnerKey) return;
    cancelPendingNavigation();
    programmaticScrollRef.current = true;
    autoScrollRef.current = true;
    currentAnchorRef.current = null;
    setAutoScroll(true);
    setShowScrollToBottom(false);
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const animation = reduceMotion ? "instant" : "smooth";
    const api = scrollerScrollApiRef.current;
    if (api) {
      // 走 stick-to-bottom 弹簧（mergeAnimations 修好后 "smooth" = 默认弹簧）
      void api.scrollToBottom({ animation });
      return;
    }
    // 引擎尚未挂上时的兜底（会话切换首帧等）
    const timeline = timelineRef.current;
    if (!timeline) return;
    timeline.scrollTo({
      top: timeline.scrollHeight,
      behavior: reduceMotion ? "instant" : "smooth",
    });
  }, [cancelPendingNavigation, ownerKey]);

  const setAutoScrollFromScroller = useCallback((following: boolean) => {
    autoScrollRef.current = following;
    if (following && !pendingAnchorRestoreRef.current) currentAnchorRef.current = null;
    setAutoScroll(following);
    setShowScrollToBottom(!following);
  }, []);

  const beforeOptimisticAppend = useCallback((sessionId: string) => {
    if (ownerKeyRef.current !== sessionId || pendingAnchorRestoreRef.current) return;
    const following = scrollerScrollApiRef.current?.samplePendingScroll();
    if (following !== undefined && following !== autoScrollRef.current) {
      setAutoScrollFromScroller(following);
    }
    // Record the reader's pending native scroll against the pre-append rows.
    viewportAdapterRef.current?.captureReadingAnchor({ samplePendingScroll: true, following });
  }, [setAutoScrollFromScroller]);

  /** 计算垫片高度：让「用户消息顶 + 视口高 == 内容总高」，滚到底时用户消息正好钉在顶部。 */

	/**
	 * 登记一次「历史前置」锚点：记录加载前的高度与位置，落地后据此补偿。
	 * 只在确认本次真的会发请求时调用；已有未消费锚点时不得覆盖（等待期间用户可能已继续滚动，
	 * 覆盖会把补偿位置拉回请求开始那一刻）。
	 */
	const captureLoadMoreAnchor = useCallback(() => {
		// 虚拟模式下禁止注册 DOM 滚动高度差锚点，完全交由虚拟 Hook 的 layout 纯几何纠偏！
		if (viewportAdapterRef.current) return;
		if (loadMoreAnchorRef.current) return;
		const timeline = timelineRef.current;
		if (!timeline || ownerKeyRef.current !== ownerKey) return;
		loadMoreAnchorRef.current = {
			ownerKey,
			value: { height: timeline.scrollHeight, top: timeline.scrollTop },
		};
	}, [ownerKey]);

	/**
	 * runtime 窗口会话补一页更早历史。
	 * turnCount：本页轮数（用户上滚 = RUNTIME_HISTORY_TURN_PAGE_SIZE；自动补足 = 差额）。
	 * preserveScroll：是否登记滚动锚点（用户上滚时需要；贴底自动补足时不需要，
	 * 贴底状态由 stick-to-bottom 保持，前插内容不会把视口推走）。
	 */
	const loadRuntimeHistoryPage = useCallback((turnCount: number, preserveScroll: boolean) => {
		// runtime 窗口会话：直接按轮次补历史（2026-11 轮次模型，不再有 100 条渲染窗口）。
		// 首次加载以运行时窗口段首条消息的 entryId 为锚点（两个下标空间唯一的对齐点），
		// 续页用上一页最旧条目的 entryId（nextBeforeEntryId）——主进程缓存命中路径依赖它。
		const sessionId = options.sessionId;
		if (!sessionId || isLoadingMessagePage) return;
		const before = runtimeHistory?.nextBefore ?? undefined;
		// 首次补历史锚点：窗口首条可能是无 entryId 的系统摘要卡片（compaction/branchSummary），
		// 必须取第一条有 entryId 的消息，否则锚点解析失败导致首次上翻静默放弃。
		// slideOut 合成的 history 只有消息、没有 nextBefore 时，同样要从当前前缀/窗口首条再取锚点。
		const needsSyntheticAnchor = !runtimeHistory || (
			runtimeHistory.nextBefore === null &&
			!runtimeHistory.nextBeforeEntryId
		);
		const anchorMessage = needsSyntheticAnchor
			? [...(runtimeHistory?.messages ?? []), ...messages].find((m) => typeof m.meta?.entryId === "string")
			: undefined;
		const anchorEntryId =
			typeof runtimeHistory?.nextBeforeEntryId === "string"
				? runtimeHistory.nextBeforeEntryId
				: (typeof anchorMessage?.meta?.entryId === "string" ? anchorMessage.meta.entryId : undefined);
		// 大历史窗口（skipEntries 路径）消息可能整体缺 entryId：退化为窗口首条消息的
		// 文件消息下标（windowStartFilePos）作为数值游标——主进程缓存路径先把它解析成
		// entryId 再查缓存，磁盘路径直接消费文件下标。两者都没有才放弃补历史。
		const anchorFilePos = !anchorEntryId && before === undefined
			? (typeof cachedEntry?.windowStartFilePos === "number"
				? cachedEntry.windowStartFilePos
				: undefined)
			: undefined;
		const requestBefore = before ?? (anchorFilePos !== undefined ? anchorFilePos : undefined);
		if (requestBefore === undefined && !anchorEntryId) return;
		const sequence = ++nextLoadSequence;
		trackLatestLoad(sessionId, sequence);
		const expectedRevision = cachedEntry?.revision ?? 0;
		if (preserveScroll) captureLoadMoreAnchor();
		setIsLoadingMessagePage(true);
		void readRuntimeHistoryTurnPage(sessionId, turnCount, {
			requestBefore,
			anchorEntryId,
		})
			.then(async (page) => {
				if (latestLoadBySession.get(sessionId) !== sequence) return;
				if (prependHistoryPage({ sessionId, expectedRevision, before, page })) {
					// 同 disk 分支：补页成功同步扩大渲染窗口，避免新页被 turn 窗口裁剪不可见
					setScrolledWindowTurns((prev) => prev + TIMELINE_WINDOW_EXPAND_STEP);
					return;
				}
				// 补页被拒绝：只有「文件版本已漂移（压缩/外部改写）」需要重建。
				// 其他拒绝原因（revision 变了、会话卸载）直接放弃，等待下一次用户滚动。
				const entryNow = store.get(sessionMessagesCacheAtom)[sessionId];
				const drifted = Boolean(
					entryNow?.history?.version &&
					page.indexVersion &&
					entryNow.history.version !== page.indexVersion,
				);
				if (!drifted) return;
				// 把已加载的前缀深度作为重建目标（至少包含原有浏览深度）
				const targetTurns = Math.max(
					countLoadedHistoryTurns(entryNow?.history?.messages ?? []),
					RUNTIME_HISTORY_TURN_PAGE_SIZE,
				);
				await rebuildHistoryPrefixAfterVersionDrift({
					sessionId,
					sequence,
					store,
					targetTurnCount: targetTurns,
					anchorFilePos,
				});
			})
			.catch(() => {
				if (latestLoadBySession.get(sessionId) !== sequence || ownerKeyRef.current !== ownerKey) return;
				// This request made no insertion, so its scroll anchor cannot be reused.
				if (loadMoreAnchorRef.current?.ownerKey === ownerKey) loadMoreAnchorRef.current = undefined;
				showNotice(t("timeline.historyLoadFailed"), 5000, "warning", undefined, undefined, {
					source: "session.history-load-failed",
				});
			})
			.finally(() => {
				if (latestLoadBySession.get(sessionId) === sequence) setIsLoadingMessagePage(false);
			});
	}, [cachedEntry?.revision, cachedEntry?.windowStartFilePos, captureLoadMoreAnchor, isLoadingMessagePage, messages, options.sessionId, ownerKey, prependHistoryPage, runtimeHistory]);

	const loadMoreMessages = useCallback(() => {
		if (diskPage) {
			const sessionId = options.sessionId;
			const before = diskPage.nextBefore;
			if (!sessionId || before === null || isLoadingMessagePage) return;
			const sequence = ++nextLoadSequence;
			trackLatestLoad(sessionId, sequence);
			const expectedRevision = cachedEntry?.revision ?? 0;
			captureLoadMoreAnchor();
			setIsLoadingMessagePage(true);
			void desktopApi.sessions
				// 旧会话（无 runtime 窗口）：与 runtime 窗口会话同口径按轮次补历史，
				// 每次 3 轮（数据分页步长不变），游标仍用服务器返回的数值下标。
				.readRecordMessagePage(sessionId, before, options.pageSize ?? RUNTIME_HISTORY_TURN_PAGE_SIZE, {
					unit: "turn",
				})
				.then((page: { messages: ChatMessage[]; total: number; nextBefore: number | null }) => {
					if (latestLoadBySession.get(sessionId) !== sequence) return;
					if (prependMessagePage({ sessionId, before, expectedRevision, page })) {
						// 补页成功即同步扩大渲染窗口：否则新页若使 agent-run 数超过 turn 窗口轮数，
						// 会被 selectTimelineTurnWindow 立即裁剪——「加载了但看不见」，
						// 表现为点击「加载更多」无反馈（2026-02 修复）。
						setScrolledWindowTurns((prev) => prev + TIMELINE_WINDOW_EXPAND_STEP);
					}
				})
				.finally(() => {
					if (latestLoadBySession.get(sessionId) === sequence) setIsLoadingMessagePage(false);
				});
			return;
		}
		if (historyHasMore) {
			loadRuntimeHistoryPage(RUNTIME_HISTORY_TURN_PAGE_SIZE, true);
			return;
		}
	}, [cachedEntry?.revision, captureLoadMoreAnchor, diskPage, historyHasMore, isLoadingMessagePage, loadRuntimeHistoryPage, messages, options.pageSize, options.sessionId, ownerKey, prependMessagePage, runtimeHistory]);

	// ── 保底 50 轮（用户要求）──
	// 运行中会话「历史前缀 + 运行时窗口」不足 MIN_DISPLAY_TURNS 且还有更早历史时，
	// 一次补足差额。同一缓存状态（revision + 前缀长度）只尝试一次：
	// 空页/被拒绝时不会形成请求循环；成功补页后前缀变长，键变化，必要时再补。
	const minimumTopUpKeyRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!controllerEnabled) return;
		const sessionId = options.sessionId;
		if (!sessionId || !cachedEntry || cachedEntry.source !== "runtime") return;
		if (loadState?.status === "loading" || isLoadingMessagePage) return;
		const missingTurns = resolveMinimumHistoryTopUp({
			historyTurns: countUserTurns(runtimeHistory?.messages ?? []),
			windowTurns: countUserTurns(messages),
			hasMore: historyHasMore,
			busy: false,
		});
		if (missingTurns <= 0) return;
		const attemptKey = `${sessionId}:${cachedEntry.revision}:${runtimeHistory?.messages.length ?? 0}`;
		if (minimumTopUpKeyRef.current === attemptKey) return;
		minimumTopUpKeyRef.current = attemptKey;
		loadRuntimeHistoryPage(missingTurns, !autoScrollRef.current);
	}, [
		controllerEnabled,
		options.sessionId,
		cachedEntry,
		loadState?.status,
		isLoadingMessagePage,
		historyHasMore,
		runtimeHistory,
		messages,
		loadRuntimeHistoryPage,
	]);

	// ── 回底释放临时历史（2026-11 轮次模型）──
	// 贴底稳定 1.5s 后释放翻过的历史前缀（保底 MIN_DISPLAY_TURNS 轮，用户要求），
	// 更早的浏览数据回到最小；再次上翻走「atom → 主进程缓存 → 文件」重新拉取。
	// 上滚/加载历史中会取消待执行的释放。mutation 失败的无条件作废走 clearSessionHistoryAtom。
	const releaseHistory = useSetAtom(releaseSessionHistoryAtom);
	const historyClearTimerRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!controllerEnabled) return;
		const sessionId = options.sessionId;
		if (!sessionId) return;
		if (autoScroll && runtimeHistory) {
			if (historyClearTimerRef.current != null) return;
			historyClearTimerRef.current = window.setTimeout(() => {
				historyClearTimerRef.current = undefined;
				if (releaseHistory(sessionId)) {
					// 清理后丢弃在途历史页响应：迟到页会把已释放的 history 复活并携带旧滚动锚点
					const sequence = ++nextLoadSequence;
					trackLatestLoad(sessionId, sequence);
					setIsLoadingMessagePage(false);
				}
			}, 1500);
			return () => {
				if (historyClearTimerRef.current != null) {
					window.clearTimeout(historyClearTimerRef.current);
					historyClearTimerRef.current = undefined;
				}
			};
		}
		// 上滚看历史 / 无历史可清：取消待执行清理
		if (historyClearTimerRef.current != null) {
			window.clearTimeout(historyClearTimerRef.current);
			historyClearTimerRef.current = undefined;
		}
	}, [autoScroll, releaseHistory, controllerEnabled, options.sessionId, runtimeHistory]);

  /** 标记一次程序化滚动（turn 窗口展开补偿等组件内补偿用），抑制自动加载监听。 */
  const markProgrammaticScroll = useCallback(() => {
    programmaticScrollRef.current = true;
  }, []);

  /** 是否有尚未消费的历史前置锚点（turn 窗口本帧让位给 controller 的唯一一次补偿）。 */
  const hasPendingLoadMoreAnchor = useCallback(
    () => Boolean(loadMoreAnchorRef.current && ownerKeyRef.current === ownerKey),
    [ownerKey],
  );

  /** 只把待消费锚点的基线（高度/位置）刷成当前值，不改 scrollTop：
   *  加载等待期间底部流式增高会被记录进来，而不是被当成历史前置的高度差重复补偿。 */
  const refreshLoadMoreAnchorBaseline = useCallback(() => {
    const anchor = loadMoreAnchorRef.current;
    const timeline = timelineRef.current;
    if (!anchor || !timeline || ownerKeyRef.current !== ownerKey) return;
    anchor.value = { height: timeline.scrollHeight, top: timeline.scrollTop };
  }, [ownerKey]);

  const captureHistoryMutationRefreshCallback = useCallback(
    (targetSessionId: string | undefined) =>
      captureHistoryMutationRefresh(store, targetSessionId ?? options.sessionId),
    [options.sessionId, store],
  );

  const refreshHistoryAfterMutationCallback = useCallback(
    (snapshot: HistoryMutationRefreshSnapshot | null, projection?: SessionHistoryMutationProjection | void) =>
      refreshHistoryAfterMutation({ store }, snapshot, projection),
    [store],
  );

  const jumpToMessage = useCallback((messageId: string) => {
    const requestOwnerKey = ownerKey;
    const timeline = timelineRef.current;
    if (!timeline || ownerKeyRef.current !== requestOwnerKey) return;

    // 优先通过虚拟 Adapter 跳转
    if (viewportAdapterRef.current?.containsMessage(messageId)) {
      cancelPendingNavigation();
      autoScrollRef.current = false;
      setAutoScroll(false);
      setShowScrollToBottom(true);
      viewportAdapterRef.current.jumpToMessage(messageId);
      const existing = timeline.querySelector(
        `[data-message-id="${CSS.escape(messageId)}"]`,
      ) as HTMLElement | null;
      if (existing) {
        highlightMessage(existing, requestOwnerKey);
      }
      return;
    }

    const existing = timeline.querySelector(
      `[data-message-id="${CSS.escape(messageId)}"]`,
    ) as HTMLElement | null;
    if (existing) {
      cancelPendingNavigation();
      existing.scrollIntoView({ behavior: "smooth", block: "start" });
      highlightMessage(existing, requestOwnerKey);
      return;
    }
    const index = combinedMessages.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    cancelPendingNavigation();
    autoScrollRef.current = false;
    setAutoScroll(false);
    setShowScrollToBottom(true);
    pendingJumpRef.current = { ownerKey: requestOwnerKey, value: messageId };
  }, [cancelPendingNavigation, highlightMessage, combinedMessages, ownerKey]);

  useEffect(() => {
    loadMoreAnchorRef.current = undefined;
    pendingJumpRef.current = undefined;
    programmaticScrollRef.current = false;
    if (programmaticScrollClearRef.current != null) {
      cancelAnimationFrame(programmaticScrollClearRef.current);
      programmaticScrollClearRef.current = undefined;
    }
    // 上一会话未完成的锚点扩窗尝试不得留给新会话：ownerKey 校验只是最后一道防线。
    pendingAnchorRestoreRef.current = undefined;
    anchorWideningsRef.current = 0;
    // 会话切换：清掉上一会话的置顶垫片与动画标记
    clearHighlightTimers();
    return clearHighlightTimers;
  }, [clearHighlightTimers, ownerKey]);

  // The pane can leave before its next animation-frame sample. At unmount,
  // read the departing viewport while its owner is still current. A reused
  // controller can already be rendering another session: never read that DOM.
  useLayoutEffect(() => {
    const sessionId = ownerKey;
    return () => {
      if (scrollAnchorFrameRef.current != null) {
        cancelAnimationFrame(scrollAnchorFrameRef.current);
        scrollAnchorFrameRef.current = undefined;
      }
      if (scrollSaveTimerRef.current != null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = undefined;
      }
      if (sessionId && sessionId !== LEGACY_OWNER_KEY) {
        const adapter = viewportAdapterRef.current;
        const canRead = ownerKeyRef.current === sessionId && (!adapter || adapter.ownerKey === sessionId);
        const reading: AnchorReading = canRead ? readCurrentAnchor(true) : { status: "unresolved" };
        const anchor = reading.status === "resolved" ? reading.anchor
          : reading.status === "at-bottom" ? null : currentAnchorRef.current;
        if (anchor !== undefined) saveScrollAnchor({ sessionId, anchor });
      }
      currentAnchorRef.current = undefined;
      anchorReadingRef.current = { status: "unresolved" };
    };
  }, [ownerKey, readCurrentAnchor, saveScrollAnchor]);

  useEffect(() => {
    if (!controllerEnabled) return;
    // 切换时从 atom 读一次快照（不订阅：恢复后滚动写 atom 不应打扰已恢复的视口）。
    const sessionId = options.sessionId;
    const anchor = sessionId
      ? store.get(sessionScrollAnchorByIdAtom)[sessionId]
      : undefined;
    if (anchor) {
      // 恢复历史查看位置：数据全量在 atom（2026-11 轮次模型无分页窗口），
      // 直接把视口对齐到锚点行；期间禁止自动跟底，新消息到达不拽走用户，
      // 只让「回到底部」按钮保持亮起（stay 语义）。
      autoScrollRef.current = false;
      setAutoScroll(false);
      setShowScrollToBottom(true);
      const requestOwnerKey = ownerKey;
      anchorWideningsRef.current = 0;
      // 恢复可能是一轮尝试而不是一帧动作：锚点行在窗口里就直接对齐；被窗口裁掉则先扩窗，
      // 再由下面的 effect 随窗口/数据变化重试，直到命中或撞上扩窗上限。
      pendingAnchorRestoreRef.current = { ownerKey: requestOwnerKey, value: anchor };
      const frame = requestAnimationFrame(() => {
        attemptAnchorRestore(requestOwnerKey);
      });
      return () => cancelAnimationFrame(frame);
    }
    // 无锚点（切走时在底部或从未保存）：默认滚到底、恢复跟底
    autoScrollRef.current = true;
    setAutoScroll(true);
    setShowScrollToBottom(false);
    const requestOwnerKey = ownerKey;
    const frame = requestAnimationFrame(() => {
      const timeline = timelineRef.current;
      if (!timeline || ownerKeyRef.current !== requestOwnerKey) return;
      programmaticScrollRef.current = true;
      timeline.scrollTo({ top: timeline.scrollHeight, behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [controllerEnabled, ownerKey]);


  // ── 滚动接近顶部自动加载历史（2026-11 轮次模型）──
  // 监听器原挂在 SessionMessageTimeline，迁移到 controller（滚动策略单一 owner）：
  // 程序化滚动（prepend 补偿/贴底/恢复锚点/跳转）同样会派发 scroll 事件，
  // 若补偿后 scrollTop ≤ 阈值会连锁加载下一页；programmaticScrollRef 抑制此类事件，
  // 只响应用户真实滚动（滚到顶才翻一页，停在顶部不动不连翻）。
  const lastHistoryLoadAtRef = useRef(0);
  // The loader closes over messages/revisions; keep it current without reattaching scroll
  // listeners on every delta. Policy inputs below remain real effect dependencies.
  const loadMoreMessagesRef = useRef(loadMoreMessages);
  loadMoreMessagesRef.current = loadMoreMessages;
  useEffect(() => {
    if (!controllerEnabled) return;
    const timeline = timelineRef.current;
    if (!timeline) return;
    const hasMore = diskPage ? diskPage.nextBefore !== null : historyHasMore;
    const onScroll = () => {
      if (programmaticScrollRef.current) {
        programmaticScrollRef.current = false;
        return;
      }
      if (!hasMore || isLoadingMessagePage) return;
      if (timeline.scrollTop > HISTORY_AUTO_LOAD_THRESHOLD) return;
      // 冷却：prepend 补偿会推高 scrollTop，但惯性滚动仍可能停在顶部连续触发——
      // 300ms 内只翻一页，保证「滑到顶 → 翻一页 → 看完再滑」的节奏。
      const now = Date.now();
      if (now - lastHistoryLoadAtRef.current < HISTORY_AUTO_LOAD_COOLDOWN_MS) return;
      lastHistoryLoadAtRef.current = now;
      loadMoreMessagesRef.current();
    };
    timeline.addEventListener("scroll", onScroll, { passive: true });
    return () => timeline.removeEventListener("scroll", onScroll);
  }, [controllerEnabled, diskPage, historyHasMore, isLoadingMessagePage, timelineRef]);

  useLayoutEffect(() => {
    if (!controllerEnabled) return;
    const anchor = loadMoreAnchorRef.current;
    const timeline = timelineRef.current;
    if (!anchor || !timeline || !matchesTimelineOwner(anchor.ownerKey, ownerKey)) return;
    // 跟底中（autoScrollRef=true）：贴底引擎负责生长补偿，这里恢复会把用户拽回旧位置
    if (autoScrollRef.current) {
      loadMoreAnchorRef.current = undefined;
      return;
    }
    // 历史前置落地：把落地那一刻的 scrollTop 加上本次插入的高度差，
    // 视口里的消息留在原地不换屏，新页接在上方。
    // 用落地时（而不是请求开始时）的 scrollTop：等待期间用户可能已继续滚动或拖进度条，
    // 用旧值写回会把用户拉回请求发起的位置。贴顶也不得跳过——
    // scrollTop 留在 0 会让新内容直接占住当前屏（滚轮/按钮加载“乱跳”根因）。
    const heightDelta = timeline.scrollHeight - anchor.value.height;
    loadMoreAnchorRef.current = undefined;
    if (heightDelta === 0) return;
    // 标记程序化滚动：补偿的 scrollTop 位移会派发 scroll 事件，
    // 必须让 ≤HISTORY_AUTO_LOAD_THRESHOLD 的自动加载监听忽略（否则连锁翻页）。
    // rAF 兜底：若补偿实际无位移不产生 scroll 事件，需清掉抑制标记，
    // 避免吞掉下一次用户滚动（scroll 事件任务先于 rAF 派发，顺序安全）。
    programmaticScrollRef.current = true;
    timeline.scrollTop = timeline.scrollTop + heightDelta;
    const frame = requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [controllerEnabled, ownerKey, visibleMessages.length]);

  useEffect(() => {
    if (!controllerEnabled) return;
    const pendingJump = pendingJumpRef.current;
    const timeline = timelineRef.current;
    if (!pendingJump || !timeline || !matchesTimelineOwner(pendingJump.ownerKey, ownerKey)) return;
    const element = timeline.querySelector(
      `[data-message-id="${CSS.escape(pendingJump.value)}"]`,
    ) as HTMLElement | null;
    if (!element) {
      // 目标在渲染窗口之外（上滚窗口化）：逐步扩大窗口，本 effect 随窗口变化重跑
      // 直到目标挂载；目标已不在数据中（期间被压缩清理/删除）则放弃跳转，
      // 避免窗口无限放大（防呆，2026-08 黑屏治理）。
      const stillInData = combinedMessages.some((message) => message.id === pendingJump.value);
      if (!stillInData) {
        pendingJumpRef.current = undefined;
        return;
      }
      expandWindow();
      return;
    }
    pendingJumpRef.current = undefined;
    element.scrollIntoView({ behavior: "smooth", block: "start" });
    highlightMessage(element, ownerKey);
    // autoScroll：贴底 turn 窗口展开后 DOM 才出现目标行，需再跑一轮。
  }, [autoScroll, combinedMessages, controllerEnabled, expandWindow, highlightMessage, ownerKey, scrolledWindowTurns, visibleMessages.length]);

  // 增量合并失序后的自愈：发现本会话有待补信号且已经有绑定 runtime 时，
  // 请求主进程补一次全量消息窗口（渲染层据此重建下标空间）。
  // 找不到 target 时不记「已发送」：runtime 稍后绑定完成时 effect 会因它重新跑。
  // 信号固定写 1：全量落地后 atom 删键（token 变 0），下一次丢增量再写回 1。
  // token 为 0 时必须把 ref 清掉，否则同一挂载（含切会话复用实例）里第二次失序会被当成已发过而不再补。
  const resyncRequestedTokenRef = useRef(0);
  useEffect(() => {
    const sessionId = options.sessionId;
    if (!sessionId || resyncToken <= 0) {
      resyncRequestedTokenRef.current = 0;
      return;
    }
    if (resyncRequestedTokenRef.current === resyncToken) return;
    const target = toSessionRuntimeTarget(
      sessionId,
      store.get(sessionRuntimeBySessionIdAtomFamily(sessionId)),
    );
    if (!target) return;
    resyncRequestedTokenRef.current = resyncToken;
    // 补发失败不打扰用户：本轮结束的终态全量仍是兜底路径。
    void desktopApi.sessions.flushMessages(target).catch(() => undefined);
  }, [options.sessionId, resyncRuntime, resyncToken, store]);

  return {
    timelineRef,
    messages,
    visibleMessages: diskPage ? messages : visibleMessages,
    totalMessageCount: diskPage ? diskPage.total : combinedMessages.length,
    hasMoreMessages: diskPage ? diskPage.nextBefore !== null : historyHasMore,
    // 下一次「加载更多」是否触发 disk 轮次分页（窗口前还有历史）：
    // 2026-11 轮次模型：runtime 会话一律按轮补页（无内存扩窗阶段），文案恒为「加载更多对话」
    nextLoadIsHistory: controllerEnabled && !diskPage && historyHasMore,
    isLoadingMoreMessages: diskPage || historyHasMore ? isLoadingMessagePage : false,
    loadMoreMessages,
    hasPendingLoadMoreAnchor,
    refreshLoadMoreAnchorBaseline,
    /** 视口锚点快照：渲染层在列表变短时按行补偿（不订阅，同帧只读）。 */
    peekViewportAnchor,
    markProgrammaticScroll,
    jumpToMessage,
    scrollToBottom,
    /** 滚动回调：维护会话切换用的滚动锚点（rAF 合并，不触发渲染） */
    handleTimelineScroll,
    registerViewportAdapter,
    autoScroll,
    showScrollToBottom,
    setAutoScrollFromScroller,
    beforeOptimisticAppend,
    scrollerScrollApiRef,
    scrolledWindowTurns,
    scrolledWindowItems,
    expandWindow,
    captureHistoryMutationRefresh: captureHistoryMutationRefreshCallback,
    refreshHistoryAfterMutation: refreshHistoryAfterMutationCallback,
  };
}
