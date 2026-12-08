import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { brotliCompressSync, deflateRawSync, gzipSync } from "node:zlib";
import { loadPiCompatibilityModules } from "./helpers/piCompatibilityModules.mjs";
import { fetchForWebfetch } from "../resources/extensions/pideck-q-webfetch/src/proxyFetch.mjs";

const { loadExtensions } = await loadPiCompatibilityModules();

for (const entry of ["src", "dist"]) {
	test(`WebFetch (${entry}) delegates target DNS to the SOCKS5h proxy and never retries directly`, async (t) => {
		const destinations = [];
		const sockets = new Set();
		const proxy = createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => {});
			let data = Buffer.alloc(0);
			let connected = false;
			socket.on("data", (chunk) => {
				data = Buffer.concat([data, chunk]);
				if (!connected) {
					if (data.length < 2 || data.length < 2 + data[1]) return;
					assert.equal(data[0], 5);
					assert.ok(data.subarray(2, 2 + data[1]).includes(0));
					data = data.subarray(2 + data[1]);
					connected = true;
					socket.write(Buffer.from([5, 0]));
				}
				if (data.length < 5) return;
				assert.deepEqual([...data.subarray(0, 4)], [5, 1, 0, 3]);
				const end = 5 + data[4];
				if (data.length < end + 2) return;
				destinations.push([data.toString("utf8", 5, end), data.readUInt16BE(end)]);
				// Refuse the tunnel on purpose: a configured proxy failure must not go direct.
				socket.end(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0]));
			});
		});
		await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
		t.after(async () => {
			for (const socket of sockets) socket.destroy();
			await new Promise((done) => proxy.close(done));
		});

		const originalFetch = globalThis.fetch;
		const originalProxy = process.env.https_proxy;
		const originalNoProxy = process.env.no_proxy;
		t.after(() => {
			globalThis.fetch = originalFetch;
			if (originalProxy == null) delete process.env.https_proxy;
			else process.env.https_proxy = originalProxy;
			if (originalNoProxy == null) delete process.env.no_proxy;
			else process.env.no_proxy = originalNoProxy;
		});
		process.env.https_proxy = `socks5h://127.0.0.1:${proxy.address().port}`;
		process.env.no_proxy = "unrelated.invalid";
		const direct = [];
		globalThis.fetch = async (url) => {
			direct.push(String(url));
			return new Response("bypass result", { headers: { "content-type": "text/plain" } });
		};

		const { extensions, errors } = await loadExtensions([resolve(`resources/extensions/pideck-q-webfetch/${entry}/index.mjs`)], process.cwd());
		assert.deepEqual(errors, []);
		const tool = extensions.find((ext) => ext.tools.has("webfetch")).tools.get("webfetch").definition;
		const url = "https://resolvable-only-by-proxy.invalid/page";
		await assert.rejects(() => tool.execute("socks", { url }, AbortSignal.timeout(5000), undefined, {}), /SOCKS/i);
		assert.deepEqual(destinations, [["resolvable-only-by-proxy.invalid", 443]]);
		assert.deepEqual(direct, []);

		process.env.no_proxy = "resolvable-only-by-proxy.invalid";
		const result = await tool.execute("bypass", { url }, AbortSignal.timeout(5000), undefined, {});
		assert.equal(result.details.content, "bypass result");
		assert.deepEqual(direct, [url]);
		assert.equal(destinations.length, 1);

		if (entry === "src") {
			process.env.no_proxy = "direct-only.invalid";
			globalThis.fetch = async (url, options) => {
				assert.equal(url, "https://direct-only.invalid/");
				assert.equal(options.redirect, "manual");
				return Response.redirect("https://proxy-after-redirect.invalid/", 302);
			};
			await assert.rejects(fetchForWebfetch("https://direct-only.invalid/", { signal: AbortSignal.timeout(5000) }), /SOCKS/i);
			assert.deepEqual(destinations.at(-1), ["proxy-after-redirect.invalid", 443]);
		}
	});
}

test("WebFetch abort closes a stalled SOCKS5h handshake", { timeout: 5000 }, async (t) => {
	const originalProxy = process.env.https_proxy;
	const originalNoProxy = process.env.no_proxy;
	const proxy = createServer((client) => client.on("data", () => {}));
	const sockets = new Set();
	proxy.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
	t.after(async () => {
		if (originalProxy == null) delete process.env.https_proxy;
		else process.env.https_proxy = originalProxy;
		if (originalNoProxy == null) delete process.env.no_proxy;
		else process.env.no_proxy = originalNoProxy;
		for (const socket of sockets) socket.destroy();
		await new Promise((done) => proxy.close(done));
	});
	process.env.https_proxy = `socks5h://127.0.0.1:${proxy.address().port}`;
	process.env.no_proxy = "unrelated.invalid";
	const controller = new AbortController();
	const client = once(proxy, "connection");
	const rejected = assert.rejects(
		fetchForWebfetch("https://proxy-dns.invalid/", { signal: controller.signal }),
		{ name: "AbortError" },
	);
	const [socket] = await client;
	const closed = once(socket, "close", { signal: AbortSignal.timeout(2000) });
	await once(socket, "data", { signal: AbortSignal.timeout(2000) });
	controller.abort();
	await Promise.all([closed, rejected]);
});

/** Minimal loopback proxy for transport-only tests. No public network is used. */
async function withHttpProxy(t, onConnection) {
	const previous = Object.fromEntries(["http_proxy", "no_proxy"].map((key) => [key, process.env[key]]));
	const sockets = new Set();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		onConnection(socket);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(async () => {
		for (const [key, value] of Object.entries(previous)) {
			if (value == null) delete process.env[key];
			else process.env[key] = value;
		}
		for (const socket of sockets) socket.destroy();
		await new Promise((done) => server.close(done));
	});
	process.env.no_proxy = "unrelated.invalid";
	process.env.http_proxy = `socks5h://127.0.0.1:${server.address().port}`;
	return server.address().port;
}

test("WebFetch rejects overlong proxy authentication fields before opening a socket", { timeout: 5000 }, async (t) => {
	let connections = 0;
	const port = await withHttpProxy(t, (socket) => { connections++; socket.destroy(); });
	for (const userInfo of [`${"ü".repeat(128)}:password`, `user:${"ü".repeat(128)}`]) {
		process.env.http_proxy = new URL(`socks5h://${userInfo}@127.0.0.1:${port}`).href;
		await assert.rejects(fetchForWebfetch("http://proxy-dns.invalid/", { signal: AbortSignal.timeout(2000) }), {
			message: "SOCKS5h credentials cannot exceed 255 UTF-8 bytes per field. (SOCKS_CREDENTIALS_TOO_LONG)",
		});
	}
	assert.equal(connections, 0);
});

test("WebFetch rejects a SOCKS-proxied HTTP upgrade and closes the socket", { timeout: 5000 }, async (t) => {
	const closed = Promise.withResolvers();
	await withHttpProxy(t, (socket) => {
		socket.once("close", closed.resolve);
		socket.once("data", () => {
			socket.write(Buffer.from([5, 0]));
			socket.once("data", () => {
				socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
				socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: example\r\n\r\n"));
			});
		});
	});
	await assert.rejects(fetchForWebfetch("http://proxy-dns.invalid/", { signal: AbortSignal.timeout(2000) }), {
		message: /SOCKS_HTTP_UPGRADE_UNSUPPORTED/,
	});
	await closed.promise;
});

test("WebFetch honors a bare IPv6 literal in PiDeck's NO_PROXY list", { timeout: 5000 }, async (t) => {
	let connections = 0;
	await withHttpProxy(t, (socket) => { connections++; socket.destroy(); });
	process.env.no_proxy = "localhost,127.0.0.1,::1";
	const originalFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = originalFetch; });
	globalThis.fetch = async (url) => {
		assert.equal(url, "http://[::1]:9090/");
		return new Response("direct");
	};
	const response = await fetchForWebfetch("http://[::1]:9090/", { signal: AbortSignal.timeout(2000) });
	assert.equal(await response.text(), "direct");
	assert.equal(connections, 0);
});

const content = Buffer.from("WebFetch: expected uncompressed response");
for (const [label, encoding, payload, expected] of [
	["raw deflate", "deflate", deflateRawSync(content), content.toString()],
	["stacked gzip and Brotli", "gzip, br", brotliCompressSync(gzipSync(content)), content.toString()],
	["empty gzip", "gzip", Buffer.alloc(0), ""],
]) {
	test(`WebFetch decodes ${label} through SOCKS5h`, { timeout: 5000 }, async (t) => {
		await withHttpProxy(t, (socket) => {
			socket.once("data", () => {
				socket.write(Buffer.from([5, 0]));
				socket.once("data", () => {
					socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
					socket.once("data", () => {
						socket.write(`HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`);
						socket.end(payload);
					});
				});
			});
		});
		const response = await fetchForWebfetch("http://proxy-dns.invalid/", { signal: AbortSignal.timeout(2000) });
		assert.equal(await response.text(), expected);
	});
}
