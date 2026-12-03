import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { createProvider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-monkeycode-connect";
export const inject = ["llm"];

/** Provider routes: MonkeyCode's own gateway and the Baizhi aggregator it bundles. */
const PROVIDERS = {
	monkeycode: { key: "monkeycode", id: "monkeycode", displayName: "MonkeyCode", short: "mc" },
	baizhi: { key: "baizhi", id: "monkeycode-baizhi", displayName: "MonkeyCode 百智", short: "bz" }
};

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-monkeycode-connect: no pi-ai credential lifecycle"); },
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

const STREAM_IDLE_TIMEOUT_MS = 300_000;
const HEALTH_TTL_MS = 12 * 60 * 60_000;
const HEALTH_PROBE_TOKEN_BUDGET = 16;

const SETTINGS_RELATIVE = join("com.chaitin.baizhi.monkeycode", "ohmyagent", "settings.json");
const APP_CONFIG_RELATIVE = join("com.chaitin.baizhi.monkeycode", "config.json");

function appDataDir() {
	return process.env.APPDATA ?? join(process.env.USERPROFILE ?? "", "AppData", "Roaming");
}

function settingsPath() {
	return process.env.MONKEYCODE_SETTINGS
		? process.env.MONKEYCODE_SETTINGS
		: join(appDataDir(), SETTINGS_RELATIVE);
}

function appConfigPath() {
	return join(appDataDir(), APP_CONFIG_RELATIVE);
}

function healthCachePath() {
	return join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "monkeycode-model-health.json");
}

/** Composite model id: `<familyShort>:<upstreamModel>`, unique across both providers. */
function compositeId(family, upstreamModel) {
	return `${PROVIDERS[family].short}:${upstreamModel}`;
}

function familyOf(baseUrl) {
	const value = String(baseUrl ?? "").toLowerCase();
	if (value.includes("proxy.monkeycode-ai.com")) return "monkeycode";
	if (value.includes("baizhi.cloud")) return "baizhi";
	return undefined;
}

/** Join an upstream base URL with an endpoint path, honoring a trailing /v1. */
function endpointUrl(baseUrl, suffix, withVersion) {
	const base = String(baseUrl).replace(/\/+$/, "");
	if (!base) return undefined;
	if (base.endsWith("/v1")) return base + suffix;
	return withVersion ? `${base}/v1${suffix}` : base + suffix;
}

function modelDisplayName(modelKey, family) {
	const alias = String(modelKey).split("@")[0];
	const tier = alias.split("/")[0];
	const bare = alias.includes("/") ? alias.slice(alias.indexOf("/") + 1) : alias;
	const tierLabel = tier === "monkeycode-basic" ? "基础"
		: tier === "monkeycode-pro" ? "专业"
			: tier === "monkeycode-ultra" ? "极致"
				: "";
	const base = tierLabel.length > 0 ? `${tierLabel} · ${bare}` : bare;
	return family === "baizhi" ? `${base} (百智)` : base;
}

async function readLockedNames() {
	try {
		const parsed = JSON.parse(await readFile(appConfigPath(), "utf8"));
		const locked = new Set();
		for (const model of Array.isArray(parsed?.models) ? parsed.models : []) {
			if (model?.locked === true && typeof model.name === "string") locked.add(model.name);
		}
		return locked;
	} catch {
		return new Set();
	}
}

/**
 * Load the roster and per-model upstream routes from the desktop app's
 * settings. Anthropic models live at `<base>/messages` or `<base>/v1/messages`;
 * Responses models at `<base>/responses` or `<base>/v1/responses` — resolved
 * here so the proxy routes purely by the composite model id it receives.
 */
async function loadConfiguration() {
	const settings = JSON.parse(await readFile(settingsPath(), "utf8"));
	const locked = await readLockedNames();
	const signingSecret = typeof settings.signing_secret === "string" ? settings.signing_secret : "";
	const defaultApiKey = typeof settings.api_key === "string" ? settings.api_key : "";

	const models = { monkeycode: [], baizhi: [] };
	const routes = new Map();

	for (const [key, raw] of Object.entries(settings?.models ?? {})) {
		if (!raw || typeof raw !== "object") continue;
		const family = familyOf(raw.base_url);
		if (family === undefined) continue;
		if (locked.has(key)) continue;
		const upstreamModel = typeof raw.model === "string" && raw.model.length > 0 ? raw.model : key;
		const type = raw.type === "openai-responses" ? "responses" : "anthropic";
		const apiKey = typeof raw.api_key === "string" && raw.api_key.length > 0
			? raw.api_key
			: typeof raw.apiKey === "string" && raw.apiKey.length > 0 ? raw.apiKey : defaultApiKey;
		const anthropicUrl = endpointUrl(raw.base_url, "/messages", true);
		const responsesUrl = endpointUrl(raw.base_url, "/responses", true);
		if (type === "anthropic" && anthropicUrl === undefined) continue;
		if (type === "responses" && responsesUrl === undefined) continue;

		const id = compositeId(family, upstreamModel);
		// Same upstream model may appear twice within a family (e.g. a bare and a
		// tier-prefixed alias); keep the first route but both display entries.
		if (!routes.has(id)) {
			routes.set(id, {
				upstreamModel,
				anthropicUrl,
				responsesUrl,
				apiKey,
				signingSecret: family === "monkeycode" && signingSecret.length > 0 ? signingSecret : undefined,
				family
			});
		}

		models[family].push({
			id,
			name: modelDisplayName(key, family),
			contextWindow: Number.isFinite(raw.context_window) && raw.context_window > 0 ? raw.context_window : 200000,
			maxTokens: Number.isFinite(raw.max_output) && raw.max_output > 0 ? raw.max_output : 32000,
			input: raw.supports_images === true ? ["text", "image"] : ["text"],
			api: type === "responses" ? "openai-responses" : "anthropic-messages"
		});
	}

	// A provider must not advertise two models with the same id.
	for (const family of Object.keys(models)) {
		const seen = new Set();
		models[family] = models[family].filter((model) => {
			if (seen.has(model.id)) return false;
			seen.add(model.id);
			return true;
		});
	}

	return { signingSecret, routes, models };
}
//#endregion

//#region Request signature
/**
 * MonkeyCode's gateway authenticates client requests with
 * `x-ohmyagent-signature: v1=<hex>`, an HMAC-SHA256 over the prompt text:
 * the joined `system` blocks for Anthropic requests, and `instructions` for
 * Responses requests.
 */
function signatureHeader(secret, promptText) {
	return "v1=" + createHmac("sha256", secret).update(promptText).digest("hex");
}

function anthropicSystemText(system) {
	if (typeof system === "string") return system;
	if (!Array.isArray(system)) return "";
	return system
		.map((block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : ""))
		.join("\n");
}

function responsesInstructionsText(instructions) {
	return typeof instructions === "string" ? instructions : "";
}

function responsesItemText(item) {
	const content = item?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : ""))
		.join("\n");
}

/**
 * The MonkeyCode gateway requires a non-empty top-level `instructions` and an
 * array for `input`; pi-ai sends the system prompt inside `input` and omits
 * `instructions`. Hoist leading system/developer items into `instructions` so
 * the signed prompt is the one the gateway expects.
 */
function normalizeResponsesBody(parsed, familyNeedsInstructions) {
	if (typeof parsed.instructions === "string" && parsed.instructions.length > 0) {
		return { body: parsed, promptText: parsed.instructions };
	}
	const input = Array.isArray(parsed.input) ? parsed.input : [];
	const systemParts = [];
	const remaining = [];
	for (const item of input) {
		if (item && (item.role === "system" || item.role === "developer")) {
			const text = responsesItemText(item);
			if (text.length > 0) systemParts.push(text);
			continue;
		}
		remaining.push(item);
	}
	if (systemParts.length === 0 && !familyNeedsInstructions) {
		return { body: parsed, promptText: "" };
	}
	let instructions = systemParts.length > 0 ? systemParts.join("\n") : responsesInstructionsText(parsed.instructions);
	if (instructions.length === 0 && familyNeedsInstructions) instructions = "You are a helpful assistant.";
	return { body: { ...parsed, input: remaining, instructions }, promptText: instructions };
}
//#endregion

//#region Local forwarding proxy
function startForwardingProxy(getConfig) {
	const server = createServer(async (request, response) => {
		try {
			// SDKs append query strings (Anthropic uses `?beta=true`), so route on the path only.
			let pathname = request.url || "";
			try { pathname = new URL(request.url || "/", "http://127.0.0.1").pathname; } catch { pathname = request.url || ""; }
			const isAnthropic = /\/v1\/messages\/?$/.test(pathname) || /\/messages\/?$/.test(pathname);
			const isResponses = /\/v1\/responses\/?$/.test(pathname) || /\/responses\/?$/.test(pathname);
			if (request.method !== "POST" || (!isAnthropic && !isResponses)) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "not found" } }));
				return;
			}

			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const body = Buffer.concat(chunks).toString("utf8");

			let parsed;
			try { parsed = JSON.parse(body); } catch {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "invalid JSON body" } }));
				return;
			}

			const config = getConfig();
			const model = typeof parsed?.model === "string" ? parsed.model : "";
			const route = config?.routes?.get(model);
			if (route === undefined) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: `unknown MonkeyCode model "${model}"` } }));
				return;
			}

			const target = isAnthropic ? route.anthropicUrl : route.responsesUrl;
			if (target === undefined) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: `model "${model}" has no ${isAnthropic ? "Anthropic" : "Responses"} endpoint` } }));
				return;
			}

			// The composite id is ours; upstream expects the bare model name.
			let forwardBody = body;
			let promptText = "";
			if (isAnthropic) {
				promptText = anthropicSystemText(parsed.system);
				// The MonkeyCode gateway rejects requests without a signed system prompt.
				const needsDefaultSystem = promptText.length === 0 && route.family === "monkeycode";
				if (needsDefaultSystem) promptText = "You are a helpful assistant.";
				const next = { ...parsed, model: route.upstreamModel };
				if (needsDefaultSystem) next.system = promptText;
				forwardBody = JSON.stringify(next);
			} else {
				const normalized = normalizeResponsesBody(parsed, route.family === "monkeycode");
				forwardBody = JSON.stringify({ ...normalized.body, model: route.upstreamModel });
				promptText = normalized.promptText;
			}

			const headers = { "content-type": "application/json" };
			for (const headerName of ["anthropic-version", "anthropic-beta", "accept"]) {
				const value = request.headers[headerName];
				if (typeof value === "string" && value.length > 0) headers[headerName] = value;
			}
			if (isAnthropic) {
				headers["x-api-key"] = route.apiKey;
				if (headers["anthropic-version"] === undefined) headers["anthropic-version"] = "2023-06-01";
			} else {
				headers["authorization"] = `Bearer ${route.apiKey}`;
			}
			if (route.signingSecret !== undefined) {
				headers["x-ohmyagent-signature"] = signatureHeader(route.signingSecret, promptText);
			}

			const upstream = await fetch(target, { method: "POST", headers, body: forwardBody });
			response.writeHead(upstream.status, {
				"content-type": upstream.headers.get("content-type") || "application/json"
			});
			if (upstream.body) Readable.fromWeb(upstream.body).pipe(response);
			else response.end();
		} catch (error) {
			if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `monkeycode-connect proxy: ${error?.message || error}` } }));
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
//#endregion

//#region Model health
/** Failures that mean "this account cannot use the model", as opposed to a transient blip. */
function isUnavailableResponse(status, snippet) {
	if (status === 403) return true;
	const text = String(snippet ?? "");
	// "ClosedEndpoint" and similar are temporary upstream outages, so they stay offered.
	if (/模型不存在|无权访问|not_found_error|API Key 已禁用|Unsupported model|Model not exist/i.test(text)) return true;
	if (status === 400 && /invalid_request_error/i.test(text)) return true;
	return false;
}

function probeBody(modelId, api) {
	return api === "openai-responses"
		? {
			model: modelId, max_output_tokens: HEALTH_PROBE_TOKEN_BUDGET, stream: false,
			input: [
				{ role: "system", content: [{ type: "input_text", text: "Be terse." }] },
				{ role: "user", content: [{ type: "input_text", text: "Say OK" }] }
			]
		}
		: {
			model: modelId, max_tokens: HEALTH_PROBE_TOKEN_BUDGET, stream: false,
			system: [{ type: "text", text: "Be terse." }],
			messages: [{ role: "user", content: [{ type: "text", text: "Say OK" }] }]
		};
}

/**
 * Ask each advertised model one tiny question so the picker only offers models
 * this account can actually use. Results are cached on disk because the model
 * set and plan change rarely; transient failures are kept rather than hidden.
 */
async function probeRoster(proxyPort, models) {
	const pending = [];
	for (const family of Object.keys(models)) {
		for (const model of models[family]) pending.push(model);
	}
	const unavailable = [];
	const queue = [...pending];
	const workers = Array.from({ length: 2 }, async () => {
		while (queue.length > 0) {
			const model = queue.shift();
			const isAnthropic = model.api !== "openai-responses";
			try {
				const response = await fetch(`http://127.0.0.1:${proxyPort}${isAnthropic ? "/v1/messages" : "/v1/responses"}`, {
					method: "POST",
					headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
					body: JSON.stringify(probeBody(model.id, model.api)),
					signal: AbortSignal.timeout(30_000)
				});
				const snippet = (await response.text()).slice(0, 200);
				if (isUnavailableResponse(response.status, snippet)) unavailable.push(model.id);
			} catch {
				// Treat transport failures as unknown, so a flaky probe cannot hide a model.
			}
		}
	});
	await Promise.all(workers);
	return unavailable;
}

async function readHealthCache() {
	try {
		const parsed = JSON.parse(await readFile(healthCachePath(), "utf8"));
		if (typeof parsed?.at === "number" && Array.isArray(parsed?.unavailable)) return parsed;
	} catch {}
	return undefined;
}

async function writeHealthCache(unavailable) {
	try {
		const path = healthCachePath();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, JSON.stringify({ at: Date.now(), unavailable }, null, 2), "utf8");
	} catch {}
}
//#endregion

//#region pi-ai provider assembly
function buildProvider(family, models, proxyPort) {
	const piModels = models.map((model) => ({
		id: model.id,
		name: model.name,
		api: model.api,
		provider: family.id,
		// Anthropic SDK posts to `<base>/v1/messages`; the Responses SDK to `<base>/responses`.
		baseUrl: model.api === "openai-responses"
			? `http://127.0.0.1:${proxyPort}/v1`
			: `http://127.0.0.1:${proxyPort}`,
		input: model.input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: false
	}));
	return {
		...createProvider({
			id: family.id,
			name: family.displayName,
			auth: { apiKey: { name: "MonkeyCode local proxy", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
			models: piModels,
			api: {
				"anthropic-messages": anthropicMessagesApi(),
				"openai-responses": openAIResponsesApi()
			}
		}),
		getModels: () => piModels
	};
}

function buildAdapter(getProviders) {
	return new PiAiAdapter({
		profiles: () => new Map(Object.entries(getProviders()).map(([id, provider]) => [id, {
			provider: id,
			displayName: Object.values(PROVIDERS).find((entry) => entry.id === id)?.displayName ?? id,
			streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
			configuredMaxTokens: new Map(),
			modelErrors: new Map(),
			...IMAGE_BUDGETS,
			piProvider: provider
		}])),
		auth: INERT_AUTH,
		resolveApiKey: async () => "local"
	});
}
//#endregion

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;

	let configuration = { signingSecret: "", routes: new Map(), models: { monkeycode: [], baizhi: [] } };
	let unavailable = new Set();
	let proxyPort = 0;
	let providers = {};
	let proxy;

	const getConfig = () => configuration;
	const getProviders = () => providers;

	const rebuild = () => {
		const filtered = { monkeycode: [], baizhi: [] };
		for (const family of Object.keys(configuration.models)) {
			filtered[family] = configuration.models[family].filter((model) => !unavailable.has(model.id));
		}
		providers = {
			[PROVIDERS.monkeycode.id]: buildProvider(PROVIDERS.monkeycode, filtered.monkeycode, proxyPort),
			[PROVIDERS.baizhi.id]: buildProvider(PROVIDERS.baizhi, filtered.baizhi, proxyPort)
		};
	};

	const releaseAdapter = ctx.llm.registerAdapter(
		[PROVIDERS.monkeycode.id, PROVIDERS.baizhi.id],
		buildAdapter(getProviders)
	);
	const releaseDirectory = ctx.llm.registerConfigurableProviders([
		{ provider: PROVIDERS.monkeycode.id, displayName: PROVIDERS.monkeycode.displayName, settingsNs, settingsPath: [], declared: true },
		{ provider: PROVIDERS.baizhi.id, displayName: PROVIDERS.baizhi.displayName, settingsNs, settingsPath: [], declared: true }
	]);

	void (async () => {
		try {
			const proxyHandle = await startForwardingProxy(getConfig);
			proxy = proxyHandle;
			proxyPort = proxyHandle.port;
			configuration = await loadConfiguration();

			const cached = await readHealthCache();
			if (cached !== undefined && Date.now() - cached.at < HEALTH_TTL_MS) {
				unavailable = new Set(cached.unavailable);
				rebuild();
				return;
			}

			// Offer everything until the probe answers, then hide what this account cannot use.
			rebuild();
			const discovered = await probeRoster(proxyPort, configuration.models);
			unavailable = new Set(discovered);
			await writeHealthCache(discovered);
			rebuild();
		} catch {}
	})();

	ctx.effect(() => () => {
		releaseDirectory();
		releaseAdapter();
		if (proxy) proxy.server.close();
	});
}