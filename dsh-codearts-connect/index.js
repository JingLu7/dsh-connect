import { createServer } from "node:http";
import { createHmac, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-codearts-connect";
export const inject = ["llm"];

const PROVIDER = "codearts";
const DISPLAY_NAME = "CodeArts";
const KERNEL_PROVIDER_ID = "inferhub-provider";

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-codearts-connect: no pi-ai credential lifecycle"); },
		async delete() {}
	},
	authContext: { async env() {}, async fileExists() { return false; } }
};

const IMAGE_BUDGETS = {
	maxRequestImages: 1e6,
	imageOffloadCountQuantum: 1e6,
	maxRequestImageBytes: 20971520,
	requestImagePixelBudget: 4194304,
	requestImageMaxBytes: 1048576,
	maxImageBytes: 1048576,
	requestImageBudgetCount: 14
};

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const STREAM_IDLE_TIMEOUT_MS = 300_000;
const CREDS_TTL_MS = 5 * 60_000;
const KERNEL_PROBE_TIMEOUT_MS = 3000;
const KERNEL_PROCESS_RE = /agent-kernel|codearts/i;
const LOG_PREFIX = "[dsh-codearts-connect]";

const FALLBACK_MODELS = [
	{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek-V4.1 Flash", contextWindow: 1044480, maxTokens: 65536, input: ["text"] },
	{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 1044480, maxTokens: 65536, input: ["text"] },
	{ id: "glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 1044480, maxTokens: 65536, input: ["text"] },
	{ id: "kimi-k3.1-pro", name: "Kimi-K3.1 Pro", contextWindow: 1044480, maxTokens: 65536, input: ["text"] },
	{ id: "openpangu-2.1-pro", name: "openPangu-2.1 Pro", contextWindow: 512000, maxTokens: 65535, input: ["text"] }
];

//#region Huawei Cloud SDK-HMAC-SHA256 signing
function sha256hex(data) { return createHash("sha256").update(data).digest("hex"); }
function hmac(key, data) { return createHmac("sha256", key).update(data).digest(); }

function signHeaders({ method, url, body, ak, sk, securityToken }) {
	const u = new URL(url);
	const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
	let path = u.pathname;
	if (!path.endsWith("/")) path += "/";
	const canonicalURI = path.split("/").map((s) => encodeURIComponent(s)).join("/");
	const canonicalQuery = [...u.searchParams.entries()].sort()
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
	const h = { "host": u.host, "x-sdk-date": date, "content-type": "application/json" };
	if (securityToken) h["x-security-token"] = securityToken;
	const keys = Object.keys(h).sort();
	const canonicalHeaders = keys.map((k) => `${k}:${String(h[k]).trim()}\n`).join("");
	const signedHeaders = keys.join(";");
	const canonicalRequest = `${method}\n${canonicalURI}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${sha256hex(body ?? "")}`;
	const stringToSign = `SDK-HMAC-SHA256\n${date}\n${sha256hex(canonicalRequest)}`;
	const signature = hmac(sk, stringToSign).toString("hex");
	return { ...h, "Authorization": `SDK-HMAC-SHA256 Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}
//#endregion

//#region Kernel discovery and credentials
let cachedKernelPort;
let lastKernelProcessCount = 0;

function execStdout(cmd, args) {
	return new Promise((resolve) => {
		execFile(cmd, args, { windowsHide: true }, (err, stdout) => resolve(err ? "" : stdout));
	});
}

async function listListeningPorts() {
	const out = await execStdout("netstat", ["-ano", "-p", "TCP"]);
	const ports = new Map();
	for (const line of out.split("\n")) {
		const m = line.match(/^\s*TCP\s+(127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
		if (m) {
			const port = Number(m[2]);
			if (!ports.has(port)) ports.set(port, Number(m[3]));
		}
	}
	return ports;
}

async function kernelOwnedPorts(ports) {
	const out = await execStdout("tasklist", ["/fo", "csv", "/nh"]);
	const pids = new Set();
	for (const line of out.split("\n")) {
		const m = line.match(/^"([^"]+)","(\d+)"/);
		if (m && KERNEL_PROCESS_RE.test(m[1])) pids.add(Number(m[2]));
	}
	lastKernelProcessCount = pids.size;
	const owned = [];
	for (const [port, pid] of ports) if (pids.has(pid)) owned.push(port);
	return owned;
}

async function probeKernel(port, signal) {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/provider`, { signal });
		if (!res.ok) { void res.body?.cancel(); return false; }
		return (await res.text()).includes(KERNEL_PROVIDER_ID);
	} catch { return false; }
}

function firstHit(ports, signal) {
	return new Promise((resolve) => {
		let pending = ports.length;
		if (pending === 0) { resolve(undefined); return; }
		for (const port of ports) {
			probeKernel(port, signal).then((ok) => {
				if (ok) resolve(port);
				else if (--pending === 0) resolve(undefined);
			});
		}
	});
}

async function raceProbe(ports) {
	if (ports.length === 0) return undefined;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), KERNEL_PROBE_TIMEOUT_MS);
	try {
		return await firstHit(ports, ac.signal);
	} finally {
		clearTimeout(timer);
		ac.abort();
	}
}

async function discoverKernelPort() {
	if (cachedKernelPort && await probeKernel(cachedKernelPort, AbortSignal.timeout(KERNEL_PROBE_TIMEOUT_MS))) return cachedKernelPort;
	cachedKernelPort = undefined;
	const ports = await listListeningPorts();
	const preferred = await kernelOwnedPorts(ports);
	let port = await raceProbe(preferred);
	if (port === undefined) {
		const owned = new Set(preferred);
		port = await raceProbe([...ports.keys()].filter((p) => !owned.has(p)));
	}
	if (port !== undefined) {
		cachedKernelPort = port;
		console.info(`${LOG_PREFIX} kernel discovered on 127.0.0.1:${port}`);
	} else {
		console.warn(`${LOG_PREFIX} kernel service not found on ${ports.size} listening ports (kernel processes seen: ${lastKernelProcessCount})`);
	}
	return port;
}

let credsCache;

async function getCredentials(force) {
	if (!force && credsCache && Date.now() - credsCache.at < CREDS_TTL_MS) return credsCache;
	const port = await discoverKernelPort();
	if (port === undefined) {
		throw new Error(lastKernelProcessCount > 0
			? "CodeArts kernel process is running but its HTTP service is not responding; restart the CodeArts desktop app (or send one message in its AI panel), then retry."
			: "CodeArts kernel not found; is the CodeArts desktop app running and signed in?");
	}
	const res = await fetch(`http://127.0.0.1:${port}/v1/init`, { signal: AbortSignal.timeout(8000) });
	if (!res.ok) throw new Error(`CodeArts kernel /v1/init returned ${res.status}`);
	const init = await res.json();
	const ui = init.userInfo;
	if (!ui?.accessKeyId || !ui?.secretAccessKey) throw new Error("CodeArts kernel has no signed-in credentials");
	const base = String(init.inferhubBaseUrl || "").split(",")[0].replace(/\/+$/, "");
	if (!base) throw new Error("CodeArts kernel has no inferhubBaseUrl");
	credsCache = { at: Date.now(), ak: ui.accessKeyId, sk: ui.secretAccessKey, token: ui.accessToken, base, port };
	return credsCache;
}

async function getModels() {
	try {
		const port = await discoverKernelPort();
		if (port === undefined) return FALLBACK_MODELS;
		const res = await fetch(`http://127.0.0.1:${port}/api/model`, { signal: AbortSignal.timeout(8000) });
		if (!res.ok) return FALLBACK_MODELS;
		const json = await res.json();
		const list = Array.isArray(json?.data) ? json.data : [];
		const models = list
			.filter((m) => m.providerID === KERNEL_PROVIDER_ID && m.id)
			.map((m) => ({
				id: m.id,
				name: m.name || m.id,
				contextWindow: Number.isFinite(m.limit?.context) && m.limit.context > 0 ? m.limit.context : 128000,
				maxTokens: Number.isFinite(m.limit?.output) && m.limit.output > 0 ? m.limit.output : 32768,
				input: Array.isArray(m.capabilities?.input) && m.capabilities.input.includes("image") ? ["text", "image"] : ["text"]
			}));
		return models.length > 0 ? models : FALLBACK_MODELS;
	} catch (error) {
		console.warn(`${LOG_PREFIX} model directory fetch failed, using fallback list: ${error?.message || error}`);
		return FALLBACK_MODELS;
	}
}
//#endregion

//#region Local signing proxy
// 华为云网关配额错误码 → 可操作提示（并发会话上限按「流式会话」计）
const UPSTREAM_HINTS = [
	{
		test: /TM\.00001041/,
		hint: "华为云 CodeArts 并发会话数已达上限（最多 3 个流式会话）。请关闭其他正在使用 CodeArts 模型的窗口/会话（含 CodeArts 客户端自身的 AI 对话），或等待进行中的回答结束后重试。"
	}
];

function upstreamErrorMessage(status, text) {
	let message = String(text || "").trim();
	let code = "";
	try {
		const json = JSON.parse(message);
		code = json.error_code || json.code || json.error?.code || "";
		message = json.error_msg || json.message || json.error?.message || message;
	} catch {}
	const subject = `${code} ${message}`;
	const hint = UPSTREAM_HINTS.find((entry) => entry.test.test(subject));
	return `codearts-connect proxy: upstream ${status}: ${message}${hint ? `\n${hint.hint}` : ""}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// DSH 自身的并发请交给这里排队：账号只有 3 个流式会话槽，且客户端自身也可能占 1~2 个。
// 默认最多 2 路上游并发，给 CodeArts 客户端留出余量；遇到配额错误则退避重试，不直接把回合判死。
const UPSTREAM_MAX_CONCURRENT = 2;
const QUOTA_RETRY_ATTEMPTS = 12;
const QUOTA_RETRY_BASE_MS = 1500;
const QUOTA_RETRY_MAX_MS = 12_000;

let activeUpstream = 0;
const upstreamWaiters = [];

function acquireUpstreamSlot() {
	if (activeUpstream < UPSTREAM_MAX_CONCURRENT) {
		activeUpstream++;
		return Promise.resolve();
	}
	console.info(`${LOG_PREFIX} upstream slot busy (${activeUpstream}/${UPSTREAM_MAX_CONCURRENT}), request queued`);
	return new Promise((resolve) => upstreamWaiters.push(resolve));
}

function releaseUpstreamSlot() {
	const next = upstreamWaiters.shift();
	if (next) { next(); return; } // 槽位直接移交给排队者，不递减
	activeUpstream = Math.max(0, activeUpstream - 1);
}

function startSigningProxy() {
	const server = createServer(async (req, res) => {
		// 客户端断开时中止上游请求：避免这里继续读流、让网关的并发会话槽被占住
		const ac = new AbortController();
		const abortUpstream = () => { if (!ac.signal.aborted) ac.abort(); };
		res.on("close", () => { if (!res.writableFinished) abortUpstream(); });
		try {
			const url = req.url || "";
			if (req.method === "GET" && /\/models\/?$/.test(url)) {
				const models = await getModels();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: models.map((m) => ({ id: m.id, object: "model", owned_by: "codearts" })) }));
				return;
			}
			if (req.method !== "POST" || !/\/chat\/completions\/?$/.test(url)) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "not found" } }));
				return;
			}
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = Buffer.concat(chunks).toString("utf8");

			await acquireUpstreamSlot();
			try {
				let upstream;
				for (let attempt = 1; ; attempt++) {
					let creds = await getCredentials(false);
					const target = creds.base + "/chat/completions";
					const doFetch = (c) => fetch(target, {
						method: "POST",
						headers: signHeaders({ method: "POST", url: target, body, ak: c.ak, sk: c.sk, securityToken: c.token }),
						body,
						signal: ac.signal
					});
					upstream = await doFetch(creds);
					if (upstream.status === 401 || upstream.status === 403) {
						void upstream.body?.cancel().catch(() => {});
						creds = await getCredentials(true);
						upstream = await doFetch(creds);
					}
					if (upstream.status >= 400) {
						const text = await upstream.text().catch(() => "");
						if (/TM\.00001041/.test(text) && attempt < QUOTA_RETRY_ATTEMPTS) {
							const delay = Math.min(QUOTA_RETRY_BASE_MS * 2 ** (attempt - 1), QUOTA_RETRY_MAX_MS);
							console.warn(`${LOG_PREFIX} quota busy (attempt ${attempt}/${QUOTA_RETRY_ATTEMPTS}), retrying in ${delay}ms`);
							await sleep(delay);
							if (ac.signal.aborted) return;
							continue;
						}
						if (!res.headersSent) res.writeHead(upstream.status, { "content-type": "application/json" });
						res.end(JSON.stringify({ error: { message: upstreamErrorMessage(upstream.status, text) } }));
						return;
					}
					break;
				}
				res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
				if (!upstream.body) { res.end(); return; }
				const source = Readable.fromWeb(upstream.body);
				// 客户端断开/上游重置时的 AbortError 属预期，吞掉以免变成未处理的 error 事件
				source.on("error", () => {});
				await pipeline(source, res);
			} finally {
				releaseUpstreamSlot();
			}
		} catch (error) {
			abortUpstream();
			// 响应头已发出（流式进行中）：只能断开，不能追加 JSON
			if (res.headersSent || res.writableEnded) { res.destroy(); return; }
			if (error?.name === "AbortError") { res.writeHead(499, { "content-type": "application/json" }); res.destroy(); return; }
			res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `codearts-connect proxy: ${error?.message || error}` } }));
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
//#endregion

//#region pi-ai provider assembly
function buildProvider(baseUrl, models) {
	const piModels = models.map((m) => ({
		id: m.id,
		name: m.name,
		api: "openai-completions",
		provider: PROVIDER,
		baseUrl,
		input: m.input,
		cost: NO_COST,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		reasoning: false
	}));
	return {
		...createProvider({
			id: PROVIDER,
			name: DISPLAY_NAME,
			auth: { apiKey: { name: "CodeArts local proxy", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
			models: piModels,
			api: openAICompletionsApi()
		}),
		getModels: () => piModels
	};
}

function buildAdapter(getProvider) {
	return new PiAiAdapter({
		profiles: () => new Map([[PROVIDER, {
			provider: PROVIDER,
			displayName: DISPLAY_NAME,
			streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
			configuredMaxTokens: new Map(),
			modelErrors: new Map(),
			...IMAGE_BUDGETS,
			piProvider: getProvider()
		}]]),
		auth: INERT_AUTH,
		resolveApiKey: async () => "local"
	});
}
//#endregion

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
	let provider = buildProvider("http://127.0.0.1:0/v1", FALLBACK_MODELS);
	let proxy;

	const releaseAdapter = ctx.llm.registerAdapter([PROVIDER], buildAdapter(() => provider));
	const releaseDirectory = ctx.llm.registerConfigurableProviders([{
		provider: PROVIDER,
		displayName: DISPLAY_NAME,
		settingsNs,
		settingsPath: [],
		declared: true
	}]);

	void (async () => {
		try {
			proxy = await startSigningProxy();
			const models = await getModels();
			provider = buildProvider(`http://127.0.0.1:${proxy.port}/v1`, models);
			console.info(`${LOG_PREFIX} signing proxy on 127.0.0.1:${proxy.port}, ${models.length} models`);
		} catch (error) {
			console.error(`${LOG_PREFIX} signing proxy bootstrap failed: ${error?.message || error}`);
		}
	})();

	ctx.effect(() => () => {
		releaseDirectory();
		releaseAdapter();
		if (proxy) proxy.server.close();
	});
}
