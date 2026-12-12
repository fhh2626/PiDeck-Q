import { isIP } from "node:net";
import { discardWebfetchBody, requestViaSocks } from "../pideck-q-webfetch/src/proxyFetch.mjs";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ["content-encoding", "content-language", "content-length", "content-location", "content-type", "transfer-encoding"];

const env = (name) => process.env[name] ?? process.env[name.toUpperCase()];
const noProxyEntries = () => (env("no_proxy") ?? "").split(/[,\s]+/);
const isSocks5h = (value) => /^socks5h:\/\//i.test(value ?? "");

/** Use URL's canonical IPv6 spelling for literals on both sides of the bypass rule. */
function normalizeHost(host) {
	const name = host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
	return isIP(name) === 6 ? new URL(`http://[${name}]/`).hostname : name;
}

function parseSearchUrl(input, base) {
	try { return new URL(input, base); }
	catch { throw new Error("WebSearch received an invalid request or redirect URL."); }
}

/** Match the host dispatcher's domain suffix, wildcard, IPv6 and optional port conventions. */
function bypassProxy(url) {
	const host = normalizeHost(url.hostname);
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	return noProxyEntries().some((entry) => {
		if (!entry) return false;
		const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
		if (match && Number(match[2]) !== port) return false;
		const pattern = normalizeHost(match?.[1] ?? entry);
		if (pattern === "*") return true;
		const suffix = pattern.replace(/^\*?\./, "");
		return (host === suffix && !pattern.startsWith("*.")) || host.endsWith(`.${suffix}`);
	});
}

/** HTTPS inherits HTTP_PROXY before the general ALL_PROXY fallback, just as it does in Pi. */
function configuredProxy(protocol) {
	return (protocol === "https:" && env("https_proxy")) || env("http_proxy") || env("all_proxy");
}

/** Delegate non-SOCKS requests to Pi's fetch, without exposing its raw error/cause chain. */
async function fetchWithHost(url, init) {
	try {
		return await fetch(url.href, init);
	} catch {
		init.signal?.throwIfAborted();
		throw new Error("WebSearch request failed. Check the upstream and proxy configuration.");
	}
}

/** Transport for WebSearch's URL + JSON/text requests (not a general-purpose fetch polyfill). */
export async function fetchForWebSearch(input, options = {}) {
	let url = parseSearchUrl(input);
	let { method = "GET", body, signal, redirect = "follow" } = options;
	method = method.toUpperCase();
	let headers;
	try { headers = new Headers(options.headers); }
	catch { throw new TypeError("WebSearch received invalid request headers."); }
	// Proxy credentials belong to the proxy handshake; don't let an origin override the route.
	headers.delete("proxy-authorization");
	headers.delete("host");
	// A partial bypass can still redirect to SOCKS. Only an unscoped wildcard bypasses
	// every hop, letting the host keep its own redirect semantics even with SOCKS configured.
	const useCustomRedirects = !noProxyEntries().includes("*")
		&& ["http:", "https:"].some((protocol) => isSocks5h(configuredProxy(protocol)));
	for (let redirects = 0; ; redirects++) {
		signal?.throwIfAborted();
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
			throw new Error("WebSearch requires an HTTP or HTTPS URL without embedded credentials.");
		}
		const init = { ...options, method, headers, body, signal, redirect };
		if (!useCustomRedirects) return fetchWithHost(url, init);
		const proxy = configuredProxy(url.protocol);
		init.redirect = "manual";
		const viaSocks = isSocks5h(proxy) && !bypassProxy(url);
		const response = viaSocks
			? await requestViaSocks(url, proxy, init, "WebSearch", 300_000)
			: await fetchWithHost(url, init);
		if (!REDIRECT_STATUSES.has(response.status) || redirect === "manual") return response;
		const location = response.headers.get("location");
		if (redirect !== "error" && !location) return response;
		await discardWebfetchBody(response, signal);
		if (redirect === "error" || redirects === 20) throw new Error("WebSearch redirect not allowed or limit exceeded.");
		const next = parseSearchUrl(location, url);
		if (((response.status === 301 || response.status === 302) && method === "POST")
			|| (response.status === 303 && method !== "GET" && method !== "HEAD")) {
			method = "GET";
			body = undefined;
			for (const name of BODY_HEADERS) headers.delete(name);
		}
		if (next.origin !== url.origin) {
			// A replay between two host-routed endpoints is normal 307/308 behavior. Don't
			// carry a private query across origins if either hop actually uses SOCKS.
			const nextViaSocks = isSocks5h(configuredProxy(next.protocol)) && !bypassProxy(next);
			if ((body != null && (viaSocks || nextViaSocks)) || (url.protocol === "https:" && next.protocol === "http:")) {
				throw new Error("WebSearch refused to replay a request across origins or downgrade HTTPS.");
			}
			// Keep content negotiation (e.g. Responses SSE) and replayed body metadata.
			// Never forward credentials or arbitrary model-specific headers to a new origin.
			for (const name of [...headers.keys()]) {
				if (name !== "accept" && (body == null || !BODY_HEADERS.includes(name))) headers.delete(name);
			}
		}
		url = next;
	}
}
