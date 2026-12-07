# dsh-trae-connect · 实现（无插件，仅勘察结论）

**本目录没有可安装的插件。** 结论：Trae CN 在合规路径内没有可用于 DSH 的推理接入点。

## 1. 结论

- 无公开推理 API / API Key。
- 官方 CLI 2.0 **仅企业旗舰版可用**，本机未安装，用户不确定是否具备资格。
- 推理请求的 `authorization` / `x-ide-token` 由**原生 DLL** 内部生成且日志脱敏，
  本地明文配置里没有。
- 复刻需逆向原生 DLL 或伪造内部 `@aha-kit/rpc` IPC → 高风险非官方路径，**已停止**。

## 2. 已完成的勘察

| 项 | 结果 |
| --- | --- |
| 安装目录 | `E:\llm-agent\trae\Trae CN`（1.107.1） |
| 原生 AI 进程 | `modules/ai-agent`（`ai_agent.dll` 278MB、`harness.dll` 337MB），`start.bat` 启动 |
| 声称端口 | `meta.json` 声明 40005（当前无监听） |
| 实际监听 | 17788=`SupabaseOAuthLocalServer`(仅 404)；34853=Electron 内部 WS(`ahaServer`/`@aha-kit/rpc`)，非推理服务 |
| 模型目录 | `%APPDATA%\Trae CN\User\globalStorage\state.vscdb` 的 `AI.agent.model.model_list_map`，约 22 个模型（可读） |

## 3. 为什么不接

| 模式 | Trae 是否具备 |
| --- | --- |
| A 官方 API | ✗ |
| B 本地代理端口 | ✗（无推理端口） |
| C kernel 下发凭据 | ✗ |
| D 明文签名密钥 | ✗（DLL 内部、日志脱敏） |
| E mint 端点 | ✗ |
| F stdio server | ✗（CLI 仅企业版） |
| G 网页会话 | ✗（桌面 IDE，非网页对话） |

## 4. 关键文件

| 文件 | 说明 |
| --- | --- |
| `FEASIBILITY.md` | 完整勘察报告 |
| `README.md` | 本结论摘要 |

## 5. 触发条件（何时可重启此项目）

- 取得 Trae 企业旗舰版资格 → 官方 CLI 2.0 可用 → 走模式 F。
- 或厂商开放推理 API → 走模式 A。
