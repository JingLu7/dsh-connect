/**
 * Official-client bridge for DSH PhanthyWork Connect.
 *
 * Pure Node (builtins only) so it can be unit/end-to-end tested without the
 * DSH runtime. Every model request is delegated to the OFFICIAL
 * `phanthy-codeo serve --desktop` server that the PhanthyWork desktop app
 * launches: this file calls that server's internal local session REST API and
 * builds the loopback `Authorization: Basic` header from credentials read out
 * of the official process. It never talks to Phanthy's upstream gateway, never
 * reads OAuth tokens, and never forges upstream client-identifying headers.
 * This is not a vendor-documented third-party API; see README.md.
 */

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const PROVIDER = "phanthywork";
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const DEFAULT_MAX_TOKENS = 32_000;

const STREAM_IDLE_TIMEOUT_MS = 300_000;
const REPLY_POLL_INTERVAL_MS = 400;
const REPLY_POLL_MAX_MS = STREAM_IDLE_TIMEOUT_MS;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const TARGET_TTL_MS = 15_000;

/**
 * Only used when the official CLI cannot be reached. Kept minimal and confined
 * to models that `phanthy-codeo models` actually reports with a `phanthy/`
 * prefix; never advertised as a verified live catalog.
 */
export const FALLBACK_MODELS = [
	{ id: "Phanthy-fast", name: "Phanthy Fast (offline fallback)" }
].map((m) => ({ ...m, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS, input: ["text"] }));

const __dirname = dirname(fileURLToPath(import.meta.url));

//#region Official server discovery
let cachedTarget;
let cachedTargetAt = 0;

function runDiscoveryScript() {
	return new Promise((resolve, reject) => {
		const script = join(__dirname, "desktop-target.ps1");
		execFile(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
			{ windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 },
			(error, stdout) => {
				if (error) { reject(new Error(`discovery failed: ${error.message}`)); return; }
				try { resolve(JSON.parse(String(stdout).trim())); }
				catch { reject(new Error("discovery returned invalid JSON")); }
			}
		);
	});
}

/** Resolve the OFFICIAL desktop server's loopback attach parameters. */
export async function officialTarget(force = false) {
	const now = Date.now();
	if (!force && cachedTarget?.ok && now - cachedTargetAt < TARGET_TTL_MS) return cachedTarget;
	// A stale target is only safe when it came from explicit configuration
	// (env vars), never from process discovery: the desktop server restarts on
	// a new port, so a cached discovered target must not be reused after a
	// discovery failure.
	const staleEnv = cachedTarget?.ok && cachedTarget.source === "env" ? cachedTarget : undefined;
	try {
		const result = await runDiscoveryScript();
		if (result?.ok) { cachedTarget = result; cachedTargetAt = now; return result; }
		cachedTarget = result; cachedTargetAt = now;
		throw new Error(result?.error || "official desktop server unavailable");
	} catch (error) {
		if (staleEnv && !force) return staleEnv;
		cachedTarget = undefined; cachedTargetAt = 0;
		throw new Error(`未找到运行中的 PhanthyWork 官方客户端服务，请启动桌面应用并登录（或设置 PHANTHY_ATTACH_URL/USERNAME/PASSWORD）。详情：${error?.message || error}`);
	}
}

function authHeaders(target) {
	const token = Buffer.from(`${target.username ?? "phanthy-codeo"}:${target.password ?? ""}`).toString("base64");
	return { authorization: `Basic ${token}`, "content-type": "application/json" };
}

export async function officialFetch(target, path, init = {}) {
	const url = target.url.replace(/\/+$/, "") + path;
	return fetch(url, { ...init, headers: { ...authHeaders(target), ...(init.headers || {}) }, signal: AbortSignal.timeout(30_000) });
}

/** Invalidate the cached target after a desktop restart / request failure. */
export function invalidateTarget() { cachedTarget = undefined; cachedTargetAt = 0; }
//#endregion

//#region Official model catalog
let cachedModels;

function listOfficialModels() {
	return new Promise((resolve) => {
		const exe = process.env.PHANTHY_CODEO_EXE || join(homedir(), ".bun", "bin", "phanthy-codeo.exe");
		execFile(exe, ["models"], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
			if (error) { resolve([]); return; }
			const ids = [];
			for (const raw of String(stdout).split(/\r?\n/)) {
				const line = raw.trim();
				if (!line || !line.includes("/")) continue;
				const id = line.slice(line.indexOf("/") + 1).trim();
				if (id && !ids.includes(id)) ids.push(id);
			}
			resolve(ids);
		});
	});
}

/**
 * @returns {{ models: Array, source: "official-cli"|"offline-fallback", error?: string }}
 * The fallback is explicitly labelled so the caller never presents a stale
 * hardcoded roster as if it were the official live catalog.
 */
export async function discoverModels() {
	let ids = [];
	try { ids = await listOfficialModels(); } catch {}
	if (ids.length > 0) {
		cachedModels = ids.map((id) => ({ id, name: id, contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS, input: ["text"] }));
		return { models: cachedModels, source: "official-cli" };
	}
	if (cachedModels) return { models: cachedModels, source: "official-cli" };
	return {
		models: FALLBACK_MODELS,
		source: "offline-fallback",
		error: "官方 phanthy-codeo models 不可用，当前为离线回退目录；请启动/登录 PhanthyWork 桌面应用后重试。"
	};
}

/** Backward-compatible helper returning just the model array. */
export async function modelList() { return (await discoverModels()).models; }
//#endregion

//#region Prompt translation (OpenAI chat -> official session prompt)
export function toOfficialPrompt(body) {
	const lines = [];
	for (const msg of Array.isArray(body.messages) ? body.messages : []) {
		if (!msg || typeof msg !== "object") continue;
		const role = String(msg.role ?? "user");
		let text = "";
		if (typeof msg.content === "string") text = msg.content;
		else if (Array.isArray(msg.content)) {
			text = msg.content.map((part) => (part?.type === "text" ? String(part.text ?? "") : "")).filter(Boolean).join("\n");
		}
		if (!text.trim()) continue;
		if (role === "system") lines.push(`[System]\n${text}`);
		else if (role === "assistant") lines.push(`[Assistant]\n${text}`);
		else if (role === "tool") lines.push(`[Tool result]\n${text}`);
		else lines.push(`[User]\n${text}`);
	}
	if (lines.length === 0) lines.push(`[User]\n${String(body.prompt ?? "")}`);
	return lines.join("\n\n");
}

function chunkText(text, size = 64) {
	const out = [];
	for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
	return out.length > 0 ? out : [""];
}

function sseChunk(id, created, model, delta, finish = null) {
	return { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] };
}
function writeSse(res, id, created, model, delta, finish = null) {
	res.write(`data: ${JSON.stringify(sseChunk(id, created, model, delta, finish))}\n\n`);
}
function fullResponse(id, created, model, text, promptTokens, completionTokens) {
	return {
		id, object: "chat.completion", created, model,
		choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
		usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
	};
}
function errorBody(message, type = "api_error") {
	return { error: { message: `phanthywork-connect: ${message}`, type } };
}
//#endregion

//#region Official server round-trip
/**
 * Create a session on the official server, deliver the prompt asynchronously,
 * then poll the official server's own message endpoint. This is an ASYNC
 * GENERATOR so the caller can emit progressive SSE events while the official
 * client is still generating. That matters: DSH wraps each stream chunk in an
 * idle watchdog, so buffering the whole reply before the first byte would trip
 * LLM_STREAM_IDLE_TIMEOUT on long generations. Each poll yields either a text
 * delta, a keepalive (SSE comment, no content), or the final `done` event.
 *
 * The official client performs the upstream inference; we only read its own
 * local session state.
 */
export async function* streamViaOfficial(target, model, prompt, signal) {
	const createRes = await officialFetch(target, "/session", {
		method: "POST", body: JSON.stringify({ title: "DSH PhanthyWork Connect" })
	});
	if (!createRes.ok) throw new Error(`official server rejected session create (${createRes.status})`);
	const session = await createRes.json();
	const sid = session?.id;
	if (typeof sid !== "string" || sid.length === 0) throw new Error("official server returned no session id");

	const payload = {
		parts: [{ type: "text", text: prompt }],
		...(model ? { model: { providerID: "phanthy", modelID: model } } : {})
	};
	const promptRes = await officialFetch(target, `/session/${encodeURIComponent(sid)}/prompt_async`, {
		method: "POST", body: JSON.stringify(payload)
	});
	if (!promptRes.ok) {
		const detail = (await promptRes.text().catch(() => "")).slice(0, 200);
		throw new Error(`official server rejected prompt (${promptRes.status})${detail ? `: ${detail}` : ""}`);
	}

	const started = Date.now();
	let emitted = 0;
	let lastKeepalive = 0;
	while (Date.now() - started < REPLY_POLL_MAX_MS) {
		if (signal?.aborted) throw new Error("client disconnected");
		await new Promise((r) => setTimeout(r, REPLY_POLL_INTERVAL_MS));
		const msgRes = await officialFetch(target, `/session/${encodeURIComponent(sid)}/message`);
		if (!msgRes.ok) throw new Error(`official server message read failed (${msgRes.status})`);
		const messages = await msgRes.json();
		const assistant = (Array.isArray(messages) ? messages : []).find((m) => m?.info?.role === "assistant");
		const info = assistant?.info ?? {};
		const parts = Array.isArray(assistant?.parts) ? assistant.parts : [];
		const text = parts.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("");

		// Emit only the newly appended text, so each SSE chunk is a real delta.
		if (text.length > emitted) {
			const delta = text.slice(emitted);
			emitted = text.length;
			yield { type: "text", delta };
		}

		const finished = Boolean(info.time?.completed) || (Boolean(info.finish) && info.finish !== "unknown" && text.length > 0);
		if (finished) {
			yield {
				type: "done", text,
				model: info.modelID ?? model,
				inputTokens: Number(info.tokens?.input) || 0,
				outputTokens: Number(info.tokens?.output) || 0
			};
			return;
		}

		// A comment-only SSE event keeps DSH's idle watchdog satisfied while the
		// official client is still working; it carries no content for the model.
		if (Date.now() - lastKeepalive >= 4000) {
			lastKeepalive = Date.now();
			yield { type: "keepalive" };
		}
	}
	throw new Error("official server did not finish the reply before the timeout");
}

/** Collect a full reply (used for the non-streaming response). */
export async function generateViaOfficial(target, requestedModel, prompt, signal) {
	let text = "", replyModel = requestedModel, inputTokens = 0, outputTokens = 0;
	for await (const ev of streamViaOfficial(target, requestedModel, prompt, signal)) {
		if (ev.type === "done") { text = ev.text; replyModel = ev.model; inputTokens = ev.inputTokens; outputTokens = ev.outputTokens; }
	}
	return { text, model: replyModel, inputTokens, outputTokens };
}
//#endregion

//#region Local OpenAI-compatible proxy
/** Start the same local proxy the plugin registers; returns { server, port }. */
export function startForwardingProxy() {
	const server = createServer(async (req, res) => {
		try {
			const url = req.url || "";
			const pathname = (() => { try { return new URL(url, "http://127.0.0.1").pathname; } catch { return url; } })();

			if (req.method === "GET" && /\/models\/?$/.test(pathname)) {
				const catalog = await discoverModels();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					object: "list",
					data: catalog.models.map((m) => ({ id: m.id, object: "model", owned_by: PROVIDER })),
					...(catalog.source === "offline-fallback" ? { warning: catalog.error } : {})
				}));
				return;
			}
			if (req.method !== "POST" || !/\/chat\/completions\/?$/.test(pathname)) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify(errorBody("not found", "invalid_request_error")));
				return;
			}

			const chunks = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > MAX_REQUEST_BYTES) {
					res.writeHead(413, { "content-type": "application/json" });
					res.end(JSON.stringify(errorBody("request body too large", "invalid_request_error")));
					return;
				}
				chunks.push(chunk);
			}
			let body;
			try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
			catch { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify(errorBody("invalid JSON body", "invalid_request_error"))); return; }

			let target;
			try { target = await officialTarget(false); }
			catch (e) { res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify(errorBody(e.message))); return; }

			const model = typeof body.model === "string" ? body.model.replace(/^phanthy\//, "") : undefined;
			const prompt = toOfficialPrompt(body);
			const wantStream = body.stream === true;
			const id = `chatcmpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
			const created = Math.floor(Date.now() / 1000);

			const abort = new AbortController();
			req.on("close", () => { if (!res.writableEnded) abort.abort(); });

			if (!wantStream) {
				const result = await generateViaOfficial(target, model, prompt, abort.signal);
				const replyModel = result.model ?? model ?? PROVIDER;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(fullResponse(id, created, replyModel, result.text ?? "", result.inputTokens, result.outputTokens)));
				return;
			}

			// Streaming: emit SSE progressively while the official client works.
			// Headers are sent immediately (role chunk), then each text delta is
			// written as soon as the official server appends it, and keepalive
			// comments prevent DSH's idle watchdog from firing during long runs.
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
			writeSse(res, id, created, model ?? PROVIDER, { role: "assistant", content: "" });

			let done = false;
			for await (const ev of streamViaOfficial(target, model, prompt, abort.signal)) {
				if (ev.type === "keepalive") {
					res.write(": phanthywork-connect: generating\n\n");
					continue;
				}
				if (ev.type === "text") {
					for (const piece of chunkText(ev.delta)) writeSse(res, id, created, model ?? PROVIDER, { content: piece });
					continue;
				}
				if (ev.type === "done") {
					writeSse(res, id, created, ev.model ?? model ?? PROVIDER, {}, "stop");
					done = true;
				}
			}
			if (!done) writeSse(res, id, created, model ?? PROVIDER, {}, "stop");
			res.write("data: [DONE]\n\n");
			res.end();
		} catch (error) {
			const msg = error?.message || String(error);
			if (/session|prompt|message|fetch|401|403|ECONN|aborted/i.test(msg)) invalidateTarget();
			if (!res.headersSent) {
				res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify(errorBody(msg)));
			} else if (!res.writableEnded) {
				res.write(`data: ${JSON.stringify(errorBody(msg))}\n\n`);
				res.end();
			}
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
