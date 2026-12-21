# Gitpolar 跨开发者 AI 协同约定（AGENTS.md）

本文件随 Git 仓库同步至所有开发者的工作环境，供 **OpenAI Codex、Google Antigravity、Claude Code、Cursor、Windsurf、OpenCode** 等 AI 编程助手自动读取。严禁仅依赖个人电脑本机的私有 `.md` 记录跨端同步待办。

---

## 1. Web 先行升级 · App 待同步功能的跨开发者 AI 自动闭环（最高优先级）

Gitpolar 同时维护网页端（Node.js + 原生 ES Module 前端）与移动端客户端（`apps/android` 及后续移动端能力）。当某项功能先在网页端上线、暂未同步至 App 时，采用**「线上远程 MCP（`/mcp/dev-sync`） + 仓库契约清单（`config/app-sync-backlog.json`）」**双轨机制，并在管理后台 `/admin/#app-sync` **仅向站点管理员**可视化展示。

### 规则 A：主动发现并主动编写未同步的 App 功能（每次涉及 App / 移动端 / 全栈同步时必做）

当开发者要求你「同步 App」「更新客户端」「检查有哪些功能没同步给 App」、修改 `apps/` 目录，或开启 App 迭代会话时，**无需等待人类逐条口述需求，必须第一步主动执行以下检查**：

1. **优先查询线上远程 MCP（若当前 AI 客户端已配置 `gitpolar-dev-sync`）**：
   - 调用 `dev_sync_list_features({ status: "unsynced" })`，实时获取线上所有 `pending_app`（未同步）与 `in_progress`（他人同步中）的功能清单、后端 API 契约（`apiContract`）、参考源码文件（`webFiles`）与适配检查项（`appSyncChecklist`）。
2. **零配置仓库兜底（未配置远程 MCP 时自动回退，必读）**：
   - 直接读取本仓库 [`config/app-sync-backlog.json`](config/app-sync-backlog.json)，筛选 `status` 为 `"pending_app"` 或 `"in_progress"` 的条目。
3. **认领防撞车与主动实现**：
   - 发现待同步项后，主动向当前开发者列出待同步功能摘要；当开始编写某项 App 同步功能时：
     - 若已连接 `gitpolar-dev-sync` MCP，**先调用 `dev_sync_claim_feature({ id, agentLabel })`** 将线上状态置为 `in_progress`，防止另一位开发者的 AI 在不同分支重复编写同一功能；
     - 严格依据该条目的 `apiContract`、`webFiles` 与 `appSyncChecklist` 完成移动端/WebView 交互适配，移除前端或后端针对 `GitpolarAndroid` UA 的临时屏蔽逻辑，并补齐自动化测试；
     - 验证通过后，将 `config/app-sync-backlog.json` 中对应条目的 `status` 更新为 `"synced"`（填写 `syncedAppVersion` 与 `updatedAt`），若已连接 MCP 则同步调用 `dev_sync_complete_feature({ id, syncedAppVersion, note })`。

### 规则 B：仅升级网页端、暂不同步 App 时的强制登记（严禁漏记）

凡是新增或升级网页端功能且明确「App 先不同步 / 暂不发新 APK」时，AI **必须在同一次代码改动中**：

1. 按要求做好网页端与 App 端的边界隔离（例如在前端按 `GitpolarAndroid/` User-Agent 或 `window.GitpolarAndroid` 隐藏/提示未同步入口，必要时在后端校验 `User-Agent`）；
2. 在 [`config/app-sync-backlog.json`](config/app-sync-backlog.json) 的 `features` 数组中新增或更新一条 `status: "pending_app"` 记录，完整写清：
   - `id`、`module`、`moduleLabel`、`title`、`priority`
   - `summary`（改了什么、当前对 App 做了哪些临时屏蔽）
   - `apiContract`（精确的 API 路由、请求参数、返回字段与状态码，方便另一位开发者的 AI 直接照单实现）
   - `webFiles`（涉及的前后端相对路径）
   - `appSyncChecklist`（App 端同步时需要完成的具体步骤）
3. 若当前环境已连接 `gitpolar-dev-sync` MCP，同时调用 `dev_sync_register_feature` 将条目实时推送至线上管理后台 `/admin/#app-sync`。

---

## 2. 如何接入跨开发者远程协同 MCP（`/mcp/dev-sync`）

站点管理员可在 `/admin/#app-sync` 页面（或在服务端运行 `node scripts/manage-app-sync-mcp-token.mjs create --user <username> --name "<开发者AI>"`）为每位开发者签发一枚物理隔离的 `gpd_mcp_` 令牌（仅能访问 `/mcp/dev-sync`，绝不具备 Git 仓库或管理后台权限）。

在 Codex / Claude Code / Cursor / Antigravity 的 MCP 配置中加入（注意：**切勿将真实明文令牌提交进 Git 仓库**）：

```json
{
  "mcpServers": {
    "gitpolar-dev-sync": {
      "url": "https://work.polarbearplan.cn/mcp/dev-sync",
      "headers": {
        "Authorization": "Bearer gpd_mcp_YOUR_DEVELOPER_TOKEN"
      }
    }
  }
}
```

---

## 3. 工程关键约定与测试验证

- **权限边界**：`/admin/#app-sync` 与 `/api/admin/app-sync*` 严格仅限站点完整管理员（`users.role === 'admin'`）可见与访问；普通成员、组长、外部代理账号与北理学习队员账号均无权查看（`403`）。
- **Android 客户端架构**：位于 `apps/android`（包名 `cn.polarbearplan.gitpolar`），WebView User-Agent 固定附加 `GitpolarAndroid/<versionName>` 并注入 `window.GitpolarAndroid` 桥接对象；发布清单位于 `apps/android/releases/latest.json`。除非用户明确要求打包新 APK，否则不要擅自改写 `latest.json` 或生成未签名测试包覆盖发布包。
- **测试命令**：提交前使用 Node 内置测试运行器验证相关测试，例如：
  - `node --test tests/exams.test.mjs`
  - `node --test tests/app-sync.test.mjs`
  - `node --test tests/interface.test.mjs`
