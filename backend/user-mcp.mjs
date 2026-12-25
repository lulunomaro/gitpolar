/**
 * @file       user-mcp.mjs
 * @brief      Gitpolar 全员个人工作区 MCP 服务（/mcp）与自助/管理令牌门面。
 * @note       1. 聚合 backend/mcp/user-tools/*.mjs 的 11 个领域工具模块（共 41 个工具）；
 *             2. 统一委托 backend/core/mcp-engine.mjs 承载有界滑动窗口限流、协议协商、批量 RPC 与节流审计；
 *             3. 内部 API 调用全部经由 backend/mcp/internal-caller.mjs 显式白名单网关隔离，物理阻断管理后台与固件烧录。
 */

import { createMcpTransportHandler, parseMcpJsonArray } from './core/mcp-engine.mjs';
import {
  USER_MCP_MAX_BODY_BYTES,
  USER_MCP_TOKEN_PREFIX,
  availableUserMcpScopes,
  resolveLiveMcpUser,
} from './mcp/user-tokens.mjs';
import { identityTools } from './mcp/user-tools/identity.mjs';
import { taskTools } from './mcp/user-tools/tasks.mjs';
import { messageTools } from './mcp/user-tools/messages.mjs';
import { procurementTools } from './mcp/user-tools/procurement.mjs';
import { examTools } from './mcp/user-tools/exams.mjs';
import { homeworkTools } from './mcp/user-tools/homework.mjs';
import { issueTools } from './mcp/user-tools/issues.mjs';
import { docTools } from './mcp/user-tools/docs.mjs';
import { repoTools } from './mcp/user-tools/repos.mjs';
import { workbenchTools } from './mcp/user-tools/workbench.mjs';
import { serialTools } from './mcp/user-tools/serial.mjs';

const USER_MCP_TOOLS = [
  ...identityTools,
  ...taskTools,
  ...messageTools,
  ...procurementTools,
  ...examTools,
  ...homeworkTools,
  ...issueTools,
  ...docTools,
  ...repoTools,
  ...workbenchTools,
  ...serialTools,
];

export const handleUserMcp = createMcpTransportHandler({
  label: 'user-mcp',
  serverInfo: { name: 'gitpolar-workspace-mcp', version: '1.0.0' },
  instructions: 'Gitpolar 个人工作区 MCP 服务。所有工具严格在当前令牌绑定成员的实时职务权限与令牌勾选的 Scopes 交集内执行，已物理隔离网站 UI/后端代码、站点管理后台与远程固件烧录。开始操作前可先调用 gitpolar_get_me 了解当前账号身份、所属组别与在线串口。',
  supportedProtocols: ['2025-06-18', '2025-03-26', '2024-11-05'],
  allowDelete: true,
  allowBatch: true,
  maxBatchSize: 32,
  maxBodyBytes: USER_MCP_MAX_BODY_BYTES,
  supportEmptyResourcesAndPrompts: true,
  wrapNonObjectResult: true,
  originErrorMessage: '禁止跨站浏览器来源直接访问个人 MCP 端点。',
  methodNotAllowedMessage: 'Gitpolar 个人 MCP 端点请使用 POST 发送 JSON-RPC 2.0 请求。',
  tokenPrefix: USER_MCP_TOKEN_PREFIX,
  tokenTable: 'user_mcp_tokens',
  auditTable: 'user_mcp_audit',
  realm: 'gitpolar-user-mcp',
  authFailLimit: 35,
  authFailWindowMs: 15 * 60 * 1000,
  tokenRateLimit: 180,
  tokenRateWindowMs: 60 * 1000,
  auditRetentionDays: 90,
  resolveContext: (record) => {
    const user = resolveLiveMcpUser(record.user_id);
    if (!user) return null;
    const allowedNow = new Set(availableUserMcpScopes(user).map(s => s.id));
    const activeScopes = new Set(parseMcpJsonArray(record.scopes).filter(s => allowedNow.has(s)));
    return {
      user,
      userId: user.id,
      scopes: activeScopes,
    };
  },
  tools: USER_MCP_TOOLS,
  formatScopeDenied: (tool) => {
    const hint = tool.scope === 'serial:write'
      ? '串口发送属于默认关闭的可选高危权限，请前往 Gitpolar「设置 → AI / MCP 接入」为当前令牌勾选「串口发送 (serial:write)」权限。'
      : `请前往 Gitpolar「设置 → AI / MCP 接入」检查该令牌是否勾选了 ${tool.scope} 权限。`;
    return `权限不足：当前个人 MCP 令牌未授予 ${tool.scope} 权限。${hint}`;
  },
  unknownToolMessage: (toolName) => `未知 Gitpolar MCP 工具：${toolName}`,
  fallbackErrorMessage: 'MCP 工具执行失败。',
  authMessages: {
    authRateLimited: '无效个人 MCP 令牌尝试过于频繁，请稍后再试。',
    missingToken: `缺少有效的个人 MCP Bearer 令牌（请在「设置 → AI / MCP 接入」生成 ${USER_MCP_TOKEN_PREFIX} 令牌）。`,
    invalidToken: '个人 MCP 令牌无效或已被停用/撤销。',
    expiredToken: '个人 MCP 令牌已过期，请前往网站重新生成。',
    inactiveAccount: '个人 MCP 令牌绑定的账号已停用或已失去工作区访问资格。',
    tokenRateLimited: '个人 MCP 请求过于频繁，请稍后重试。',
  },
});

export {
  USER_MCP_ENDPOINT_PATH,
  USER_MCP_SCOPES,
  USER_MCP_TOKEN_PREFIX,
  adminCreateUserMcpToken,
  adminDeleteUserMcpToken,
  adminUpdateUserMcpToken,
  availableUserMcpScopes,
  createUserMcpToken,
  deleteUserMcpToken,
  listAllUserMcpAuditAdmin,
  listAllUserMcpTokensAdmin,
  listEligibleUserMcpAccountsAdmin,
  listUserMcpAudit,
  listUserMcpTokens,
  updateUserMcpToken,
  userMcpSelfApi,
} from './mcp/user-tokens.mjs';
