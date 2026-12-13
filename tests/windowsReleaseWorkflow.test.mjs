import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Check the dispatch and job contracts in the workflow itself, not a copy of its defaults.
const yaml = readFileSync(new URL("../.github/workflows/release-windows.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const events = yaml.split("\non:\n")[1].split(/\n\S/)[0];
const [windows, publish] = yaml.split("\n  windows:\n")[1].split("\n  publish:\n");

test("only manual dispatch starts a release, with no prior run or approval required", () => {
	assert.deepEqual(events.match(/^  \S+:/gm), ["  workflow_dispatch:"]);
	assert.match(events, /      publish:\n(?:        .*\n)*?        default: true/);
	assert.doesNotMatch(yaml, /preview_run_id|zip_sha256|^    environment:|^\s+run-id:/m);
	assert.match(windows, /github.ref == 'refs\/heads\/native2' && needs.drafts.result == 'skipped'/);
	assert.match(publish, /^    needs: windows$/m);
	assert.match(publish, /^    if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.publish && needs\.windows\.result == 'success'$/m);
});

test("isolated Windows desktop access is checked before installing or building the full suite", () => {
	assert.match(windows, /run: \.\\scripts\\check-isolated-desktop\.cmd\n[\s\S]*?run: npm ci\n[\s\S]*?run: npm test\n/);
});

test("Windows prepares WebView2 before running the full packaged-host test suite", () => {
	assert.match(windows, /run: \.\/scripts\/ensure-webview2\.ps1 -InstallIfMissing\n[\s\S]*?run: npm test\n/);
});

test("publication receives the same tested ZIP and hash even when only the publish job is retried", () => {
	assert.match(windows, /run: npm test[\s\S]*run: npm run pack[\s\S]*7z t \$zip[\s\S]*Get-FileHash[\s\S]*actions\/upload-artifact/);
	for (const output of ["sha256", "artifact"]) {
		assert.ok(windows.includes(`GITHUB_OUTPUT -Value "${output}=`));
		assert.ok(windows.includes(`${output}: \${{ steps.zip.outputs.${output} }}`));
	}
	assert.ok(windows.includes("name: ${{ steps.zip.outputs.artifact }}"));
	assert.ok(publish.includes("name: ${{ needs.windows.outputs.artifact }}"));
	assert.ok(publish.includes("ZIP_SHA256: ${{ needs.windows.outputs.sha256 }}"));
	assert.match(publish, /actions\/download-artifact[\s\S]*path: release-asset[\s\S]*node scripts\/publish-windows-release.mjs publish/);
});
