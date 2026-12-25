/**
 * @file       exams.mjs
 * @brief      个人工作区 MCP 领域工具 5：在线考试系统（/exams/）。
 */

import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs, cleanMcpText } from '../../core/mcp-engine.mjs';
import { examsService } from '../../exams.mjs';
import { mcpInternalCaller, registerDirectService } from '../internal-caller.mjs';
import { resolveTeamIdInput, resolveUserIdInput } from '../user-lookups.mjs';

registerDirectService(/^\/api\/exams(?:\/|$)/, examsService.invoke);

export const examTools = [
  {
    name: 'exams_query',
    scope: 'exams:read',
    description: '查询在线考试系统：lobby（考试大厅列表）、exam_detail（单场考试详情，组长可设 manage=true 看完整题目与答案配置）、author_center（组长/管理员独立试卷库列表）、paper_detail（试卷库单套试卷与题目）、approval_center（待审批考卷中心）、grading_center（阅卷管理中心）、my_grading_tasks（分配给我的阅卷任务）、grading_task_detail（单条阅卷任务工作台）、scores_center（成绩中心）、attempts_list（某场考试所有考生记录）、attempt_detail（单份答卷详情）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'lobby', 'exam_detail', 'exam_export', 'author_center', 'paper_detail', 'paper_export',
            'approval_center', 'grading_center', 'my_grading_tasks', 'grading_task_detail',
            'scores_center', 'attempts_list', 'attempt_detail', 'grading_assignments',
          ],
        },
        examId: { type: 'string' },
        paperId: { type: 'string' },
        attemptId: { type: 'string' },
        assignmentId: { type: 'string' },
        track: { type: 'string', enum: ['all', 'embedded', 'mechanical', 'algorithm', 'hardware', 'media'] },
        status: { type: 'string', enum: ['draft', 'published', 'archived'] },
        manage: { type: 'boolean', description: '组长/管理员查看考试或答卷时是否开启管理模式' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      switch (args.action) {
        case 'lobby':
          return mcpInternalCaller(ctx, runtime, {
            method: 'GET',
            pathname: '/api/exams',
            query: { track: args.track || '', status: args.status || '' },
          });
        case 'exam_detail': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, {
            method: 'GET',
            pathname: `/api/exams/${encodeURIComponent(examId)}`,
            query: args.manage ? { manage: '1' } : {},
          });
        }
        case 'exam_export': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/exams/${encodeURIComponent(examId)}/export` });
        }
        case 'author_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/exams/author-center' });
        case 'paper_detail': {
          const paperId = cleanMcpText(args.paperId, 80, 'paperId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}` });
        }
        case 'paper_export': {
          const paperId = cleanMcpText(args.paperId, 80, 'paperId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}/export` });
        }
        case 'approval_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/exams/approval-center' });
        case 'grading_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/exams/grading-center' });
        case 'my_grading_tasks':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/exams/grading-tasks' });
        case 'grading_task_detail': {
          const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/exams/grading-tasks/${encodeURIComponent(assignmentId)}` });
        }
        case 'scores_center':
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/exams/scores-center' });
        case 'attempts_list': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/exams/${encodeURIComponent(examId)}/attempts` });
        }
        case 'attempt_detail': {
          const attemptId = cleanMcpText(args.attemptId, 80, 'attemptId', true);
          if (args.examId && args.manage) {
            return mcpInternalCaller(ctx, runtime, {
              method: 'GET',
              pathname: `/api/exams/${encodeURIComponent(cleanMcpText(args.examId, 80, 'examId', true))}/attempts/${encodeURIComponent(attemptId)}/detail`,
            });
          }
          return mcpInternalCaller(ctx, runtime, {
            method: 'GET',
            pathname: `/api/exams/attempts/${encodeURIComponent(attemptId)}`,
            query: args.manage ? { manage: '1' } : {},
          });
        }
        case 'grading_assignments': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/exams/${encodeURIComponent(examId)}/grading-assignments` });
        }
        default:
          fail(400, '未知的考试查询动作。');
      }
    },
  },
  {
    name: 'exams_author',
    scope: 'exams:write',
    description: '发考试与编题（需具备各组组长或管理员权限）：支持一键创建并发布带题目的在线考试（create_exam / import_exam）、管理独立试卷库并发布（create_paper / update_paper / publish_paper / delete_paper）、修改考试设置与准入时间段（update_exam）、以及增删改排试题（add_question / update_question / delete_question / reorder_questions）。题型支持 single_choice / multiple_choice / true_false / fill_blank / short_answer / code / file_upload。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create_exam', 'import_exam', 'update_exam', 'delete_exam', 'save_exam_as_paper',
            'create_paper', 'import_paper', 'update_paper', 'delete_paper', 'publish_paper',
            'add_question', 'update_question', 'delete_question', 'reorder_questions',
          ],
        },
        examId: { type: 'string', description: '针对已发布/草稿考试操作时的考试 ID' },
        paperId: { type: 'string', description: '针对独立试卷库操作时的试卷 ID' },
        questionId: { type: 'string', description: 'update_question / delete_question 时必填题目 ID' },
        payload: {
          type: 'object',
          description: '考试/试卷或题目内容。例如 create_exam: { title, description, track:"embedded", teamId:"电控组", scope:"team_only"|"all", status:"published"|"draft", writtenDurationMin:60, hasPractical:false, practicalDurationMin:90, maxViolations:2, unlimitedEntryTime:true, entryStartAt:null, entryEndAt:null, questions:[{ section:"written", type:"single_choice", title:"...", prompt:"...", points:10, config:{ options:["选项A","选项B"], correctAnswer:"B" } }] }',
        },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (data.teamId) data.teamId = resolveTeamIdInput(data.teamId, true);
      const normalizeQuestionItem = q => {
        if (!q || typeof q !== 'object' || Array.isArray(q)) return q;
        const cfg = q.config && typeof q.config === 'object' && !Array.isArray(q.config) ? { ...q.config } : null;
        if (!cfg) return q;
        if (q.type === 'single_choice' && cfg.correctAnswer === undefined && Number.isInteger(cfg.answerIndex) && cfg.answerIndex >= 0 && cfg.answerIndex < 26) {
          cfg.correctAnswer = String.fromCharCode(65 + cfg.answerIndex);
        }
        if (q.type === 'multiple_choice' && cfg.correctAnswers === undefined && Array.isArray(cfg.answerIndices)) {
          cfg.correctAnswers = cfg.answerIndices
            .filter(i => Number.isInteger(i) && i >= 0 && i < 26)
            .map(i => String.fromCharCode(65 + i));
        }
        return { ...q, config: cfg };
      };
      if (Array.isArray(data.questions)) {
        data.questions = data.questions.map(normalizeQuestionItem);
      } else if (data.config && data.type) {
        Object.assign(data, normalizeQuestionItem(data));
      }

      switch (args.action) {
        case 'create_exam':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/exams', jsonBody: data });
        case 'import_exam':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/exams/import', jsonBody: data });
        case 'update_exam': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: `/api/exams/${encodeURIComponent(examId)}`, jsonBody: data });
        }
        case 'delete_exam': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `/api/exams/${encodeURIComponent(examId)}` });
        }
        case 'save_exam_as_paper': {
          const examId = cleanMcpText(args.examId, 80, 'examId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `/api/exams/${encodeURIComponent(examId)}/save-as-paper`, jsonBody: data });
        }
        case 'create_paper':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/exams/papers', jsonBody: data });
        case 'import_paper':
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: '/api/exams/papers/import', jsonBody: data });
        case 'update_paper': {
          const paperId = cleanMcpText(args.paperId, 80, 'paperId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}`, jsonBody: data });
        }
        case 'delete_paper': {
          const paperId = cleanMcpText(args.paperId, 80, 'paperId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}` });
        }
        case 'publish_paper': {
          const paperId = cleanMcpText(args.paperId, 80, 'paperId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `/api/exams/papers/${encodeURIComponent(paperId)}/publish`, jsonBody: data });
        }
        case 'add_question': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanMcpText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanMcpText(args.examId, 80, 'examId', true))}`;
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/questions`, jsonBody: data });
        }
        case 'update_question': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanMcpText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanMcpText(args.examId, 80, 'examId', true))}`;
          const qid = cleanMcpText(args.questionId, 80, 'questionId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'PATCH', pathname: `${base}/questions/${encodeURIComponent(qid)}`, jsonBody: data });
        }
        case 'delete_question': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanMcpText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanMcpText(args.examId, 80, 'examId', true))}`;
          const qid = cleanMcpText(args.questionId, 80, 'questionId', true);
          return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `${base}/questions/${encodeURIComponent(qid)}` });
        }
        case 'reorder_questions': {
          const base = args.paperId
            ? `/api/exams/papers/${encodeURIComponent(cleanMcpText(args.paperId, 80, 'paperId', true))}`
            : `/api/exams/${encodeURIComponent(cleanMcpText(args.examId, 80, 'examId', true))}`;
          return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/questions/reorder`, jsonBody: data });
        }
        default:
          fail(400, '不支持的考试编题操作。');
      }
    },
  },
  {
    name: 'exams_take',
    scope: 'exams:write',
    description: '作为考生参加在线考试：start（开始考试）、heartbeat（心跳保活）、save_answer（保存单题答案）、compile_code / run_code / judge_code（编程题编译/自测运行/测试用例评测）、finish_written（完成笔试进入实机阶段）、submit（最终交卷）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['start', 'heartbeat', 'save_answer', 'compile_code', 'run_code', 'judge_code', 'finish_written', 'submit'] },
        examId: { type: 'string', description: 'action=start 时必填考试 ID' },
        attemptId: { type: 'string', description: '除 start 外必填本人当前答卷 attemptId' },
        questionId: { type: 'string', description: 'save_answer 及代码编译/运行/判题时必填题目 ID' },
        answer: { type: 'object', description: 'save_answer 时的答案对象（单选: { selected: "B" }；多选: { selected: ["A","C"] }；判断: { selected: true }；填空: { blanks: ["..."] }；简答: { text: "..." }；编程: { language: "c", code: "..." }）' },
        language: { type: 'string', enum: ['c', 'python'], description: '编程题语言' },
        code: { type: 'string', description: '编程题代码源码' },
        stdin: { type: 'string', description: 'run_code 时的自测标准输入' },
        drafts: { type: 'object', description: 'finish_written / submit 时可选附带的未保存草稿映射' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      if (args.action === 'start') {
        const examId = cleanMcpText(args.examId, 80, 'examId', true);
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `/api/exams/${encodeURIComponent(examId)}/start`, jsonBody: {} });
      }
      const attemptId = cleanMcpText(args.attemptId, 80, 'attemptId', true);
      const base = `/api/exams/attempts/${encodeURIComponent(attemptId)}`;
      if (args.action === 'heartbeat') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/heartbeat`, jsonBody: {} });
      }
      if (args.action === 'save_answer') {
        const qid = cleanMcpText(args.questionId, 80, 'questionId', true);
        const rawAns = args.answer && typeof args.answer === 'object' && !Array.isArray(args.answer) ? { ...args.answer } : {};
        if (rawAns.selected === undefined) {
          if (Number.isInteger(rawAns.index) && rawAns.index >= 0 && rawAns.index < 26) {
            rawAns.selected = String.fromCharCode(65 + rawAns.index);
          } else if (Array.isArray(rawAns.indices)) {
            rawAns.selected = rawAns.indices
              .filter(i => Number.isInteger(i) && i >= 0 && i < 26)
              .map(i => String.fromCharCode(65 + i));
          } else if (typeof rawAns.value === 'boolean') {
            rawAns.selected = rawAns.value;
          }
        }
        return mcpInternalCaller(ctx, runtime, {
          method: 'PUT',
          pathname: `${base}/answers/${encodeURIComponent(qid)}`,
          jsonBody: { answer: rawAns },
        });
      }
      if (args.action === 'compile_code' || args.action === 'run_code' || args.action === 'judge_code') {
        const sub = args.action === 'compile_code' ? 'code/compile' : args.action === 'run_code' ? 'code/run' : 'code/judge';
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `${base}/${sub}`,
          jsonBody: {
            questionId: cleanMcpText(args.questionId, 80, 'questionId', true),
            language: args.language,
            code: args.code ?? '',
            stdin: args.stdin ?? '',
          },
        });
      }
      if (args.action === 'finish_written') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `${base}/finish-written`,
          jsonBody: { drafts: args.drafts || {} },
        });
      }
      if (args.action === 'submit') {
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `${base}/submit`,
          jsonBody: { drafts: args.drafts || {} },
        });
      }
      fail(400, '不支持的考生作答动作。');
    },
  },
  {
    name: 'exams_review_and_grade',
    scope: 'exams:write',
    description: '考试审批与阅卷：approve_attempt（组长审批单份考卷通过/驳回）、approve_batch（组长批量审批考卷）、grade_attempt（组长直接给单份考卷打分）、reset_attempt（组长重置考生重考）、assign_grading_task（组长派发阅卷任务给成员）、cancel_grading_task（撤回阅卷任务）、submit_task_grades（被指派的阅卷人提交阅卷任务评分）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['approve_attempt', 'approve_batch', 'grade_attempt', 'reset_attempt', 'assign_grading_task', 'cancel_grading_task', 'submit_task_grades'],
        },
        examId: { type: 'string', description: '除 submit_task_grades 外必填考试 ID' },
        attemptId: { type: 'string', description: '单份答卷操作时必填' },
        assignmentId: { type: 'string', description: 'cancel_grading_task / submit_task_grades 时必填阅卷任务 ID' },
        payload: { type: 'object', description: '操作详情（如 approve_attempt: { decision:"approved"|"rejected", note }；grade_attempt: { scores:{ [questionId]: 45 }, notes:{ [questionId]: "评语" }, graderComment }；assign_grading_task: { assignee, mode:"by_question"|"by_attempt"|"mixed", questionIds, attemptIds, dueDate }；submit_task_grades: { items:[{ attemptId, questionId, manualScore, graderNote }] }）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      const args = assertMcpObjectArgs(rawArgs);
      const data = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? { ...args.payload } : {};
      if (args.action === 'submit_task_grades') {
        const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
        return mcpInternalCaller(ctx, runtime, {
          method: 'PUT',
          pathname: `/api/exams/grading-tasks/${encodeURIComponent(assignmentId)}/grade`,
          jsonBody: data,
        });
      }
      const examId = cleanMcpText(args.examId, 80, 'examId', true);
      const base = `/api/exams/${encodeURIComponent(examId)}`;
      if (args.action === 'approve_batch') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/attempts/approve-batch`, jsonBody: data });
      }
      if (args.action === 'assign_grading_task') {
        if (data.assignee !== undefined && data.assigneeId === undefined) {
          data.assigneeId = resolveUserIdInput(data.assignee, '阅卷人');
        } else if (data.assigneeId !== undefined) {
          data.assigneeId = resolveUserIdInput(data.assigneeId, '阅卷人');
        }
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/grading-assignments`, jsonBody: data });
      }
      if (args.action === 'cancel_grading_task') {
        const assignmentId = cleanMcpText(args.assignmentId, 80, 'assignmentId', true);
        return mcpInternalCaller(ctx, runtime, { method: 'DELETE', pathname: `${base}/grading-assignments/${encodeURIComponent(assignmentId)}` });
      }
      const attemptId = cleanMcpText(args.attemptId, 80, 'attemptId', true);
      if (args.action === 'approve_attempt') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/attempts/${encodeURIComponent(attemptId)}/approve`, jsonBody: data });
      }
      if (args.action === 'grade_attempt') {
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
        return mcpInternalCaller(ctx, runtime, { method: 'PUT', pathname: `${base}/attempts/${encodeURIComponent(attemptId)}/grade`, jsonBody: data });
      }
      if (args.action === 'reset_attempt') {
        return mcpInternalCaller(ctx, runtime, { method: 'POST', pathname: `${base}/attempts/${encodeURIComponent(attemptId)}/reset`, jsonBody: data });
      }
      fail(400, '不支持的考试阅卷操作。');
    },
  },
];
