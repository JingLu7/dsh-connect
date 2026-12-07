import { createServer } from "node:http";
import { createDecipheriv } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { resolveImageAttachmentAccess } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

export const name = "dsh-qwenwork-connect";
export const inject = ["llm"];

const PROVIDER = "qwenwork";
const DISPLAY_NAME = "Qwen Work";

const MINT_URL = "https://gateway.qwenwork.cn/api/desktop-sessions";
const FALLBACK_MAAS_BASE = "https://api9.qwenwork.cn";

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-qwenwork-connect: no pi-ai credential lifecycle"); },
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

/** Qwen Work "chat modes v2" roster (scene=qwork), snapshot from the app catalog. */
const MODELS = [
	{ id: "flash", name: "标准 (Standard)", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "pro", name: "高级 (Pro)", contextWindow: 1000000, maxTokens: 65536, input: ["text"] },
	{ id: "qwen4-max", name: "Qwen4-Max", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "qwen3.8-max-preview", name: "Qwen3.8-Max", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "qwen3.8-flash", name: "Qwen3.8-Flash", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "step-5", name: "Step-5", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "glm-5.4", name: "GLM-5.4", contextWindow: 1000000, maxTokens: 65536, input: ["text"] },
	{ id: "ling-3.1-flash", name: "Ling-3.1-Flash", contextWindow: 1000000, maxTokens: 65536, input: ["text"] },
	{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: 1000000, maxTokens: 65536, input: ["text"] },
	{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 1000000, maxTokens: 65536, input: ["text"] },
	{ id: "glm-5.3-flash", name: "GLM-5.3-Flash", contextWindow: 1000000, maxTokens: 65536, input: ["text"] },
	{ id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] },
	{ id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", contextWindow: 1000000, maxTokens: 65536, input: ["text", "image"] }
];

//#region Qwen Work credential access
/** Candidate Qwen Work user-data directories (the app uses both casing variants). */
function profileDirs() {
	const roaming = process.env.APPDATA;
	const dirs = [];
	if (roaming) dirs.push(join(roaming, "QwenWorkCN"), join(roaming, "qwenworkcn"));
	return dirs;
}

const DPAPI_SCRIPT = (localStatePath) => `
Add-Type -AssemblyName System.Security
$ls = Get-Content -LiteralPath '${localStatePath.replace(/'/g, "''")}' -Raw | ConvertFrom-Json
$raw = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)
if ($raw.Length -lt 6) { throw 'encrypted_key too short' }
$key = [System.Security.Cryptography.ProtectedData]::Unprotect($raw[5..($raw.Length - 1)], $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($key)
`;

function runPowerShell(script) {
	return new Promise((resolve, reject) => {
		execFile(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-Command", script],
			{ windowsHide: true, timeout: 20000 },
			(error, stdout, stderr) => {
				if (error) reject(new Error(`powershell failed: ${(stderr || error.message).toString().trim().slice(0, 300)}`));
				else resolve(stdout.trim());
			}
		);
	});
}

let cachedOscryptKey;

/** Derive the Chromium OSCrypt AES-256 key for this Windows user (DPAPI-unwrapped). */
async function getOscryptKey(dir) {
	if (cachedOscryptKey) return cachedOscryptKey;
	const b64 = await runPowerShell(DPAPI_SCRIPT(join(dir, "Local State")));
	if (!b64) throw new Error("DPAPI returned an empty key");
	cachedOscryptKey = Buffer.from(b64, "base64");
	if (cachedOscryptKey.length !== 32) throw new Error(`unexpected OSCrypt key length ${cachedOscryptKey.length}`);
	return cachedOscryptKey;
}

/** Decrypt one Chromium OSCrypt `v10` blob (nonce|ciphertext|tag framing). */
function decryptOscrypt(buffer, key) {
	if (buffer.subarray(0, 3).toString("ascii") !== "v10") throw new Error("unsupported credential blob format");
	const nonce = buffer.subarray(3, 15);
	const payload = buffer.subarray(15);
	if (payload.length < 17) throw new Error("credential blob too short");
	const tag = payload.subarray(payload.length - 16);
	const ciphertext = payload.subarray(0, payload.length - 16);
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

let cachedSession;

/**
 * Resolve the signed-in Qwen Work session: the OAuth token plus the gateway
 * endpoints. Re-read from encrypted local storage when the cache is cold or
 * the token has expired.
 */
async function getSession(force) {
	if (!force && cachedSession && Date.parse(cachedSession.expiresAt ?? "") > Date.now() + 60_000) return cachedSession;
	const envToken = (process.env.QWENWORK_OAUTH_TOKEN ?? "").trim();
	if (envToken) {
		cachedSession = { token: envToken, authOrigin: "https://gateway.qwenwork.cn", expiresAt: undefined };
		return cachedSession;
	}
	let lastError;
	for (const dir of profileDirs()) {
		try {
			const key = await getOscryptKey(dir);
			const buffer = await readFile(join(dir, "auth-v2.dat"));
			const parsed = JSON.parse(decryptOscrypt(buffer, key));
			if (typeof parsed?.token !== "string" || parsed.token.length === 0) throw new Error("no token in credential store");
			cachedSession = {
				token: parsed.token,
				refreshToken: parsed.refreshToken,
				authOrigin: parsed.endpoints?.authOrigin ?? "https://gateway.qwenwork.cn",
				expiresAt: parsed.expiresAt
			};
			return cachedSession;
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(`cannot read the Qwen Work sign-in from local storage: ${lastError?.message ?? "no profile found"}`);
}

/* Mint helper: headers the Qwen Work gateway expects for desktop clients. */
async function appVersionHeaders() {
	let version = "2.1.0";
	for (const dir of profileDirs()) {
		try {
			const parsed = JSON.parse(await readFile(join(dir, "versions.json"), "utf8"));
			if (typeof parsed?.qoderwork === "string" && parsed.qoderwork.length > 0) version = parsed.qoderwork;
			break;
		} catch {}
	}
	return {
		"X-QwenWork-Version": version,
		"X-QwenWork-Release-Version": version,
		"X-QwenWork-Build": version,
		"X-QwenWork-Platform": "Windows",
		"X-QwenWork-Arch": process.arch === "ia32" ? "x86" : "x64",
		"X-QwenWork-Channel": "release",
		"X-QwenWork-App-Mode": "standard"
	};
}

let maasCache; // { accessToken, baseUrl, expiresAtMs }
let maasInflight;

/**
 * Obtain a MaaS access token for the model gateway by minting one with the
 * user's sign-in. Cached for its TTL (2h) and refreshed shortly before it
 * expires; a 401 from upstream also forces a fresh mint.
 */
async function ensureMaasToken(force) {
	if (!force && maasCache && maasCache.expiresAtMs - Date.now() > 5 * 60_000) return maasCache;
	if (maasInflight) return maasInflight;
	maasInflight = (async () => {
		try {
			const session = await getSession(force);
			const version = await appVersionHeaders();
			const response = await fetch(MINT_URL, {
				method: "POST",
				headers: {
					...version,
					Authorization: `Bearer ${session.token}`,
					"Content-Type": "application/json",
					Accept: "application/json"
				},
				body: "{}",
				signal: AbortSignal.timeout(30_000)
			});
			if (!response.ok) {
				const text = (await response.text().catch(() => "")).trim().slice(0, 200);
				throw new Error(`Qwen Work mint rejected (${response.status})${text ? `: ${text}` : ""}`);
			}
			const minted = await response.json();
			const accessToken = typeof minted?.access_token === "string" ? minted.access_token : "";
			if (!accessToken) throw new Error("Qwen Work mint returned an empty access token");
			let baseUrl = String(minted.base_url || FALLBACK_MAAS_BASE).trim().replace(/\/+$/, "");
			if (!baseUrl.endsWith("/v1")) baseUrl += "/v1";
			const expiresAtMs = Number.isFinite(minted.expires_at_ms) && minted.expires_at_ms > 0
				? minted.expires_at_ms
				: Date.now() + (Number.isFinite(minted.ttl_ms) && minted.ttl_ms > 0 ? minted.ttl_ms : 7_200_000);
			maasCache = { accessToken, baseUrl, expiresAtMs };
			return maasCache;
		} finally {
			maasInflight = undefined;
		}
	})();
	return maasInflight;
}
//#endregion

//#region Local forwarding proxy
function startForwardingProxy() {
	const server = createServer(async (request, response) => {
		try {
			const url = request.url || "";
			if (request.method === "GET" && /\/models\/?$/.test(url)) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({
					object: "list",
					data: MODELS.map((model) => ({ id: model.id, object: "model", owned_by: PROVIDER }))
				}));
				return;
			}
			if (request.method !== "POST" || !/\/chat\/completions\/?$/.test(url)) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "not found" } }));
				return;
			}
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const body = Buffer.concat(chunks).toString("utf8");

			const dispatch = async (force) => {
				const token = await ensureMaasToken(force);
				return fetch(`${token.baseUrl}/chat/completions`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token.accessToken}`, "content-type": "application/json" },
					body
				});
			};
			let upstream = await dispatch(false);
			if (upstream.status === 401 || upstream.status === 403) {
				await upstream.body?.cancel().catch(() => {});
				upstream = await dispatch(true);
			}
			response.writeHead(upstream.status, {
				"content-type": upstream.headers.get("content-type") || "application/json"
			});
			if (upstream.body) Readable.fromWeb(upstream.body).pipe(response);
			else response.end();
		} catch (error) {
			if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `qwenwork-connect proxy: ${error?.message || error}` } }));
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}
//#endregion

//#region pi-ai provider assembly
function buildProvider(baseUrl) {
	const piModels = MODELS.map((model) => ({
		id: model.id,
		name: model.name,
		api: "openai-completions",
		provider: PROVIDER,
		baseUrl,
		input: model.input,
		cost: NO_COST,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: false
	}));
	return {
		...createProvider({
			id: PROVIDER,
			name: DISPLAY_NAME,
			auth: { apiKey: { name: "Qwen Work local proxy", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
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
		resolveApiKey: async () => "local",
		// Several Qwen Work models advertise image input, so the pi-ai conversion
		// path needs the harness's durable attachment service. Without it, any
		// request whose history already carries an image (e.g. after switching to a
		// qwenwork model inside a conversation that has images) fails before
		// dispatch with "pi-ai image input requires the durable attachment service".
		resolveAttachments: () => ctx.get("attachments"),
		resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
			attachments,
			(hostPath) => ctx.get("fs")?.processPathFromHostPath(hostPath),
			ref
		)
	});
}
//#endregion

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
	let provider = buildProvider("http://127.0.0.1:0/v1");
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
			provider = buildProvider(`http://127.0.0.1:${proxy.port}/v1`);
			// Warm the credential path so a broken sign-in shows up in the log early.
			void ensureMaasToken(false).catch(() => {});
		} catch {}
	})();

	ctx.effect(() => () => {
		releaseDirectory();
		releaseAdapter();
		if (proxy) proxy.server.close();
	});
}