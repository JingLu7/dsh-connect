import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-baidu-connect";
export const inject = ["llm"];

const PROVIDER = "baidu-dumate";
const DISPLAY_NAME = "Baidu DuMate";

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-baidu-connect: no pi-ai credential lifecycle"); },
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

const FALLBACK_MODELS = [
	{ id: "glm-5", name: "GLM-5", contextWindow: 192000, maxTokens: 128000, input: ["text"] },
	{ id: "glm-54", name: "GLM-5.4", contextWindow: 1000000, maxTokens: 128000, input: ["text", "image"] },
	{ id: "deepseek-v4-pro", name: "DeepSeek-V4 Pro", contextWindow: 1000000, maxTokens: 384000, input: ["text"] },
	{ id: "ernie-v55-flash-preview", name: "ERNIE-5.5 Flash Preview", contextWindow: 1024000, maxTokens: 1024000, input: ["text"] },
	{ id: "qwen4-max", name: "Qwen-4 Max", contextWindow: 983000, maxTokens: 128000, input: ["text", "image"] },
	{ id: "kimi-k31", name: "Kimi-K3.1 Pro", contextWindow: 1048576, maxTokens: 1048576, input: ["text", "image"] }
];

function xdgConfigHome() {
	return process.env.XDG_CONFIG_HOME || join(homedir(), "AppData", "Roaming", "qianfan-desktop-app", "qianfan_desk_xdg");
}

/** Find the per-account DuMate config directory (hash-nested on Windows). */
async function findDuMateConfigDir() {
	const roots = [xdgConfigHome(), join(homedir(), "AppData", "Roaming", "qianfan-desktop-app", "qianfan_desk_xdg")];
	const seen = new Set();
	for (const root of roots) {
		if (seen.has(root)) continue;
		seen.add(root);
		const candidates = [root];
		try {
			for (const entry of await readdir(root, { withFileTypes: true })) {
				if (entry.isDirectory()) candidates.push(join(root, entry.name));
			}
		} catch {}
		for (const base of candidates) {
			const opencode = join(base, "config", "opencode", "opencode.json");
			try {
				await readFile(opencode, "utf8");
				return join(base, "config");
			} catch {}
		}
	}
	return undefined;
}

/**
 * Read the LIVE proxy URL from DuMate's runtime opencode.json on every call.
 * DuMate rewrites this file with the current desk-main port each time it
 * starts, so re-reading here is what makes the connection survive a restart
 * of the DuMate app (whose port changes).
 */
async function discoverBaseUrl() {
	const configDir = await findDuMateConfigDir();
	if (configDir === undefined) return undefined;
	try {
		const raw = await readFile(join(configDir, "opencode", "opencode.json"), "utf8");
		const parsed = JSON.parse(raw);
		let url;
		for (const provider of Object.values(parsed?.provider ?? {})) {
			const base = provider?.options?.baseURL;
			if (typeof base === "string" && base.length > 0) { url = base; break; }
		}
		if (typeof url !== "string" || url.length === 0) return undefined;
		// Legacy template form: resolve to the well-known port.
		return url.replace(/\{\{desk-main-port\}\}/g, "52670").replace(/\/+$/, "");
	} catch {
		return undefined;
	}
}

/** Read the live model catalog cached by DuMate (re-read on demand). */
async function discoverModels() {
	const configDir = await findDuMateConfigDir();
	if (configDir !== undefined) {
		try {
			const raw = await readFile(join(configDir, "desktop-main", "model-cache.json"), "utf8");
			const parsed = JSON.parse(raw);
			const models = Array.isArray(parsed) ? parsed : parsed?.models;
			if (Array.isArray(models) && models.length > 0) {
				return models.map((m) => {
					const id = m.modelID ?? m.modelKey ?? m.id;
					if (typeof id !== "string" || id.length === 0) return undefined;
					return {
						id,
						name: m.displayName ?? m.name ?? id,
						contextWindow: Number.isFinite(m.contextTokens) && m.contextTokens > 0 ? m.contextTokens : 128000,
						maxTokens: Number.isFinite(m.outputTokens) && m.outputTokens > 0 ? m.outputTokens : 32768,
						input: m.supportsImageUnderstanding === true ? ["text", "image"] : ["text"]
					};
				}).filter(Boolean);
			}
		} catch {}
	}
	return FALLBACK_MODELS;
}

/**
 * Local forwarding proxy. The DSH-side provider address never changes; the
 * proxy resolves DuMate's current base URL on EVERY request. This is the key
 * to surviving a DuMate close/reopen, after which its port changes.
 */
function startForwardingProxy() {
	const server = createServer(async (req, res) => {
		try {
			const url = req.url || "";
			if (req.method === "GET" && /\/models\/?$/.test(url)) {
				const models = await discoverModels();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: models.map((m) => ({ id: m.id, object: "model", owned_by: "baidu-dumate" })) }));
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

			// Re-discover the live upstream on every request.
			const base = await discoverBaseUrl();
			if (!base) {
				res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "DuMate is not running or not signed in; could not discover its local proxy" } }));
				return;
			}
			const target = base + "/chat/completions";
			const upstream = await fetch(target, {
				method: "POST",
				headers: { "content-type": "application/json", "authorization": "Bearer nokey" },
				body
			});
			const headers = { "content-type": upstream.headers.get("content-type") || "application/json" };
			res.writeHead(upstream.status, headers);
			if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
			else res.end();
		} catch (error) {
			if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `baidu-connect proxy: ${error?.message || error}` } }));
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}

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
			auth: { apiKey: { name: "DuMate local proxy", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
			models: piModels,
			api: openAICompletionsApi()
		}),
		getModels: () => piModels
	};
}

function buildAdapter(ctx, getProvider) {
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
		resolveApiKey: async () => "nokey",
		// DuMate advertises image input on some models, so the pi-ai conversion
		// path needs the harness's durable attachment service: without it every
		// request whose history carries an image fails before dispatch with
		// "pi-ai image input requires the durable attachment service".
		resolveAttachments: () => ctx.get("attachments"),
		resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
			attachments,
			(hostPath) => ctx.get("fs")?.processPathFromHostPath(hostPath),
			ref
		)
	});
}

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
	// DSH always talks to the local proxy, whose address is stable.
	const proxyBaseUrl = "http://127.0.0.1:0/v1";
	let provider = buildProvider(proxyBaseUrl, FALLBACK_MODELS);
	let proxy;

	const releaseAdapter = ctx.llm.registerAdapter([PROVIDER], buildAdapter(ctx, () => provider));
	const releaseDirectory = ctx.llm.registerConfigurableProviders([{
		provider: PROVIDER,
		displayName: DISPLAY_NAME,
		settingsNs,
		settingsPath: [],
		declared: true
	}]);

	void (async () => {
		try {
			proxy = await startForwardingProxy();
			const models = await discoverModels();
			provider = buildProvider(`http://127.0.0.1:${proxy.port}/v1`, models);
		} catch {}
	})();

	ctx.effect(() => () => {
		releaseDirectory();
		releaseAdapter();
		if (proxy) proxy.server.close();
	});
}
