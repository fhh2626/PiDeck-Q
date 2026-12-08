import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { piFixtureFileUrl } from "../scripts/pi-compatibility-fixture.mjs";

// These keys are public, test-only fixtures. Only the isolated child trusts this certificate.
const certPath = fileURLToPath(new URL("./fixtures/webfetch-local-tls/test-cert.pem", import.meta.url));
const key = readFileSync(new URL("./fixtures/webfetch-local-tls/test-key.pem", import.meta.url));
const host = "webfetch-tls.invalid";
const user = "local@user";
const password = "local:password";
const body = "WebFetch through authenticated SOCKS5h and verified TLS";

async function listen(t, server) {
	const sockets = new Set();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((done) => server.close(done));
	});
	return server.address().port;
}

/** A localhost-only relay to the test HTTPS server, with RFC 1929 authentication. */
function relay(originPort, trace) {
	return createServer((socket) => {
		let buf = Buffer.alloc(0);
		let phase = 0;
		socket.on("error", () => {});
		function consume(chunk) {
			buf = Buffer.concat([buf, chunk]);
			if (phase === 0) {
				if (buf.length < 2 || buf.length < 2 + buf[1]) return;
				assert.equal(buf[0], 5);
				assert.ok(buf.subarray(2, 2 + buf[1]).includes(2));
				buf = buf.subarray(2 + buf[1]);
				phase++;
				socket.write(Buffer.from([5, 2]));
			}
			if (phase === 1) {
				if (buf.length < 2 || buf.length < 3 + buf[1]) return;
				const split = 2 + buf[1];
				const end = split + 1 + buf[split];
				if (buf.length < end) return;
				assert.equal(buf[0], 1);
				if (buf.toString("utf8", 2, split) !== user || buf.toString("utf8", split + 1, end) !== password) {
					trace.push("denied");
					return socket.end(Buffer.from([1, 1]));
				}
				buf = buf.subarray(end);
				phase++;
				socket.write(Buffer.from([1, 0]));
			}
			if (buf.length < 5 || buf.length < 7 + buf[4]) return;
			assert.deepEqual([...buf.subarray(0, 4)], [5, 1, 0, 3]);
			const end = 5 + buf[4];
			const destination = buf.toString("utf8", 5, end);
			assert.equal(buf.readUInt16BE(end), originPort);
			assert.ok(destination === host || destination === "wrong-name.invalid");
			trace.push(destination);
			socket.off("data", consume);
			const upstream = createConnection({ host: "127.0.0.1", port: originPort });
			upstream.on("error", () => socket.destroy());
			socket.on("close", () => upstream.destroy());
			upstream.once("connect", () => {
				socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
				socket.pipe(upstream).pipe(socket);
			});
		}
		socket.on("data", consume);
	});
}

test("bundled WebFetch works after Pi's proxy initialization with authenticated ALL_PROXY and verified TLS", { timeout: 15_000 }, async (t) => {
	const requests = [];
	const originPort = await listen(t, createHttpsServer({ key, cert: readFileSync(certPath) }, (req, res) => {
		requests.push(req.socket.servername);
		res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
		res.end(gzipSync(body));
	}));
	const trace = [];
	const proxyPort = await listen(t, relay(originPort, trace));
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		!/^(?:http_proxy|https_proxy|all_proxy|no_proxy|node_options|node_use_env_proxy|node_tls_reject_unauthorized)$/i.test(name)));
	const script = `
		import assert from "node:assert/strict";
		import { configureHttpDispatcher } from ${JSON.stringify(piFixtureFileUrl("dist/core/http-dispatcher.js"))};
		import { loadPiCompatibilityModules } from ${JSON.stringify(new URL("./helpers/piCompatibilityModules.mjs", import.meta.url).href)};
		configureHttpDispatcher();
		const { loadExtensions } = await loadPiCompatibilityModules();
		const { extensions, errors } = await loadExtensions([${JSON.stringify(resolve("resources/extensions/pideck-q-webfetch.ts"))}], process.cwd());
		assert.deepEqual(errors, []);
		const tool = extensions.find((ext) => ext.tools.has("webfetch"))?.tools.get("webfetch").definition;
		assert.ok(tool);
		const fetchPage = (hostname, path = "/") => tool.execute("proxy-test", { url: \`https://\${hostname}:${originPort}\${path}\` }, AbortSignal.timeout(4000), undefined, {});
		const result = await fetchPage(${JSON.stringify(host)});
		assert.equal(result.details.content, ${JSON.stringify(body)});
		await assert.rejects(fetchPage("wrong-name.invalid"), /ERR_TLS_CERT_ALTNAME_INVALID/);
		process.env.ALL_PROXY = process.env.ALL_PROXY.replace("local%3Apassword", "rejected");
		await assert.rejects(fetchPage(${JSON.stringify(host)}, "/invalid-proxy-auth"), /WebFetch SOCKS5h request failed/);
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-"], {
		env: { ...env, ALL_PROXY: `socks5h://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${proxyPort}`, NODE_EXTRA_CA_CERTS: certPath },
		stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
	});
	t.after(() => child.kill());
	child.stdin.on("error", () => {});
	child.stdin.end(script);
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
	const [code] = await once(child, "close", { signal: AbortSignal.timeout(10_000) });
	assert.equal(code, 0, stderr);
	assert.deepEqual(trace, [host, "wrong-name.invalid", "denied"]);
	assert.deepEqual(requests, [host]);
});
