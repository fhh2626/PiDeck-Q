import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { piFixtureFileUrl } from "../scripts/pi-compatibility-fixture.mjs";

/** Keep test servers and their sockets scoped to the current test. */
async function listen(t, server) {
	const sockets = new Set();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((done) => server.close(done));
	});
	return server.address().port;
}

/** Record the SOCKS domain name but never dial it: only relay to our loopback fixture. */
function relay(originPort, destinations, credentials) {
	return createServer((socket) => {
		let buffer = Buffer.alloc(0);
		let greeted = false;
		socket.on("error", () => {});
		function consume(chunk) {
			buffer = Buffer.concat([buffer, chunk]);
			if (!greeted) {
				if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
				assert.equal(buffer[0], 5);
				buffer = buffer.subarray(2 + buffer[1]);
				greeted = true;
				socket.write(Buffer.from([5, credentials ? 2 : 0]));
			}
			if (credentials && greeted === true) {
				if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return;
				const split = 2 + buffer[1];
				const end = split + 1 + buffer[split];
				if (buffer.length < end) return;
				if (buffer.toString("utf8", 2, split) !== credentials.user || buffer.toString("utf8", split + 1, end) !== credentials.pass) {
					return socket.end(Buffer.from([1, 1]));
				}
				buffer = buffer.subarray(end);
				greeted = "authenticated";
				socket.write(Buffer.from([1, 0]));
			}
			if (buffer.length < 5 || buffer.length < 7 + buffer[4]) return;
			assert.deepEqual([...buffer.subarray(0, 4)], [5, 1, 0, 3]);
			const end = 5 + buffer[4];
			destinations.push([buffer.toString("utf8", 5, end), buffer.readUInt16BE(end)]);
			socket.off("data", consume);
			const upstream = createConnection({ host: "127.0.0.1", port: originPort });
			upstream.on("error", () => socket.destroy());
			socket.once("close", () => upstream.destroy());
			upstream.once("connect", () => {
				socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
				socket.pipe(upstream).pipe(socket);
			});
		}
		socket.on("data", consume);
	});
}

/** Load the search extension alone in a real Pi compatibility process; never load user config. */
async function runTool(t, envOverrides, code, lateEnv = {}) {
	const stage = await mkdtemp(join(tmpdir(), "pideck-websearch-"));
	t.after(() => rm(stage, { recursive: true, force: true }));
	// Only shipped runtime files: no WebFetch sibling, source transport, or root node_modules.
	for (const file of ["pideck-q-websearch.ts", "pideck-q-websearch/extension-runtime.ts", "pideck-q-websearch/fallback.ts", "pideck-q-websearch/proxyFetch.mjs"]) {
		const dest = join(stage, file);
		await mkdir(dirname(dest), { recursive: true });
		await copyFile(resolve("resources/extensions", file), dest);
	}
	const script = `
		import assert from "node:assert/strict";
		import { configureHttpDispatcher } from ${JSON.stringify(piFixtureFileUrl("dist/core/http-dispatcher.js"))};
		import { loadPiCompatibilityModules } from ${JSON.stringify(new URL("./helpers/piCompatibilityModules.mjs", import.meta.url).href)};
		configureHttpDispatcher();
		// Some Pi versions reject SOCKS in HTTP_PROXY/HTTPS_PROXY before extensions load.
		Object.assign(process.env, ${JSON.stringify(lateEnv)});
		const piFetch = globalThis.fetch;
		// Never resolve or contact a provider if the extension fails to select SOCKS.
		const hostFetch = globalThis.fetch = (url, options) => {
			if (new URL(url).hostname === "127.0.0.1") return piFetch(url, options);
			return Promise.reject(new Error("UnsupportedProxyProtocol (offline guard)"));
		};
		const { loadExtensions } = await loadPiCompatibilityModules();
		const { extensions, errors } = await loadExtensions([${JSON.stringify(join(stage, "pideck-q-websearch.ts"))}], process.cwd());
		assert.deepEqual(errors, []);
		const tool = extensions.find((ext) => ext.tools.has("web_search"))?.tools.get("web_search").definition;
		assert.ok(tool);
		const { fetchForWebSearch } = await import(${JSON.stringify(pathToFileURL(join(stage, "pideck-q-websearch/proxyFetch.mjs")).href)});
		const run = (ctx, signal = AbortSignal.timeout(3000)) => tool.execute("socks-test", { query: "local search" }, signal, undefined, ctx);
		${code}
		assert.equal(globalThis.fetch, hostFetch);
	`;
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		!/^(?:http_proxy|https_proxy|all_proxy|no_proxy|node_options|node_use_env_proxy|node_tls_reject_unauthorized|node_extra_ca_certs)$/i.test(name)));
	const child = spawn(process.execPath, ["--input-type=module", "-"], {
		env: { ...env, ...envOverrides }, stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
	});
	t.after(() => child.kill());
	child.stdin.on("error", () => {});
	child.stdin.end(script);
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
	const [codeResult] = await once(child, "close", { signal: AbortSignal.timeout(10_000) });
	assert.equal(codeResult, 0, stderr);
}

const ssePayload = [
	{ type: "response.web_search_call.completed" },
	{ type: "response.output_text.done", text: "Local search answer" },
	{ type: "response.completed" },
].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

/** Synthetic model and authentication; no model registry or service is contacted. */
function responsesContext(url) {
	return `{
		model: { id: "test-model", api: "openai-responses", baseUrl: ${JSON.stringify(url)} },
		modelRegistry: { async getApiKeyAndHeaders() { return { ok: true, apiKey: "local-test-token" }; } },
	}`;
}

test("WebSearch sends the Responses POST through SOCKS5h and closes SSE at the terminal", { timeout: 15_000 }, async (t) => {
	const requests = [];
	let responseClosed;
	const originPort = await listen(t, createHttpServer(async (req, res) => {
		responseClosed = new Promise((resolve) => res.once("close", resolve));
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push({ method: req.method, path: req.url, headers: req.headers, body });
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(ssePayload.slice(0, 27));
		setImmediate(() => res.write(ssePayload.slice(27))); // Deliberately leave the SSE connection open.
	}));
	const destinations = [];
	const proxyPort = await listen(t, relay(originPort, destinations));
	const proxy = `socks5h://127.0.0.1:${proxyPort}`;
	await runTool(t, { ALL_PROXY: proxy }, `
		const result = await run(${responsesContext(`http://responses.invalid:${originPort}/v1`)});
		assert.equal(JSON.parse(result.content[0].text).answer, "Local search answer");
	`);
	await responseClosed;
	assert.deepEqual(destinations, [["responses.invalid", originPort]]);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].method, "POST");
	assert.equal(requests[0].path, "/v1/responses");
	assert.equal(requests[0].headers.authorization, "Bearer local-test-token");
	assert.equal(requests[0].headers["proxy-authorization"], undefined);
	assert.equal(JSON.parse(requests[0].body).stream, true);
});

// Public test-only key; the provider names are never resolved and only the test child trusts this cert.
const tlsCert = fileURLToPath(new URL("./fixtures/webfetch-local-tls/test-search-cert.pem", import.meta.url));
const tlsKey = new URL("./fixtures/webfetch-local-tls/test-key.pem", import.meta.url);

test("WebSearch fallbacks use verified TLS over authenticated SOCKS for HTML GET and Firecrawl POST", { timeout: 15_000 }, async (t) => {
	const requests = [];
	const originPort = await listen(t, createHttpsServer({ key: await readFile(tlsKey), cert: await readFile(tlsCert) }, async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const host = req.socket.servername;
		requests.push({ host, method: req.method, path: req.url, headers: req.headers, body });
		if (host === "api.firecrawl.dev") {
			res.end(JSON.stringify({ success: true, data: { web: [{ title: "Firecrawl fixture", url: "https://example.invalid/result" }] } }));
		} else if (host === "html.duckduckgo.com" && requests.length === 1) {
			res.end('<a class="result__a" href="https://example.invalid/html">HTML fixture</a>');
		} else res.writeHead(503).end();
	}));
	const destinations = [];
	const proxyPort = await listen(t, relay(originPort, destinations, { user: "local@user", pass: "local:password" }));
	const proxy = `socks5h://local%40user:local%3Apassword@127.0.0.1:${proxyPort}`;
	await runTool(t, { NODE_EXTRA_CA_CERTS: tlsCert }, `
		const ctx = { modelRegistry: {} };
		assert.match((await run(ctx)).content[0].text, /HTML fixture/);
		assert.match((await run(ctx)).content[0].text, /Firecrawl fixture/);
		await assert.rejects(fetchForWebSearch("https://wrong-name.invalid/"), /ERR_TLS_CERT_ALTNAME_INVALID/);
		process.env.HTTPS_PROXY = process.env.HTTPS_PROXY.replace("local%3Apassword", "rejected-password");
		await assert.rejects(fetchForWebSearch("https://responses.invalid/"), (error) => {
			assert.match(error.message, /SOCKS5h request failed/);
			assert.doesNotMatch(error.message, /local(?:%40|@)user|rejected-password/);
			return true;
		});
	`, { HTTPS_PROXY: proxy });
	assert.deepEqual(destinations, ["html.duckduckgo.com", "html.duckduckgo.com", "www.bing.com", "search.brave.com", "api.firecrawl.dev", "wrong-name.invalid"].map((host) => [host, 443]));
	assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET", "GET", "GET", "POST"]);
	assert.ok(requests.every(({ headers }) => !headers.authorization && !headers["proxy-authorization"]));
	assert.equal(requests.at(-1).path, "/v2/search");
	assert.equal(JSON.parse(requests.at(-1).body).query, "local search");
});

test("WebSearch reselects proxy per redirect and never forwards cross-origin credentials", { timeout: 15_000 }, async (t) => {
	const requests = [];
	const originPort = await listen(t, createHttpServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push({ path: req.url, method: req.method, headers: req.headers, body });
		if (req.url === "/start") res.writeHead(307, { location: "/same" }).end();
		else if (req.url === "/same") res.writeHead(303, { location: `http://127.0.0.1:${originPort}/direct` }).end();
		else if (req.url === "/replay") res.writeHead(308, { location: `http://127.0.0.1:${originPort}/private` }).end();
		else res.end("ok");
	}));
	const destinations = [];
	const proxyPort = await listen(t, relay(originPort, destinations));
	await runTool(t, { ALL_PROXY: `socks5h://127.0.0.1:${proxyPort}`, NO_PROXY: `127.0.0.1:${originPort}` }, `
		const url = "http://responses.invalid:${originPort}";
		const opts = { method: "POST", body: "private payload", headers: { "content-type": "application/json", authorization: "Bearer local-token", "x-arbitrary-key": "local-key", cookie: "local-cookie", "proxy-authorization": "proxy-key" } };
		assert.equal(await (await fetchForWebSearch(url + "/start", opts)).text(), "ok");
		await assert.rejects(fetchForWebSearch(url + "/replay", opts), /refused to replay/);
	`);
	assert.deepEqual(destinations, Array(3).fill(["responses.invalid", originPort]));
	assert.deepEqual(requests.map(({ path, method, body }) => [path, method, body]), [
		["/start", "POST", "private payload"], ["/same", "POST", "private payload"], ["/direct", "GET", ""], ["/replay", "POST", "private payload"],
	]);
	assert.ok(requests.every(({ headers }) => !headers["proxy-authorization"]));
	assert.equal(requests[1].headers["x-arbitrary-key"], "local-key");
	for (const name of ["authorization", "cookie", "x-arbitrary-key", "content-type"]) assert.equal(requests[2].headers[name], undefined);
});

test("WebSearch honors host proxy precedence and NO_PROXY suffixes without disclosing bad headers", async (t) => {
	await runTool(t, { ALL_PROXY: "socks5h://127.0.0.1:1" }, `
		const hostCalls = [];
		globalThis.fetch = async (url) => { hostCalls.push(url); return new Response("host"); };
		try {
			process.env.HTTP_PROXY = "http://127.0.0.1:2";
			assert.equal(await (await fetchForWebSearch("https://primary.invalid/")).text(), "host");
			delete process.env.HTTP_PROXY;
			process.env.NO_PROXY = "example.invalid:443";
			assert.equal(await (await fetchForWebSearch("https://sub.example.invalid/")).text(), "host");
			await assert.rejects(fetchForWebSearch("https://sub.example.invalid:444/"), /SOCKS5h/);
			await assert.rejects(fetchForWebSearch("https://primary.invalid/", { headers: { authorization: "Bearer synthetic-secret\\nbad" } }), (error) => !error.message.includes("synthetic-secret"));
			assert.equal(hostCalls.length, 2);
		} finally { globalThis.fetch = hostFetch; }
	`);
});

test("WebSearch lets the host follow cross-origin 307 POST redirects without SOCKS or with an unscoped NO_PROXY wildcard", async (t) => {
	const destination = await listen(t, createHttpServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		if (req.headers.accept !== "text/event-stream") return res.writeHead(406).end();
		res.end(JSON.stringify({ method: req.method, body, authorization: req.headers.authorization,
			proxyAuthorization: req.headers["proxy-authorization"], customKey: req.headers["x-test-key"] }));
	}));
	const origin = await listen(t, createHttpServer((_req, res) => {
		res.writeHead(307, { location: `http://127.0.0.1:${destination}/redirected` }).end();
	}));
	const assertions = `
		const url = "http://127.0.0.1:${origin}/";
		const options = { method: "POST", body: "synthetic payload", headers: { accept: "text/event-stream", authorization: "Bearer synthetic", "proxy-authorization": "synthetic" } };
		const response = await fetchForWebSearch(url, options);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { method: "POST", body: "synthetic payload" });
		assert.equal(response.redirected, true);
		assert.equal((await fetchForWebSearch(url, { ...options, redirect: "manual" })).status, 307);
		await assert.rejects(fetchForWebSearch(url, { ...options, redirect: "error" }), /WebSearch request failed/);
	`;
	await t.test("both redirect endpoints match a specific NO_PROXY host", (t) => runTool(t, {
		ALL_PROXY: "socks5h://127.0.0.1:1", NO_PROXY: "127.0.0.1",
	}, `
		const response = await fetchForWebSearch("http://127.0.0.1:${origin}/", {
			method: "POST", body: "synthetic payload", headers: { accept: "text/event-stream", authorization: "Bearer synthetic", "x-test-key": "synthetic" },
		});
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { method: "POST", body: "synthetic payload" });
	`));
	await t.test("no SOCKS", (t) => runTool(t, {}, assertions));
	for (const noProxy of ["*", "unused.invalid, * other.invalid:443"]) {
		await t.test(`NO_PROXY=${noProxy}`, (t) => runTool(t, {
			ALL_PROXY: "socks5h://127.0.0.1:1", NO_PROXY: noProxy,
		}, assertions));
	}
});

test("a port-scoped NO_PROXY wildcard still allows SOCKS on the next redirect hop", async (t) => {
	const destination = await listen(t, createHttpServer((req, res) => {
		res.end(JSON.stringify({ authorization: req.headers.authorization, custom: req.headers["x-test-key"] }));
	}));
	const origin = await listen(t, createHttpServer((_req, res) => {
		res.writeHead(302, { location: `http://redirect.invalid:${destination}/` }).end();
	}));
	const destinations = [];
	const proxyPort = await listen(t, relay(destination, destinations));
	await runTool(t, { ALL_PROXY: `socks5h://127.0.0.1:${proxyPort}`, NO_PROXY: `*:${origin}` }, `
		const response = await fetchForWebSearch("http://127.0.0.1:${origin}/", {
			headers: { authorization: "Bearer synthetic", "x-test-key": "synthetic" },
		});
		assert.deepEqual(await response.json(), {});
	`);
	assert.deepEqual(destinations, [["redirect.invalid", destination]]);
});

test("WebSearch bypasses equivalent IPv6 spellings only at the matching port", async (t) => {
	await runTool(t, { ALL_PROXY: "socks5h://127.0.0.1:1" }, `
		globalThis.fetch = async () => new Response("host");
		try {
			process.env.NO_PROXY = "0:0:0:0:0:0:0:1";
			assert.equal(await (await fetchForWebSearch("http://[::1]:1234/")).text(), "host");
			process.env.NO_PROXY = "[0:0:0:0:0:FFFF:192.0.2.1]:443";
			assert.equal(await (await fetchForWebSearch("https://[::ffff:c000:201]/")).text(), "host");
			await assert.rejects(fetchForWebSearch("https://[::ffff:c000:201]:444/"), /SOCKS5h/);
		} finally { globalThis.fetch = hostFetch; }
	`);
});

test("WebSearch closes stalled SOCKS handshake and response sockets on timeout and cancellation", { timeout: 15_000 }, async (t) => {
	let handshakeClosed = false;
	const stalledProxy = await listen(t, createServer((socket) => {
		socket.resume();
		socket.once("close", () => { handshakeClosed = true; });
	}));
	let responseClosed = false;
	const originPort = await listen(t, createHttpServer((req, res) => {
		res.once("close", () => { responseClosed = true; });
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write("data: still streaming\n\n");
	}));
	const destinations = [];
	const proxyPort = await listen(t, relay(originPort, destinations));
	await runTool(t, { ALL_PROXY: `socks5h://127.0.0.1:${stalledProxy}` }, `
		const url = "http://responses.invalid:${originPort}/v1";
		await assert.rejects(fetchForWebSearch(url, { signal: AbortSignal.timeout(400) }), { name: "TimeoutError" });
		process.env.ALL_PROXY = "socks5h://127.0.0.1:${proxyPort}";
		const controller = new AbortController();
		const response = await fetchForWebSearch(url, { signal: controller.signal });
		const reader = response.body.getReader();
		assert.equal((await reader.read()).done, false);
		controller.abort();
		await assert.rejects(reader.read());
	`);
	assert.ok(handshakeClosed);
	assert.ok(responseClosed);
	assert.deepEqual(destinations, [["responses.invalid", originPort]]);
});

test("WebSearch delegates HTTP proxies and unproxied requests to the host fetch", { timeout: 15_000 }, async (t) => {
	let originHits = 0;
	const originPort = await listen(t, createHttpServer((_req, res) => {
		originHits++;
		res.end("origin");
	}));
	const tunnels = [];
	const proxy = createHttpServer();
	proxy.on("connect", (req, socket) => {
		tunnels.push(req.url);
		const upstream = createConnection({ host: "127.0.0.1", port: originPort });
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
		socket.once("close", () => upstream.destroy());
		upstream.once("connect", () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			socket.pipe(upstream).pipe(socket);
		});
	});
	const proxyPort = await listen(t, proxy);
	const url = `http://127.0.0.1:${originPort}/`;
	await runTool(t, { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` }, `
		const url = ${JSON.stringify(url)};
		assert.equal(await (await fetchForWebSearch(url)).text(), "origin");
		process.env.NO_PROXY = "127.0.0.1";
		assert.equal(await (await fetchForWebSearch(url)).text(), "origin");
	`);
	await runTool(t, {}, `assert.equal(await (await fetchForWebSearch(${JSON.stringify(url)})).text(), "origin");`);
	assert.deepEqual(tunnels, [`127.0.0.1:${originPort}`]);
	assert.equal(originHits, 3);
});
