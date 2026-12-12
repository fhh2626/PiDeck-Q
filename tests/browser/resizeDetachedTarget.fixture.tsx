import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppShell } from "@/components/app/AppShell";
import "@/styles.css";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui-shadcn/resizable";

const noop = () => {};
const off = async () => false;

function StyledShell() {
	const [width, setWidth] = useState(280);
	const chatPaneRef = useRef<HTMLElement>(null);
	return (
		<div style={{ width: 900, height: 350, position: "relative" }}>
			<AppShell
				listCollapsed={false} listWidth={width} drawer={null} drawerCollapsed drawerWidth={0} drawerPinned={false}
				useNativeTitleBar platform="win32" enableNativeResize={false}
				chatPaneRef={chatPaneRef} terminalRowHeight={0} chatContentWidthPct={100}
				sidebarContent={<output id="shell-width">{width}</output>} outlineContent={null} drawerContent={() => null}
				chatPaneContent={
					<div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
						<ResizablePanelGroup orientation="vertical" className="session-v-group" resizeTargetMinimumSize={{ fine: 20, coarse: 24 }}>
							<ResizablePanel id="timeline" defaultSize="55%" />
							<ResizableHandle className="v-splitter" />
							<ResizablePanel id="composer" defaultSize="45%" />
						</ResizablePanelGroup>
					</div>
				}
				setListCollapsed={noop} setListWidth={setWidth} setDrawerCollapsed={noop} setDrawerWidth={noop}
				onToggleListCollapsed={noop} onDrawerCollapse={noop} onDrawerClose={noop} onDrawerRestore={noop} onToggleDrawerPin={noop}
				toggleAlwaysOnTop={off} minimizeWindow={noop} toggleMaximizeWindow={off} isWindowMaximized={off}
				onWindowMaximizedChange={() => noop} closeWindow={noop} beginWindowDrag={noop} beginWindowResize={noop}
			/>
		</div>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
	<div>
	<div style={{ width: 500, height: 200, position: "relative" }}>
		<ResizablePanelGroup orientation="horizontal">
			<ResizablePanel id="left" defaultSize="50%">Left</ResizablePanel>
			<ResizableHandle id="separator" style={{ width: 8 }} />
			<ResizablePanel id="right" defaultSize="50%">Right</ResizablePanel>
		</ResizablePanelGroup>
		<div id="transient-overlay" style={{ position: "absolute", inset: 0, zIndex: 1 }} />
	</div>
	<StyledShell />
	</div>,
);
