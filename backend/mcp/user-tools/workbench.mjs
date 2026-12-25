/**
 * @file       workbench.mjs
 * @brief      个人工作区 MCP 领域工具 10：个人专属文件区、公开资料与自动审批设置（/workbench/、/me/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';
import { USER_MCP_MAX_BODY_BYTES } from '../user-tokens.mjs';

export const workbenchTools = [
  {
    name: 'workbench_files',
    scope: 'workbench:read',
    description: '本人专属个人文件区（/#/files）：list（列出本人机械盘工作台文件）、read（按文件 ID 读取文本或小型二进制文件）、write（上传或更新本人工作台中的文件，需 workbench:write）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write'] },
        fileId: { type: 'string', description: 'action=read 时必填文件 UUID' },
        path: { type: 'string', description: 'action=write 时必填相对路径（如 notes/plan.md）' },
        text: { type: 'string', description: 'action=write 时的 UTF-8 文本内容' },
        base64: { type: 'string', description: 'action=write 时的二进制 Base64 内容（与 text 二选一）' },
        ifMatchId: { type: 'string', description: '覆盖已有文件时需传入原文件的 id（防并发覆盖冲突）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/workbench' });
      }
      if (args.action === 'read') {
        const fid = cleanMcpText(args.fileId, 64, 'fileId', true);
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/workbench/files/${encodeURIComponent(fid)}` });
      }
      if (!ctx.scopes.has('workbench:write')) {
        fail(403, '写入个人工作台文件需要令牌授予 workbench:write 权限。');
      }
      const relPath = cleanMcpText(args.path, 512, 'path', true);
      let rawBuf;
      if (typeof args.base64 === 'string' && args.base64.length) {
        rawBuf = Buffer.from(args.base64, 'base64');
      } else if (typeof args.text === 'string') {
        rawBuf = Buffer.from(args.text, 'utf8');
      } else {
        fail(400, 'action=write 时请提供 text 或 base64 内容。');
      }
      if (rawBuf.byteLength > USER_MCP_MAX_BODY_BYTES) fail(413, '通过 MCP 单次写入个人文件不能超过 2 MiB。');
      const extraHeaders = args.ifMatchId ? { 'if-match': `"${String(args.ifMatchId).trim()}"` } : {};
      return mcpInternalCaller(ctx, runtime, {
        method: 'PUT',
        pathname: '/api/workbench/files',
        query: { path: relPath },
        rawBody: rawBuf,
        extraHeaders,
      });
    },
  },
  {
    name: 'account_preferences',
    scope: 'workbench:read',
    description: '本人公开资料与个人自动审批设置：get_profile（读取个人资料与贡献统计）、update_profile（更新昵称/简介/位置/置顶仓库，需 workbench:write）、get_auto_approvals（读取本人名下可配置的自动审批规则）、update_auto_approvals / apply_pending_auto_approvals（开关自动审批或一键自动审批当前待办，需 workbench:write）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get_profile', 'update_profile', 'get_auto_approvals', 'update_auto_approvals', 'apply_pending_auto_approvals'] },
        username: { type: 'string', description: 'get_profile 时可选查看指定成员用户名，不传默认查看自己' },
        payload: { type: 'object', description: 'update_profile 或 update_auto_approvals 的参数对象' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'get_profile') {
        const targetUsername = cleanMcpText(args.username || ctx.user.username, 64, 'username', true);
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/profiles/${encodeURIComponent(targetUsername)}` });
      }
      if (args.action === 'get_auto_approvals') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/me/auto-approvals' });
      }
      if (!ctx.scopes.has('workbench:write')) {
        fail(403, '修改个人资料或自动审批规则需要令牌授予 workbench:write 权限。');
      }
      if (args.action === 'update_profile') {
        return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: '/api/me/profile', jsonBody: data });
      }
      if (args.action === 'update_auto_approvals') {
        return mcpInternalCaller(ctx, runtime, { method: 'PUT', pathname: '/api/me/auto-approvals', jsonBody: data });
      }
      if (args.action === 'apply_pending_auto_approvals') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/me/auto-approvals/apply-pending', jsonBody: data });
      }
      fail(400, '不支持的个人资料操作。');
    },
  },
];
