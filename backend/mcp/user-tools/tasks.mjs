/**
 * @file       tasks.mjs
 * @brief      个人工作区 MCP 领域工具 2：任务中心（/tasks/）。
 */

import { fail } from '../../auth.mjs';
import { isFullSiteAdmin } from '../../core/authz.mjs';
import { assertMcpObjectArgs } from '../../core/mcp-engine.mjs';
import { userLedOrgTeamIds } from '../../org-duties.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';
import { resolveTeamIdInput, resolveUserIdInput, resolveUserIdsArray } from '../user-lookups.mjs';

export const taskTools = [
  {
    name: 'tasks_list',
    scope: 'tasks:read',
    description: '查询任务中心列表、各组信息、待审核任务与统计汇总。支持按组别、状态、优先级、关键词或月份筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: '组别 ID 或组名（如“电控组”“机械组”）' },
        status: { type: 'string', enum: ['all', 'open', 'pending_review', 'completed', 'rejected'], description: '任务状态筛选' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'], description: '优先级筛选' },
        mine: { type: 'boolean', description: '为 true 时仅筛选与我相关（我负责或我发起）的任务' },
        q: { type: 'string', description: '按标题或编号搜索关键词' },
        month: { type: 'string', description: '月份 YYYY-MM（可选）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回最大任务条数，默认 60' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const resolvedTeamId = args.teamId ? resolveTeamIdInput(args.teamId, false) : '';
      const data = await mcpInternalCaller(ctx, runtime, {
        method: 'GET',
        pathname: '/api/tasks',
        query: {
          teamId: resolvedTeamId,
          status: args.status && args.status !== 'all' ? args.status : '',
          priority: args.priority || '',
          q: args.q || '',
          month: args.month || '',
        },
      });
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 60)));
      let tasks = Array.isArray(data.tasks) ? data.tasks : [];
      if (args.mine) {
        tasks = tasks.filter(t => t.creatorId === ctx.user.id || (Array.isArray(t.assignees) && t.assignees.some(a => a.userId === ctx.user.id || a.id === ctx.user.id)));
      }
      if (args.status && args.status !== 'all') {
        tasks = tasks.filter(t => t.status === args.status);
      }
      if (args.priority) {
        tasks = tasks.filter(t => t.priority === args.priority);
      }
      return {
        ...data,
        totalMatched: tasks.length,
        tasks: tasks.slice(0, limit),
      };
    },
  },
  {
    name: 'tasks_get',
    scope: 'tasks:read',
    description: '按任务编号（如 #12 传 number: 12）获取单条任务的完整详情、负责人完成状态与流转日志。',
    inputSchema: {
      type: 'object',
      required: ['number'],
      properties: {
        number: { type: 'integer', minimum: 1, description: '任务编号（正整数）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '请提供有效的任务编号 number。');
      return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/tasks/${num}` });
    },
  },
  {
    name: 'tasks_create',
    scope: 'tasks:write',
    description: '发任务：普通组员使用 mode="propose" 向本组组长提报任务；组长（或管理员）使用 mode="assign" 向组员直接下达任务。支持直接传组名（如“电控组”）和成员姓名/用户名。',
    inputSchema: {
      type: 'object',
      required: ['title', 'dueDate'],
      properties: {
        mode: { type: 'string', enum: ['propose', 'assign'], description: 'propose=组员向组长提任务（待组长审核）；assign=组长/管理员直接下达任务。未传时按当前账号对该组是否有组长权限自动推断' },
        teamId: { type: 'string', description: '目标组别 ID 或中文组名（如“机械组”“电控组”“算法组”“硬件组”“宣运组”）' },
        title: { type: 'string', description: '任务标题（1–160 字）' },
        description: { type: 'string', description: '任务详细说明（可选）' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'], description: '优先级，默认 medium' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD（可选，默认今天）' },
        dueDate: { type: 'string', description: '截止日期 YYYY-MM-DD（必填）' },
        dueTime: { type: 'string', description: '截止时间 HH:MM（可选，默认 23:59）' },
        assigneeIds: { type: 'array', items: { type: 'integer' }, description: '执行人用户 ID 数组' },
        assignees: { type: 'array', items: { type: 'string' }, description: '执行人用户名或姓名数组（可与 assigneeIds 混用；不传则默认指派给自己）' },
        targetLeader: { type: 'string', description: 'mode=propose 时可选指定审核组长的 ID、用户名或姓名' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const teamId = args.teamId ? resolveTeamIdInput(args.teamId, true) : '';
      const ledSet = new Set(userLedOrgTeamIds(ctx.user.id));
      let mode = args.mode;
      if (!mode) {
        if (isFullSiteAdmin(ctx.user) || (teamId && ledSet.has(teamId)) || (!teamId && ledSet.size === 1)) {
          mode = 'assign';
        } else {
          mode = 'propose';
        }
      }
      const resolvedAssignees = resolveUserIdsArray(args.assigneeIds, args.assignees, '任务执行人');
      const finalAssigneeIds = resolvedAssignees.length ? resolvedAssignees : [ctx.user.id];
      const targetLeaderId = args.targetLeader ? resolveUserIdInput(args.targetLeader, '审核组长') : undefined;
      return mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: '/api/tasks',
        jsonBody: {
          mode,
          ...(teamId ? { teamId } : {}),
          title: args.title,
          description: args.description || '',
          priority: args.priority || 'medium',
          ...(args.startDate ? { startDate: args.startDate } : {}),
          dueDate: args.dueDate,
          dueTime: args.dueTime || '23:59',
          assigneeIds: finalAssigneeIds,
          ...(targetLeaderId ? { targetLeaderId } : {}),
        },
      });
    },
  },
  {
    name: 'tasks_act',
    scope: 'tasks:write',
    description: '对已有任务执行状态流转或维护：complete（标记整单完成）、reopen（重开为未完成）、toggle_my_done（多人任务标记/撤回本人完成部分）、approve（组长审核通过提报任务）、reject（组长驳回提报任务）、resubmit（驳回后修改重提审核）、edit（组长/管理员编辑任务）、delete（删除任务）。',
    inputSchema: {
      type: 'object',
      required: ['number', 'action'],
      properties: {
        number: { type: 'integer', minimum: 1, description: '任务编号' },
        action: { type: 'string', enum: ['complete', 'reopen', 'toggle_my_done', 'approve', 'reject', 'resubmit', 'edit', 'delete'] },
        done: { type: 'boolean', description: 'toggle_my_done 时指定完成状态，默认 true' },
        note: { type: 'string', description: '审核通过/驳回备注（approve/reject）' },
        title: { type: 'string', description: 'edit / approve / resubmit 时的新标题' },
        description: { type: 'string', description: 'edit / approve / resubmit 时的新说明' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'] },
        startDate: { type: 'string' },
        dueDate: { type: 'string' },
        dueTime: { type: 'string' },
        teamId: { type: 'string', description: 'edit 时可调整组别 ID 或组名' },
        assigneeIds: { type: 'array', items: { type: 'integer' } },
        assignees: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const num = Math.trunc(Number(args.number));
      if (!Number.isSafeInteger(num) || num < 1) fail(400, '无效的任务编号。');
      if (args.action === 'delete') {
        return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `/api/tasks/${num}` });
      }
      let payload;
      if (args.action === 'approve' || args.action === 'reject') {
        payload = { action: 'review', decision: args.action, note: args.note || '' };
      } else if (args.action === 'complete') {
        payload = { action: 'complete', done: true };
      } else if (args.action === 'reopen') {
        payload = { action: 'complete', done: false };
      } else if (args.action === 'toggle_my_done') {
        payload = { action: 'toggle_my_done', done: args.done !== false };
      } else {
        payload = { action: args.action };
      }
      if (args.title !== undefined) payload.title = args.title;
      if (args.description !== undefined) payload.description = args.description;
      if (args.priority !== undefined) payload.priority = args.priority;
      if (args.startDate !== undefined) payload.startDate = args.startDate;
      if (args.dueDate !== undefined) payload.dueDate = args.dueDate;
      if (args.dueTime !== undefined) payload.dueTime = args.dueTime;
      if (args.teamId) payload.teamId = resolveTeamIdInput(args.teamId, true);
      if (args.assigneeIds || args.assignees) {
        payload.assigneeIds = resolveUserIdsArray(args.assigneeIds, args.assignees, '任务执行人');
      }
      return mcpInternalCaller(ctx, runtime, {
        method: 'POST',
        pathname: `/api/tasks/${num}`,
        jsonBody: payload,
      });
    },
  },
];
