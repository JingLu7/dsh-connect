# DSH Trae Connect — 勘察产物目录

本目录目前**只包含可行性勘察报告，没有可安装的插件**。

原因：Trae CN（安装在 `E:\llm-agent\trae`）没有合规的第三方推理接入点：
- 没有公开的推理 API / API Key；
- 官方 CLI 2.0 仅企业版旗舰版可用，本机未安装、用户不确定是否具备资格；
- 推理请求的 `authorization` / `x-ide-token` 由原生 DLL 内部生成且日志脱敏，本地明文配置里没有；
- 复刻需要逆向原生 DLL 或伪造内部 `@aha-kit/rpc` IPC，属于高风险非官方客户端路径，已停止。

详见 [FEASIBILITY.md](FEASIBILITY.md)。若日后取得企业旗舰版资格或厂商开放的 API，再在此目录实现插件。
