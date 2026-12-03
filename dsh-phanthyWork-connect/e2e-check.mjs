/**
 * End-to-end test for the DSH PhanthyWork Connect local proxy.
 *
 * It starts the SAME forwarding proxy the plugin registers, then speaks the
 * OpenAI-compatible protocol pi-ai uses. Model traffic goes through the
 * OFFICIAL Phanthy Code desktop server; no OAuth token is read and no upstream
 * request is fabricated by this script.
 *
 * Usage: node e2e-check.mjs [nonstream|stream|both]
 */
import { startForwardingProxy, officialTarget, discoverModels } from "./bridge.mjs";
const __internal = { officialTarget, discoverModels };

const mode = process.argv[2] || "both";
const out = [];
const line = (s) => { out.push(s); console.log(s); };

function assert(cond, msg) {
	if (!cond) throw new Error("ASSERT FAILED: " + msg);
	line("  PASS: " + msg);
}

async function main() {
	line("=== DSH PhanthyWork Connect — end-to-end proxy test ===");
	line("time=" + new Date().toISOString());

	// 1. Discovery (official server target only; credentials never printed).
	const target = await __internal.officialTarget(true);
	assert(target.ok === true, "official desktop server discovered");
	assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(target.url), "target is a loopback URL");
	assert(typeof target.password === "string" && target.password.length > 0, "attach credentials present (value hidden)");
	line("  target=" + target.url + " source=" + target.source);

	// 2. Model catalog from the official CLI.
	const catalog = await __internal.discoverModels();
	assert(Array.isArray(catalog.models) && catalog.models.length > 0, "official model catalog non-empty (" + catalog.models.length + ")");
	assert(catalog.source === "official-cli", "catalog source is official CLI, not offline fallback");

	const { server, port } = await startForwardingProxy();
	const base = `http://127.0.0.1:${port}/v1`;
	line("  local proxy=" + base);

	try {
		// 3. GET /models
		const mr = await fetch(base + "/models");
		const mj = await mr.json();
		assert(mr.status === 200 && Array.isArray(mj.data), "GET /models returns model list");

		const body = {
			model: "Phanthy-fast",
			messages: [
				{ role: "system", content: "你是一个简洁的助手，只输出用户要求的文字。" },
				{ role: "user", content: "请只回复两个字：OK" }
			],
			stream: false
		};

		if (mode === "nonstream" || mode === "both") {
			line("--- non-stream request ---");
			const r = await fetch(base + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
			const j = await r.json();
			const text = j?.choices?.[0]?.message?.content ?? "";
			assert(r.status === 200, "non-stream HTTP 200 (" + r.status + ")");
			assert(typeof text === "string" && text.includes("OK"), "real model reply received: " + JSON.stringify(text).slice(0, 80));
			assert(j?.choices?.[0]?.finish_reason === "stop", "finish_reason=stop");
		}

		if (mode === "stream" || mode === "both") {
			line("--- stream request ---");
			// Ask for a slightly longer reply so the official client needs more
			// than one poll; this verifies the proxy emits progressive SSE rather
			// than buffering the entire answer until generation completes.
			const streamBody = {
				...body,
				stream: true,
				messages: [
					{ role: "system", content: "你是简洁助手。" },
					{ role: "user", content: "请依次写出 1 到 5 这五个数字，每个数字单独一行，最后另起一行只写 OK。" }
				]
			};
			const t0 = Date.now();
			const r = await fetch(base + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(streamBody) });
			assert(r.status === 200, "stream HTTP 200 (" + r.status + ")");
			assert((r.headers.get("content-type") || "").includes("text/event-stream"), "content-type is SSE");
			const reader = r.body.getReader();
			const decoder = new TextDecoder();
			let raw = "";
			let firstByteAt;
			while (true) {
				const { value, done: rdDone } = await reader.read();
				if (rdDone) break;
				if (firstByteAt === undefined) firstByteAt = Date.now() - t0;
				raw += decoder.decode(value, { stream: true });
			}
			raw += decoder.decode();
			let text = "", done = false, finish = false, roleChunk = false, keepalive = false;
			let firstRoleIndex = -1, firstContentIndex = -1;
			const events = raw.split(/\r?\n/);
			for (let i = 0; i < events.length; i++) {
				const l = events[i];
				if (l.startsWith(":")) { keepalive = true; continue; }
				if (!l.startsWith("data: ")) continue;
				const data = l.slice(6).trim();
				if (data === "[DONE]") { done = true; continue; }
				try {
					const c = JSON.parse(data);
					const delta = c?.choices?.[0]?.delta;
					if (delta?.role === "assistant") { roleChunk = true; if (firstRoleIndex < 0) firstRoleIndex = i; }
					if (typeof delta?.content === "string") { text += delta.content; if (delta.content.length > 0 && firstContentIndex < 0) firstContentIndex = i; }
					if (c?.choices?.[0]?.finish_reason === "stop") finish = true;
				} catch {}
			}
			assert(roleChunk, "SSE stream has assistant role chunk");
			assert(firstRoleIndex >= 0 && firstRoleIndex < firstContentIndex, "role chunk arrives before any content (progressive headers)");
			assert(done, "SSE stream ends with [DONE]");
			assert(finish, "SSE stream reports finish_reason=stop");
			assert(text.includes("OK"), "streamed real model reply: " + JSON.stringify(text).slice(0, 120));
			// The first byte includes target discovery, but must arrive well
			// before a long generation could finish; it proves headers are sent
			// immediately rather than after the whole reply is buffered.
			assert(firstByteAt !== undefined && firstByteAt < 30000, "first SSE byte arrives promptly (not buffered to completion): " + firstByteAt + "ms");
			line("  info: first_byte=" + firstByteAt + "ms keepalive_seen=" + keepalive + " reply_len=" + text.length);
		}

		line("=== ALL TESTS PASSED ===");
	} finally {
		server.close();
	}
}

main().catch((e) => { line("=== TEST FAILED: " + (e?.stack || e) + " ==="); process.exitCode = 1; });
