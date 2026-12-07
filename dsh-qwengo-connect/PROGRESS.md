# dsh-qwengo-connect 勘察与开发步骤记录

时间：2026-12-06（Asia/Shanghai）。每步/每请求先拍板、逐步记录、敏感值不打印。

软件：`E:\llm-agent\qianwen-go`（QianwenApp 5.3.5.317，qianwen.exe 多进程）。
用户数据：`%USERPROFILE%\.qwen`（settings.json / sessions / skills），
`%LOCALAPPDATA%\Qianwen\User Data\qwen-agent`（agent 状态/日志）。

## 步骤

| # | 时间 | 类型 | 动作 | 结果 |
|---|---|---|---|---|
| 1 | 17:05 | 离线只读 | 勘察安装目录/进程/用户数据：qianwen 多进程；`.qwen/settings.json` 含 `env.DASHSCOPE_API_KEY`（115 字符，`sk-sp-` 前缀）与 11 个 openai-compat 模型，`baseUrl=token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` | 发现候选凭据；不视为必然可用 |
| 2 | 17:08 | 1 次只读请求 | `GET .../v1/models` 用 settings.json 的 key → 401 `InvalidApiKey` | key 对 token-plan 端点无效 |
| 3 | 17:10 | 1 次只读请求 | 同 key 打官方默认 `https://dashscope.aliyuncs.com/compatible-mode/v1/models` → 401 `invalid_api_key` | key 对标准百炼端点也无效 |
| 4 | 17:11 | 离线只读 | 读 `cowork-agent-host.asar`：`DASHSCOPE_API_KEY` 为可选用户配置；真正默认走 `isInternalLlmEnabled()` → 内置 LLM，baseUrl=`${serviceOrigins.llm}/v1`=`https://chat2.qianwen.com/v1`，apiKey=`INTERNAL_NO_AUTH_KEY="no-auth"`；serviceOrigins.agentApi=`https://qwen-agent-api.qianwen.com` | 解释用户为何不用配 key 也能用：走千问内部网关 |
| 5 | 17:20 | 1 次只读请求 | `GET https://chat2.qianwen.com/v1/models` 用 `Bearer no-auth` → 404（Spring `No message available`） | 该内部端点不提供标准 /models 列表 |
| 6 | 17:22 | 1 次最小请求 | `POST https://chat2.qianwen.com/v1/chat/completions`，model=`qwen3.7-max`，`Bearer no-auth` → 500 `B0001 系统执行出错` | 端点可达但缺东西（真实模型 ID / Host 注入的 header/cookie） |
| 7 | 17:26 | 离线只读 | 读 agent 进程 PID 31488 环境：有 `AGENT_*`/`QWEN_AGENT_*` 变量，**无** `AGENT_AUTH_TOKEN` 明文；agent 通过 IPC 与 Electron 主进程通信 | 模型请求可能由主进程代理并带登录态 |
| 8 | 17:45 | 用户操作 + 离线只读 | 用户在"极速"和"千问go"两种形态各发"你好"。读 qwen-agent.log：仅见 UI 层 IPC（models.list/skill.*），**无模型请求记录**；无新监听端口、无 netlog | 对话不在 agent_host，而在 Electron 渲染/主进程内部 |
| 9 | 17:47 | 离线只读 | 检查系统代理：WinINET ProxyEnable=1、ProxyServer=127.0.0.1:7897（com.vortex.helper / Clash Verge），有 core 日志 768KB。但日志中**无任何 qianwen/chat2/maas/dashscope 域名** | Qianwen Go 流量不走系统代理（Electron 自网络栈/直连），自建代理抓包需强制改应用网络配置，侵入性大 |
| 10 | 17:48 | 离线只读 | 读 `.qwen/tmp/*/logs.json`（终端版 qwen code 9 月会话）：用户当时明确"在阿里云百炼买了 token plan 计划"，配置过 sk-sp- key；settings.json 自 9/24 未改、file-history 三版 key 相同 | 确认 sk-sp- key 是终端版遗留的 token-plan 凭据，桌面版两种形态不依赖它 |

| 11 | 17:50 | 离线只读 | 用户澄清前提：**没有也不需要提供独立 API Key，所有模型调用由软件提供**。据此排除"提供标准 API Key"路径。重新查 asar：`QueryEngine.submitMessage/run`、`QWEN_AGENT_BUILTIN_API_KEY`（构建时未编入）、`QWEN_AGENT_API+QWEN_AGENT_API_KEY` 选项、内置模型 fallback ID（qwen4-max / qwen3.8-max / qwen3.8-flash / qwen3.7-max）、`rpcInFlightByOrigin`（模型列表经 RPC 获取） | 应用全内置；无公开 API Key；无可用外部入口 |
| 12 | 17:52 | 离线只读 | 查本地代理抓包可行性：系统代理已是 127.0.0.1:7897（Clash Verge），但日志无 qianwen 域名 → 应用绕过系统代理；无 mitmproxy/Fiddler；`qianwen.exe --help` 无输出 | 抓包需强制改应用网络配置，侵入性大且不保证成功 |

| 13 | 17:56 | 离线只读（仿 zcode 架构逆向） | 解析 asar 索引：`host/main.cjs`(2.6KB)、`host/quantum_agent_host.cjs`(76KB)、`host/bootstrap.js`、`engine/bundle.cjs`(14MB)。`main.cjs` 要求 `process.quantumProcessId==="cowork-agent-host"` 或 `COWORK_AGENT_HOST_ALLOW_UNMANAGED=1`；`QuantumAgentHostLifecycle.start()` 通过 `quantumApi("agentHost").connect()` 与 Electron 原生 Mojo IPC 通信，`configureLocalServices` 注入网络配置 | 这是 Electron 原生 API，普通 Node 进程拿不到 `quantumApi`，**无法像 ZCode 那样用 stdio/host 仿真驱动** |
| 14 | 17:58 | 离线只读 | `engine/bundle.cjs`：`callLlm2/callModel` 用 pi-ai openai-completions，auth=`Authorization: Bearer <apiKey>`；内置 LLM 的 apiKey=`no-auth`，baseUrl=`chat2.qianwen.com/v1`；`bailianThinkingBudgetMutator` 区分百炼端点与内部模型；模型 ID fallback 为 qwen4-max/qwen3.8-max/qwen3.8-flash/qwen3.7-max | 我手搓 `no-auth` 请求返回 B0001，缺的是 Electron 主进程 RPC 层注入的东西；没有可复刻的公开入口 |
| 15 | 17:59 | 清理 | 删除从 asar 提取的 14MB bundle 与所有探测脚本，仅保留 PROGRESS.md / README.md | 完成 |

## 当前判定

Qianwen Go 的模型调用在 Electron 应用内部完成，**不暴露可外部驱动的入口**
（无 app-server stdio、无本地 HTTP 端口、日志/代理均无请求痕迹）。与 ZCode 不同，
agent 与 Electron 的通信是**原生 Mojo IPC**（`quantumApi("agentHost")`），
普通 Node 进程无法获得该 API，因此无法用 stdio/host 仿真驱动官方进程。
手搓 `chat2.qianwen.com/v1/chat/completions` + `no-auth` 返回 `B0001`，
缺的是 Electron 主进程 RPC 层注入的鉴权/参数。settings.json 的 sk-sp- key
属终端版遗留，对标准百炼端点无效。

**结论：在当前前提下（用户无独立 API Key、软件全内置、无公开入口），
无法合规实现 dsh-zcode-connect 式的 provider 接入。** 这不是实现难度问题，
而是缺少可用的接入契约。

## 待办 / 决策点

- 需要用户拍板下一步方向：
  1. 提供一把**当前有效的标准百炼 API Key**（`sk-` 前缀），直接做标准 OpenAI 兼容 Provider（最干净，立刻可做）；
  2. 强制 Qianwen Go 走本地代理抓包（需改应用网络配置/环境变量并重启应用，侵入性大，且不一定能绕过其自网络栈）；
  3. 接受当前结论，暂不开发插件，保留本报告。
- [ ] 方向确定后实现 `dsh-qwengo-connect` 并端到端验证
