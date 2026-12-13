import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative } from "node:path";
import test from "node:test";

/**
 * 打包契约：resources/extensions/ 下所有运行时源码（含子目录如 pideck-q-subagents/src）的
 * 裸导入，pi 扩展加载器只按扩展文件所在目录向上查 node_modules（见 2026-08-09 缺 undici
 * 及 2026-12-13 缺 yaml 导致 pi 启动即退出 code=1、全部消息发送失败的线上事故）。因此凡非
 * Node 内置、非 pi 自带（@earendil-works/*、typebox）的依赖，都必须经
 * stage-extension-dependencies.mjs 复制进 extensions/node_modules/<pkg>，并在根目录
 * dependencies 中显式声明以保证干净 CI 环境中顶层安装。
 */

// pi 扩展加载器自身可解析的包（新包不在此列时必须先验证打包版能解析再入列）。
const PI_PROVIDED = /^(?:@earendil-works\/.*|@sinclair\/typebox|typebox(?:\/.*)?)$/;
const VALID_PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SKIP_DIRS = new Set(["node_modules", "tests", "__tests__", "test"]);
// 这些文件是 esbuild 产物：内部可能含第三方库可选依赖的 try/catch require（如 linkedom 的 canvas），
// 真正的外部依赖由顶层 static import/export 语句决定，并由 verify-build-artifacts.mjs 独立校验。
const BUNDLED_RUNTIME_FILES = new Set([
	"pideck-q-webfetch/dist/index.mjs",
	"pideck-q-websearch/proxyFetch.mjs",
]);
// webfetch/src 是打包输入源码，运行时加载的是 dist/index.mjs，不应要求把已内联的依赖再打进 node_modules。
const BUNDLED_SOURCE_PREFIXES = ["pideck-q-webfetch/src/"];

function walkExtensionRuntimeFiles(rootDir, currentDir = rootDir) {
	const files = [];
	for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
		if (SKIP_DIRS.has(entry.name)) continue;
		const fullPath = join(currentDir, entry.name);
		const rel = relative(rootDir, fullPath).replace(/\\/g, "/");
		if (entry.isDirectory()) {
			if (BUNDLED_SOURCE_PREFIXES.some((prefix) => `${rel}/`.startsWith(prefix))) continue;
			files.push(...walkExtensionRuntimeFiles(rootDir, fullPath));
			continue;
		}
		if (!entry.isFile() || !/\.(?:ts|js|mjs|cjs)$/.test(entry.name)) continue;
		if (/\.(?:test|spec)\./.test(entry.name)) continue;
		files.push({ fullPath, rel });
	}
	return files;
}

function recordBarePackage(specs, spec) {
	if (!spec || spec.startsWith(".") || spec.startsWith("/") || isBuiltin(spec)) return;
	if (PI_PROVIDED.test(spec)) return;
	const parts = spec.split("/");
	const pkg = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
	if (!VALID_PACKAGE_NAME.test(pkg)) return;
	specs.add(pkg);
}

const SOURCE_IMPORT_PATTERN = /(?:(?:from|import)\s+|(?:import|require(?:FromPackage)?(?:\.resolve)?)\(\s*)["']([^"']+)["']/g;

function extractBarePackagesFromSource(source, specs = new Set()) {
	// 逐行匹配，跳过 import type 与单行注释（编译期擦除，不参与运行时解析）
	for (const line of source.split("\n")) {
		if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
		if (/^\s*import\s+type\b/.test(line)) continue;
		for (const match of line.matchAll(SOURCE_IMPORT_PATTERN)) {
			recordBarePackage(specs, match[1]);
		}
	}
	return specs;
}

function collectBareImports() {
	const dir = "resources/extensions";
	const specs = new Set();
	for (const { fullPath, rel } of walkExtensionRuntimeFiles(dir)) {
		const source = readFileSync(fullPath, "utf8");
		if (BUNDLED_RUNTIME_FILES.has(rel)) {
			for (const match of source.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},]*from\s+)?["']([^"']+)["']/gm)) {
				recordBarePackage(specs, match[1]);
			}
			continue;
		}
		extractBarePackagesFromSource(source, specs);
	}
	return [...specs].sort();
}

// 本文件整体是打包配置契约：xmake.lua、stage-extension-dependencies.mjs、.gitignore 与 resources 目录布局都是静态配置，
// 无运行时入口可调用（需 Qt 构建/打包产物），因此正则/existsSync 是正确工具；依赖提取（collectBareImports）本身已按 import 语句逐行解析。
test("extension runtime deps are packaged next to extensions", () => {
	const pkg = JSON.parse(readFileSync("package.json", "utf8"));
	const xmake = readFileSync("xmake.lua", "utf8");
	const runtimeStager = readFileSync("scripts/stage-extension-dependencies.mjs", "utf8");
	const verifier = readFileSync("scripts/verify-build-artifacts.mjs", "utf8");
	assert.match(xmake, /stage-extension-dependencies\.mjs/);
	const deps = collectBareImports();
	for (const required of ["acorn", "jiti", "undici", "yaml"]) {
		assert.ok(deps.includes(required), `扩展依赖扫描应覆盖 ${required}，实际检出：${deps.join(", ")}`);
	}
	for (const dep of deps) {
		const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		assert.match(
			runtimeStager,
			new RegExp(`join\\(dependencies,\\s*["']${escaped}["']\\)`),
			`stage-extension-dependencies.mjs 必须显式 stage 扩展依赖 ${dep}`,
		);
		assert.match(
			verifier,
			new RegExp(`name:\\s*["']${escaped}["']`),
			`verify-build-artifacts.mjs 必须校验扩展依赖 ${dep}`,
		);
		assert.ok(pkg.dependencies?.[dep], `扩展依赖 ${dep} 必须声明在 dependencies`);
		assert.ok(existsSync(join("node_modules", dep, "package.json")), `扩展依赖 ${dep} 未安装`);
	}
});

test("bare import scanner detects static, dynamic import(), and require.resolve() calls", () => {
	const detected = [...extractBarePackagesFromSource([
		'import type { Foo } from "type-only-pkg";',
		'// import "commented-pkg";',
		'import { parse } from "yaml";',
		'const mod = await import("dynamic-pkg/subpath");',
		'const resolved = requireFromPackage.resolve("acorn");',
		'import fs from "node:fs";',
		'import { Compile } from "typebox/compile";',
	].join("\n"))].sort();
	assert.deepEqual(detected, ["acorn", "dynamic-pkg", "yaml"]);
});

test("pideck-q-better-compaction keeps its relative runtime files in extraResources", () => {
	const xmake = readFileSync("xmake.lua", "utf8");
	assert.match(xmake, /resources/);
	assert.match(xmake, /os\.cp\(path\.join\(os\.projectdir\(\), "resources", "\*"\)/);
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-better-compaction", "extension-runtime.ts")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-better-compaction", "compaction.ts")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-better-compaction", "retained-oversize.ts")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-better-compaction", "prompts.ts")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-better-compaction", "LICENSE")));
});

test("pideck-q-change-pi-prompt keeps its relative runtime files in extraResources", () => {
	const xmake = readFileSync("xmake.lua", "utf8");
	assert.match(xmake, /os\.cp\(path\.join\(os\.projectdir\(\), "resources", "\*"\)/);
	for (const file of ["runtime.ts", "transform.ts", "config.ts", "defaults.ts", "layout.ts", "contributions.ts", "activeToolLines.ts", "tests/transform.test.mjs"]) {
		assert.ok(existsSync(join("resources", "extensions", "pideck-q-change-pi-prompt", file)));
	}
});

test("pideck-q-websearch keeps its fallback and bundled transport in packaged resources", () => {
	const xmake = readFileSync("xmake.lua", "utf8");
	assert.match(xmake, /os\.cp\(path\.join\(os\.projectdir\(\), "resources", "\*"\)/);
	for (const file of ["extension-runtime.ts", "fallback.ts", "proxyFetch.mjs"]) {
		assert.ok(existsSync(join("resources", "extensions", "pideck-q-websearch", file)));
	}
});

test("pideck-q-webfetch keeps its runtime files in extraResources", () => {
	const xmake = readFileSync("xmake.lua", "utf8");
	assert.match(xmake, /resources/);
	const distFile = join("resources", "extensions", "pideck-q-webfetch", "dist", "index.mjs");
	assert.ok(existsSync(distFile));
	assert.ok(readFileSync(distFile).length > 10000, "dist/index.mjs must be complete and non-empty");
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-webfetch.ts")));

	// 确认 .gitignore 显式排除该文件，确保离线打包时不被忽略
	const gitignore = readFileSync(".gitignore", "utf8");
	assert.match(gitignore, /!resources\/extensions\/pideck-q-webfetch\/dist\//);
});

test("pideck-q-subagents keeps its runtime files in extraResources", () => {
	const xmake = readFileSync("xmake.lua", "utf8");
	assert.match(xmake, /resources/);
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-subagents", "index.ts")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-subagents", "skills")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-subagents", "prompts")));
	assert.ok(existsSync(join("resources", "extensions", "pideck-q-subagents.ts")));
});


test("todo task control keeps its relative runtime files in the recursively packaged resources", () => {
	const xmake = readFileSync("xmake.lua", "utf8");
	assert.match(xmake, /os\.cp\(path\.join\(os\.projectdir\(\), "resources", "\*"\)/);
	for (const file of ["runtime.ts", "task.ts", "copy.ts", "coordination.ts"]) {
		assert.ok(existsSync(join("resources", "extensions", "pi-deck-todo", file)));
	}
});
