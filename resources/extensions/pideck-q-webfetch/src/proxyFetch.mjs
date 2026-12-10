import { once } from "node:events";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP, Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Duplex, Readable, pipeline } from "node:stream";
import {
	constants as compression, createBrotliDecompress, createGunzip, createInflate, createInflateRaw,
} from "node:zlib";
import { getProxyForUrl } from "proxy-from-env";
import { SocksClient } from "socks";

const NO_BODY_STATUSES = new Set([204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SOCKS_TIMEOUT_MS = 15_000;
const isSocks5h = (value) => /^socks5h:\/\//i.test(value ?? "");
const unbracket = (hostname) => hostname.replace(/^\[(.*)\]$/, "$1");
const envProxy = (key) => process.env[key] || process.env[key.toUpperCase()];

/** proxy-from-env expects IPv6 literals to be bracketed; PiDeck's default NO_PROXY contains ::1. */
function bypassBareIpv6(url) {
	if (isIP(unbracket(url.hostname)) !== 6) return false;
	return (envProxy("no_proxy") ?? "").split(/[,\s]+/).some((entry) =>
		isIP(entry) === 6 && new URL(`http://[${entry}]/`).hostname === url.hostname);
}

/** Establish TCP, SOCKS and TLS under one cancellable deadline. SOCKS receives the hostname, not a local lookup. */
async function openTunnel(url, proxyUrl, signal) {
	const proxy = new URL(proxyUrl);
	const proxyHost = unbracket(proxy.hostname);
	const proxyPort = Number(proxy.port || 1080);
	const userId = decodeURIComponent(proxy.username);
	const password = decodeURIComponent(proxy.password);
	// SOCKS5 username/password authentication uses one byte for each field length.
	if (Buffer.byteLength(userId) > 255 || Buffer.byteLength(password) > 255) {
		throw Object.assign(new Error("SOCKS5h credentials cannot exceed 255 UTF-8 bytes per field."), { code: "SOCKS_CREDENTIALS_TOO_LONG" });
	}
	const host = unbracket(url.hostname);
	const secure = url.protocol === "https:";
	const timeout = AbortSignal.timeout(SOCKS_TIMEOUT_MS);
	const opening = signal ? AbortSignal.any([signal, timeout]) : timeout;
	opening.throwIfAborted();
	const socket = new Socket();
	let tlsSocket;
	const close = () => {
		tlsSocket?.destroy();
		socket.destroy();
	};
	opening.addEventListener("abort", close, { once: true });
	try {
		socket.connect({ host: proxyHost, port: proxyPort });
		await once(socket, "connect", { signal: opening });
		await SocksClient.createConnection({
			command: "connect",
			existing_socket: socket,
			timeout: SOCKS_TIMEOUT_MS,
			proxy: { host: proxyHost, port: proxyPort, type: 5, userId, password },
			destination: { host, port: Number(url.port || (secure ? 443 : 80)) },
		});
		opening.throwIfAborted();
		if (!secure) return socket;
		// Keep normal certificate validation and SNI for the destination, not the proxy.
		tlsSocket = tlsConnect({ socket, host, servername: isIP(host) ? undefined : host });
		await once(tlsSocket, "secureConnect", { signal: opening });
		return tlsSocket;
	} catch (error) {
		close();
		throw error;
	} finally {
		opening.removeEventListener("abort", close);
	}
}

/** Releasing an ignored body must not hide the HTTP status or redirect. */
export async function discardWebfetchBody(response, signal) {
	try { await response.body?.cancel(); } catch { /* The stream may already have failed. */ }
	signal?.throwIfAborted();
}

/** HTTP deflate servers may send either a zlib stream or raw DEFLATE. */
function createDeflateDecoder() {
	return Duplex.from(async function* (source) {
		const reader = source[Symbol.asyncIterator]();
		const first = await reader.next();
		if (first.done) return;
		const inflate = (first.value[0] & 0x0f) === 8 ? createInflate : createInflateRaw;
		const body = Readable.from((async function* () {
			yield first.value;
			for await (const chunk of reader) yield chunk;
		})());
		yield* pipeline(body, inflate({ finishFlush: compression.Z_SYNC_FLUSH }), () => {});
	});
}

const gzipDecoder = () => createGunzip({ finishFlush: compression.Z_SYNC_FLUSH });
const decoders = new Map([
	["gzip", gzipDecoder], ["x-gzip", gzipDecoder], ["deflate", createDeflateDecoder],
	["br", () => createBrotliDecompress({ finishFlush: compression.BROTLI_OPERATION_FLUSH })],
]);

/** Match fetch's streaming decoding. A coding stack is decoded in reverse order. */
function decodedBody(incoming, headers) {
	const codings = (headers.get("content-encoding") ?? "").toLowerCase().split(",").map((name) => name.trim()).filter(Boolean);
	if (codings.length > 5) throw new Error("WebFetch response has too many content encodings.");
	if (!codings.length || headers.get("content-length") === "0" || !codings.every((name) => decoders.has(name))) {
		return Readable.toWeb(incoming);
	}
	return Readable.toWeb(pipeline(incoming, ...codings.reverse().map((name) => decoders.get(name)()), () => {}));
}

/** Use a per-request agent so this extension never changes the host's global transport. */
export async function requestViaSocks(url, proxy, { method = "GET", headers, body, signal } = {}, label = "WebFetch", idleTimeoutMs = SOCKS_TIMEOUT_MS) {
	signal?.throwIfAborted();
	if (url.username || url.password) throw new TypeError(`${label} URLs cannot contain credentials`);
	const secure = url.protocol === "https:";
	const request = secure ? httpsRequest : httpRequest;
	const requestHeaders = new Headers(headers);
	requestHeaders.set("accept-encoding", "identity");
	let socket;
	try {
		socket = await openTunnel(url, proxy, signal);
		signal?.throwIfAborted();
		return await new Promise((resolve, reject) => {
			const agent = secure ? new HttpsAgent() : new HttpAgent();
			agent.createConnection = () => socket;
			const req = request(url, {
				agent,
				method,
				headers: Object.fromEntries(requestHeaders),
				signal,
			}, (incoming) => {
				try {
					const status = incoming.statusCode;
					const responseHeaders = new Headers();
					for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
						responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
					}
					const noBody = method === "HEAD" || NO_BODY_STATUSES.has(status);
					if (noBody) incoming.resume();
					resolve(new Response(noBody ? null : decodedBody(incoming, responseHeaders), {
						status, statusText: incoming.statusMessage, headers: responseHeaders,
					}));
				} catch (error) {
					incoming.destroy();
					reject(error);
				}
			});
			req.once("error", reject);
			// Node routes 101 through this event, outside the normal response callback.
			req.once("upgrade", (_incoming, upgraded) => {
				upgraded.destroy();
				reject(Object.assign(new Error(`${label} does not support HTTP protocol upgrades.`), { code: "SOCKS_HTTP_UPGRADE_UNSUPPORTED" }));
			});
			req.setTimeout(idleTimeoutMs, () => req.destroy(new Error(`${label} request timed out`)));
			req.end(body ?? undefined);
		});
	} catch (error) {
		socket?.destroy();
		signal?.throwIfAborted();
		if (error?.code === "SOCKS_CREDENTIALS_TOO_LONG" || error?.code === "SOCKS_HTTP_UPGRADE_UNSUPPORTED") {
			throw new Error(`${error.message} (${error.code})`);
		}
		// Proxy URLs may contain credentials. Do not surface the URL or the library's error object.
		const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? ` (${error.code})` : "";
		throw new Error(`${label} SOCKS5h request failed${code}. Check the proxy address, credentials, and connectivity.`);
	}
}

/** Preserve WebFetch's existing per-destination proxy and bypass policy. */
function selectSocksProxy(url) {
	if (bypassBareIpv6(url)) return "";
	const proxy = getProxyForUrl(url);
	return isSocks5h(proxy) ? proxy : "";
}

/** Preserve native fetch except for hosts selected by a SOCKS5h proxy configuration. */
export async function fetchForWebfetch(input, options = {}) {
	let url = new URL(input);
	const canUseSocks = ["http_proxy", "https_proxy", "all_proxy"].some((key) => isSocks5h(envProxy(key)));
	if (!canUseSocks) return fetch(url.href, options);
	// A direct first hop can lead to a host that requires SOCKS. Reselect for every hop.
	for (let redirects = 0; ; redirects++) {
		if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError("WebFetch requires an HTTP or HTTPS URL");
		const proxy = selectSocksProxy(url);
		const response = proxy
			? await requestViaSocks(url, proxy, options)
			: await fetch(url.href, { ...options, redirect: "manual" });
		const location = response.headers.get("location");
		if (!REDIRECT_STATUSES.has(response.status) || options.redirect === "manual") return response;
		if (options.redirect !== "error" && !location) return response;
		await discardWebfetchBody(response, options.signal);
		if (options.redirect === "error" || redirects === 20) throw new Error("WebFetch redirect not allowed or limit exceeded.");
		url = new URL(location, url);
	}
}
