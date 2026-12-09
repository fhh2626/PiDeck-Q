import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { DEFAULT_CONFIG, DEFAULT_PROMPTS } from '../defaults.ts';
import { OWN_END, transformSystemPrompt } from '../transform.ts';

/**
 * 用测试准备阶段安装的 npm latest Pi 验证 system-prompt 兼容性。
 *
 * 解析顺序：
 *  1. CHANGE_PI_PROMPT_TEST_PI_DIR（开发者显式指定一个 Pi 安装做额外兼容测试）；
 *  2. 仓库根下 prepare:pi-latest 管理的 .cache/pi-latest 独立 npm 项目（固定相对路径，不向上搜索）。
 *     只认这个约定位置，不回退到 node_modules，防止误用生产构建依赖中的旧 SDK。
 *     刻意不 import 仓库的 scripts/，让本扩展目录的测试不依赖仓库根脚本；
 *     约定路径的另一端是 scripts/pi-compatibility-fixture.mjs。
 *
 * `npm test` 会先跑 prepare:pi-latest，因此默认路径必须能解析到 latest fixture。
 * 解析不到 = 包结构变了，测试失败而不是 skip。
 */
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PI_PACKAGE = join('.cache', 'pi-latest', 'node_modules', '@earendil-works', 'pi-coding-agent');

function resolvePiPackageDir() {
	if (process.env.CHANGE_PI_PROMPT_TEST_PI_DIR) return process.env.CHANGE_PI_PROMPT_TEST_PI_DIR;
	// Fixed repository-relative location (tests -> extension -> extensions -> resources -> repo root).
	// Deliberately not an upward search: a stray cache in some ancestor directory must never stand in
	// for this repository's own fixture.
	const candidate = join(here, '..', '..', '..', '..', FIXTURE_PI_PACKAGE);
	return existsSync(join(candidate, 'dist/core/system-prompt.js')) ? candidate : null;
}

const packageDir = resolvePiPackageDir();
const builderEntry = packageDir ? join(packageDir, 'dist/core/system-prompt.js') : null;

/** 组装一个最小的 TransformInput；纯用例只需占位，真实用例按需覆盖。 */
function makeInput(overrides = {}) {
	return {
		systemPrompt: 'placeholder',
		options: {},
		tools: [],
		activeTools: [],
		config: { ...DEFAULT_CONFIG },
		prompts: { ...DEFAULT_PROMPTS },
		hostOs: 'Windows',
		today: '2026-09-08',
		...overrides,
	};
}

function defaultTools() {
	const readRule = 'Use read to examine files instead of cat or sed.';
	return [
		{ name: 'read', promptGuidelines: [readRule], sourceInfo: { source: 'builtin' } },
	];
}

function requireBuilder() {
	assert.ok(builderEntry, 'latest Pi fixture is missing dist/core/system-prompt.js; prepare:pi-latest must have installed npm latest');
	return builderEntry;
}

// ---- 纯用例：不依赖真实 Pi 包，发版验证永远执行 -----------------------------

test('customPrompt (child/subagent prompt) is never modified', () => {
	// 子代理 / 自定义提示词走 Pi 的 customPrompt 分支，其结构完全由用户决定；
	// 我们的转换必须整体让路，不能只改一半。
	const childPrompt = 'You are a focused subagent.\n- do the thing\nCurrent working directory: /w';
	const input = makeInput({ systemPrompt: childPrompt, options: { customPrompt: 'You are a focused subagent.' } });
	const result = transformSystemPrompt(input);
	assert.equal(result.systemPrompt, input.systemPrompt, result.diagnostics.join('; '));
	assert.match(result.diagnostics[0], /custom-or-child-prompt/);
});

test('an unknown layout is preserved byte-for-byte (no partial transform)', () => {
	// 上游把默认头改得面目全非：有 "You are ... pi" 但结构不再匹配。
	// 有界解析器应当整体放弃，而不是改一个 section 留下另一个。
	const drifted = [
		'You are a next-generation assistant running inside pi today.',
		'We restructured the header completely.',
		'Here is what we now do:',
		'- read: reads a file',
		'- write: writes a file',
	].join('\n') + '\n';
	const input = makeInput({ systemPrompt: drifted });
	const result = transformSystemPrompt(input);
	assert.equal(result.systemPrompt, input.systemPrompt, result.diagnostics.join('; '));
	assert.match(result.diagnostics[0], /unsupported-layout/);
});

test('an already-transformed prompt is idempotent', () => {
	const once = transformSystemPrompt(makeInput({ systemPrompt: 'You are an expert coding assistant operating inside pi, a coding agent harness.\n\nAvailable tools:\n- read: Read file contents\n\nGuidelines:\n- Use read to examine files instead of cat or sed.\n\nPi documentation (read only when the user asks about pi):\n- Main documentation: /r/README.md\n- Additional docs: /r/docs\n- Examples: /r/examples' }));
	const again = transformSystemPrompt(makeInput({ systemPrompt: once.systemPrompt }));
	assert.equal(again.systemPrompt, once.systemPrompt, 'second pass must be a no-op');
	assert.match(again.diagnostics[0], /already-transformed/);
});

// ---- 集成用例：走真实 latest Pi 的 buildSystemPrompt ------------------------

test('real latest Pi builder: default layout is transformed', async () => {
	const { buildSystemPrompt } = await import(pathToFileURL(requireBuilder()).href);

	for (const contextFiles of [
		[],
		[{ path: '/project/AGENTS.md', content: 'Guidelines:\r\nDO NOT TOUCH\r\nPi documentation (example)' }],
	]) {
		for (const appendSystemPrompt of [undefined, 'User-owned appended instructions']) {
			const options = {
				cwd: '/project',
				selectedTools: ['read'],
				toolSnippets: { read: 'Read file contents' },
				promptGuidelines: ['Use read to examine files instead of cat or sed.'],
				contextFiles,
				appendSystemPrompt,
			};
			const input = buildSystemPrompt(options);
			const result = transformSystemPrompt(makeInput({ systemPrompt: input, options, tools: defaultTools(), activeTools: ['read'] }));

			assert.notEqual(result.systemPrompt, input, result.diagnostics.join('; '));
			assert.match(result.systemPrompt, /You are Pi,/);
			// 文档块被移除，但用户自有的 context/append 必须原样保留
			assert.doesNotMatch(result.systemPrompt, /- Main documentation:/);
			// Pi 0.86 tags cwd and user sections. Preserve the exact builder-owned tail,
			// rather than requiring the obsolete plain-text cwd presentation.
			const docsEnd = input.includes('\n<docs>\n')
				? input.indexOf('</docs>') + '</docs>'.length
				: input.indexOf('\n\n', input.indexOf('- Examples:'));
			assert.ok(docsEnd > 0, 'builder documentation boundary must exist');
			const tail = input.slice(docsEnd);
			assert.match(tail, /(?:Current working directory: \/project|<cwd>\n\/project\n<\/cwd>)/);
			assert.equal(result.systemPrompt.slice(result.systemPrompt.indexOf(OWN_END) + OWN_END.length), tail);
			for (const file of contextFiles) assert.ok(result.systemPrompt.includes(file.content));
			if (appendSystemPrompt) assert.ok(result.systemPrompt.includes(appendSystemPrompt));
		}
	}
});

test('real latest Pi builder: standalone communication includes the long-output policy', async () => {
	const { buildSystemPrompt } = await import(pathToFileURL(requireBuilder()).href);
	const options = { cwd: '/project', selectedTools: ['read'], toolSnippets: { read: 'Read file contents' } };
	const systemPrompt = buildSystemPrompt(options);
	const result = transformSystemPrompt(makeInput({ systemPrompt, options, tools: defaultTools(), activeTools: ['read'] }));
	const policy = '- Show logs, intermediate file contents, and task reports in chat by default. If the output is too long, ask the user whether to show it in chat or save it in the current working directory. Never write them elsewhere.';
	const communication = result.systemPrompt.split('\n## Communication\n')[1]?.split('\n\n')[0];
	assert.ok(communication?.split('\n').includes(policy), 'expected the exact tool-independent policy in Communication');
	assert.equal(result.systemPrompt.split(policy).length - 1, 1);
});

test('real latest Pi builder: customPrompt path stays unmodified end-to-end', async () => {
	const { buildSystemPrompt } = await import(pathToFileURL(requireBuilder()).href);
	const customPrompt = 'You are a compact subagent for this repo.\n- stay focused';
	const options = { cwd: '/project', selectedTools: ['read', 'edit'], toolSnippets: { read: 'Read file contents', edit: 'Edit files' }, customPrompt, appendSystemPrompt: 'Extra child note' };
	const input = buildSystemPrompt(options);
	const result = transformSystemPrompt(makeInput({ systemPrompt: input, options, tools: defaultTools(), activeTools: ['read'] }));
	// 关键：即便结构里有 "Current working directory"，customPrompt 也要整体让路
	assert.equal(result.systemPrompt, input, result.diagnostics.join('; '));
	assert.match(result.diagnostics[0], /custom-or-child-prompt/);
	assert.ok(result.systemPrompt.includes(customPrompt));
});

test('real latest Pi builder: a forced prompt that resembles Pi stays opaque', async () => {
	const { buildSystemPrompt } = await import(pathToFileURL(requireBuilder()).href);
	const options = { cwd: '/project', selectedTools: ['read'], toolSnippets: { read: 'Read file contents' } };
	options.forceSystemPrompt = buildSystemPrompt(options);
	const systemPrompt = buildSystemPrompt(options);
	const result = transformSystemPrompt(makeInput({ systemPrompt, options, tools: defaultTools(), activeTools: ['read'] }));
	assert.equal(result.systemPrompt, systemPrompt);
});

test('real latest Pi builder: an extension-owned docs section survives optimization', async () => {
	const { buildSystemPrompt, buildSystemPromptSections } = await import(pathToFileURL(requireBuilder()).href);
	const options = { cwd: '/project', selectedTools: ['read'], toolSnippets: { read: 'Read file contents' } };
	// Extensions can replace a named base section while keeping its recognizable Pi layout.
	const stockDocs = buildSystemPromptSections(options).docs.slice('<docs>\n'.length, -'\n</docs>'.length);
	const customDocs = `${stockDocs}\n- Team extension policy: Read /team/provider-guide.md before configuring providers.`;
	options.sections = { docs: customDocs };
	const systemPrompt = buildSystemPrompt(options);
	const result = transformSystemPrompt(makeInput({ systemPrompt, options, tools: defaultTools(), activeTools: ['read'] }));
	assert.ok(result.systemPrompt.includes(`<docs>\n${customDocs}\n</docs>`));
});

for (const [section, content] of [
	['rules', '- Be concise in your responses\n- Show file paths clearly when working with files'],
	['tools', '- bash: Team-provided command interface\n- read: Read file contents'],
]) {
	test(`real latest Pi builder: an extension-owned ${section} section stays exact`, async () => {
		const { buildSystemPrompt } = await import(pathToFileURL(requireBuilder()).href);
		const options = { cwd: '/project', selectedTools: ['read'], toolSnippets: { read: 'Read file contents' }, sections: { [section]: content } };
		const systemPrompt = buildSystemPrompt(options);
		const result = transformSystemPrompt(makeInput({ systemPrompt, options, tools: defaultTools(), activeTools: ['read'] }));
		assert.ok(result.systemPrompt.includes(`<${section}>\n${content}\n</${section}>`));
	});
}
