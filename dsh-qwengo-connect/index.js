import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-qwengo-connect";
export const inject = ["llm"];

const PROVIDER_ID = "qwengo";
const PROVIDER_NAME = "Qwen Go";

/**
 * dsh-qwengo-connect drives the OFFICIAL Qwen web client through browser-skill.
 *
 * Why: Qianwen Go's model API (chat2-api.qianwen.com, and the native agent's
 * wsg.sign) signs every request inside the official client. Hand-crafted HTTP
 * fails with `code:10001 msg:"ut"` / `B0001`. The only legitimate, non-forging
 * path is to let the official web client itself issue the request.
 *
 * This plugin therefore does NOT talk to Qwen's API directly. For each DSH turn
 * it drives the user's already-signed-in qianwen.com page via the `bsk` CLI:
 * switch to the requested tab (快速 / 千问Go!), type the prompt into the page's
 * editor, click send, and read the answer text back.
 *
 * Boundaries (important):
 *   - TEXT ONLY. The reply is text scraped from the page. DSH local tool calls
 *     (file read, shell, etc.) are NOT possible: nothing returns OpenAI
 *     tool_calls, and the remote side is the Qwen web app, not a DSH agent.
 *   - The plugin CAN inject host facts (cwd, os, time) into the prompt so the
 *     model can answer questions ABOUT them, but that is context supplied by us,
 *     not the model invoking tools.
 *   - One browser round-trip per turn; requests are serialized.
 */
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-qwengo-connect: no pi-ai credential lifecycle"); },
		async delete() {}
	},
	authContext: { async env() {}, async fileExists() { return false; } }
};

const IMAGE_BUDGETS = {
	maxRequestImages: 0,
	imageOffloadCountQuantum: 1e6,
	maxRequestImageBytes: 0,
	requestImagePixelBudget: 0,
	requestImageMaxBytes: 0,
	maxImageBytes: 0,
	requestImageBudgetCount: 0
};

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const STREAM_IDLE_TIMEOUT_MS = 300_000;

const MODELS = [
	{ id: "fast", name: "千问 · 快速", contextWindow: 1_000_000, maxTokens: 32_768, mode: "fast" },
	{ id: "qwengo", name: "千问Go! · 个人助理", contextWindow: 1_000_000, maxTokens: 32_768, mode: "go" }
];

function userHome() { return process.env.USERPROFILE ?? homedir(); }
function configPath() { return process.env.QWENGO_CONNECT_CONFIG ?? join(process.env.DSH_HOME ?? join(userHome(), ".dsh"), "qwengo-connect.json"); }

const DEFAULT_CONFIG = {
	bskPath: process.env.BSK_PATH ?? "bsk",
	url: "https://www.qianwen.com/",
	scope: "qwengo-connect",
	mode: "fast",
	newConversationPerTurn: false,
	injectHostContext: true,
	answerTimeoutMs: 180_000,
	pollIntervalMs: 1_500
};

async function readJson(path) {
	try { const { readFile } = await import("node:fs/promises"); return JSON.parse(await readFile(path, "utf8")); } catch { return undefined; }
}
async function loadConfig() {
	const stored = (await readJson(configPath())) ?? {};
	return { ...DEFAULT_CONFIG, ...stored };
}

//#region bsk runner
function runBsk(config, args, timeoutMs = 60_000) {
	return new Promise((resolve, reject) => {
		execFile(
			config.bskPath,
			args,
			{ windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, env: { ...process.env, BSK_AUTO_START: "0" } },
			(error, stdout, stderr) => {
				if (error) return reject(new Error(`bsk ${args[0]} failed: ${String(stderr || error.message).trim().slice(0, 400)}`));
				resolve(String(stdout));
			}
		);
	});
}

function parseJsonOutput(text) {
	const s = String(text).trim();
	const start = s.indexOf("{");
	const end = s.lastIndexOf("}");
	if (start < 0 || end < 0) return undefined;
	try { return JSON.parse(s.slice(start, end + 1)); } catch { return undefined; }
}

async function bskJson(config, args, timeoutMs) {
	const out = await runBsk(config, [...args, "--json"], timeoutMs);
	const parsed = parseJsonOutput(out);
	if (parsed === undefined) throw new Error(`bsk ${args[0]} returned non-JSON: ${out.slice(0, 300)}`);
	if (parsed && parsed.code && parsed.exit_code) throw new Error(`bsk ${args[0]}: ${parsed.message ?? parsed.code}`);
	return parsed;
}

async function syncState(config) {
	const j = await bskJson(config, ["sync", "--scope", config.scope]);
	return { observationId: j.observation_id, vom: String(j.vom ?? ""), url: j.url, title: j.title };
}

async function evaluate(config, expression, timeoutMs = 60_000) {
	const state = await syncState(config);
	const j = await bskJson(config, ["evaluate", "--observation", state.observationId, "--scope", config.scope, expression], timeoutMs);
	return j.value;
}

async function ensureSession(config) {
	try {
		const s = await syncState(config);
		if (s.observationId) return s;
	} catch { /* fall through to open */ }
	return bskJson(config, ["open", config.url, "--scope", config.scope], 120_000);
}

function findRef(vom, label) {
	// vom lines look like:   @e12 button "发送消息"
	const re = new RegExp(`@(e\\d+)\\s+\\w+\\s+"${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
	const m = re.exec(vom);
	return m ? m[1] : undefined;
}
function findTabRef(vom, label) {
	const re = new RegExp(`@(e\\d+)\\s+tab\\s+"${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
	const m = re.exec(vom);
	return m ? { ref: m[1], selected: /\[selected\]/.test(vom.split("\n").find((l) => l.includes(m[1])) ?? "") } : undefined;
}

async function clickRef(config, ref) {
	const state = await syncState(config);
	await bskJson(config, ["click", `@${ref}`, "--observation", state.observationId, "--scope", config.scope]);
}

const INSERT_JS = (text) => `(() => {
  const esc = ${JSON.stringify(JSON.stringify(text))};
  const data = JSON.parse(esc);
  const els = [...document.querySelectorAll('[data-slate-editor="true"]')].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && e.offsetParent !== null;
  });
  if (!els.length) return 'NO_EDITOR';
  const el = els[els.length - 1];
  el.focus();
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  let ok1 = false, ok2 = false;
  try { ok1 = el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data })); } catch (e) { ok1 = 'err'; }
  try { ok2 = el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data })); } catch (e) { ok2 = 'err'; }
  return 'OK:' + el.textContent.slice(0, 40);
})()`;

const ANSWER_JS = `(() => {
  const a = [...document.querySelectorAll('[class*="message-select-wrapper-answer"]')];
  if (!a.length) return '';
  return (a[a.length - 1].innerText || '').trim();
})()`;

async function ensureMode(config, mode) {
	const wantTab = mode === "go" ? "千问Go!" : "快速";
	let state = await syncState(config);
	let tab = findTabRef(state.vom, wantTab);
	if (tab && !tab.selected) {
		await clickRef(config, tab.ref);
		await new Promise((r) => setTimeout(r, 1200));
		state = await syncState(config);
	}
	return state;
}

async function newConversation(config) {
	const state = await syncState(config);
	const ref = findRef(state.vom, "新对话");
	if (ref) {
		await clickRef(config, ref);
		await new Promise((r) => setTimeout(r, 1200));
	}
}

/** Drive one prompt through the official web page. Text in, text out. */
async function drivePrompt(config, prompt, mode) {
	await ensureSession(config);
	await ensureMode(config, mode);
	if (config.newConversationPerTurn) await newConversation(config);

	const insert = await evaluate(config, INSERT_JS(prompt));
	if (typeof insert === "string" && insert.startsWith("NO_EDITOR")) {
		throw new Error("千问网页未就绪（找不到输入框）。请确认 Chrome 已登录 qianwen.com。");
	}
	await new Promise((r) => setTimeout(r, 500));

	const state = await syncState(config);
	const sendLabel = mode === "go" ? "发送任务" : "发送消息";
	let sendRef = findRef(state.vom, sendLabel) ?? findRef(state.vom, "发送消息") ?? findRef(state.vom, "发送任务");
	if (!sendRef) throw new Error(`找不到发送按钮（${sendLabel}），页面可能未就绪。`);
	await clickRef(config, sendRef);

	// Poll for the answer to appear and stabilize.
	const deadline = Date.now() + config.answerTimeoutMs;
	let last = "";
	let stable = 0;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, config.pollIntervalMs));
		let text = "";
		try { text = await evaluate(config, ANSWER_JS); } catch { continue; }
		text = String(text ?? "").trim();
		if (text.length > 0 && text === last) {
			stable++;
			if (stable >= 2) return text;
		} else {
			stable = 0;
			last = text;
		}
	}
	if (last.length > 0) return last;
	throw new Error("等待千问回复超时（页面未产生回答）。");
}

//#endregion

//#region Prompt assembly / host context
function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const b of content) {
		if (typeof b === "string") parts.push(b);
		else if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
	}
	return parts.join("\n");
}

function hostContextBlock() {
	return [
		"【本机环境（由 DSH 提供，仅作上下文，不代表你可以执行命令）】",
		`当前工作目录：${process.cwd()}`,
		`操作系统：${process.platform} ${process.arch}`,
		`时间：${new Date().toISOString()}`
	].join("\n");
}

function buildPrompt(request, config) {
	const system = contentText(request.system ?? request.systemPrompt ?? "");
	const messages = Array.isArray(request.messages) ? request.messages : [];
	// Which text do we send?
	// - newConversationPerTurn: full flattened transcript + optional host context.
	// - otherwise (default): only the newest user message; the web conversation
	//   keeps its own history.
	if (config.newConversationPerTurn) {
		const turns = [];
		for (const m of messages) {
			const t = contentText(m?.content).trim();
			if (!t) continue;
			const role = m.role === "assistant" ? "助手" : m.role === "user" ? "用户" : String(m.role);
			turns.push(`[${role}]\n${t}`);
		}
		const head = [];
		if (config.injectHostContext) head.push(hostContextBlock());
		if (system) head.push(`[系统指令]\n${system}`);
		return `${head.join("\n\n")}\n\n对话记录：\n${turns.join("\n\n")}\n\n请回答最后一条用户消息。`;
	}
	let last = "";
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") { last = contentText(messages[i].content).trim(); break; }
	}
	if (!last) last = contentText(messages[messages.length - 1]?.content).trim();
	if (config.injectHostContext) return `${hostContextBlock()}\n\n${last}`;
	return last;
}
//#endregion

//#region Local forwarding proxy (OpenAI chat.completions -> browser)
function startProxy(getSession) {
	const server = createServer(async (request, response) => {
		try {
			let pathname = request.url || "";
			try { pathname = new URL(request.url || "/", "http://127.0.0.1").pathname; } catch { pathname = request.url || ""; }

			if (request.method === "GET" && /\/models\/?$/.test(pathname)) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ object: "list", data: MODELS.map((m) => ({ id: m.id, object: "model", owned_by: PROVIDER_ID, name: m.name })) }));
				return;
			}
			if (request.method !== "POST" || !/\/chat\/completions\/?$/.test(pathname)) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "not found" } }));
				return;
			}

			const chunks = [];
			for await (const c of request) chunks.push(c);
			let body;
			try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "invalid JSON body" } }));
				return;
			}

			const { config, enqueue } = getSession();
			const requestedId = typeof body.model === "string" ? body.model : "";
			const model = MODELS.find((m) => m.id === requestedId) ?? MODELS[0];
			const prompt = buildPrompt(body, config);
			const stream = body.stream !== false;
			const completionId = `chatcmpl_${Date.now().toString(36)}`;
			const created = Math.floor(Date.now() / 1000);

			const run = async () => drivePrompt(config, prompt, model.mode);

			if (stream) {
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
				const send = (o) => { if (!response.writableEnded) response.write(`data: ${JSON.stringify(o)}\n\n`); };
				send({ id: completionId, object: "chat.completion.chunk", created, model: model.id, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
				try {
					const text = await enqueue(run);
					send({ id: completionId, object: "chat.completion.chunk", created, model: model.id, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
					send({ id: completionId, object: "chat.completion.chunk", created, model: model.id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
					response.end("data: [DONE]\n\n");
				} catch (e) {
					send({ id: completionId, object: "chat.completion.chunk", created, model: model.id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], error: { message: String(e?.message ?? e) } });
					response.end("data: [DONE]\n\n");
				}
				return;
			}

			try {
				const text = await enqueue(run);
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ id: completionId, object: "chat.completion", created, model: model.id, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
			} catch (e) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: `zcode-qwengo: ${e?.message ?? e}`, type: "api_error" } }));
			}
		} catch (e) {
			if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `qwengo-connect: ${e?.message ?? e}` } }));
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
//#endregion

//#region pi-ai provider
function buildPiModels(proxyPort) {
	return MODELS.map((m) => ({
		id: m.id, name: m.name, api: "openai-completions", provider: PROVIDER_ID,
		baseUrl: `http://127.0.0.1:${proxyPort}/v1`,
		input: ["text"], cost: NO_COST,
		contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: false
	}));
}
function buildProvider(piModels) {
	return {
		...createProvider({
			id: PROVIDER_ID, name: PROVIDER_NAME,
			auth: { apiKey: { name: "Qwen web session", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
			models: piModels,
			api: { "openai-completions": openAICompletionsApi() }
		}),
		getModels: () => piModels
	};
}
function buildAdapter(getProvider) {
	return new PiAiAdapter({
		profiles: () => new Map([[PROVIDER_ID, {
			provider: PROVIDER_ID, displayName: PROVIDER_NAME,
			streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
			configuredMaxTokens: new Map(), modelErrors: new Map(),
			...IMAGE_BUDGETS, piProvider: getProvider()
		}]]),
		auth: INERT_AUTH, resolveApiKey: async () => "local"
	});
}

export const __test = { drivePrompt, buildPrompt, loadConfig, MODELS };

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
	let proxyPort = 0;
	let proxy;
	let config = { ...DEFAULT_CONFIG };
	let provider = buildProvider([]);

	// Serialize: one browser round-trip at a time.
	let tail = Promise.resolve();
	const enqueue = (task) => {
		const result = tail.then(task, task);
		tail = result.then(() => undefined, () => undefined);
		return result;
	};

	const getSession = () => ({ config, enqueue });
	const getProvider = () => provider;
	const releaseAdapter = ctx.llm.registerAdapter([PROVIDER_ID], buildAdapter(getProvider));
	const releaseDirectory = ctx.llm.registerConfigurableProviders([
		{ provider: PROVIDER_ID, displayName: PROVIDER_NAME, settingsNs, settingsPath: [], declared: true }
	]);

	ctx.effect(() => () => {
		releaseDirectory(); releaseAdapter();
		if (proxy !== undefined) proxy.server.close();
	});

	void (async () => {
		try {
			proxy = await startProxy(getSession);
			proxyPort = proxy.port;
			try {
				const statePath = join(process.env.DSH_HOME ?? join(userHome(), ".dsh"), "qwengo-connect-state.json");
				await mkdir(dirname(statePath), { recursive: true });
				await writeFile(statePath, JSON.stringify({ proxyPort, at: Date.now() }, null, 2), "utf8");
			} catch {}
			config = await loadConfig();
			provider = buildProvider(buildPiModels(proxyPort));
		} catch {}
	})();
}
//#endregion
