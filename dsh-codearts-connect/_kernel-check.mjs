// _kernel-check.mjs — 脱离 DSH 的自检脚本，复现 dsh-codearts-connect 的完整链路
//   内核发现 → /v1/init 取凭证 → SDK-HMAC-SHA256 签名 → 调用 chat/completions
// 用法：node _kernel-check.mjs [模型id]   （默认 glm-5.3）
//
// 注意：签名与探测逻辑在此处刻意内联复制（而非 import ./index.js），
// 因为 index.js 依赖 @earendil-works/pi-ai 等 DSH profile 内才有的包，
// 单独用 node 运行会解析失败。修改 index.js 的签名/探测逻辑时请同步本文件。
import { execFile } from "node:child_process";
import { createHmac, createHash } from "node:crypto";

const KERNEL_PROVIDER_ID = "inferhub-provider";
const PROBE_MS = 3000;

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

const exec = (cmd, args) => new Promise((res) => execFile(cmd, args, { windowsHide: true }, (e, so) => res(e ? "" : so)));

const out = await exec("netstat", ["-ano", "-p", "TCP"]);
const ports = new Map();
for (const line of out.split("\n")) {
	const m = line.match(/^\s*TCP\s+(127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
	if (m) { const p = Number(m[2]); if (!ports.has(p)) ports.set(p, Number(m[3])); }
}
const task = await exec("tasklist", ["/fo", "csv", "/nh"]);
const nameOf = new Map();
for (const line of task.split("\n")) {
	const m = line.match(/^"([^"]+)","(\d+)"/);
	if (m) nameOf.set(Number(m[2]), m[1]);
}
console.log(`LISTENING 端口(含0.0.0.0) 共 ${ports.size} 个`);

async function probe(port) {
	const t0 = Date.now();
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/provider`, { signal: AbortSignal.timeout(PROBE_MS) });
		const text = await res.text();
		return { port, pid: ports.get(port), proc: nameOf.get(ports.get(port)), ms: Date.now() - t0, status: res.status, hit: text.includes(KERNEL_PROVIDER_ID) };
	} catch (e) {
		return { port, pid: ports.get(port), proc: nameOf.get(ports.get(port)), ms: Date.now() - t0, err: (e?.cause?.code || e?.name) };
	}
}
const results = await Promise.all([...ports.keys()].map(probe));
const hits = results.filter((r) => r.hit);
console.log(`命中 inferhub-provider: ${hits.length} 个端口`);
for (const r of hits) console.log("HIT  " + JSON.stringify(r));
if (hits.length === 0) {
	console.log("--- 全部探测结果 ---");
	for (const r of results.sort((a, b) => a.port - b.port)) console.log(JSON.stringify(r));
	process.exit(0);
}

const port = hits[0].port;
console.log(`\nkernel 端口 ${port}，执行 /v1/init`);
const init = await (await fetch(`http://127.0.0.1:${port}/v1/init`, { signal: AbortSignal.timeout(8000) })).json();
const ui = init.userInfo || {};
const base = String(init.inferhubBaseUrl || "").split(",")[0].replace(/\/+$/, "");
console.log("inferhubBaseUrl:", base || "(空)");
console.log("ak:", String(ui.accessKeyId || "").slice(0, 6) + "***", "| sk:", ui.secretAccessKey ? "有" : "无", "| token:", ui.accessToken ? "有" : "无");
if (!ui.accessKeyId || !ui.secretAccessKey) { console.log("!! kernel 无登录凭证"); process.exit(0); }

const model = process.argv[2] || "glm-5.3";
const body = JSON.stringify({ model, messages: [{ role: "user", content: "回复ok" }], stream: false });
const target = base + "/chat/completions";
const t0 = Date.now();
try {
	const res = await fetch(target, {
		method: "POST",
		headers: signHeaders({ method: "POST", url: target, body, ak: ui.accessKeyId, sk: ui.secretAccessKey, securityToken: ui.accessToken }),
		body,
		signal: AbortSignal.timeout(90000)
	});
	const text = await res.text();
	console.log(`\nchat/completions(model=${model}): HTTP ${res.status} 耗时 ${Date.now() - t0}ms`);
	console.log(text.slice(0, 600));
} catch (e) {
	console.log(`\nchat/completions 失败(${Date.now() - t0}ms): ${e?.cause?.code || e?.name || e?.message || e}`);
}
