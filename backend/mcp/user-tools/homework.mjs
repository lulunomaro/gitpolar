/**
 * @file       homework.mjs
 * @brief      个人工作区 MCP 领域工具 6：作业中心（/homework/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';
import { resolveTeamIdInput, resolveUserIdInput } from '../user-lookups.mjs';

export const homeworkTools = [
  {
    name: 'homework_query',
    scope: 'homework:read',
    description: '查询作业中心：lobby（作业大厅）、detail（单个作业详情）、publish_center（组长发布管理）、approval_center（作业审批中心）、grading_center（批改中心）、stats_center（统计中心）、my_grading_tasks（分配给我的批改任务）、grading_task_detail（单条批改工作台）、submissions_list（某项作业全员提交与未交名单）、submission_detail（单份提交详情）、export（导出作业配置）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'lobby', 'detail', 'export', 'publish_center', 'approval_center', 'grading_center',
            'stats_center', 'my_grading_tasks', 'grading_task_detail', 'submissions_list',
            'submission_detail', 'grading_assignments',
          ],
        },
        homeworkId: { type: 'string' },
        submissionId: { type: 'string' },
        assignmentId: { type: 'string' },
        track: { type: 'string', enum: ['all', 'embedded', 'mechanical', 'algorithm', 'hardware', 'media'] },
        status: { type: 'string', enum: ['draft', 'published', 'closed'] },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      switch (args.action) {
        case 'lobby':
          return mcpInternalCaller(ctx, runtime, {
            method: 'GET',
            pathname: '/api/homework',
            query: { track: args.track || '', status: args.status || '' },
          });
        case 'detail': {
          const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}` });
        }
        case 'export': {
          const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}/export` });
        }
        case 'publish_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/homework/publish-center' });
        case 'approval_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/homework/approval-center' });
        case 'grading_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/homework/grading-center' });
        case 'stats_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/homework/stats-center' });
        case 'my_grading_tasks':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/homework/grading-tasks' });
        case 'grading_task_detail': {
          const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/homework/grading-tasks/${encodeURIComponent(assignmentId)}` });
        }
        case 'submissions_list': {
          const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}/submissions` });
        }
        case 'submission_detail': {
          const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
          if (args.homeworkId) {
            return mcpInternalCaller(ctx, runtime, {
              method: 'GET',
              pathname: `/api/homework/${encodeURIComponent(cleanMcpText(args.homeworkId, 80, 'homeworkId', true))}/submissions/${encodeURIComponent(subId)}/detail`,
            });
          }
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/homework/submissions/${encodeURIComponent(subId)}` });
        }
        case 'grading_assignments': {
          const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/homework/${encodeURIComponent(hwId)}/grading-assignments` });
        }
        default:
          fail(400, '未知的作业查询动作。');
      }
    },
  },
  {
    name: 'homework_author',
    scope: 'homework:write',
    description: '发作业与管理（需具备各组组长或管理员权限）：create / import（创建作业及文件交付项）、update（修改作业信息与接收范围）、set_status（发布 published / 关闭 closed / 退回草稿 draft）、feishu_remind（向未交成员发送站内+飞书催交提醒）、duplicate（复制）、delete（删除）、add_question / update_question / delete_question / reorder_questions（管理作业文件提交项）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create', 'import', 'update', 'set_status', 'feishu_remind', 'duplicate', 'delete',
            'add_question', 'update_question', 'delete_question', 'reorder_questions',
          ],
        },
        homeworkId: { type: 'string', description: '除 create / import 外必填' },
        questionId: { type: 'string', description: 'update_question / delete_question 时必填' },
        payload: { type: 'object', description: '作业或交付项配置参数' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);
      if (Array.isArray(data.targetUsers)) {
        data.targetUserIds = data.targetUsers.map(u => resolveUserIdInput(u, '作业目标成员'));
        delete data.targetUsers;
      }

      if (args.action === 'create') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/homework', jsonBody: data });
      }
      if (args.action === 'import') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/homework/import', jsonBody: data });
      }
      const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
      const base = `/api/homework/${encodeURIComponent(hwId)}`;
      switch (args.action) {
        case 'update':
          return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: base, jsonBody: data });
        case 'set_status':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/status`, jsonBody: data });
        case 'feishu_remind':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/feishu-remind`, jsonBody: {} });
        case 'duplicate':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/duplicate`, jsonBody: data });
        case 'delete':
          return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: base });
        case 'add_question':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/questions`, jsonBody: data });
        case 'update_question': {
          const qid = cleanMcpText(args.questionId, 80, 'questionId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: `${base}/questions/${encodeURIComponent(qid)}`, jsonBody: data });
        }
        case 'delete_question': {
          const qid = cleanMcpText(args.questionId, 80, 'questionId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `${base}/questions/${encodeURIComponent(qid)}` });
        }
        case 'reorder_questions':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/questions/reorder`, jsonBody: data });
        default:
          fail(400, '不支持的作业管理动作。');
      }
    },
  },
  {
    name: 'homework_submit_and_grade',
    scope: 'homework:write',
    description: '作业提交、审批与批改：start（开启本人作业提交记录）、submit（确认提交本人作业）、withdraw（撤回本人作业重改）、approve_submission / approve_batch（组长审批作业）、grade_submission（组长直接批改）、assign_grading_task / cancel_grading_task（组长派发或撤回批改任务）、submit_task_grades（批改人提交批改评分）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'start', 'submit', 'withdraw',
            'approve_submission', 'approve_batch', 'grade_submission',
            'assign_grading_task', 'cancel_grading_task', 'submit_task_grades',
          ],
        },
        homeworkId: { type: 'string' },
        submissionId: { type: 'string' },
        assignmentId: { type: 'string' },
        payload: { type: 'object' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'start') {
        const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `/api/homework/${encodeURIComponent(hwId)}/start`, jsonBody: {} });
      }
      if (args.action === 'submit' || args.action === 'withdraw') {
        const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/homework/submissions/${encodeURIComponent(subId)}/${args.action}`,
          jsonBody: data,
        });
      }
      if (args.action === 'submit_task_grades') {
        const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
        if (Array.isArray(data.items)) {
          data.items = data.items.map(it => (it && typeof it === 'object' ? {
            ...it,
            score: it.score !== undefined ? it.score : it.manualScore,
            note: it.note !== undefined ? it.note : (it.graderNote ?? ''),
          } : it));
        }
        return mcpInternalCaller(ctx, runtime, {
          method: 'PUT',
          pathname: `/api/homework/grading-tasks/${encodeURIComponent(assignmentId)}/grade`,
          jsonBody: data,
        });
      }
      const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
      const base = `/api/homework/${encodeURIComponent(hwId)}`;
      if (args.action === 'approve_batch') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/submissions/approve-batch`, jsonBody: data });
      }
      if (args.action === 'assign_grading_task') {
        if (data.assignee !== undefined && data.assigneeId === undefined) {
          data.assigneeId = resolveUserIdInput(data.assignee, '作业批改人');
        } else if (data.assigneeId !== undefined) {
          data.assigneeId = resolveUserIdInput(data.assigneeId, '作业批改人');
        }
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/grading-assignments`, jsonBody: data });
      }
      if (args.action === 'cancel_grading_task') {
        const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
        return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `${base}/grading-assignments/${encodeURIComponent(assignmentId)}` });
      }
      const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
      if (args.action === 'approve_submission') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/submissions/${encodeURIComponent(subId)}/approve`, jsonBody: data });
      }
      if (args.action === 'grade_submission') {
        if (data.scores && typeof data.scores === 'object' && !Array.isArray(data.scores)) {
          const normScores = {};
          const normNotes = data.notes && typeof data.notes === 'object' && !Array.isArray(data.notes) ? { ...data.notes } : {};
          for (const [qid, val] of Object.entries(data.scores)) {
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              normScores[qid] = val.manualScore ?? val.score ?? null;
              if (val.graderNote !== undefined || val.note !== undefined) {
                normNotes[qid] = val.graderNote ?? val.note ?? '';
              }
            } else {
              normScores[qid] = val;
            }
          }
          data.scores = normScores;
          data.notes = normNotes;
        }
        return mcpInternalCaller(ctx, runtime, { method: 'PUT', pathname: `${base}/submissions/${encodeURIComponent(subId)}/grade`, jsonBody: data });
      }
      fail(400, '不支持的作业批改操作。');
    },
  },
];
