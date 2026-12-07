# DSH Trae Connect — 可行性勘察报告（2026-12-03）

## 结论

**未开发 `dsh-trae-connect`。** 在合规路径内，Trae CN 没有可用于 DSH 的推理接入点。继续只能是逆向/伪造官方客户端（有封号风险），已停止。

用户确认：不是/不确定 TRAE 企业版旗舰版 → 官方 CLI 2.0 不可用。

## 已完成的勘察

### 安装与进程
- 安装目录 `E:\llm-agent\trae\Trae CN`（不是 `E:\llm-agent\zcode`，后者是 ZCode 4.1.2，无进程运行）。
- 主程序 `Trae CN.exe` 1.107.1，原生 AI 进程为 `modules/ai-agent`（`ai_agent.dll` 278MB、`harness.dll` 337MB），经 `start.bat` 以 `ai-agent.exe` 启动；`meta.json` 声明落地端口 40005（当前没有该进程监听）。
- 本地监听端口：17788 = `SupabaseOAuthLocalServer`（OAuth 回调，仅 404）；34853 = Electron 内部 WebSocket（`ahaServer` / `@aha-kit/rpc`），非推理服务。

### 模型目录（可读）
`%APPDATA%\Trae CN\User\globalStorage\state.vscdb` 的 `ItemTable` 键
`4057634065093305:AI.agent.model.model_list_map`（179KB）给出约 22 个模型：
Kuka-T、Doubao-Seed-2.1-Turbo/Pro/Evolving/Code、glm-5.4/5.3-flash/5.3、
deepseek-v4.1-flash、DeepSeek-V4-Pro-Official、kimi-k3.1-pro/k3、
mimo-v2.6-flash/pro、minimax-m3.1-flash/m3、step-5-preview、qwen4-max/3.8-flash/3.8-max。
所有模型 `use_remote_service: true`，`provider/ak/sk/base_url` 均为空。

### 官方客户端推理链（纯观察，未注入）
用户手动在 Trae 完成一次对话后，只读日志 `%APPDATA%\Trae CN\logs\20261203T160506\Modular\ai-agent_0_1796285109062_stdout.log` 显示：
- IPC 路由：`lite/*`（会话）、`model/model_list*`、`workflow/start`、`llm_utils_chat` 等；
- 上游：`https://trae-api-cn.mchost.guru/api/agent/v3/workflow/start`、`/api/agent/v3/llm_utils_chat`、`/api/ide/v1/batch_get_detail_param`；
- 请求头（日志 curl 样例）：`authorization`、`x-ide-token` 均 `<redacted>`，另有 `x-app-id`、`x-machine-id`、`x-device-id`、`x-harness: 1`、`user-agent: TraeClient/TTNet`、`x-user-region: CN`、`x-app-version: 3.4.28` 等约 24 个头。

### 官方能力调查
- 官方文档 sitemap：https://docs.trae.cn/sitemap.xml
- 自定义模型（方向相反，是把别的模型接进 Trae）：https://docs.trae.cn/ide_custom-models
- TRAE CLI 2.0：提供 `traecli exec --json`、`acp serve`、`mcp-server`、`login --with-trae-pat`；但**仅企业版旗舰版可用**：https://docs.trae.cn/cli_about-trae-code-cli-2
- CLI 参数：https://docs.trae.cn/cli_command-line-parameters
- ACP：https://docs.trae.cn/cli_agent-client-protocol
- 环境变量 `TRAECLI_PERSONAL_ACCESS_TOKEN`：https://docs.trae.cn/cli_environment-variables
- 本机未安装 traecli，PATH 无 PAT，账号证据显示 `account_default` 默认配置。

## 为什么停在这里
- 授权令牌（`authorization` / `x-ide-token`）由原生进程内部生成并脱敏，本地明文配置中没有；扫描用户数据只发现图标数据误报，未发现真实令牌。
- 要复刻推理就必须逆向原生 DLL 的令牌/设备指纹生成，或伪造内部 `@aha-kit/rpc` IPC——与 PhanthyWork 被客服警告的"非官方客户端"同类，账号风险不可接受。
- 用户授权的是"安全、单次、可记录"的模拟，不授权暴力脚本；而这里连一个可安全调用的最小入口都不存在，因此没有发出任何推理请求，也没有写插件。

## 本轮网络请求清单
- web_fetch 官方文档（公开页面，无账号凭据）：docs.trae.cn 若干页、docs.meoo.com 若干页。
- 本地端口只读指纹：17788/34853 各 3 个只读 GET/POST（无鉴权、无推理）。
- 未向 `trae-api-cn.mchost.guru` 发送任何请求；未逆向签名、未读取/复制令牌、未发送聊天内容。

## 后续可行方案
1. 若确认有 TRAE 企业版旗舰版：安装 CLI 2.0、`traecli login --with-trae-pat`，插件通过 `traecli exec --json` 或 ACP 接入（厂商支持路径）。
2. 向 Trae 官方申请类似 Meoo Open API 的第三方接口/API Key。
3. 若以上都没有，接受本插件不可行，转向 zcode。

## 清理
临时诊断脚本 `_trae-*.py/.cjs/.mjs`、`%TEMP%\_trae_state.vscdb` 应删除；工作区只保留正式插件目录。
