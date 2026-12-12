import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hasGitHubRelease, promoteWindowsRelease, publishWindowsRelease } from "../scripts/publish-windows-release.mjs";

const sha = "a".repeat(40);
const version = "0.5.1.1";

function fixture(t, { tip = sha, tag = sha, reserveError, existing = [] } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pideck-release-promotion-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const asset = join(dir, `PiDeck-Q-${version}-win.zip`);
	writeFileSync(asset, "smoke-tested bytes");
	const digest = createHash("sha256").update("smoke-tested bytes").digest("hex");
	const calls = [];
	const ref = (commit) => ({ object: { type: "commit", sha: commit } });
	const deps = {
		readMain: () => ref(tip),
		hasRelease: (candidate) => existing.includes(candidate),
		reserveTag: (v, commit) => { calls.push(["reserve", v, commit]); if (reserveError) throw reserveError; },
		readTag: () => ref(tag),
		publish: (release) => { calls.push(["publish", release]); },
	};
	return { asset, calls, deps, args: { dir, digest, sha, notes: "Main changes", prerelease: false } };
}

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const dispatch = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha, GITHUB_REPOSITORY: "test/pideck" };

for (const prerelease of [false, true]) {
	test(`one manual run publishes the built ZIP without a previous run or review (prerelease=${prerelease})`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "pideck-dispatch-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const asset = join(dir, `PiDeck-Q-${manifest.version}-win.zip`);
		writeFileSync(asset, "build output");
		const digest = createHash("sha256").update("build output").digest("hex");
		const writes = [];
		function fakeGh(args) {
			const path = args[1];
			if (path.includes("/releases?") || path.includes("/tags?")) return "";
			if (path.includes("/git/ref/")) return JSON.stringify({ object: { type: "commit", sha } });
			if (path.endsWith("/git/refs") || args[0] === "release") { writes.push(args); return ""; }
			throw new Error(`Unexpected request: ${path}`);
		}
		const env = { ...dispatch, ZIP_SHA256: digest, PRERELEASE: String(prerelease), RELEASE_NOTES: prerelease ? "Custom changes" : "" };
		await publishWindowsRelease(env, dir, fakeGh, ([cmd]) => cmd === "tag" ? "0.1.0" : "fix: example");
		assert.equal(writes.length, 2);
		assert.ok(writes[0].includes(`ref=refs/tags/${manifest.version}`) && writes[0].includes(`sha=${sha}`));
		const release = writes[1];
		assert.deepEqual(release.slice(0, 4), ["release", "create", manifest.version, asset]);
		assert.equal(release[release.indexOf("--target") + 1], sha);
		assert.ok(release.includes("--verify-tag") && release.includes("--generate-notes"));
		assert.equal(release.includes("--latest"), !prerelease);
		assert.equal(release.includes("--prerelease"), prerelease);
		assert.ok(release[release.indexOf("--notes") + 1].includes(prerelease ? "Custom changes" : "fix: example"));
	});
}

test("non-manual events, non-main refs and mismatched ZIP versions cannot publish", async (t) => {
	const { args } = fixture(t);
	const run = (overrides) => publishWindowsRelease({ ...dispatch, ZIP_SHA256: args.digest, RELEASE_NOTES: "Changes", ...overrides }, args.dir, () => assert.fail("unexpected GitHub request"));
	await assert.rejects(run({ GITHUB_EVENT_NAME: "push" }), /workflow_dispatch/);
	await assert.rejects(run({ GITHUB_REF: "refs/heads/native2" }), /main/);
	await assert.rejects(run({}), /package.json/);
});

test("promote the exact smoke-tested ZIP and pin the release to the tested commit", async (t) => {
	const { asset, calls, deps, args } = fixture(t);
	await promoteWindowsRelease(args, deps);
	assert.deepEqual(calls, [["reserve", version, sha], ["publish", { asset, version, sha, notes: "Main changes", prerelease: false }]]);
});

test("a wrong digest or advanced main cannot reserve a release tag", async (t) => {
	const { calls, deps, args } = fixture(t, { tip: "b".repeat(40) });
	await assert.rejects(promoteWindowsRelease({ ...args, digest: "0".repeat(64) }, deps), /SHA-256/);
	await assert.rejects(promoteWindowsRelease(args, deps), /main has advanced/);
	assert.deepEqual(calls, []);
});

test("an existing draft or tag-only collision never overwrites a release", async (t) => {
	const first = fixture(t, { existing: [version] });
	await assert.rejects(promoteWindowsRelease(first.args, first.deps), /already exists/);
	assert.deepEqual(first.calls, []);
	const second = fixture(t, { reserveError: new Error("Reference already exists") });
	await assert.rejects(promoteWindowsRelease(second.args, second.deps), /Could not reserve/);
	assert.deepEqual(second.calls, [["reserve", version, sha]]);
});

/** Model the narrow paginated GitHub CLI output, never buffering full release bodies. */
function remote(tags, releases) {
	return (args) => {
		assert.equal(args[0], "api");
		assert.ok(args.includes("--paginate"));
		const query = args[args.indexOf("--jq") + 1];
		if (args[1].endsWith("/tags?per_page=100")) {
			assert.equal(query, ".[].name");
			return tags.join("\n");
		}
		assert.ok(args[1].endsWith("/releases?per_page=100"));
		assert.equal(query, ".[] | [.tag_name, .draft, .prerelease] | @tsv");
		return releases.map((row) => row.join("\t")).join("\n");
	};
}

test("recheck equivalent tags, rebuilds and draft releases created while packaging", () => {
	const check = (tags, releases) => hasGitHubRelease("test/pideck", "0.5.3", remote(tags, releases));
	assert.equal(check(["v0.5.3"], []), true);
	assert.equal(check(["0.5.3.2"], []), true);
	assert.equal(check([], [["v0.5.3.1", true, false]]), true);
	assert.equal(check([], [["0.5.3", false, true]]), true);
	assert.equal(check(["0.5.30"], [["0.5.2", false, false]]), false);
});

test("a stable release cannot demote Latest, but a newer draft or prerelease does not block it", () => {
	const repo = "test/pideck";
	const newer = remote([], [["v0.5.10", false, false]]);
	assert.throws(() => hasGitHubRelease(repo, "0.5.9", newer), /newer stable release/);
	assert.equal(hasGitHubRelease(repo, "0.5.9", newer, true), false);
	assert.equal(hasGitHubRelease(repo, "0.5.11", newer), false);
	assert.equal(hasGitHubRelease(repo, "0.5.9", remote([], [["0.6.0", true, false], ["0.7.0", false, true]])), false);
});

test("a moved tag is detected before uploading the ZIP", async (t) => {
	const { calls, deps, args } = fixture(t, { tag: "c".repeat(40) });
	await assert.rejects(promoteWindowsRelease(args, deps), /no longer points to the tested commit/);
	assert.deepEqual(calls, [["reserve", version, sha]]);
});
