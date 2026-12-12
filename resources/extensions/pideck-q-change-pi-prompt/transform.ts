/** Pure, bounded system-prompt transformation; no filesystem, process, or model calls. */
import { type Config, type Prompts } from './defaults.ts';
import { classifyRules, CORE_RULES, hasBatchEdit, type ToolSnapshot } from './contributions.ts';
import { parseLayout } from './layout.ts';
import { filterUnavailableSearchToolLines, filterUnavailableShellToolLines } from './activeToolLines.ts';

export interface PromptOptions {
	customPrompt?: string;
	forceSystemPrompt?: string;
	appendSystemPrompt?: string;
	sections?: Record<string, string>;
}
export interface TransformInput {
	systemPrompt: string;
	options?: PromptOptions;
	tools: ToolSnapshot[];
	activeTools: string[];
	config: Config;
	prompts: Prompts;
	hostOs: string;
	today: string;
}
export interface TransformResult { systemPrompt: string; diagnostics: string[] }
export const OWN_START = '<!-- change-pi-prompt:v1 -->';
export const OWN_END = '<!-- /change-pi-prompt:v1 -->';
interface Patch { start: number; end: number; expected: string; replacement: string }

/** Pi applies nonempty section overrides after its defaults, so their text belongs to the caller. */
function hasCustomSection(options: PromptOptions | undefined, name: string): boolean {
	return !!options?.sections && Object.hasOwn(options.sections, name) && !!options.sections[name];
}

/** A full caller-supplied prompt has no stock sections, even when its text resembles Pi's layout. */
function hasOpaquePrompt(options: PromptOptions | undefined): boolean {
	return !!options?.customPrompt || options?.forceSystemPrompt !== undefined;
}

/** Every patch is checked against the same original input and cannot overlap. */
function applyPatches(original: string, patches: Patch[]): string {
	const ordered = [...patches].sort((a, b) => a.start - b.start);
	let end = 0;
	let result = '';
	for (const patch of ordered) {
		if (patch.start < end || patch.end < patch.start || original.slice(patch.start, patch.end) !== patch.expected) {
			throw new Error('invalid-patch-plan');
		}
		result += original.slice(end, patch.start) + patch.replacement;
		end = patch.end;
	}
	return result + original.slice(end);
}

function joinGuidelineParts(parts: string[]): string {
	let out = '';
	for (const part of parts) {
		const text = part.trim();
		if (!text) continue;
		if (!out) {
			out = text;
			continue;
		}
		const previousLine = out.slice(out.lastIndexOf('\n') + 1);
		const continueList = text.startsWith('- ') && (previousLine.startsWith('- ') || previousLine.startsWith('## '));
		out += (continueList ? '\n' : '\n\n') + text;
	}
	return out;
}

/** Render only sections supported by the active tool set. Runtime facts stay with providers. */
function renderGuidelines(input: TransformInput, tools: ToolSnapshot[]): string {
	const p = input.prompts;
	const has = (name: string) => tools.some(tool => tool.name === name && tool.sourceInfo?.source === 'builtin')
		&& input.activeTools.includes(name);
	const sections = [p.execution, p.tools];
	if (has('read')) sections.push(p.read);
	if (has('edit')) {
		sections.push(p.edit);
		if (tools.some(hasBatchEdit)) sections.push(p.batchEdit);
	}
	if (has('write')) sections.push(p.write);
	if (has('bash') || has('powershell')) sections.push(p.shell);
	sections.push(p.validation, p.communication);
	sections.push(p.environment.replace(/\{\{(hostOs|today)\}\}/g, (_, key: string) => key === 'hostOs' ? input.hostOs : input.today));
	return joinGuidelineParts(sections);
}

/**
 * Child sessions keep Pi's identity, tools, guidelines and their role prompt untouched; only the
 * stock `Pi documentation` block is removed when `removeDocumentation` is on. The parent drops the
 * same block through transformSystemPrompt, and Claude OAuth upstreams reject a request that still
 * carries it with "Third-party apps now draw from your extra usage", so a child keeping it fails
 * while its parent succeeds. Unknown layouts are returned unchanged.
 */
export function stripChildDocumentation(systemPrompt: string, config: Pick<Config, 'enabled' | 'removeDocumentation'>, options?: PromptOptions): string {
	if (!config.enabled || !config.removeDocumentation || hasOpaquePrompt(options) || hasCustomSection(options, 'docs')) return systemPrompt;
	const layout = parseLayout(systemPrompt);
	if (!layout) return systemPrompt;
	const before = systemPrompt.slice(0, layout.docsStart).replace(/\s+$/, '');
	const after = systemPrompt.slice(layout.docsEnd).replace(/^\s+/, '');
	return after ? `${before}\n\n${after}` : before;
}

/** Unknown layouts and custom/child prompts never receive partially applied transformations. */
export function transformSystemPrompt(input: TransformInput): TransformResult {
	const original = input.systemPrompt;
	const unchanged = (reason: string): TransformResult => ({ systemPrompt: original, diagnostics: [reason] });
	if (!input.config.enabled) return unchanged('disabled');
	if (original.startsWith(OWN_START + '\n') || original.startsWith(OWN_START + '\r\n')) return unchanged('already-transformed');
	// Subagents use customPrompt too. Preserve their role, active_agent tag, memory and inherited prefix.
	if (hasOpaquePrompt(input.options)) return unchanged('custom-or-child-prompt: skipped');
	const layout = parseLayout(original);
	if (!layout) return unchanged('unsupported-layout: original preserved');
	// APPEND_SYSTEM is user-owned even if it resembles our documentation/list syntax.
	const append = input.options?.appendSystemPrompt;
	// Pi-Bolt 1.7.0 can enter a truthiness-only guard for '' after warm-up; indexOf('') is always 0.
	if (typeof append === 'string' && append.length > 0) {
		const at = original.indexOf(append);
		if (at < 0 || at < layout.docsEnd) return unchanged('ambiguous-append-boundary: original preserved');
	}
	const tools = input.tools.filter(tool => input.activeTools.includes(tool.name));
	const has = (name: string) => input.activeTools.includes(name);
	const diagnostics = [
		`powershell: ${has('powershell') ? 'active' : 'absent or inactive'}`,
	];
	const patches: Patch[] = [];
	const add = (start: number, end: number, replacement: string) => {
		patches.push({ start, end, replacement, expected: original.slice(start, end) });
	};
	if (input.config.replaceIdentity) add(0, layout.identityEnd, input.prompts.identity);
	if ((input.config.pruneUnavailableShells || input.config.pruneUnavailableSearchTools) && !hasCustomSection(input.options, 'tools')) {
		const originalTools = original.slice(layout.toolsStart, layout.toolsEnd);
		// Provider-owned rows stay byte-for-byte intact even when the tool uses a builtin name.
		const catalogActive = [...input.activeTools, ...input.tools.filter(tool => tool.sourceInfo?.source !== 'builtin').map(tool => tool.name)];
		const shellFiltered = input.config.pruneUnavailableShells
			? filterUnavailableShellToolLines(originalTools, catalogActive) : originalTools;
		const filtered = input.config.pruneUnavailableSearchTools
			? filterUnavailableSearchToolLines(shellFiltered, catalogActive) : shellFiltered;
		if (filtered !== originalTools) {
			add(layout.toolsStart, layout.toolsEnd, filtered);
			if (shellFiltered !== originalTools) diagnostics.push('shell-tools: pruned unavailable bash/powershell from Available tools');
			if (filtered !== shellFiltered) diagnostics.push('search-tools: pruned unavailable grep/find from Available tools');
		}
	}
	if (input.config.replaceGuidelines && !hasCustomSection(input.options, 'rules')) {
		const ownership = classifyRules(tools, input.config);
		const preserved: string[] = [];
		let unknown = 0;
		for (const rule of layout.rules) {
			const owned = ownership.get(rule.text);
			if (owned === true || (owned === undefined && CORE_RULES.has(rule.text))) continue;
			preserved.push(rule.raw);
			if (owned === undefined) unknown++;
		}
		if (unknown && input.config.unknownGuidelines === 'skip') return unchanged(`unknown-guidelines: ${unknown}; original preserved`);
		diagnostics.push(`guidelines: replaced; preserved ${preserved.length}, unclassified ${unknown}`);
		const retained = preserved.length ? '\n\n## Additional tool and extension guidance\n' + preserved.join('\n') : '';
		add(layout.guidelinesStart, layout.guidelinesEnd, renderGuidelines(input, tools) + retained);
	}
	if (input.config.removeDocumentation && !hasCustomSection(input.options, 'docs')) add(layout.docsStart, layout.docsEnd, '');
	if (!patches.length) return unchanged('all-targets-disabled');
	// Wrap only the known base, never AGENTS.md/skills/appended instructions. These markers ensure
	// inherited/repeated inputs remain idempotent; Pi normally rebuilds its base on each user turn.
	const base = original.slice(0, layout.docsEnd);
	const transformed = applyPatches(base, patches);
	return {
		systemPrompt: OWN_START + '\n' + transformed.trimEnd() + '\n' + OWN_END + original.slice(layout.docsEnd),
		diagnostics,
	};
}
