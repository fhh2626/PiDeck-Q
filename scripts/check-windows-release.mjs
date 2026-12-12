import { execFileSync } from "node:child_process";

/** Manual dispatch has no push base. Summarize commits since the latest reachable release tag. */
export function windowsReleaseNotes(version, runGit = (args) => execFileSync("git", args, { encoding: "utf8" })) {
	const tags = runGit(["tag", "--merged", "HEAD", "--sort=-version:refname"]);
	const tag = tags.split(/\r?\n/).find((name) => /^v?\d+\.\d+\.\d+(?:\.\d+)?$/.test(name));
	const range = tag ? `refs/tags/${tag}..HEAD` : "HEAD";
	const subjects = runGit(["log", "--no-merges", "-20", "--format=%s", range]);
	const changes = subjects.split(/\r?\n/).filter((line) => line && !/^chore: release v?\d+\.\d+\.\d+$/.test(line))
		.map((line) => `- ${line.slice(0, 200)}`);
	if (!changes.length) changes.push("- Windows x64 portable build. See the generated changelog below.");
	return [`### PiDeck-Q ${version} (Windows x64)`, ...changes].join("\n");
}
