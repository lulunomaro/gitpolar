# 采购专用 MCP 接口（`/mcp/procurement`）

Gitpolar 为采购工作区开放独立的 Streamable HTTP MCP 端点（JSON-RPC 2.0，兼容协议版本 `2025-03-26` / `2024-11-05`），面向外部采购代理、内部自动化 Agent 或 AI 客户端安全接入。

## 端点与接入方式

- **端点**：`POST https://work.polarbearplan.cn/mcp/procurement`
- **认证头**：`Authorization: Bearer gpp_mcp_<token>`
- **客户端配置示例**：

```json
{
  "mcpServers": {
    "gitpolar-procurement": {
      "url": "https://work.polarbearplan.cn/mcp/procurement",
      "headers": {
        "Authorization": "Bearer gpp_mcp_YOUR_TOKEN"
      }
    }
  }
}
```

## 权限隔离保障

1. **凭据物理隔离**：
   - 专用令牌存于独立表 `procurement_mcp_tokens`（前缀 `gpp_mcp_`），仅保存 SHA-256 哈希；
   - `gpp_mcp_` 令牌**绝不能**用于 Git Smart HTTP、LFS、`/api/admin/*`、`/api/repos/*`、`/api/tasks*`、`/api/exams*`、`/api/warehouse*` 乃至原生 REST `/api/procurement/*`（一律 `401`）；
   - `/mcp/procurement` **拒绝浏览器 Cookie 与普通 `gitpolar_` Git PAT**，且带跨站 `Origin` 时直接返回 `403`。
2. **三重权限交集**：
   - 每次调用实时取 **令牌 Scopes ∩ 绑定账号实时采购职责 ∩ 可选 `team_ids` 车组白名单**；
   - MCP 执行上下文强制剥离站点 `superAdmin` / `admin` 绕过权，仅保留真实采购职务；
   - 绑定公司代理账号后，一旦代理账号被停用，对应 MCP 令牌立即 `401` 失效。
3. **最小权限 Scope（新建令牌默认仅 `procurement:read`）**：
   - `procurement:read`：上下文、申请单列表/详情、待办、工作台、进度总览、汇总报表（报表仍需实时权限）
   - `procurement:inventory:read`：库存查询与库存配对（需账号具备库存查看权限）
   - `procurement:write`：创建/编辑申请、移入/恢复回收站（不提供彻底删除）
   - `procurement:approve`：审批、下单、退回与 CNC 流转（严格校验实时职责）
   - `procurement:quote`：铨洲询价批次创建、查询与回填
   - `procurement:logistics`：包裹物流单号维护
4. **审计与限流**：所有工具调用写入 `procurement_mcp_audit`（不含明文令牌），并启用按 IP 失败限流与按令牌速率限制。

## 签发与管理

- **管理后台**：完整超级管理员访问 `/admin/#procurement-mcp-tokens` 可视化签发、编辑权限、停用/吊销及查看审计日志。
- **命令行**：
  ```bash
  node scripts/manage-procurement-mcp-token.mjs list
  node scripts/manage-procurement-mcp-token.mjs create --user agency001 --name "采购代理只读" --scopes procurement:read,procurement:inventory:read
  node scripts/manage-procurement-mcp-token.mjs disable <tokenId>
  node scripts/manage-procurement-mcp-token.mjs revoke <tokenId>
  node scripts/manage-procurement-mcp-token.mjs audit --limit 20
  ```
