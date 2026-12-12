import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsReleaseNotes } from "./check-windows-release.mjs";
import { nextReleaseVersion, isNewerStableTag } from "./lib/release-version.mjs";

const ZIP_NAME = /^PiDeck-Q-(\d+\.\d+\.\d+(?:\.[1-9]\d*)?)-win\.zip$/;
const RUNTIME_NOTE = "Windows x64 requirements: Microsoft Edge WebView2 Runtime and the [Microsoft Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe).";

/** Validate the exact ZIP before writing to GitHub; never replace an occupied tag. */
export async function promoteWindowsRelease({ dir, digest, sha, notes, prerelease, expectedVersion }, api) {
	if (!/^[0-9a-f]{64}$/i.test(digest ?? "")) throw new Error("Missing or invalid build ZIP SHA-256.");
	if (!/^[0-9a-f]{40}$/.test(sha ?? "") || !notes?.trim()) throw new Error("A tested commit and release notes are required.");
	const entries = await readdir(dir, { withFileTypes: true });
	const match = entries.length === 1 && entries[0].isFile() && entries[0].name.match(ZIP_NAME);
	if (!match) throw new Error("Expected exactly one PiDeck-Q Windows ZIP from this build.");
	const [, version] = match;
	if (expectedVersion !== undefined && version !== expectedVersion) throw new Error("ZIP version does not match package.json.");
	const asset = join(dir, entries[0].name);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(asset)) hash.update(chunk);
	if (hash.digest("hex") !== digest.toLowerCase()) throw new Error("ZIP SHA-256 does not match the Windows build.");

	if (api.hasRelease(version)) throw new Error(`Release ${version} already exists. Check the version before a new build.`);
	if (api.readMain().object?.sha !== sha) throw new Error("main has advanced since the build. Start a new run from main.");
	try {
		api.reserveTag(version, sha);
	} catch (error) {
		throw new Error(`Could not reserve ${version}. Check for a leftover tag or tag permissions before a new build.`, { cause: error });
	}
	const tag = api.readTag(version).object;
	if (tag?.type !== "commit" || tag.sha !== sha) throw new Error(`Tag ${version} no longer points to the tested commit.`);
	api.publish({ asset, version, sha, notes, prerelease });
}

function gh(args) {
	return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

/** Recheck tags and drafts after the build. Filter each page before buffering long release bodies. */
export function hasGitHubRelease(repo, version, runGh = gh, prerelease = false) {
	const list = (route, query) => runGh(["api", `repos/${repo}/${route}?per_page=100`, "--paginate", "--jq", query])
		.split(/\r?\n/).filter(Boolean);
	const tags = list("tags", ".[].name");
	for (const row of list("releases", ".[] | [.tag_name, .draft, .prerelease] | @tsv")) {
		const [tag, draft, preview] = row.split("\t");
		tags.push(tag);
		if (!prerelease && draft === "false" && preview === "false" && isNewerStableTag(tag, version)) {
			throw new Error(`Cannot mark ${version} as Latest: newer stable release ${tag} exists.`);
		}
	}
	return nextReleaseVersion(version, tags) !== version;
}

/** Only a manual main run can publish the ZIP supplied by its own Windows job. */
export async function publishWindowsRelease(env, dir = "release-asset", runGh = gh, runGit) {
	if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") throw new Error("Publishing requires workflow_dispatch.");
	if (env.GITHUB_REF !== "refs/heads/main") throw new Error("Publish from main. Other branches can build a preview ZIP.");
	const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, ZIP_SHA256: digest } = env;
	const { version: expectedVersion } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const notes = env.RELEASE_NOTES?.trim() || windowsReleaseNotes(expectedVersion, runGit);
	const api = (suffix, ...options) => runGh(["api", `repos/${repo}/${suffix}`, ...options]);
	await promoteWindowsRelease({ dir, digest, sha, notes, expectedVersion, prerelease: env.PRERELEASE === "true" }, {
		hasRelease: (version) => hasGitHubRelease(repo, version, runGh, env.PRERELEASE === "true"),
		readMain: () => JSON.parse(api("git/ref/heads/main")),
		reserveTag: (version, commit) => api("git/refs", "--silent", "--method", "POST", "-f", `ref=refs/tags/${version}`, "-f", `sha=${commit}`),
		readTag: (version) => JSON.parse(api(`git/ref/tags/${version}`)),
		// Pin the release to the tested commit even if a tag disappears during upload.
		publish: ({ asset, version, sha, notes, prerelease }) => console.log(runGh(["release", "create", version, asset,
			"--repo", repo, "--verify-tag", "--target", sha, "--title", version, "--notes", `${notes}\n\n${RUNTIME_NOTE}`,
			"--generate-notes", prerelease ? "--prerelease" : "--latest"])),
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		if (process.argv[2] !== "publish") throw new Error("Expected publish.");
		await publishWindowsRelease(process.env);
	} catch (error) { console.error(error.message); process.exitCode = 1; }
}
