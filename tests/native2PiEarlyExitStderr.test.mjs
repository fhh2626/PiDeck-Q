// Early pi exit must surface stderr details instead of bare "pi exited", and must not
// be misclassified as SESSION_NOT_FOUND when stderr contains phrases like "not found".
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { resolveBackendExecutable, startBackendSession } from "./helpers/native2BackendHarness.mjs";

const executable = resolveBackendExecutable();
const PROJECT_ID = "early-exit-stderr";

/** Create a stub pi binary that succeeds on --version and exits with custom stderr/code on --mode rpc. */
function createExitingPi(dir, { name, stderrText, exitCode }) {
	const scriptPath = join(dir, `${name}.mjs`);
	writeFileSync(
		scriptPath,
		[
			'if (process.argv.includes("--version")) {',
			'  process.stdout.write("1.10.0\\n");',
			'  process.exit(0);',
			'}',
			`process.stderr.write(${JSON.stringify(stderrText)});`,
			`process.exit(${exitCode});`,
		].join("\n"),
	);
	if (process.platform === "win32") {
		const shim = join(dir, `${name}.cmd`);
		writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
		return shim;
	}
	const shim = join(dir, `${name}.sh`);
	writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
	return shim;
}

if (!executable) {
	describe("native2 early pi exit diagnostics", () => {
		test("backend executable is available", () => {
			assert.fail("PiDeckBackend.exe was not built");
		});
	});
} else {
	describe("native2 early pi exit diagnostics", () => {
		let root;
		let projectPath;

		before(() => {
			root = mkdtempSync(join(tmpdir(), "pideck-native2-early-exit-"));
			projectPath = join(root, "project");
			mkdirSync(projectPath, { recursive: true });
		});

		after(() => {
			rmSync(root, { recursive: true, force: true });
		});

		test("surfaces trailing stderr and preserves SESSION_COMMAND_FAILED when pi exits during activation", async (t) => {
			const session = await startBackendSession(t, {
				projects: [{ id: PROJECT_ID, path: projectPath }],
				settings: { language: "en-US" },
				prepare: (fixture) => ({
					settings: {
						customPiPath: createExitingPi(fixture.root, {
							name: "crashing-pi",
							stderrText: "Error: Failed to load extension: Cannot find module 'yaml' (module not found)\n",
							exitCode: 1,
						}),
					},
				}),
			});

			const created = await session.invoke("sessions:create-anonymous", [{ projectId: PROJECT_ID }]);
			assert.equal(created.payload.ok, true, JSON.stringify(created.payload));
			const sessionId = created.payload.result.session.id;

			const activated = await session.invoke("sessions:runtime-activate", [sessionId]);
			assert.equal(activated.payload.ok, true, JSON.stringify(activated.payload));
			const result = activated.payload.result;
			assert.equal(result.ok, false, JSON.stringify(result));
			assert.equal(result.error?.code, "SESSION_COMMAND_FAILED", JSON.stringify(result));
			assert.match(result.error?.debugDetails ?? "", /^pi exited:.*Cannot find module 'yaml'/s);
		});

		test("preserves the fatal error headline when a long stack trace exceeds the summary budget", async (t) => {
			const longStack = Array.from({ length: 16 }, (_, i) => `    at async frame${i} (B:/~BUN/root/pi.exe:${10000 + i}:42)`).join("\n");
			const stderrText = [
				"Warning: harmless startup notice before crash",
				"Error: Failed to load extension: Cannot find module 'yaml'",
				longStack,
				"Bun v1.4.4 (Windows x64)",
				"",
			].join("\n");
			const session = await startBackendSession(t, {
				projects: [{ id: PROJECT_ID, path: projectPath }],
				settings: { language: "en-US" },
				prepare: (fixture) => ({
					settings: {
						customPiPath: createExitingPi(fixture.root, {
							name: "long-stack-pi",
							stderrText,
							exitCode: 1,
						}),
					},
				}),
			});

			const created = await session.invoke("sessions:create-anonymous", [{ projectId: PROJECT_ID }]);
			assert.equal(created.payload.ok, true, JSON.stringify(created.payload));
			const activated = await session.invoke("sessions:runtime-activate", [created.payload.result.session.id]);
			assert.equal(activated.payload.ok, true, JSON.stringify(activated.payload));
			const result = activated.payload.result;
			assert.equal(result.ok, false, JSON.stringify(result));
			assert.equal(result.error?.code, "SESSION_COMMAND_FAILED", JSON.stringify(result));
			assert.match(result.error?.debugDetails ?? "", /^pi exited: Error: Failed to load extension: Cannot find module 'yaml'/);
		});

		test("does not attach stale stderr warnings when pi exits cleanly with code 0", async (t) => {
			const session = await startBackendSession(t, {
				projects: [{ id: PROJECT_ID, path: projectPath }],
				settings: { language: "en-US" },
				prepare: (fixture) => ({
					settings: {
						customPiPath: createExitingPi(fixture.root, {
							name: "clean-exit-pi",
							stderrText: "Warning: harmless notice\n",
							exitCode: 0,
						}),
					},
				}),
			});

			const created = await session.invoke("sessions:create-anonymous", [{ projectId: PROJECT_ID }]);
			assert.equal(created.payload.ok, true, JSON.stringify(created.payload));
			const activated = await session.invoke("sessions:runtime-activate", [created.payload.result.session.id]);
			assert.equal(activated.payload.ok, true, JSON.stringify(activated.payload));
			const result = activated.payload.result;
			assert.equal(result.ok, false, JSON.stringify(result));
			assert.equal(result.error?.code, "SESSION_COMMAND_FAILED", JSON.stringify(result));
			assert.equal(result.error?.debugDetails, "pi exited");
		});
	});
}
