/**
 * Builds the in-process launch for one child: the tool plan, the typed child
 * runtime config the hooks read, and the session launch input. Foreground
 * children are built in the parent process; background children are built in
 * the detached runner from the step it received in its config.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildWatchdogConfig, ChildWatchdogStatusEvent } from "../../watchdog/child-status.ts";
import type { ThinkingLevel } from "../../shared/model-info.ts";
import { intersectThinkingCeilings } from "../../shared/thinking-ceiling.ts";
import {
	resolveChildDepth,
	type LaunchResolvedChildExtensions,
	type ResolvedToolBudget,
	type RunFanoutBudgetDescriptor,
} from "../../shared/types.ts";
import type { NestedPathEntry } from "./nested-path.ts";
import type { McpRuntimeSnapshotHost } from "./mcp-direct-tool-allowlist.ts";
import type { PermissionRules } from "./permissions.ts";
import type { StructuredOutputRuntime } from "./structured-output.ts";
import type { ChildToolDiagnostic } from "./tool-availability.ts";
import type { RuntimeAcknowledgedChildExtensions } from "../../shared/types.ts";
import { encodeExtensionBindings, PI_SUBAGENT_EXTENSION_BINDINGS_ENV, type ExtensionBindings } from "./extension-bindings.ts";
import type { ResolvedSubagentCapabilityCeiling, SubagentCapabilityAudit } from "./capability-ceiling.ts";
import {
	isSubagentRuntimeExtensionPath,
	projectLaunchResolvedChildExtensions,
	resolvePiLaunchToolPlan,
	supervisorChannelDir,
	type PiLaunchToolPlan,
} from "./child-tool-plan.ts";
import { SUBAGENT_CHILD_ENV, type ChildRuntimeConfig } from "./child-runtime-config.ts";
import { createCapturedChildHooks, withChildSessionErrorReporting } from "./child-hooks.ts";
import { createForegroundMcpHook } from "./foreground-mcp.ts";
import type { ChildTranscriptWriter } from "../../shared/child-transcript.ts";
import type { ChildSessionLaunch, ChildSessionStorage } from "./child-session.ts";

/** Environment variable pi-mcp-adapter reads for the tools a child may expose. */
export const MCP_DIRECT_TOOLS_ENV = "MCP_DIRECT_TOOLS";

/**
 * The parts of the launching executor's own child runtime that a child it
 * launches inherits. Serialized into the background runner config; the
 * foreground path passes the executor's full `ChildRuntimeConfig`.
 */
export type InheritedChildRuntime = Pick<ChildRuntimeConfig, "depth" | "maxDepth" | "nestedRoute" | "nestedParent" | "capabilityCeiling" | "thinkingCeiling" | "runFanoutBudget">;

export function inheritedChildRuntime(config: ChildRuntimeConfig | undefined): InheritedChildRuntime | undefined {
	if (!config) return undefined;
	return {
		depth: config.depth,
		...(config.maxDepth !== undefined ? { maxDepth: config.maxDepth } : {}),
		...(config.nestedRoute ? { nestedRoute: config.nestedRoute } : {}),
		...(config.nestedParent ? { nestedParent: config.nestedParent } : {}),
		...(config.capabilityCeiling ? { capabilityCeiling: config.capabilityCeiling } : {}),
		...(config.thinkingCeiling ? { thinkingCeiling: config.thinkingCeiling } : {}),
		...(config.runFanoutBudget ? { runFanoutBudget: config.runFanoutBudget } : {}),
	};
}

export interface BuildInProcessChildLaunchInput {
	parentSessionId?: string;
	forkCacheKey?: string;
	sessionEnabled: boolean;
	sessionDir?: string;
	sessionFile?: string;
	/** Model reference with the thinking suffix already applied. */
	model?: string;
	systemPromptMode?: "append" | "replace";
	inheritProjectContext: boolean;
	inheritGlobalContext: boolean;
	inheritSkills: boolean;
	requireReadTool?: boolean;
	tools?: string[];
	excludeTools?: string[];
	extensions?: string[];
	subagentOnlyExtensions?: string[];
	systemPrompt?: string | null;
	mcpDirectTools?: string[];
	extensionBindings?: ExtensionBindings;
	cwd: string;
	intercomSessionName?: string;
	sessionName?: string;
	orchestratorIntercomTarget?: string;
	runId?: string;
	childAgentName: string;
	childIndex: number;
	nestedRoute?: { rootRunId: string; eventSink: string; controlInbox: string; capabilityToken: string };
	runFanoutBudget?: RunFanoutBudgetDescriptor;
	structuredOutput?: StructuredOutputRuntime;
	fast?: boolean;
	modelCandidates?: readonly string[];
	toolBudget?: ResolvedToolBudget;
	permissionRules?: PermissionRules;
	permissionAuditPath?: string;
	childWatchdog?: ChildWatchdogConfig;
	watchdogStatus?: (event: ChildWatchdogStatusEvent) => void;
	waitToolEnabled?: boolean;
	waitToolDefaultTimeoutMs?: number;
	allowNestedSubagents?: boolean;
	capabilityCeiling?: ResolvedSubagentCapabilityCeiling;
	thinkingCeiling?: ThinkingLevel;
	maxSubagentDepth?: number;
	runtimeSnapshotHost?: McpRuntimeSnapshotHost;
	/** The launching executor's own child runtime when it is itself an in-process child. */
	inherited?: InheritedChildRuntime;
	securityConfigPath?: string;
	securitySessionId?: string;
	securityGateExtensionPath?: string;
	/**
	 * Which process hosts the session. The parent never loads ambient extensions.
	 * Explicit providers recognize a child through its loader's own event bus.
	 * Security environment values use the factory's serialized loading/binding window.
	 * The runner also exposes adapter environment values and may load ambient extensions.
	 */
	host: "parent" | "runner";
}

export interface InProcessChildCapture {
	completionIntentContext?(): Pick<ExtensionContext, "model" | "modelRegistry"> | undefined;
	structuredOutput(): { called: boolean; value?: unknown; acceptanceReport?: unknown; acceptanceReportProvided: boolean };
	toolDiagnostic(): ChildToolDiagnostic | undefined;
	runtimeAcknowledgedExtensions(): RuntimeAcknowledgedChildExtensions | undefined;
}

export interface InProcessChildLaunch {
	toolPlan: PiLaunchToolPlan;
	config: ChildRuntimeConfig;
	session: Omit<ChildSessionLaunch, "onExtensionError">;
	capture: InProcessChildCapture;
	launchResolvedExtensions: LaunchResolvedChildExtensions;
	warnings: string[];
	capabilityAudit?: SubagentCapabilityAudit;
}

/** Actual host create-input boundary. Evidence remains explicitly opt-in and dormant in production. */
export function createReportedChildSessionInput(launch: InProcessChildLaunch, transcriptWriter?: ChildTranscriptWriter): ChildSessionLaunch {
	return withChildSessionErrorReporting(launch.session, transcriptWriter);
}

/** Escape XML-significant characters in a string for safe attribute interpolation. */
function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function inheritedCapabilityCeiling(inherited: InheritedChildRuntime | undefined): ResolvedSubagentCapabilityCeiling | undefined {
	return inherited?.capabilityCeiling;
}

// Bundled child sessions inherit the parent PiDeck security policy.
// Security must be enforced on child tools themselves; gating only the
// parent `subagent` call would not protect edit/write/bash inside the child.

export function resolveSecurityGateExtensionPath(): string | undefined {
	const fromEnv = process.env.PIDECK_SECURITY_GATE_EXTENSION;
	if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
	try {
		// 本文件位于 pideck-q-subagents/src/runs/shared/，四级上溯到 resources/extensions/
		const currentDir = typeof __dirname !== "undefined"
			? __dirname
			: path.dirname(fileURLToPath(import.meta.url));
		const candidate = path.resolve(currentDir, "../../../../pi-deck-security-gate.ts");
		if (fs.existsSync(candidate)) return candidate;
	} catch {
		// ignore
	}
	const cwdCandidate = path.resolve(process.cwd(), "resources/extensions/pi-deck-security-gate.ts");
	if (fs.existsSync(cwdCandidate)) return cwdCandidate;
	return undefined;
}

export function isSecurityPolicyActive(configPath: string | undefined): boolean {
	// 配置了非空路径即表示需要继承安全门（fail-closed）；不以此处文件存在或可读性决定是否注入
	return Boolean(configPath && typeof configPath === "string" && configPath.length > 0);
}

/** Environment values external child extensions read; only the runner applies them. */
function childProcessEnv(input: BuildInProcessChildLaunchInput, toolPlan: PiLaunchToolPlan): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { [SUBAGENT_CHILD_ENV]: "1" };
	env[PI_SUBAGENT_EXTENSION_BINDINGS_ENV] = encodeExtensionBindings(input.extensionBindings);
	if (!toolPlan.capabilityCeiling && input.mcpDirectTools?.length) env[MCP_DIRECT_TOOLS_ENV] = input.mcpDirectTools.join(",");
	else if (toolPlan.capabilityCeiling && toolPlan.effectiveMcpSelections.length && !toolPlan.capabilityCeiling.denyExtensions) {
		env[MCP_DIRECT_TOOLS_ENV] = toolPlan.effectiveMcpSelections.map((selection) => selection.selector).join(",");
	} else env[MCP_DIRECT_TOOLS_ENV] = "__none__";
	return env;
}

function childStorage(input: BuildInProcessChildLaunchInput): ChildSessionStorage {
	if (input.sessionFile) {
		fs.mkdirSync(path.dirname(input.sessionFile), { recursive: true });
		return { kind: "file", sessionFile: input.sessionFile };
	}
	if (!input.sessionEnabled) return { kind: "memory" };
	if (input.sessionDir) {
		fs.mkdirSync(input.sessionDir, { recursive: true });
		return { kind: "dir", sessionDir: input.sessionDir };
	}
	return { kind: "default" };
}

export function buildInProcessChildLaunch(input: BuildInProcessChildLaunchInput): InProcessChildLaunch {
	const toolPlan = resolvePiLaunchToolPlan({
		tools: input.tools,
		excludeTools: input.excludeTools,
		allowNestedSubagents: input.allowNestedSubagents,
		extensions: input.extensions,
		subagentOnlyExtensions: input.subagentOnlyExtensions,
		mcpDirectTools: input.mcpDirectTools,
		cwd: input.cwd,
		requireReadTool: input.requireReadTool,
		structuredOutput: Boolean(input.structuredOutput),
		fast: input.fast,
		model: input.model,
		modelCandidates: input.modelCandidates,
		capabilityCeiling: input.capabilityCeiling,
		inheritedCapabilityCeiling: inheritedCapabilityCeiling(input.inherited),
		agentName: input.childAgentName,
		permissionRules: input.permissionRules,
		runtimeSnapshotHost: input.runtimeSnapshotHost,
	});

	const inherited = input.inherited;
	const fanout = toolPlan.fanoutAuthorized;
	const inheritedRoute = inherited?.nestedRoute;
	const parentRunId = input.runId ?? inherited?.nestedParent?.parentRunId ?? "";
	const parentChildIndex = input.childIndex;
	const parentDepth = inheritedRoute && inherited?.nestedParent ? inherited.nestedParent.depth + 1 : 1;
	const parentPath: NestedPathEntry[] = [
		...(inherited?.nestedParent?.path ?? []),
		...(parentRunId ? [{ runId: parentRunId, stepIndex: parentChildIndex, agent: input.childAgentName }] : []),
	];
	const nestedRoute = fanout ? (input.nestedRoute ?? inheritedRoute) : undefined;
	const childDepth = resolveChildDepth(input.maxSubagentDepth, inherited);
	const permissions = input.permissionRules && Object.keys(input.permissionRules).length > 0
		? { rules: input.permissionRules, ...(input.permissionAuditPath ? { auditPath: input.permissionAuditPath } : {}) }
		: undefined;
	let supervisorDir: string | undefined;
	if (input.orchestratorIntercomTarget && input.parentSessionId && input.runId) {
		supervisorDir = supervisorChannelDir(input.runId, input.childAgentName, input.childIndex);
		fs.mkdirSync(path.join(supervisorDir, "requests"), { recursive: true });
		fs.mkdirSync(path.join(supervisorDir, "replies"), { recursive: true });
	}
	const thinkingCeiling = intersectThinkingCeilings(input.thinkingCeiling, inherited?.thinkingCeiling);

	let structuredValue: unknown;
	let structuredAcceptanceReport: unknown;
	let structuredCalled = false;
	let structuredAcceptanceProvided = false;

	const config: ChildRuntimeConfig = {
		...(input.runId ? { runId: input.runId } : {}),
		agent: input.childAgentName,
		childIndex: input.childIndex,
		fanoutChild: fanout,
		...(input.sessionName?.trim() ? { sessionName: input.sessionName.trim() } : {}),
		...(input.intercomSessionName ? { intercomSessionName: input.intercomSessionName } : {}),
		...(input.orchestratorIntercomTarget ? { orchestratorTarget: input.orchestratorIntercomTarget } : {}),
		...(input.parentSessionId ? { orchestratorSessionId: input.parentSessionId, parentSessionId: input.parentSessionId } : {}),
		...(supervisorDir ? { supervisorChannelDir: supervisorDir } : {}),
		...(nestedRoute ? { nestedRoute } : {}),
		...(fanout && parentRunId ? { nestedParent: { parentRunId, parentChildIndex, depth: parentDepth, path: parentPath } } : {}),
		...(fanout && (input.runFanoutBudget ?? inherited?.runFanoutBudget) ? { runFanoutBudget: input.runFanoutBudget ?? inherited?.runFanoutBudget } : {}),
		depth: childDepth.depth,
		maxDepth: childDepth.maxDepth,
		...(toolPlan.capabilityCeiling ? { capabilityCeiling: toolPlan.capabilityCeiling } : {}),
		...(thinkingCeiling ? { thinkingCeiling } : {}),
		inheritProjectContext: input.inheritProjectContext,
		inheritGlobalContext: input.inheritGlobalContext,
		inheritSkills: input.inheritSkills,
		...(input.forkCacheKey?.trim() ? { forkCacheKey: input.forkCacheKey.trim() } : {}),
		...(permissions ? { permissions } : {}),
		...(input.toolBudget ? { toolBudget: input.toolBudget } : {}),
		...(input.childWatchdog ? { childWatchdog: input.childWatchdog } : {}),
		...(input.watchdogStatus ? { watchdogStatus: input.watchdogStatus } : {}),
		waitTool: {
			enabled: input.waitToolEnabled ?? true,
			...(input.waitToolDefaultTimeoutMs !== undefined ? { defaultTimeoutMs: input.waitToolDefaultTimeoutMs } : {}),
		},
		...(input.structuredOutput
			? {
				structuredOutput: {
					schema: input.structuredOutput.schema,
					...(input.structuredOutput.acceptanceReportPath
						? { acceptanceReport: input.structuredOutput.acceptanceReportRequired ? "required" as const : "optional" as const }
						: {}),
					capture: (value: unknown, acceptanceReport: unknown) => {
						structuredCalled = true;
						structuredValue = value;
						structuredAcceptanceProvided = acceptanceReport !== undefined;
						structuredAcceptanceReport = acceptanceReport;
					},
				},
			}
			: {}),
		...(toolPlan.requiredChildTools.length > 0 ? { requiredTools: toolPlan.requiredChildTools } : {}),
		...(toolPlan.effectiveMcpTools.length > 0 ? { mcpDirectTools: toolPlan.effectiveMcpTools } : {}),
		fast: input.fast === true,
	};
	const capturedHooks = createCapturedChildHooks(config, input.host === "runner");
	if (input.host === "parent" && toolPlan.effectiveMcpSelections.length > 0) {
		if (!toolPlan.mcpConfig) throw new Error("Foreground MCP tools require a session-local server configuration snapshot.");
		capturedHooks.hooks.push(createForegroundMcpHook(toolPlan.mcpConfig, toolPlan.effectiveMcpSelections));
	}

	const securityConfigPath = input.securityConfigPath ?? process.env.PIDECK_SECURITY_CONFIG;
	// parentSessionId routes Pi messages, while session-level security is keyed by
	// PiDeck's stable session UUID. In desktop children these are not the same ID.
	const runtimeSecurityId = process.env.PIDECK_RUNTIME_SECURITY_ID;
	let securitySessionId = input.securitySessionId ?? process.env.PIDECK_SESSION_ID ?? input.parentSessionId;
	if (runtimeSecurityId && securityConfigPath) {
		// Before dropping the parent's runtime scope for an SDK child, resolve the
		// current parent's UUID. On uncertainty retain the scope so the gate denies.
		securitySessionId = undefined;
		try {
			const snapshot = JSON.parse(fs.readFileSync(securityConfigPath, "utf8"));
			const binding = snapshot.runtimeSessions?.[runtimeSecurityId];
			if (snapshot.schemaVersion === 1 && input.parentSessionId && binding?.piSessionId === input.parentSessionId
				&& typeof binding.sessionId === "string" && binding.sessionId.trim()) {
				securitySessionId = binding.sessionId;
			}
		} catch { /* The gate handles an unavailable snapshot. */ }
	}
	const securityGateExtensionPath = input.securityGateExtensionPath ?? resolveSecurityGateExtensionPath();
	const securityActive = isSecurityPolicyActive(securityConfigPath);

	const extensionPaths = toolPlan.extensionArgs.filter((extensionPath) => !isSubagentRuntimeExtensionPath(extensionPath));
	if (securityActive && securityGateExtensionPath) {
		const normGate = path.normalize(securityGateExtensionPath).toLowerCase();
		const alreadyPresent = extensionPaths.some((p) => path.normalize(p).toLowerCase() === normGate);
		if (!alreadyPresent) {
			extensionPaths.push(securityGateExtensionPath);
		}
	}

	const ambientExtensions = input.host === "runner" && !toolPlan.disableAmbientExtensions;
	const launchResolvedExtensions = projectLaunchResolvedChildExtensions({
		runtimeExtensions: toolPlan.runtimeExtensions,
		configuredExtensions: toolPlan.configuredExtensions,
		extensionArgs: toolPlan.extensionArgs,
		disableAmbientExtensions: !ambientExtensions,
	});
	const taggedPrompt = input.systemPrompt !== undefined && input.systemPrompt !== null
		? `<active_agent name="${escapeXmlAttr(input.childAgentName)}"/>\n\n${input.systemPrompt}`
		: undefined;

	const securityEnv: Record<string, string | undefined> = {};
	if (securityActive && securityConfigPath) {
		securityEnv.PIDECK_SECURITY_CONFIG = securityConfigPath;
		// SDK child sessions use the explicit inherited level key, not the desktop
		// parent runtime's Pi identity (even when they run in the same process).
		if (runtimeSecurityId && securitySessionId) securityEnv.PIDECK_RUNTIME_SECURITY_ID = undefined;
		if (securitySessionId) {
			securityEnv.PIDECK_SESSION_ID = securitySessionId;
		}
		if (securityGateExtensionPath) {
			securityEnv.PIDECK_SECURITY_GATE_EXTENSION = securityGateExtensionPath;
		}
	}

	const baseProcessEnv = input.host === "runner" ? childProcessEnv(input, toolPlan) : {};
	const effectiveProcessEnv = {
		...baseProcessEnv,
		...securityEnv,
	};
	const processEnv = Object.keys(effectiveProcessEnv).length > 0 ? effectiveProcessEnv : undefined;

	const session: Omit<ChildSessionLaunch, "onExtensionError"> = {
		cwd: input.cwd,
		storage: childStorage(input),
		...(input.model ? { model: input.model } : {}),
		...(toolPlan.explicitToolAllowlist ? { tools: toolPlan.effectiveToolAllowlist } : {}),
		...(!toolPlan.explicitToolAllowlist && toolPlan.excludeTools.length > 0 ? { excludeTools: toolPlan.excludeTools } : {}),
		extensionPaths,
		ambientExtensions,
		hooks: capturedHooks.hooks,
		...(processEnv ? { processEnv } : {}),
		runtime: config,
		noSkills: !input.inheritSkills,
		noContextFiles: !input.inheritProjectContext,
		...(taggedPrompt !== undefined
			? input.systemPromptMode === "replace" ? { systemPrompt: taggedPrompt } : { appendSystemPrompt: taggedPrompt }
			: {}),
	};

	return {
		toolPlan,
		config,
		session,
		capture: {
			completionIntentContext: capturedHooks.completionIntentContext,
			structuredOutput: () => ({ called: structuredCalled, value: structuredValue, acceptanceReport: structuredAcceptanceReport, acceptanceReportProvided: structuredAcceptanceProvided }),
			toolDiagnostic: capturedHooks.toolDiagnostic,
			runtimeAcknowledgedExtensions: capturedHooks.runtimeAcknowledgedExtensions,
		},
		launchResolvedExtensions,
		warnings: toolPlan.warnings,
		...(toolPlan.capabilityAudit ? { capabilityAudit: toolPlan.capabilityAudit } : {}),
	};
}
