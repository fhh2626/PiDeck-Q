import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deferForegroundCompletion, deliverDeferredForegroundCompletions, watchDeferredForegroundCompletions } from "../resources/extensions/pideck-q-subagents/src/runs/foreground/deferred-completion.ts";

function fixture(t) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-deferred-completion-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const session = path.join(dir, "parent.jsonl");
	writeFileSync(session, "");
	deferForegroundCompletion(session, "child", { customType: "subagent-workflow-complete", content: "CHILD SUMMARY", display: true }, dir);
	return { dir, session };
}

test("a second claimant cannot send a summary being delivered", (t) => {
	const { dir, session } = fixture(t);
	const seen = [];
	deliverDeferredForegroundCompletions({ sendMessage(message) {
		seen.push(message.content);
		deliverDeferredForegroundCompletions({ sendMessage(late) { seen.push(late.content); } }, session, dir);
	} }, session, dir);
	assert.deepEqual(seen, ["CHILD SUMMARY"]);
});

test("replay recognizes an alternate path spelling for the same transcript", (t) => {
	const { dir, session } = fixture(t);
	const seen = [];
	const alias = `${dir}${path.sep}.${path.sep}${path.basename(session)}`;
	deliverDeferredForegroundCompletions({ sendMessage(message) { seen.push(message.content); } }, alias, dir);
	assert.deepEqual(seen, ["CHILD SUMMARY"]);
});

test("a rejected send can be recovered after a transient lock on its claim", (t) => {
	const { dir, session } = fixture(t);
	const rename = fs.renameSync;
	let lock = true;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (lock && String(from).endsWith(`.sending-${process.pid}`)) throw Object.assign(new Error("claim file locked"), { code: "EBUSY" });
		return rename(from, to);
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	deliverDeferredForegroundCompletions({ sendMessage() { throw new Error("not available"); } }, session, dir);
	lock = false;
	const seen = [];
	deliverDeferredForegroundCompletions({ sendMessage(message) { seen.push(message.content); } }, session, dir);
	assert.deepEqual(seen, ["CHILD SUMMARY"]);
});

test("an accepted summary is not resent when its claim cannot be deleted immediately", (t) => {
	const { dir, session } = fixture(t);
	const remove = fs.rmSync;
	let lock = true;
	const mock = t.mock.method(fs, "rmSync", (filename, options) => {
		if (lock && String(filename).endsWith(`.sending-${process.pid}`)) throw Object.assign(new Error("claim file locked"), { code: "EBUSY" });
		return remove(filename, options);
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	const seen = [];
	const pi = { sendMessage(message) { seen.push(message.content); } };
	deliverDeferredForegroundCompletions(pi, session, dir);
	lock = false;
	deliverDeferredForegroundCompletions(pi, session, dir);
	assert.deepEqual(seen, ["CHILD SUMMARY"]);
	const completionsDir = path.join(dir, "foreground-completions");
	assert.deepEqual(fs.readdirSync(completionsDir).flatMap((owner) => fs.readdirSync(path.join(completionsDir, owner))), []);
});

test("a replacement host retries a foreign claim when the old process exits without a directory event", { timeout: 5000 }, async (t) => {
	const { dir, session } = fixture(t);
	const completions = path.join(dir, "foreground-completions");
	const ownerDir = path.join(completions, fs.readdirSync(completions)[0]);
	const pending = path.join(ownerDir, fs.readdirSync(ownerDir)[0]);
	const foreignPid = process.pid === 2_000_000_000 ? 2_000_000_001 : 2_000_000_000;
	fs.renameSync(pending, `${pending}.sending-${foreignPid}`);
	let running = true;
	const kill = process.kill;
	t.mock.method(process, "kill", (pid, signal) => {
		if (pid !== foreignPid || signal !== 0) return kill(pid, signal);
		if (running) return true;
		throw Object.assign(new Error("old process exited"), { code: "ESRCH" });
	});
	const seen = [];
	const stop = watchDeferredForegroundCompletions({ sendMessage(message) { seen.push(message.content); } }, session, () => true, dir);
	t.after(stop);
	assert.deepEqual(seen, []);
	running = false;
	for (let i = 0; i < 100 && !seen.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(seen, ["CHILD SUMMARY"]);
});

test("a rejected send keeps the summary pending", (t) => {
	const { dir, session } = fixture(t);
	deliverDeferredForegroundCompletions({ sendMessage() { throw new Error("not available"); } }, session, dir);
	const seen = [];
	deliverDeferredForegroundCompletions({ sendMessage(message) { seen.push(message.content); } }, session, dir);
	assert.deepEqual(seen, ["CHILD SUMMARY"]);
});
