/**
 * DSH PhanthyWork Connect — official-client integration (DSH registration).
 *
 * Compliance boundary: this plugin never constructs a request to Phanthy's
 * upstream gateway, never reads OAuth credentials / device proofs / signing
 * keys, and never forges upstream client-identifying headers. All model traffic
 * is delegated to the OFFICIAL Phanthy Code client (`phanthy-codeo serve
 * --desktop`) that the PhanthyWork desktop app itself launches. We call that
 * official server's INTERNAL local session REST API and construct the loopback
 * `Authorization: Basic` header ourselves from credentials read out of the
 * official process. This is NOT the `phanthy-codeo run --attach` protocol and
 * NOT a vendor-documented third-party integration API; it relies on the
 * official client's local runtime state. The official client owns upstream
 * auth, device proofing and credential refresh. See bridge.mjs / README.md.
 *
 * An earlier prototype forwarded requests to the app's private inference
 * bridge while copying OAuth tokens; vendor support explicitly disallowed that
 * and the account was disabled. That code is fully removed, not quarantined.
 */

import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";

import { PROVIDER, FALLBACK_MODELS, discoverModels, startForwardingProxy } from "./bridge.mjs";

export const name = "dsh-phanthywork-connect";
export const inject = ["llm"];

const DISPLAY_NAME = "PhanthyWork";

const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() { return []; },
		async modify() { throw new Error("dsh-phanthywork-connect: no pi-ai credential lifecycle"); },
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
			auth: { apiKey: { name: "PhanthyWork official-client bridge", async resolve() { return { auth: { apiKey: "local" }, source: "config" }; } } },
			models: piModels,
			api: openAICompletionsApi()
		}),
		getModels: () => piModels
	};
}

/**
 * The adapter memoizes its snapshot by the identity of the `profiles()` Map.
 * Returning a fresh Map on every call defeats that memoization, so keep one
 * stable Map and rebuild it only when the live provider object actually
 * changes (once, after the proxy port is known).
 */
function buildAdapter(getProvider) {
	let cachedMap;
	let cachedProvider;
	return new PiAiAdapter({
		profiles: () => {
			const current = getProvider();
			if (cachedMap === undefined || cachedProvider !== current) {
				cachedProvider = current;
				cachedMap = new Map([[PROVIDER, {
					provider: PROVIDER,
					displayName: DISPLAY_NAME,
					streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
					configuredMaxTokens: new Map(),
					modelErrors: new Map(),
					...IMAGE_BUDGETS,
					piProvider: current
				}]]);
			}
			return cachedMap;
		},
		auth: INERT_AUTH,
		resolveApiKey: async () => "local"
	});
}

export function apply(ctx) {
	const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
	let provider = buildProvider("http://127.0.0.1:0/v1", FALLBACK_MODELS);
	let proxy;
	let startupError;

	const baseEntry = {
		provider: PROVIDER,
		displayName: DISPLAY_NAME,
		settingsNs,
		settingsPath: [],
		declared: true
	};

	const releaseAdapter = ctx.llm.registerAdapter([PROVIDER], buildAdapter(() => provider));
	let releaseDirectory = ctx.llm.registerConfigurableProviders([baseEntry]);

	void (async () => {
		try {
			proxy = await startForwardingProxy();
			const catalog = await discoverModels();
			provider = buildProvider(`http://127.0.0.1:${proxy.port}/v1`, catalog.models);
			// Surface an offline catalog as a configuration diagnostic instead
			// of silently presenting stale model ids as live.
			if (catalog.source === "offline-fallback") {
				releaseDirectory();
				releaseDirectory = ctx.llm.registerConfigurableProviders([{ ...baseEntry, error: catalog.error }]);
			}
		} catch (error) {
			startupError = error?.message || String(error);
			// Never swallow a failed startup: log it and expose the reason in the
			// provider directory so the model picker is not a silent dead port.
			console.error(`[dsh-phanthywork-connect] startup failed: ${startupError}`);
			releaseDirectory();
			releaseDirectory = ctx.llm.registerConfigurableProviders([{
				...baseEntry,
				error: `本地代理启动失败：${startupError}。请确认 PhanthyWork 桌面应用已启动并登录。`
			}]);
		}
	})();

	ctx.effect(() => () => {
		releaseDirectory();
		releaseAdapter();
		if (proxy) proxy.server.close();
	});
}

export const __safety = {
	mode: "official-client-local-server",
	readsOAuthCredentials: false,
	constructsUpstreamClientIdentity: false,
	constructsLocalBasicAuth: true,
	talksToUpstreamGateway: false,
	usesOfficialServerRestApi: true,
	autoRetry: false
};
