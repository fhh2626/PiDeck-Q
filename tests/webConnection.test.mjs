import assert from "node:assert/strict";
import test from "node:test";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

const { markWebStateFailure, markWebStateSuccess } = loadTsCommonJs("src/renderer/src/web/webConnection.ts");

test("one poll failure does not drop an established Web connection", () => {
	const next = markWebStateFailure({ connected: true, failures: 0 });
	assert.equal(next.connected, true);
	assert.equal(next.failures, 1);
});

test("three consecutive poll failures mark the Web service disconnected", () => {
	let current = { connected: true, failures: 0 };
	current = markWebStateFailure(current);
	current = markWebStateFailure(current);
	current = markWebStateFailure(current);
	assert.equal(current.connected, false);
	assert.equal(current.failures, 3);
});

test("a later successful poll immediately restores the Web connection", () => {
	const recovered = markWebStateSuccess();
	assert.equal(recovered.connected, true);
	assert.equal(recovered.failures, 0);
});
