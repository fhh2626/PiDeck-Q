import { useState } from "react";
import { createRoot } from "react-dom/client";
import { createStore, Provider, useAtomValue } from "jotai";
import { SessionMessageTimeline } from "@/components/session/SessionMessageTimeline";
import {
	applySessionRuntimeEventAtom,
	currentSessionIdAtom,
	sessionMessagesCacheAtom,
	sessionRecordsAtom,
} from "@/atoms";
import type { ChatMessage, SessionRecord } from "../../src/shared/types";
import "@/styles.css";

const store = createStore();
const foreground = "foreground";
const secondary = "secondary";
const noop = () => {};
const noPaths = new Set<string>();
const records: Record<string, SessionRecord> = Object.fromEntries([foreground, secondary].map((id) => [id, {
	id, title: id, projectId: "fixture", preview: "", messageCount: 2,
	status: "active", source: "pi", environment: "native", createdAt: 1, updatedAt: 1,
}]));

function emit(sessionId: string, reply = `${sessionId} answer`) {
	const agentId = `agent-${sessionId}`;
	const messages: ChatMessage[] = [
		{ id: `${sessionId}-q`, agentId, role: "user", text: `${sessionId} question`, timestamp: 1 },
		{ id: `${sessionId}-a`, agentId, role: "assistant", text: reply, timestamp: 2 },
	];
	store.set(applySessionRuntimeEventAtom, {
		sessionId, agentId, runtimeGeneration: 1, sourceChannel: "agents:message",
		payload: { agentId, messages, windowStart: 0, totalLength: messages.length },
	});
}

store.set(currentSessionIdAtom, foreground);
store.set(sessionRecordsAtom, records);
emit(foreground);
emit(secondary);

function Fixture() {
	const [showSecondary, setShowSecondary] = useState(true);
	const cache = useAtomValue(sessionMessagesCacheAtom);
	return (
		<>
			<button onClick={() => { for (let i = 1; i <= 8; i++) emit(`background-${i}`); }}>Update background sessions</button>
			<button onClick={() => emit(foreground, "foreground answer continued")}>Continue foreground answer</button>
			<button onClick={() => setShowSecondary(false)}>Close secondary pane</button>
			<output id="cache-state" data-secondary={Boolean(cache[secondary])}>{Object.keys(cache).length}</output>
			<div style={{ display: "flex", height: 500 }}>
				{[foreground, ...(showSecondary ? [secondary] : [])].map((id) => (
					<section key={id} data-testid={id} style={{ minWidth: 0, flex: 1 }}>
						<SessionMessageTimeline
							sessionId={id} hasProject showThinking onCreateSession={noop} onPreviewImage={noop}
							onOpenExternal={noop} onToast={noop} validCommandNames={noPaths} validFilePaths={noPaths}
						/>
					</section>
				))}
			</div>
		</>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing timeline cache fixture root");
createRoot(root).render(<Provider store={store}><Fixture /></Provider>);
