# 成功 connect 插件实现对照 × 千问 Go 差异分析

2026-12-06。纯离线只读分析：本仓库 6 个已完成插件 + 社区成熟插件
`dsh-connect-workbuddy`（v5.36.0，LaoDing，MIT）源码/文档。

## 一、各插件的鉴权实现（按"谁产生鉴权材料"分类）

| 插件 | 凭据来源 | 请求鉴权 | 设备签名问题的解法 |
| --- | --- | --- | --- |
| **dsh-meoo-connect** | 用户在 Meoo 设置页创建的官方 API Key（`meoo_ak_`） | 官方 Open API `Bearer` | 无需设备签名（厂商公开 API） |
| **dsh-baidu-connect** | 无需读取——发现 DuMate **应用自己的本地代理端口**（per-account 配置目录） | `Bearer nokey` 打本地代理，**真实鉴权由官方进程附加** | 官方本地进程代签 |
| **dsh-codearts-connect** | 应用本地 kernel `/v1/init` 返回 AK/SK/token | 插件用拿到的 SK 做标准 `SDK-HMAC-SHA256` 云签名 | 无设备证明；密钥是应用主动交付的 |
| **dsh-monkeyCode-connect** | 应用 `settings.json` 里的签名 secret | 插件对 prompt 做 HMAC-SHA256（`x-ohmyagent-signature`） | 算法简单且密钥明文在本地配置 |
| **dsh-qwenWork-connect** | OSCrypt(DPAPI) 解密应用 `auth-v2.dat` 得 OAuth token | 用登录态向官方 `gateway.qwenwork.cn/api/desktop-sessions` **mint 短期 MaaS token**，再打 MaaS 网关 | 官方 mint 端点把登录态换成 API 凭据，无需设备签名 |
| **dsh-zcode-connect** | 应用 enc:v2 凭据（Windows 凭据管理器密钥） | **驱动官方 CLI**（`app-server --stdio` NDJSON 双向 RPC + Host 环境/account 注入），模型请求由官方进程发出 | 官方进程自己完成全部鉴权 |
| **dsh-connect-workbuddy**（社区） | ① 扫描桌面端 auth 文件/自有 OAuth 登录（`/v2/plugin`），统一凭据库（jsonl per region，at-rest 加密）② 401 时刷新一次 | 网关 `copilot.tencent.com` 只要求 `Authorization: Bearer accessToken` + 会话头三件套（X-Conversation-ID 等） | **关键：不逆向图灵盾（Turing Shield）算法**——发现本机桌面端安装目录里的 `resources\app.asar.unpacked\native\turing-sdk\turing_sdk.node`+`TuringShieldSDK.dll`，在**隔离子进程**里加载厂商自己的 SDK，调它的公开 N-API（`configure`/`fetchDeviceToken`）拿**真实设备 token**，作为 `X-Device-Token` 附上；TTL 自动刷新；没装桌面端则降级不发设备头 |

## 二、共同原则（为什么它们能成）

1. **从不伪造厂商密码学**。要么用官方 API/Key，要么复用应用自己交付/可刷新的凭据，
   要么让官方进程/官方 SDK 自己产生鉴权材料。
2. **鉴权材料的"产生面"必须存在且可调用**：
   - meoo：公开 API；
   - baidu/zcode：官方本地进程（代理端口 / stdio server）；
   - codearts/monkeycode：应用明文交付的密钥 + 简单标准算法；
   - qwenwork：官方 mint 端点；
   - **workbuddy：厂商随桌面端分发的、带公开接口的原生 SDK 文件**（.node）。
3. workbuddy 的工程细节值得照抄：子进程隔离（加载失败/无 cancel/探测宿主环境三个理由）、
   看门狗双层超时、stdout 单行 JSON 协议、token 不落日志、缺 SDK 显式降级、
   设备身份分档（Real=真 SDK / Virtual=本地盐派生）且互斥。

## 三、千问 Go 与它们的结构性差异

| 成功路径 | 千问 Go 是否具备 | 证据 |
| --- | --- | --- |
| 官方开放 API/Key（meoo） | ✗ 用户无独立 Key，全内置 | 用户确认 + settings.json 的 sk-sp- 是终端版遗留 |
| 应用本地代理端口（baidu） | ✗ 无任何监听端口 | Get-NetTCPConnection 全查过 |
| 本地 kernel 交付密钥（codearts/monkeycode） | ✗ 凭据在 Chromium cookies/原生账户管理器，签名密钥不明文 | qianwen.dll 逆向 |
| 官方 mint 端点（qwenwork） | ？未找到等价物（`userver.upaas.qianwen.com/login` 疑似会话服务，未验证） | 抓包 |
| 官方 stdio server（zcode） | ✗ agent 走 Electron 原生 Mojo IPC（quantumApi），外部进程拿不到 | asar 逆向 |
| **厂商可调用 SDK 文件（workbuddy）** | **✗ 全安装目录无任何 .node N-API 模块**；Baxia/SecurityGuard 以 `SecurityGuardSDK64.dll`/`AliSafe*.dll` 存在，但被单体 `qianwen.dll`(333MB) 内部加载，无公开桥 | 文件扫描 + DLL 字符串 |
| 请求鉴权形态 | 逐请求签名（`kps_wg`/`sign_wg`/`_sign`/`ut` 查询参数；agent 侧 `pctb-x-sign` Baxia 头），**不是** workbuddy 那种"Bearer + 一枚设备 token 头" | MITM 抓包 |

## 四、抓包带来的新认识（此前被忽略）

**"极速"模式 = 公网站点 www.qianwen.com 跑在 WebView 里**：
抓到的 chat2-api 请求全部 `Origin: https://www.qianwen.com`、`chat_client=h5`、
标准 Chromium UA。也就是说：

- 极速模式的"官方客户端"就是**千问网页版本身**；签名参数（ut/kps_wg/sign_wg/_sign）
  由**网页前端 JS**（公开可得的 web 代码）生成，登录态是浏览器 cookies——
  不是原生 DLL 里的 Baxia（那是 Go/agent 模式的 `pctb-x-sign`）。
- 这与本 profile 已有的 **xiaohongshu MCP**（驱动已登录网页会话）是同一形态。
  按全局约定，网页操作走 **browser-skill**：让用户在 Chrome 登录 qianwen.com，
  插件经 bsk 驱动真实页面发消息——所有签名由真实页面 JS 自己生成，
  等价于 baidu/zcode 的"让官方客户端自己发请求"，零伪造。
- 另一条（灰区，需单独授权）：提取网页前端的签名 JS 函数 + 登录 cookie 复放
  web API。比逆向原生 Baxia 可行得多，但仍是复放 web 内部协议。

## 五、结论

- 之前"无解"的判断只对 **Go/agent 模式**成立（Baxia 原生签名、无调用面）。
- **极速模式存在与成功插件同构的路径**：官方网页客户端 + 用户登录态，
  经 browser-skill 驱动（xiaohongshu 先例），或（需授权）复放 web 签名 JS。
- workbuddy 的最大启示：**先找"厂商自己交付的可调用鉴权面"，而不是逆向算法**。
  千问 Go 的这个面在 web 层，不在 native 层。
