import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { isReleaseIncrease } from "./lib/release-version.mjs";

// Compare to the push base, not HEAD^: a push may contain several commits.
const { BEFORE_SHA: before, GITHUB_SHA: after, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
if (![before, after].every((sha) => /^[0-9a-f]{40}$/.test(sha))) throw new Error("Missing push commit IDs.");
const previous = JSON.parse(execFileSync("git", ["show", `${before}:package.json`], { encoding: "utf8" }));
const current = JSON.parse(readFileSync("package.json", "utf8"));
const build = isReleaseIncrease(previous.version, current.version);
appendFileSync(GITHUB_OUTPUT, `build=${build}\n`);
if (build) {
	// A version-only push should include earlier changes since the last published version.
	const tags = execFileSync("git", ["tag", "--merged", before, "--list", previous.version, `v${previous.version}`], { encoding: "utf8" });
	const tag = tags.trim().split(/\r?\n/)[0];
	const start = tag ? `refs/tags/${tag}` : before;
	// Keep commit text out of shell commands and use a unique Actions output delimiter.
	const subjects = execFileSync("git", ["log", "--no-merges", "-20", "--format=%s", `${start}..${after}`], { encoding: "utf8" });
	const changes = subjects.split(/\r?\n/).filter((line) => line && !/^chore: release v?\d+\.\d+\.\d+$/.test(line))
		.map((line) => `- ${line.slice(0, 200)}`);
	if (!changes.length) changes.push(`- [Compare changes since ${previous.version}](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/compare/${tag || before}...${after})`);
	const notes = [`### PiDeck-Q ${current.version} (Windows x64)`, ...changes].join("\n");
	const marker = randomUUID();
	appendFileSync(GITHUB_OUTPUT, `notes<<${marker}\n${notes}\n${marker}\n`);
	appendFileSync(GITHUB_STEP_SUMMARY, `${notes}\n\nDownload and test the Windows ZIP before approving **windows-release**.\n`);
} else {
	appendFileSync(GITHUB_STEP_SUMMARY, `No version increase (${previous.version} to ${current.version}). Skipping the Windows build.\n`);
}
