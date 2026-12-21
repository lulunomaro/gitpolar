# CLAUDE.md — Gitpolar 跨开发者 AI 协同指南

请首先完整阅读并严格遵循本仓库根目录下的 [`AGENTS.md`](AGENTS.md)。

## 核心自动执行要求（Web 与 App 跨开发者同步）

1. **禁止依赖本机私有 `.md`**：所有「网页端已上线、App 暂未同步」的功能契约统一沉淀在仓库 [`config/app-sync-backlog.json`](config/app-sync-backlog.json) 与线上远程 MCP 端点 `POST /mcp/dev-sync`（管理后台 `/admin/#app-sync` 仅对站点管理员显示）。
2. **开发或维护 App 时主动检查并实现**：
   - 若已配置 `gitpolar-dev-sync` MCP，先调用 `dev_sync_list_features({ status: "unsynced" })`；否则直接读取 `config/app-sync-backlog.json` 中 `status` 为 `pending_app` / `in_progress` 的条目。
   - 主动向开发者汇报未同步功能；开始实现前调用 `dev_sync_claim_feature` 认领避免多人 AI 重复开发；严格按条目中的 `apiContract`、`webFiles`、`appSyncChecklist` 补齐适配、解除 `GitpolarAndroid` UA 临时限制并通过测试，完成后调用 `dev_sync_complete_feature` 并更新 `config/app-sync-backlog.json` 为 `"synced"`。
3. **只升级 Web 暂不同步 App 时强制登记**：
   - 必须在同一提交内将新功能契约与 App 适配清单写入 `config/app-sync-backlog.json`（已连接 MCP 时同步调用 `dev_sync_register_feature`）。
