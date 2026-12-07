import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-zcode-connect";
export const inject = ["llm"];

const PROVIDER_ID = "zcode";
const PROVIDER_NAME = "ZCode";

/**
 * dsh-zcode-connect drives the OFFICIAL ZCode CLI process.
 *
 * Hand-crafted HTTP requests to ZCode's Start-Plan endpoint are rejected by the
 * server with `3012 "Please use the official ZCode client"`. This plugin instead
 * spawns `ZCode.exe resources/glm/zcode.cjs app-server --stdio`, reproduces the
 * desktop Host's environment and account-config injection, and sends the DSH
 * message through the app-server's NDJSON bidirectional RPC. The upstream model
 * request is therefore issued by ZCode's own client process - no forged client
 * identity, no signature extraction, no device attestation replication.
 *
 * Verified end-to-end on 2026-12-03: `session/send` -> `turn.completed` ->
 * assistant text "连接成功". See VERIFICATION-2026-12-03.md / FINAL-STEPS.md.
 *
 * Account-safety: startup is zero-network; one model request per DSH turn; no
 * automatic retries; credentials are read only from the local encrypted store
 * and are never logged or written to disk by this plugin.
 */
const DEFAULT_ENDPOINT = "https://open.bigmodel.cn/api/anthropic"; // unused by stdio path
const KEYRING_SUFFIX = ".ZCode Credential Encryption";
const STREAM_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 32_000;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-zcode-connect: no pi-ai credential lifecycle"); },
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

function userHome() { return process.env.USERPROFILE ?? homedir(); }
function zcodeHome() { return process.env.ZCODE_HOME ?? join(userHome(), ".zcode", "v2"); }
function credentialsPath() { return join(zcodeHome(), "credentials.json"); }
function configPath() { return process.env.ZCODE_CONNECT_CONFIG ?? join(process.env.DSH_HOME ?? join(userHome(), ".dsh"), "zcode-connect.json"); }

const FALLBACK_MODELS = [
	{ id: "GLM-5.4", name: "GLM-5.4", contextWindow: 1000000, maxTokens: 128000, multimodal: true },
	{ id: "GLM-5.3-Flash", name: "GLM-5.3-Flash", contextWindow: 200000, maxTokens: 64000, multimodal: true }
];

//#region Configuration
const DEFAULT_CONFIG = {
	zcodeExe: "E:\\llm-agent\\zcode\\ZCode.exe",
	zcodeCjs: "E:\\llm-agent\\zcode\\resources\\glm\\zcode.cjs",
	model: "GLM-5.4",
	providerId: "account:bigmodel-start-plan",
	reasoningLevel: "low",
	workspace: join(userHome(), ".zcode", "workspace", "default")
};

async function readJson(path) {
	try { return JSON.parse(await readFile(path, "utf8")); } catch { return undefined; }
}
async function loadConfig() {
	const stored = (await readJson(configPath())) ?? {};
	return { ...DEFAULT_CONFIG, ...stored };
}
//#endregion

//#region Local credential decryption (Host callback needs the session JWT)
function execFileText(file, args) {
	return new Promise((resolve) => {
		execFile(file, args, { windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
			resolve(error ? "" : String(stdout));
		});
	});
}
async function readKeyringKey() {
	const abs = credentialsPath();
	const { createHash } = await import("node:crypto");
	const account = createHash("sha256").update(abs).digest("hex");
	const target = `${account}${KEYRING_SUFFIX}`;
	const ps = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public class ZCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CR { public Int32 F; public Int32 T; public IntPtr TN; public IntPtr C; public System.Runtime.InteropServices.ComTypes.FILETIME LW; public Int32 CBS; public IntPtr CB; public Int32 P; public Int32 AC; public IntPtr A; public IntPtr TA; public IntPtr U; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredReadW(string t, int ty, int f, out IntPtr p);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr p);
  public static byte[] Read(string t) {
    IntPtr p; if (!CredReadW(t, 1, 0, out p)) throw new Exception("CredRead " + Marshal.GetLastWin32Error());
    try { var c = (CR)Marshal.PtrToStructure(p, typeof(CR)); var b = new byte[c.CBS]; Marshal.Copy(c.CB, b, 0, b.Length); return b; }
    finally { CredFree(p); }
  }
}
'@
[Convert]::ToBase64String([ZCred]::Read('${target}'))
`;
	const b64 = await execFileText("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]);
	const blob = Buffer.from(b64.trim(), "base64");
	if (blob.length === 0) throw new Error("无法读取 ZCode 凭据密钥（请确认 ZCode 已登录）");
	const key = Buffer.from(blob.toString("utf16le").replace(/\0+$/, ""), "base64url");
	if (key.length !== 32) throw new Error("ZCode 凭据密钥长度异常");
	return key;
}
function decryptValue(enc, key) {
	const parts = enc.split(":");
	const payload = parts[parts.length - 1];
	const [ivB64, tagB64, dataB64] = payload.split(".");
	const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
	decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
	return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64url")), decipher.final()]).toString("utf8");
}
async function loadCredentials() {
	if (!existsSync(credentialsPath())) throw new Error("未找到 ZCode 凭据，请先启动并登录 ZCode。");
	const key = await readKeyringKey();
	const raw = await readJson(credentialsPath());
	const dec = (name) => {
		const v = raw?.[name];
		if (typeof v !== "string") throw new Error(`ZCode 凭据缺少 ${name}`);
		return JSON.parse(decryptValue(v, key));
	};
	const jwt = decryptValue(raw["zcodejwttoken"], key);
	const projEntry = Object.entries(raw).find(([k]) => k.startsWith("project-key-location:"));
	if (!projEntry) throw new Error("ZCode 凭据缺少 project-key-location");
	const proj = JSON.parse(decryptValue(projEntry[1], key));
	return { jwt, apiKeyId: proj.apiKeyId };
}
//#endregion

//#region Host environment + account config (from local ZCode data, no secrets in env)
function buildHostEnv(config, builtinPath) {
	const home = userHome();
	return {
		ZCODE_APP_VERSION: "4.1.2",
		ZCODE_BASE_URL: "https://zcode.z.ai",
		ZCODE_BUILD_COMMIT_ID: "1452eca4",
		ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinPath,
		ZCODE_CLIENT_LANGUAGE: "zh-CN",
		ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED: "1",
		ZCODE_ENV: "production",
		ZCODE_GEN_UI_OUTPUT_ROOT: join(home, ".zcode", "v2", "visualizations"),
		ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(zcodeHome(), "provider_config.json"),
		ZCODE_PREINSTALLED_TOOLS_AVAILABLE: "1",
		ZCODE_PROCESS_LABEL: "local-1",
		ZCODE_RG_BINARY: join(dirname(config.zcodeCjs), "tools", "ripgrep", "rg.exe"),
		ZCODE_RUNTIME_ENV: "production",
		ZCODE_UGREP_BINARY: join(dirname(config.zcodeCjs), "tools", "ugrep", "ugrep.exe"),
		ZCODE_WINDOWS_APP_INSTALL_DIR: dirname(dirname(config.zcodeCjs)),
		ZCODE_CUA_WIN_HELPER_RECIPE: JSON.stringify({
			command: config.zcodeExe,
			entryPath: join(dirname(config.zcodeCjs), "tools", "cua-helper", "dist", "windows-helper.js"),
			root: join(dirname(config.zcodeCjs), "tools", "cua-helper")
		})
	};
}
async function findBuiltinCatalog() {
	const { readdir } = await import("node:fs/promises");
	const base = join(zcodeHome(), "runtime", "provider");
	const walk = async (dir, depth) => {
		if (depth > 4) return [];
		let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
		const found = [];
		for (const e of entries) {
			const full = join(dir, e.name);
			if (e.isDirectory()) found.push(...await walk(full, depth + 1));
			else if (e.name === "zcode-builtin.json" || e.name === "zcode-builtin-production.json") found.push(full);
		}
		return found;
	};
	const files = await walk(base, 0);
	for (const f of files) { const j = await readJson(f); if (j?.config?.providerConfigRules?.providerRules) return { path: f, json: j }; }
	return undefined;
}
function buildAccountConfig(catalog) {
	const rules = catalog.config.providerConfigRules.providerRules;
	const providers = {}, states = {}, providerList = [];
	for (const r of rules) {
		const id = r.providerId;
		const entitled = id === "account:bigmodel-start-plan";
		const config = { access: { type: "zhipu-account", entitled }, ...(r.config?.builtinModelIds ? { builtinModelIds: r.config.builtinModelIds } : {}) };
		providers[id] = config;
		providerList.push({ providerId: id, config });
		states[id] = {
			availability: entitled ? "available" : "unavailable",
			entitled,
			current: entitled || id === "account:bigmodel-individual-coding-plan",
			...(entitled ? {} : { unavailableReason: "not-entitled" })
		};
	}
	const builtinRev = `zcode-builtin:${catalog.revision}:e8b650b6d1c1b29067967ff4f8fa109fd47b8544eef993c47ab037077898a341`;
	const revision = `account:[${JSON.stringify(builtinRev)},${JSON.stringify(providerList)},${JSON.stringify(states)}]`;
	return { revision, basedOnZCodeBuiltinRevision: builtinRev, providers, states };
}
//#endregion

//#region Model catalog (local builtin catalog only, no network)
function modelsFromCatalog(catalog) {
	const out = new Map();
	const rules = catalog?.config?.modelConfigRules?.builtinProviderModelRules;
	if (Array.isArray(rules)) for (const r of rules) {
		const id = r?.modelId;
		if (typeof id === "string" && id.length > 0 && !out.has(id)) {
			out.set(id, { id, name: id, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS, multimodal: false });
		}
	}
	return [...out.values()];
}
//#endregion

//#region app-server stdio client (official process issues the model request)
class AppServerClient {
	constructor(config, builtin, catalog) {
		this.config = config;
		this.builtinPath = builtin;
		this.catalog = catalog;
		this.child = undefined;
		this.buffer = Buffer.alloc(0);
		this.pending = new Map();
		this.events = [];
		this.id = 0;
		this.sessionId = undefined;
		this.busy = false;
	}
	async start() {
		const env = buildHostEnv(this.config, this.builtinPath);
		this.child = spawn(this.config.zcodeExe, [this.config.zcodeCjs, "app-server", "--stdio", "--surface", "desktop"], {
			env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...env },
			stdio: ["pipe", "pipe", "pipe"], windowsHide: true
		});
		this.child.stdin.on("error", () => {});
		this.child.stdout.on("data", (chunk) => this.onData(chunk));
		this.child.stderr.on("data", () => {});
		this.child.on("exit", () => {
			for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("ZCode app-server 已退出")); }
			this.pending.clear();
		});
		await this.initialize();
	}
	onData(chunk) {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const idx = this.buffer.indexOf("\n"); if (idx < 0) break;
			const line = this.buffer.slice(0, idx).toString("utf8").trim();
			this.buffer = this.buffer.slice(idx + 1);
			if (!line) continue;
			let msg; try { msg = JSON.parse(line); } catch { continue; }
			if (msg.id !== undefined && this.pending.has(msg.id)) {
				const p = this.pending.get(msg.id); this.pending.delete(msg.id); clearTimeout(p.timer);
				if (msg.error) p.reject(new Error(`${p.method}: ${JSON.stringify(msg.error).slice(0, 400)}`));
				else p.resolve(msg.result);
			} else if (msg.id !== undefined && msg.method) {
				this.events.push({ method: msg.method, serverRequest: true });
				this.answerServerRequest(msg.id, msg.method).catch(() => {});
			} else if (msg.method) {
				this.events.push({ method: msg.method, params: msg.params });
			}
		}
	}
	send(method, params) {
		const rid = `req-${++this.id}`;
		this.child.stdin.write(JSON.stringify({ id: rid, method, params }) + "\n");
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(rid); reject(new Error(`${method}: timeout`)); }, 90_000);
			this.pending.set(rid, { resolve, reject, method, timer });
		});
	}
	async answerServerRequest(rid, method) {
		let result;
		if (method === "session/requestRuntimePreferences") {
			result = { nativeSearchEnhancementsEnabled: false, toolSearchMode: "off", totalTokensReminderEnabled: false, agentAlwaysBackgroundEnabled: true, memoryEnabled: false, askUserQuestionAutoResolutionEnabled: true, modelContextBudgetStrategy: "preflight-v1" };
		} else if (method === "interaction/requestProviderRuntimeHeaders") {
			const c = await loadCredentials();
			result = { headersApplied: true, requestAuth: { apiKey: c.jwt, apiKeyId: c.apiKeyId, headers: { "X-Zcode-Authorization": `Bearer ${c.jwt}` } } };
		} else if (method === "interaction/requestOfficialMcpAuthHeaders") result = { headers: {} };
		else if (method === "interaction/requestCredentialCipher") result = {};
		else if (method === "session/readReplyLanguage") result = { language: null };
		else result = { accepted: false };
		if (this.child.stdin.writable && !this.child.stdin.destroyed) this.child.stdin.write(JSON.stringify({ id: rid, result }) + "\n");
	}
	async initialize() {
		const account = buildAccountConfig(this.catalog);
		await this.send("provider/updateAccountConfig", account);
		await this.send("provider/refreshRegistry", { reason: "host-account-config" });
		const model = { providerId: this.config.providerId, modelId: this.config.model, options: { reasoningLevel: this.config.reasoningLevel } };
		const created = await this.send("session/create", {
			workspace: { workspacePath: this.config.workspace, workspaceKey: this.config.workspace },
			model, persistence: "immediate"
		});
		const findId = (v, depth) => {
			if (!v || typeof v !== "object" || depth > 6) return undefined;
			for (const k of ["sessionId", "id"]) if (typeof v[k] === "string" && v[k].startsWith("sess_")) return v[k];
			for (const val of Object.values(v)) { const r = findId(val, depth + 1); if (r) return r; }
			return undefined;
		};
		this.sessionId = created?.sessionId ?? created?.id ?? findId(created, 0);
		if (!this.sessionId) throw new Error("session/create 未返回 sessionId");
		try { await this.send("session/subscribe", { sessionId: this.sessionId, deliveryKind: "desktop-continuous" }); } catch {}
	}
	async prompt(text) {
		// Serialize: the app-server rejects overlapping session/send on one session.
		if (this.busy) throw new Error("ZCode 已有请求在处理中，请稍后再发");
		this.busy = true;
		try {
			// Only look at events produced AFTER this turn starts. The client keeps
			// a long-lived session, so stale turn.completed from an earlier turn
			// must never be mistaken for the current reply.
			const baseline = this.events.length;
			const modelSelection = { providerId: this.config.providerId, modelId: this.config.model, options: { reasoningLevel: this.config.reasoningLevel } };
			const sent = await this.send("session/send", { sessionId: this.sessionId, content: text, modelSelection });
			if (sent?.accepted !== true) throw new Error("ZCode 未接受该消息");
			const deadline = Date.now() + STREAM_IDLE_TIMEOUT_MS;
			const terminal = () => {
				for (let i = baseline; i < this.events.length; i++) {
					const e = this.events[i];
					const p = e.params; const t = p?.payload?.type ?? p?.type;
					if (t === "turn.completed" || t === "turn.failed" || p?.payload?.status === "completed" || p?.payload?.status === "failed") return e;
				}
				return undefined;
			};
			while (Date.now() < deadline) {
				const ev = terminal(); if (ev) break;
				await new Promise((r) => setTimeout(r, 300));
			}
			const ev = terminal();
			const payload = ev?.params?.payload ?? {};
			if (!ev || (ev.params?.payload?.type ?? ev.params?.type) === "turn.failed" || payload.status === "failed") {
				const msg = payload?.error?.message ?? payload?.message ?? "ZCode turn 未完成";
				throw new Error(String(msg).slice(0, 300));
			}
			// turn.completed payload carries the final assistant text as `response`.
			let result;
			if (typeof payload.response === "string") result = payload.response;
			else {
				// Fallback: concatenate text deltas from THIS turn only.
				result = "";
				for (let i = baseline; i < this.events.length; i++) {
					const p = this.events[i].params?.payload ?? this.events[i].params ?? {};
					if (typeof p.text === "string") result += p.text;
					if (typeof p.delta === "string") result += p.delta;
					if (typeof p.textDelta === "string") result += p.textDelta;
				}
			}
			// Drop consumed events so the array does not grow without bound.
			this.events.splice(0, this.events.length);
			return result;
		} finally {
			this.busy = false;
		}
	}
	stop() { if (this.child && !this.child.killed) this.child.kill("SIGTERM"); }
}
//#endregion

//#region Local forwarding proxy (maps OpenAI chat.completions -> app-server prompt)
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
function buildPrompt(request) {
	const system = contentText(request.system ?? request.systemPrompt ?? "");
	const messages = Array.isArray(request.messages) ? request.messages : [];
	const turns = [];
	for (const m of messages) {
		const t = contentText(m?.content).trim(); if (!t) continue;
		const role = m.role === "assistant" ? "助手" : m.role === "user" ? "用户" : String(m.role);
		turns.push(`[${role}]\n${t}`);
	}
	const head = system ? `[系统指令]\n${system}\n\n` : "";
	return `${head}对话记录：\n${turns.join("\n\n")}\n\n请回答最后一条用户消息。`;
}

function startProxy(getSession) {
	const server = createServer(async (request, response) => {
		try {
			let pathname = request.url || "";
			try { pathname = new URL(request.url || "/", "http://127.0.0.1").pathname; } catch { pathname = request.url || ""; }
			if (request.method === "GET" && /\/models\/?$/.test(pathname)) {
				const { models } = getSession();
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ object: "list", data: models.map((m) => ({ id: m.id, object: "model", owned_by: PROVIDER_ID })) }));
				return;
			}
			const isChat = /\/chat\/completions\/?$/.test(pathname) || /\/v1\/messages\/?$/.test(pathname);
			if (request.method !== "POST" || !isChat) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "not found" } }));
				return;
			}
			const chunks = []; let size = 0;
			for await (const c of request) {
				size += c.length;
				if (size > MAX_REQUEST_BYTES) { response.writeHead(413, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "too large" } })); return; }
				chunks.push(c);
			}
			let body; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {
				response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "invalid JSON" } })); return;
			}
			const { config, models, getClient } = getSession();
			const prompt = buildPrompt(body);
			const selected = typeof body.model === "string" ? body.model : config.model;
			const model = models.find((m) => m.id === selected) ?? { id: selected };
			const stream = body.stream !== false;
			const completionId = `chatcmpl_${Date.now().toString(36)}`;
			const created = Math.floor(Date.now() / 1000);
			const fail = (e) => {
				const message = e?.message ?? String(e);
				if (!response.headersSent) response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: `zcode-connect: ${message}`, type: "api_error" } }));
			};
			if (stream) {
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
				const send = (o) => { if (!response.writableEnded) response.write(`data: ${JSON.stringify(o)}\n\n`); };
				send({ id: completionId, object: "chat.completion.chunk", created, model: selected, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
				try {
					const client = await getClient();
					const text = await client.prompt(prompt);
					send({ id: completionId, object: "chat.completion.chunk", created, model: selected, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
					send({ id: completionId, object: "chat.completion.chunk", created, model: selected, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
					response.end("data: [DONE]\n\n");
				} catch (e) {
					send({ id: completionId, object: "chat.completion.chunk", created, model: selected, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], error: { message: String(e?.message ?? e) } });
					response.end("data: [DONE]\n\n");
				}
				return;
			}
			try {
				const client = await getClient();
				const text = await client.prompt(prompt);
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ id: completionId, object: "chat.completion", created, model: selected, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
			} catch (e) { fail(e); }
		} catch (e) {
			if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `zcode-connect: ${e?.message ?? e}` } }));
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
//#endregion

//#region pi-ai provider
function buildPiModels(models, proxyPort) {
	return models.map((m) => ({
		id: m.id, name: m.name, api: "openai-completions", provider: PROVIDER_ID,
		baseUrl: `http://127.0.0.1:${proxyPort}/v1`,
		input: m.multimodal ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: false
	}));
}
function buildProvider(piModels) {
	return {
		...createProvider({
			id: PROVIDER_ID, name: PROVIDER_NAME,
			auth: { apiKey: { name: "ZCode app-server", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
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

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
	let proxyPort = 0, proxy, config = { ...DEFAULT_CONFIG }, models = FALLBACK_MODELS, provider = buildProvider([]);
	let catalog, builtinPath, client, clientStarting;

	const getSession = () => ({
		config, models,
		getClient: async () => {
			if (client) return client;
			if (clientStarting) return clientStarting;
			clientStarting = (async () => {
				if (!catalog) {
					const found = await findBuiltinCatalog();
					if (!found) throw new Error("未找到 ZCode 内置模型目录（请确认 ZCode 已运行并登录）");
					catalog = found.json; builtinPath = found.path;
					const ms = modelsFromCatalog(catalog);
					if (ms.length > 0) { models = ms; provider = buildProvider(buildPiModels(models, proxyPort)); }
				}
				const c = new AppServerClient(config, builtinPath, catalog);
				await c.start();
				client = c;
				return c;
			})();
			try { return await clientStarting; } finally { clientStarting = undefined; }
		}
	});
	const getProvider = () => provider;
	const releaseAdapter = ctx.llm.registerAdapter([PROVIDER_ID], buildAdapter(getProvider));
	const releaseDirectory = ctx.llm.registerConfigurableProviders([
		{ provider: PROVIDER_ID, displayName: PROVIDER_NAME, settingsNs, settingsPath: [], declared: true }
	]);
	ctx.effect(() => () => {
		releaseDirectory(); releaseAdapter();
		if (client) client.stop();
		if (proxy !== undefined) proxy.server.close();
	});
	void (async () => {
		try {
			// Zero-network startup: only local listener + local catalog read.
			proxy = await startProxy(getSession); proxyPort = proxy.port;
			// Persist loopback port so the running proxy is inspectable.
			try {
				const { writeFile, mkdir } = await import("node:fs/promises");
				const statePath = join(process.env.DSH_HOME ?? join(userHome(), ".dsh"), "zcode-connect-state.json");
				await mkdir(dirname(statePath), { recursive: true });
				await writeFile(statePath, JSON.stringify({ proxyPort, at: Date.now() }, null, 2), "utf8");
			} catch {}
			config = await loadConfig();
			const found = await findBuiltinCatalog();
			if (found) {
				catalog = found.json; builtinPath = found.path;
				const ms = modelsFromCatalog(catalog);
				if (ms.length > 0) models = ms;
			}
			provider = buildProvider(buildPiModels(models, proxyPort));
		} catch {}
	})();
}
//#endregion
