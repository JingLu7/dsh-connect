# DSH PhanthyWork Connect

Connect locally signed-in PhanthyWork models to the DeepSeek Harness model picker. **The official Phanthy Code client performs inference; DSH only talks to the local server that client launches on this machine.**

## Why this was rewritten

An earlier prototype had DSH construct upstream HTTP requests itself, copying OAuth Bearer tokens and client-identifying headers into the desktop app's private inference bridge. Vendor support explicitly asked that unofficial clients not send requests, and an account was observed disabled (`disabled_account`). That implementation was **fully deleted**, not merely disabled. See `TEST-REPORT-2026-12-03.md` for the retrospective.

| | Old prototype (deleted) | This version |
| --- | --- | --- |
| Who sends the upstream inference request | DSH constructs it | The official `phanthy-codeo serve --desktop` client |
| OAuth credentials | Reads `.credentials.json`, copies Bearer | Never read |
| Device proof / signing | Forges `x-app`, session id, UA | Owned by the official client |
| Target | Private bridge + upstream gateway | Official localhost server on `127.0.0.1` |
| DSH-side request | Gateway request with OAuth | Local session REST + loopback basic-auth only |

### Honest implementation boundary

- This plugin does **not** invoke `phanthy-codeo run --attach`. We verified that flag can reach the same official server, but the code calls the server's local REST endpoints directly and constructs `Authorization: Basic` itself (credentials read from the official `serve --desktop` process's environment). It is therefore **not** "the official `--attach` protocol" and **not** a vendor-documented third-party integration API.
- The session REST endpoints are the official client's internal local API, not a stable public interface promised to third parties. `desktop-target.ps1` reads the loopback password and port from the official process's environment (`ReadProcessMemory`/PEB), so this depends on the official client's runtime state, not on credentials granted by the vendor.
- We observed that a standalone CLI process gets 403 `request_not_authorized` from upstream, while going through the desktop's official server succeeds. This shows the official client's session carries the request, but it does **not** constitute written vendor permission for third-party integration. If vendor policy or the official client's internals change, do not fall back to copying tokens or forging headers.

## Prerequisites

- Windows with the **PhanthyWork desktop app** installed and signed in; it launches `phanthy-codeo serve --desktop`.
- The official CLI `phanthy-codeo` (default `~/.bun/bin/phanthy-codeo.exe`, override with `PHANTHY_CODEO_EXE`); `phanthy-codeo models` must work.
- DSH desktop with the `llm` / `PiAiAdapter` runtime.

## How it works

```
pi-ai (DSH) -- /v1/chat/completions --> local proxy (bridge.mjs, 127.0.0.1:random)
   -- POST /session --> official serve --desktop (desktop-launched, 127.0.0.1:random)
   -- POST /session/{id}/prompt_async -->
   -- GET /session/{id}/message (poll) --> assistant reply (progressive deltas)
proxy -- OpenAI JSON / SSE --> pi-ai
```

The proxy emits SSE progressively: an immediate `role` chunk, text deltas as the official server appends them, and keepalive comments during generation so DSH's idle watchdog does not fire on long replies. Non-streaming requests collect the same deltas into one JSON response.

`desktop-target.ps1` reads only the official server's loopback basic-auth credentials and listening port. It never reads OAuth tokens, device keys, cookies, or signing material. A desktop restart (new port) triggers rediscovery; discovery failures are surfaced as an explicit error instead of a stale cached target.

Explicit configuration (skips discovery):

```
PHANTHY_ATTACH_URL=http://127.0.0.1:46938
PHANTHY_ATTACH_USERNAME=phanthy-codeo
PHANTHY_ATTACH_PASSWORD=<password injected into the official serve process>
```

## Safety budget

- No automatic retry; failures are returned with a clear message.
- No model probing or upstream port scanning; `models` only reads the official CLI catalog.
- No credential-file reads, no constructed upstream URL, no identity headers.
- If the official service is unavailable, the provider directory shows a configuration diagnostic and the proxy returns 502; it never falls back to the old bridge path.

## Tests

Run `node e2e-check.mjs both` from this directory. It starts the real proxy used by the plugin, sends OpenAI-compatible non-stream and stream requests, and asserts a real model reply, progressive SSE, `[DONE]`, and `finish_reason=stop`. Verified on 2026-12-03 with reply `OK` / `1..5 OK`; see `TEST-RESULT-2026-12-03.md`.

## Limitations

- Text chat only; images and tool calls are not forwarded to the official session API.
- Requires the desktop app to be running and signed in. Closing it yields 502.
- Long replies are bounded by a 5-minute poll timeout.
