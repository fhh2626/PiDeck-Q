/** Non-empty stand-ins for the built-in extension runtime files required in a staged package. */
export const WEBSEARCH_RUNTIME_FILES = [
	"pideck-q-websearch.ts",
	"pideck-q-websearch/extension-runtime.ts",
	"pideck-q-websearch/fallback.ts",
	"pideck-q-websearch/proxyFetch.mjs",
];

export const CHANGE_PROMPT_RUNTIME_FILES = [
	"pideck-q-change-pi-prompt.ts",
	"pideck-q-change-pi-prompt/runtime.ts",
	"pideck-q-change-pi-prompt/transform.ts",
	"pideck-q-change-pi-prompt/config.ts",
	"pideck-q-change-pi-prompt/defaults.ts",
	"pideck-q-change-pi-prompt/layout.ts",
	"pideck-q-change-pi-prompt/contributions.ts",
	"pideck-q-change-pi-prompt/activeToolLines.ts",
	"pideck-q-subagents/src/policy/environment/runtime.ts",
	"pideck-q-subagents/src/policy/environment/hostEnvironment.ts",
	"pideck-q-subagents/src/policy/environment/childRuntime.ts",
	"pideck-q-subagents/src/policy/environment/childPrompt.ts",
	"pideck-q-subagents/src/policy/environment/toolMetadata.ts",
	"pideck-q-subagents/src/policy/environment/childReconciliation.ts",
	"pideck-q-subagents/src/policy/environment/policySnapshot.ts",
	"pideck-q-subagents/src/policy/environment/policyStorage.ts",
	"pideck-q-subagents/src/policy/environment/childShellPolicy.ts",
	"pideck-q-subagents/src/policy/environment/subagentCatalog.ts",
	"pideck-q-subagents/src/policy/environment/shellAvailability.ts",
	"pideck-q-subagents/src/policy/environment/shellProbe.ts",
	"pideck-q-subagents/src/policy/environment/windowsShellDiscovery.ts",
	"pideck-q-subagents/src/policy/environment/copy.ts",
	"pideck-q-subagents/src/shared/prompt-sections.ts",
	"pideck-q-subagents/src/runs/shared/child-loader-identity.ts",
];

export const PACKAGED_EXTENSION_FIXTURE_FILES = [
	...CHANGE_PROMPT_RUNTIME_FILES,
	...WEBSEARCH_RUNTIME_FILES,
	"pideck-q-webfetch.ts",
	"pideck-q-webfetch/dist/index.mjs",
	"node_modules/undici/package.json",
	"node_modules/acorn/package.json",
	"node_modules/acorn/dist/acorn.js",
	"node_modules/yaml/package.json",
	"node_modules/yaml/dist/index.js",
	"node_modules/jiti/package.json",
	"node_modules/jiti/lib/jiti.mjs",
	"node_modules/jiti/dist/jiti.cjs",
];
