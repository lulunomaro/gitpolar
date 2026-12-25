/**
 * @file       homework.mjs
 * @brief      个人工作区 MCP 领域工具 6：作业中心（/homework/）—— 零流直调 homeworkService。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { homeworkService } from '../../homework.mjs';
import { resolveTeamIdInput, resolveUserIdInput } from '../user-lookups.mjs';

function requireMcpHomeworkUser(ctx) {
  const user = ctx?.user;
  if (!user || typeof user !== 'object') {
    fail(401, '请先登录 gitpolar 后再进入作业中心。');
  }
  if (user.agency) {
    fail(403, '公司采购代理账号仅可访问采购业务接口。');
  }
  return user;
}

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
    async execute(ctx, rawArgs) {
      const user = requireMcpHomeworkUser(ctx);
      const args = assertMcpObjectArgs(rawArgs);
      switch (args.action) {
        case 'lobby':
          return homeworkService.lobby(user, { track: args.track || '', status: args.status || '' });
        case 'detail':
          return homeworkService.detail(user, cleanMcpText(args.homeworkId, 80, 'homeworkId', true));
        case 'export':
          return homeworkService.exportHomework(user, cleanMcpText(args.homeworkId, 80, 'homeworkId', true));
        case 'publish_center':
          return homeworkService.publishCenter(user);
        case 'approval_center':
          return homeworkService.approvalCenter(user);
        case 'grading_center':
          return homeworkService.gradingCenter(user);
        case 'stats_center':
          return homeworkService.statsCenter(user);
        case 'my_grading_tasks':
          return homeworkService.myGradingTasks(user);
        case 'grading_task_detail':
          return homeworkService.gradingTaskDetail(user, cleanMcpText(args.assignmentId, 80, 'assignmentId', true));
        case 'submissions_list':
          return homeworkService.submissionsList(user, cleanMcpText(args.homeworkId, 80, 'homeworkId', true));
        case 'submission_detail': {
          const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
          const hwId = args.homeworkId ? cleanMcpText(args.homeworkId, 80, 'homeworkId', true) : '';
          return homeworkService.submissionDetail(user, { homeworkId: hwId, submissionId: subId });
        }
        case 'grading_assignments':
          return homeworkService.gradingAssignments(user, cleanMcpText(args.homeworkId, 80, 'homeworkId', true));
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
    async execute(ctx, rawArgs) {
      const user = requireMcpHomeworkUser(ctx);
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);
      if (Array.isArray(data.targetUsers)) {
        data.targetUserIds = data.targetUsers.map(u => resolveUserIdInput(u, '作业目标成员'));
        delete data.targetUsers;
      }

      if (args.action === 'create') {
        return homeworkService.create(user, data);
      }
      if (args.action === 'import') {
        return homeworkService.importHomework(user, data);
      }
      const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
      switch (args.action) {
        case 'update':
          return homeworkService.update(user, hwId, data);
        case 'set_status':
          return homeworkService.setStatus(user, hwId, data);
        case 'feishu_remind':
          return homeworkService.feishuRemind(user, hwId);
        case 'duplicate':
          return homeworkService.duplicate(user, hwId, data);
        case 'delete':
          return homeworkService.deleteHomework(user, hwId);
        case 'add_question':
          return homeworkService.addQuestion(user, hwId, data);
        case 'update_question':
          return homeworkService.updateQuestion(user, hwId, cleanMcpText(args.questionId, 80, 'questionId', true), data);
        case 'delete_question':
          return homeworkService.deleteQuestion(user, hwId, cleanMcpText(args.questionId, 80, 'questionId', true));
        case 'reorder_questions':
          return homeworkService.reorderQuestions(user, hwId, data);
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
    async execute(ctx, rawArgs) {
      const user = requireMcpHomeworkUser(ctx);
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'start') {
        const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
        return homeworkService.startSubmission(user, hwId);
      }
      if (args.action === 'submit') {
        const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
        return homeworkService.submitSubmission(user, subId, data);
      }
      if (args.action === 'withdraw') {
        const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
        return homeworkService.withdrawSubmission(user, subId);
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
        return homeworkService.submitTaskGrades(user, assignmentId, data);
      }
      const hwId = cleanMcpText(args.homeworkId, 80, 'homeworkId', true);
      if (args.action === 'approve_batch') {
        return homeworkService.approveBatch(user, hwId, data);
      }
      if (args.action === 'assign_grading_task') {
        if (data.assignee !== undefined && data.assigneeId === undefined) {
          data.assigneeId = resolveUserIdInput(data.assignee, '作业批改人');
        } else if (data.assigneeId !== undefined) {
          data.assigneeId = resolveUserIdInput(data.assigneeId, '作业批改人');
        }
        return homeworkService.assignGradingTask(user, hwId, data);
      }
      if (args.action === 'cancel_grading_task') {
        const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
        return homeworkService.cancelGradingTask(user, hwId, assignmentId);
      }
      const subId = cleanMcpText(args.submissionId, 80, 'submissionId', true);
      if (args.action === 'approve_submission') {
        return homeworkService.approveSubmission(user, hwId, subId, data);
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
        return homeworkService.gradeSubmission(user, hwId, subId, data);
      }
      fail(400, '不支持的作业批改操作。');
    },
  },
];
