/**
 * @file       issues.mjs
 * @brief      个人工作区 MCP 领域工具 7：全站/仓库 Issue 中心与开发问题汇总（/issues/、/dev-issues/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';

export const issueTools = [
  {
    name: 'issues_query',
    scope: 'issues:read',
    description: '查询全站与仓库 Issue 中心（/issues/）：list（列表筛选）、get_site（获取站内反馈 Issue 详情）、get_repo（获取指定业务仓库的 Issue 详情）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get_site', 'get_repo'] },
        number: { type: 'integer', minimum: 1, description: 'get_site / get_repo 时的 Issue 编号' },
        repo: { type: 'string', description: 'get_repo 或 list 按仓库筛选时的仓库名' },
        target: { type: 'string', enum: ['all', 'site', 'repo'] },
        state: { type: 'string', enum: ['all', 'open', 'closed'] },
        completion: { type: 'string', enum: ['all', 'todo', 'in_progress', 'done', 'deferred'] },
        category: { type: 'string' },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/issue-hub',
          query: {
            target: args.target && args.target !== 'all' ? args.target : '',
            repo: args.repo || '',
            state: args.state && args.state !== 'all' ? args.state : '',
            completion: args.completion && args.completion !== 'all' ? args.completion : '',
            category: args.category || '',
            q: args.q || '',
          },
        });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 Issue 编号 number。');
      if (args.action === 'get_site') {
        return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/issue-hub/site/${num}` });
      }
      const repo = cleanMcpText(args.repo, 80, '仓库名称', true);
      return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/issue-hub/repo/${encodeURIComponent(repo)}/${num}` });
    },
  },
  {
    name: 'issues_mutate',
    scope: 'issues:write',
    description: '发起或操作 Issue：create（创建站内反馈 Issue 或仓库 Issue）、comment（评论）、state（关闭/重开）、completion（标记完成情况 todo/in_progress/done/deferred）、edit（修改标题或正文）、metadata（更新仓库 Issue 标签与负责人）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'comment', 'state', 'completion', 'edit', 'metadata'] },
        target: { type: 'string', enum: ['site', 'repo'], description: '默认 site；操作仓库 Issue 时传 repo 并提供 repo 仓库名' },
        repo: { type: 'string', description: 'target="repo" 时必填仓库名' },
        number: { type: 'integer', minimum: 1, description: '除 create 外必填 Issue 编号' },
        title: { type: 'string' },
        body: { type: 'string' },
        category: { type: 'string', enum: ['bug', 'feature', 'ui', 'procurement', 'feedback', 'other'] },
        state: { type: 'string', enum: ['open', 'closed'] },
        completion: { type: 'string', enum: ['todo', 'in_progress', 'done', 'deferred'] },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const isRepo = args.target === 'repo' || Boolean(args.repo);
      if (args.action === 'create') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: '/api/issue-hub',
          jsonBody: {
            target: isRepo ? 'repo' : 'site',
            ...(isRepo ? { repo: cleanMcpText(args.repo, 80, '仓库名称', true) } : {}),
            title: args.title,
            body: args.body || '',
            category: args.category || 'feedback',
          },
        });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的 Issue 编号 number。');
      const path = isRepo
        ? `/api/issue-hub/repo/${encodeURIComponent(cleanMcpText(args.repo, 80, '仓库名称', true))}/${num}`
        : `/api/issue-hub/site/${num}`;
      return mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: path,
        jsonBody: {
          action: args.action,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.body !== undefined ? { body: args.body } : {}),
          ...(args.category !== undefined ? { category: args.category } : {}),
          ...(args.state !== undefined ? { state: args.state } : {}),
          ...(args.completion !== undefined ? { completion: args.completion } : {}),
          ...(args.labels !== undefined ? { labels: args.labels } : {}),
          ...(args.assignees !== undefined ? { assignees: args.assignees } : {}),
        },
      });
    },
  },
  {
    name: 'dev_issues_query',
    scope: 'issues:read',
    description: '查询「开发问题汇总」经验库（/dev-issues/）：list（按组别、问题分类、解决状态或关键词检索）、detail（按编号查看完整问题现象、根因方案与讨论）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'detail'] },
        number: { type: 'integer', minimum: 1, description: 'action=detail 时必填编号' },
        group: { type: 'string', description: '组别筛选（机械组/硬件组/电控组/算法组/宣运组/跨组通用）' },
        resolved: { type: 'string', enum: ['all', 'resolved', 'unresolved'] },
        problemType: { type: 'string' },
        q: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'list') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'GET',
          pathname: '/api/dev-issues',
          query: {
            group: args.group || '',
            resolved: args.resolved && args.resolved !== 'all' ? (args.resolved === 'resolved' ? '1' : '0') : '',
            problemType: args.problemType || '',
            q: args.q || '',
          },
        });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的开发问题编号 number。');
      return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/dev-issues/${num}` });
    },
  },
  {
    name: 'dev_issues_mutate',
    scope: 'issues:write',
    description: '登记或维护「开发问题汇总」条目：create（新建问题与复盘）、update（编辑问题详情或解决方案）、comment（追加评论）、resolve（标记已解决并填写方案）、reopen（重新标记未解决）、delete（删除）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'comment', 'resolve', 'reopen', 'delete'] },
        number: { type: 'integer', minimum: 1, description: '除 create 外必填编号' },
        payload: {
          type: 'object',
          description: 'create/update 字段：{ groupName:"电控组", problemType:"CAN / 串口 / 裁判系统通信", title:"...", problemDetail:"...", occurredAt:"YYYY-MM-DD", resolved:true|false, solution:"...", references:[...], referenceNote:"..." }；comment/resolve 时传 { body, solution }',
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.group && !data.groupName) data.groupName = data.group;
      if (args.action === 'create') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/dev-issues', jsonBody: data });
      }
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的开发问题编号 number。');
      if (args.action === 'update') {
        return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: `/api/dev-issues/${num}`, jsonBody: data });
      }
      if (args.action === 'delete') {
        return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `/api/dev-issues/${num}` });
      }
      const mappedBody = args.action === 'resolve'
        ? { ...data, action: 'toggle_resolved', resolved: true }
        : args.action === 'reopen'
          ? { ...data, action: 'toggle_resolved', resolved: false }
          : { ...data, action: args.action };
      return mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: `/api/dev-issues/${num}/actions`,
        jsonBody: mappedBody,
      });
    },
  },
];
