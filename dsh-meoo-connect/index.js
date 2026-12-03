import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-meoo-connect";
export const inject = ["llm"];

/**
 * Meoo (秒悟) integration contract.
 *
 * This plugin uses only Meoo's *published* Open API — the interface the vendor
 * documents for third-party integrations, authenticated with a user API Key
 * created in Meoo's own settings page. No private endpoint, no desktop client
 * impersonation, no credential extraction.
 *
 *   GET  /open/v1/projects
 *   GET  /open/v1/projects/{project_id}/agent/capabilities
 *   POST /open/v1/projects/{project_id}/agent/runs
 *   GET  /open/v1/projects/{project_id}/agent/runs/{run_id}/events   (SSE)
 *
 * Meoo is an app-building Agent rather than a plain chat model, so the mapping
 * is deliberately narrow: each DSH turn becomes exactly one Agent Run, and only
 * public reply text (`message.delta` / `message.snapshot`) is surfaced.
 */
const PROVIDER_ID = "meoo";
const PROVIDER_NAME = "Meoo";
const API_BASE = "https://meoo.com/open/v1";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 8_192;
/** Documented limit for a Run's `message` field. */
const MAX_MESSAGE_CHARS = 100_000;
const STREAM_IDLE_TIMEOUT_MS = 600_000;
const CATALOG_TTL_MS = 30 * 60_000;

const IMAGE_BUDGETS = {
	maxRequestImages: 0,
	imageOffloadCountQuantum: 1e6,
	maxRequestImageBytes: 0,
	requestImagePixelBudget: 0,
	requestImageMaxBytes: 0,
	maxImageBytes: 0,
	requestImageBudgetCount: 0
};

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-meoo-connect: no pi-ai credential lifecycle"); },
		async delete() {}
	},
	authContext: { async env() {}, async fileExists() { return false; } }
};

function userHome() {
	return process.env.USERPROFILE ?? homedir();
}

function configPath() {
	return process.env.MEOO_CONNECT_CONFIG ?? join(userHome(), ".dsh", "meoo-connect.json");
}

function statePath() {
	return join(userHome(), ".dsh", "meoo-connect-state.json");
}

//#region Configuration
const DEFAULT_CONFIG = {
	apiKey: "",
	projectId: "",
	speedTier: "standard",
	disableCloud: true,
	yolo: false,
	baseUrl: API_BASE
};

async function readJsonFile(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

async function loadConfig() {
	const stored = (await readJsonFile(configPath())) ?? {};
	const apiKey = String(process.env.MEOO_API_KEY ?? stored.apiKey ?? "").trim();
	return {
		...DEFAULT_CONFIG,
		...stored,
		apiKey,
		baseUrl: String(stored.baseUrl ?? API_BASE).replace(/\/+$/, "")
	};
}

async function persistResolvedProject(projectId) {
	try {
		const stored = (await readJsonFile(configPath())) ?? {};
		stored.projectId = projectId;
		const path = configPath();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
	} catch {}
}

function requireApiKey(config) {
	if (config.apiKey.length === 0) {
		throw new Error(
			"未配置 Meoo API Key。请在 Meoo「设置 → API 密钥」创建 meoo_ak_ 密钥，"
			+ `然后写入 ${configPath()} 的 apiKey 字段（或设置环境变量 MEOO_API_KEY）。`
		);
	}
	return config.apiKey;
}
//#endregion

//#region Meoo API client
class MeooError extends Error {
	constructor(message, status, code, traceId) {
		super(message);
		this.name = "MeooError";
		this.status = status;
		this.code = code;
		this.traceId = traceId;
	}
}

async function meooRequest(config, path, { method = "GET", body, headers = {}, signal } = {}) {
	const apiKey = requireApiKey(config);
	const response = await fetch(`${config.baseUrl}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${apiKey}`,
			accept: "application/json",
			...(body === undefined ? {} : { "content-type": "application/json" }),
			...headers
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: signal ?? AbortSignal.timeout(30_000)
	});
	const traceId = response.headers.get("x-meoo-trace-id") ?? undefined;
	if (response.ok) {
		return { json: await response.json().catch(() => undefined), traceId };
	}
	const text = await response.text().catch(() => "");
	let code;
	let detail;
	try {
		const parsed = JSON.parse(text);
		code = parsed.code;
		detail = parsed.detail ?? parsed.title;
	} catch {
		detail = text.slice(0, 300) || response.statusText;
	}
	throw new MeooError(
		`Meoo ${method} ${path} 返回 ${response.status}${code ? ` (${code})` : ""}: ${detail ?? ""}`,
		response.status,
		code,
		parsedTrace(traceId, text)
	);
}

function parsedTrace(traceId, text) {
	if (traceId !== undefined) return traceId;
	try {
		return JSON.parse(text).trace_id;
	} catch {
		return undefined;
	}
}

/** Resolve the project that Agent Runs will be launched in. */
async function resolveProject(config, state) {
	if (config.projectId.length > 0) return config.projectId;
	if (typeof state.projectId === "string" && state.projectId.length > 0) return state.projectId;

	const list = await meooRequest(config, "/projects?page_size=100");
	const projects = Array.isArray(list.json?.projects) ? list.json.projects : [];
	const web = projects.find((project) => project?.type === "web" && typeof project.url_id === "string");
	if (web !== undefined) {
		state.projectId = web.url_id;
		return web.url_id;
	}

	// No usable project yet: create one through the documented project endpoint.
	const created = await meooRequest(config, "/projects", {
		method: "POST",
		body: { name: "DSH", type: "web" }
	});
	const urlId = created.json?.url_id ?? created.json?.project?.url_id;
	if (typeof urlId !== "string" || urlId.length === 0) {
		throw new MeooError("创建 Meoo 项目后未返回 url_id", 200, undefined, created.traceId);
	}
	state.projectId = urlId;
	await persistResolvedProject(urlId);
	return urlId;
}

/** Fetch the live model catalog and speed tiers for the project. */
async function fetchCapabilities(config, projectId) {
	const response = await meooRequest(config, `/projects/${encodeURIComponent(projectId)}/agent/capabilities`);
	const json = response.json ?? {};
	const models = Array.isArray(json.models)
		? json.models.filter((model) => typeof model?.id === "string" && model.id.length > 0)
		: [];
	const tiers = Array.isArray(json.speed_tiers) && json.speed_tiers.length > 0
		? json.speed_tiers.filter((tier) => typeof tier?.id === "string")
		: [{ id: "standard", name: "标准" }];
	return {
		models: models.map((model) => ({ id: model.id, name: typeof model.name === "string" ? model.name : model.id })),
		tiers: tiers.map((tier) => ({ id: tier.id, name: typeof tier.name === "string" ? tier.name : tier.id })),
		defaults: {
			model: typeof json.defaults?.model === "string" ? json.defaults.model : models[0]?.id,
			speed_tier: typeof json.defaults?.speed_tier === "string" ? json.defaults.speed_tier : tiers[0]?.id
		}
	};
}
//#endregion

//#region Model identifier mapping
/**
 * A DSH model id encodes both the canonical Meoo model and the speed tier,
 * because Meoo selects `speed_tier` per Run and nothing is inherited between
 * runs. Keeping both in the id means a DSH session always sends the same pair.
 */
function composeModelId(canonical, tier) {
	return `${canonical}::${tier}`;
}

function decomposeModelId(id) {
	const index = id.lastIndexOf("::");
	if (index <= 0) return { canonical: id, tier: undefined };
	return { canonical: id.slice(0, index), tier: id.slice(index + 2) || undefined };
}

function buildRouteTable(capabilities, config) {
	const routes = new Map();
	const tiers = capabilities.tiers.length > 0 ? capabilities.tiers : [{ id: config.speedTier, name: config.speedTier }];
	for (const model of capabilities.models) {
		for (const tier of tiers) {
			routes.set(composeModelId(model.id, tier.id), {
				canonical: model.id,
				displayName: `${model.name} · ${tier.name}`,
				speedTier: tier.id
			});
		}
	}
	return routes;
}

function buildPiModels(routes, proxyPort) {
	return [...routes.entries()].map(([id, route]) => ({
		id,
		name: route.displayName,
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: `http://127.0.0.1:${proxyPort}/v1`,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
		reasoning: false
	}));
}
//#endregion

//#region Prompt assembly
function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const block of content) {
		if (typeof block === "string") parts.push(block);
		else if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

/**
 * Flatten the DSH conversation into the single `message` string that a Meoo Run
 * accepts. Meoo has no "chat completion" endpoint and keeps no server-side
 * history for us, so the whole dialogue is resent each turn. The leading frame
 * asks the Agent to answer as an assistant instead of starting to build files.
 */
function buildPrompt(request) {
	const system = contentText(request.system ?? request.systemPrompt ?? "");
	const messages = Array.isArray(request.messages) ? request.messages : [];
	const turns = [];
	for (const message of messages) {
		const text = contentText(message?.content).trim();
		if (text.length === 0) continue;
		const role = message.role === "assistant" ? "助手" : message.role === "user" ? "用户" : String(message.role);
		turns.push(`[${role}]\n${text}`);
	}
	const frame = [
		"你正在通过 DSH 与用户对话。请以助手身份直接回答最后一条用户消息，",
		"用纯文本作答；除非用户明确要求构建或修改网站应用，否则不要创建文件、不要调用构建工具。"
	].join("");
	const head = system.length > 0 ? `[系统指令]\n${system}\n\n` : "";
	let prompt = `${frame}\n\n${head}对话记录：\n${turns.join("\n\n")}\n\n请回答最后一条用户消息。`;
	if (prompt.length > MAX_MESSAGE_CHARS) {
		// Keep the newest context and drop the oldest turns.
		const overflow = prompt.length - MAX_MESSAGE_CHARS;
		prompt = `${frame}\n\n[较早的对话内容已省略]\n${prompt.slice(overflow + 16)}`;
	}
	return prompt;
}
//#endregion

//#region Agent Run execution
let idempotencyCounter = 0;

function nextIdempotencyKey() {
	idempotencyCounter += 1;
	return `dsh_${Date.now().toString(36)}_${idempotencyCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseSseChunk(raw) {
	let eventName;
	const dataLines = [];
	for (const line of raw.split("\n")) {
		if (line.length === 0 || line.startsWith(":")) continue;
		if (line.startsWith("event:")) eventName = line.slice(6).trim();
		else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
	}
	if (dataLines.length === 0) return undefined;
	const payload = dataLines.join("\n");
	let data;
	try {
		data = JSON.parse(payload);
	} catch {
		return undefined;
	}
	return { event: eventName ?? data?.type ?? "", data };
}

async function readSse(response, onEvent) {
	const reader = response.body?.getReader();
	if (reader === undefined) throw new MeooError("Meoo 事件流没有响应体", response.status);
	const decoder = new TextDecoder();
	let buffer = "";
	let stop = false;
	try {
		while (!stop) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
			let index;
			while ((index = buffer.indexOf("\n\n")) !== -1) {
				const raw = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				const parsed = parseSseChunk(raw);
				if (parsed === undefined) continue;
				if (await onEvent(parsed.event, parsed.data) === "stop") {
					stop = true;
					break;
				}
			}
		}
	} finally {
		if (stop) await reader.cancel().catch(() => {});
	}
}

const TERMINAL_EVENTS = new Set(["run.completed", "run.failed", "run.canceled", "run.interrupted", "run.superseded"]);

/**
 * Execute one Agent Run and stream public reply text.
 * A single attempt is made: failures are reported, never retried, so a transient
 * problem cannot silently duplicate a billed Run.
 */
async function runAgent(config, state, options, emitText) {
	const apiKey = requireApiKey(config);
	const projectId = await resolveProject(config, state);
	const started = await meooRequest(config, `/projects/${encodeURIComponent(projectId)}/agent/runs`, {
		method: "POST",
		headers: { "idempotency-key": nextIdempotencyKey() },
		body: {
			message: options.prompt,
			model: options.canonical,
			speed_tier: options.speedTier,
			disable_cloud: config.disableCloud !== false,
			...(config.yolo === true ? { yolo: true } : {})
		}
	});
	const runId = started.json?.run_id;
	if (typeof runId !== "string" || runId.length === 0) {
		throw new MeooError("Meoo 启动 Run 后未返回 run_id", 200, undefined, started.traceId);
	}

	const eventsUrl = `${config.baseUrl}/projects/${encodeURIComponent(projectId)}/agent/runs/${encodeURIComponent(runId)}/events`;
	const events = await fetch(eventsUrl, {
		headers: { authorization: `Bearer ${apiKey}`, accept: "text/event-stream" },
		signal: AbortSignal.timeout(STREAM_IDLE_TIMEOUT_MS)
	});
	if (!events.ok) {
		const text = await events.text().catch(() => "");
		throw new MeooError(
			`Meoo 订阅事件流返回 ${events.status}: ${text.slice(0, 200)}`,
			events.status,
			undefined,
			events.headers.get("x-meoo-trace-id") ?? undefined
		);
	}

	let fullText = "";
	let terminal;
	let lastError;

	await readSse(events, async (eventName, data) => {
		if (eventName === "message.delta" && typeof data?.delta === "string") {
			fullText += data.delta;
			emitText(data.delta);
			return;
		}
		if (eventName === "message.snapshot" && typeof data?.content === "string") {
			// Snapshot replaces the accumulated text; forward only the new tail.
			const tail = data.content.startsWith(fullText) ? data.content.slice(fullText.length) : data.content;
			fullText = data.content;
			if (tail.length > 0) emitText(tail);
			return;
		}
		if (eventName === "run.input_required") {
			lastError = new MeooError(
				"Meoo Agent 要求人工交互（问答或确认），DSH 连接器无法应答。请到 Meoo Web 处理该会话。",
				200,
				"run_input_required",
				data?.action_id
			);
			await meooRequest(config, `/projects/${encodeURIComponent(projectId)}/agent/runs/${encodeURIComponent(runId)}/cancellations`, {
				method: "POST",
				body: {}
			}).catch(() => {});
			return "stop";
		}
		if (TERMINAL_EVENTS.has(eventName)) {
			terminal = eventName;
			if (eventName === "run.failed") {
				lastError = new MeooError(
					`Meoo Run 失败${data?.error?.message ? `: ${data.error.message}` : ""}`,
					200,
					"run_failed",
					data?.error?.code
				);
			}
			return "stop";
		}
	});

	if (lastError !== undefined) throw lastError;
	if (terminal === undefined) {
		throw new MeooError("Meoo 事件流已结束但未收到终态事件", 200, "stream_ended_early");
	}
	return fullText;
}
//#endregion

//#region OpenAI-compatible proxy
function startProxy(getSession) {
	const server = createServer(async (request, response) => {
		const pathname = (() => {
			try { return new URL(request.url || "/", "http://127.0.0.1").pathname; } catch { return request.url || ""; }
		})();
		if (request.method === "GET" && /\/models\/?$/.test(pathname)) {
			const { routes } = getSession();
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({
				object: "list",
				data: [...routes.entries()].map(([id, route]) => ({ id, object: "model", owned_by: PROVIDER_ID, name: route.displayName }))
			}));
			return;
		}
		if (request.method !== "POST" || !/\/chat\/completions\/?$/.test(pathname)) {
			response.writeHead(404, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "not found" } }));
			return;
		}

		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		let body;
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		} catch {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "invalid JSON body" } }));
			return;
		}

		const { config, state, routes, configError } = getSession();
		const completionId = `chatcmpl_${Date.now().toString(36)}`;
		const created = Math.floor(Date.now() / 1000);
		const selectedId = typeof body.model === "string" ? body.model : "";
		const route = routes.get(selectedId);
		const stream = body.stream !== false;

		const fail = (error) => {
			const message = error instanceof Error ? error.message : String(error);
			if (!response.headersSent) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({
					error: { message: `meoo-connect: ${message}`, type: "meoo_error" }
				}));
				return;
			}
			response.end();
		};

		if (configError !== undefined) { fail(configError); return; }
		if (route === undefined) { fail(new Error(`未知的 Meoo 模型 "${selectedId}"，请刷新模型列表`)); return; }

		const prompt = buildPrompt(body);

		if (stream) {
			response.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive"
			});
			const send = (payload) => {
				if (!response.writableEnded) response.write(`data: ${JSON.stringify(payload)}\n\n`);
			};
			send({
				id: completionId,
				object: "chat.completion.chunk",
				created,
				model: selectedId,
				choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]
			});
			try {
				await runAgent(config, state, { prompt, canonical: route.canonical, speedTier: route.speedTier }, (text) => {
					send({
						id: completionId,
						object: "chat.completion.chunk",
						created,
						model: selectedId,
						choices: [{ index: 0, delta: { content: text }, finish_reason: null }]
					});
				});
				send({
					id: completionId,
					object: "chat.completion.chunk",
					created,
					model: selectedId,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
				});
				if (!response.writableEnded) response.end("data: [DONE]\n\n");
			} catch (error) {
				send({
					id: completionId,
					object: "chat.completion.chunk",
					created,
					model: selectedId,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					error: { message: error instanceof Error ? error.message : String(error), type: "meoo_error" }
				});
				if (!response.writableEnded) response.end("data: [DONE]\n\n");
			}
			return;
		}

		try {
			let text = "";
			await runAgent(config, state, { prompt, canonical: route.canonical, speedTier: route.speedTier }, (delta) => {
				text += delta;
			});
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({
				id: completionId,
				object: "chat.completion",
				created,
				model: selectedId,
				choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
				usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
			}));
		} catch (error) {
			fail(error);
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
//#endregion

//#region Provider wiring
function buildProvider(piModels) {
	return {
		...createProvider({
			id: PROVIDER_ID,
			name: PROVIDER_NAME,
			auth: {
				apiKey: {
					name: "Meoo API Key",
					async resolve() { return { auth: { apiKey: "local" }, source: "config" }; }
				}
			},
			models: piModels,
			api: { "openai-completions": openAICompletionsApi() }
		}),
		getModels: () => piModels
	};
}

function buildAdapter(getProvider) {
	return new PiAiAdapter({
		profiles: () => new Map([[PROVIDER_ID, {
			provider: PROVIDER_ID,
			displayName: PROVIDER_NAME,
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

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;

	let proxyPort = 0;
	let proxy;
	let config = { ...DEFAULT_CONFIG };
	let configError;
	let routes = new Map();
	let state = {};
	let provider = buildProvider([]);
	let catalog = { models: [], tiers: [], defaults: {} };
	let catalogAt = 0;
	let catalogPending;

	const getSession = () => ({ config, state, routes, configError });
	const getProvider = () => provider;
	const releaseAdapter = ctx.llm.registerAdapter([PROVIDER_ID], buildAdapter(getProvider));
	const releaseDirectory = ctx.llm.registerConfigurableProviders([
		{ provider: PROVIDER_ID, displayName: PROVIDER_NAME, settingsNs, settingsPath: [], declared: true }
	]);

	const rebuild = () => {
		routes = buildRouteTable(catalog, config);
		provider = buildProvider(buildPiModels(routes, proxyPort));
	};

	const refreshCatalog = async (force) => {
		if (!force && catalogAt !== 0 && Date.now() - catalogAt < CATALOG_TTL_MS) return catalog;
		if (catalogPending !== undefined) return catalogPending;
		catalogPending = (async () => {
			try {
				config = await loadConfig();
				requireApiKey(config);
				const projectId = await resolveProject(config, state);
				catalog = await fetchCapabilities(config, projectId);
				catalogAt = Date.now();
				configError = undefined;
				rebuild();
			} catch (error) {
				configError = error;
			} finally {
				catalogPending = undefined;
			}
			return catalog;
		})();
		return catalogPending;
	};

	ctx.effect(() => () => {
		releaseDirectory();
		releaseAdapter();
		if (proxy !== undefined) proxy.server.close();
	});

	void (async () => {
		try {
			proxy = await startProxy(getSession);
			proxyPort = proxy.port;

			state = (await readJsonFile(statePath())) ?? {};
			if (state.projectId !== undefined) config.projectId = config.projectId || state.projectId;
			if (state.catalog !== undefined && Array.isArray(state.catalog.models)) {
				catalog = state.catalog;
				rebuild();
			}

			// Record the loopback port so the running proxy is easy to inspect.
			const persistState = async () => {
				try {
					await mkdir(dirname(statePath()), { recursive: true });
					await writeFile(statePath(), JSON.stringify({ ...state, proxyPort, catalog }, null, 2), "utf8");
				} catch {}
			};
			await persistState();

			// One documented catalog call, then stay cached for a while.
			await refreshCatalog(false);
			await persistState();
		} catch {}
	})();
}
//#endregion