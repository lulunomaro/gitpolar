/**
 * @file       workflow.mjs
 * @brief      任务创建、指派、状态流转、审核、查询聚合、跨模块阅卷/批改任务钩子与自动审批处理器注册（Layer 3）。
 */

import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { runTx } from '../core/tx.mjs';
import { canManageDuties } from '../team-permissions.mjs';
import { leadsOrgTeam } from '../org-duties.mjs';
import { createNotification, getUserDisplayName } from '../notifications.mjs';
import {
  formatAutoApprovalNote,
  registerAutoApprovalHandler,
  resolveTaskReviewAutoApprover,
} from '../auto-approval.mjs';
import {
  PRIORITY_MAP,
  TASK_PRIORITIES,
  TASK_STATUS_LABELS,
  addDaysYmd,
  daysBetweenYmd,
  isValidCalendarDate,
  parseAssigneeIds,
  parseDueSchedule,
  parsePriority,
  parseStrictBoolean,
  parseTextField,
  resolveTaskStartDate,
  shanghaiTodayParts,
} from './schema.mjs';
import {
  buildOrgSnapshot,
  displayNameSql,
  ensureTeamByName,
  isDirectAssigneeOfTask,
  isTaskAdmin,
  validateAssigneesForTeam,
} from './access.mjs';

export function nextTaskNumber() {
  db.prepare(`
    UPDATE task_sequence
    SET last_number = MAX(last_number, COALESCE((SELECT MAX(number) FROM tasks), 0)) + 1
    WHERE id = 1
  `).run();
  return db.prepare('SELECT last_number AS n FROM task_sequence WHERE id = 1').get().n;
}

export function logTaskEvent(taskId, actorId, event, detail = '', at = now()) {
  db.prepare('INSERT INTO task_events(task_id, actor_id, event, detail, created_at) VALUES(?, ?, ?, ?, ?)')
    .run(taskId, actorId, event, String(detail || '').slice(0, 1000), at);
}

export function replaceTaskAssignees(taskId, nextAssigneeIds, preserveCompleted, at) {
  const existingRows = db
    .prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=?')
    .all(taskId);
  const prevMap = new Map(existingRows.map((r) => [r.userId, r.completedAt]));
  db.prepare('DELETE FROM task_assignees WHERE task_id=?').run(taskId);
  const insert = db.prepare(
    'INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, ?, ?)',
  );
  for (const uid of nextAssigneeIds) {
    const doneAt = preserveCompleted && prevMap.has(uid) ? prevMap.get(uid) || null : null;
    insert.run(taskId, uid, doneAt, at);
  }
}

export function hydrateTasks(rows, user, org, includeEvents = false) {
  if (!rows.length) return [];
  const taskIds = rows.map((r) => r.id);
  const placeholders = taskIds.map(() => '?').join(',');
  const assigneeRows = db
    .prepare(`
      SELECT ta.task_id AS taskId, ta.user_id AS userId, ta.completed_at AS completedAt, ta.assigned_at AS assignedAt,
        u.username, ${displayNameSql('u')} AS name
      FROM task_assignees ta
      JOIN users u ON u.id = ta.user_id
      WHERE ta.task_id IN (${placeholders})
      ORDER BY ta.assigned_at ASC, name COLLATE NOCASE ASC, ta.user_id ASC
    `)
    .all(...taskIds);

  const assigneesByTask = new Map();
  for (const a of assigneeRows) {
    if (!assigneesByTask.has(a.taskId)) assigneesByTask.set(a.taskId, []);
    assigneesByTask.get(a.taskId).push({
      userId: a.userId,
      username: a.username,
      name: a.name,
      completed: Boolean(a.completedAt),
      completedAt: a.completedAt || null,
    });
  }

  const eventsByTask = new Map();
  if (includeEvents) {
    const eventRows = db
      .prepare(`
        SELECT e.id, e.task_id AS taskId, e.actor_id AS actorId, u.username AS actorUsername,
          ${displayNameSql('u')} AS actorName, e.event, e.detail, e.created_at AS createdAt
        FROM task_events e
        JOIN users u ON u.id = e.actor_id
        WHERE e.task_id IN (${placeholders})
        ORDER BY e.id ASC
      `)
      .all(...taskIds);
    for (const ev of eventRows) {
      if (!eventsByTask.has(ev.taskId)) eventsByTask.set(ev.taskId, []);
      eventsByTask.get(ev.taskId).push({
        id: ev.id,
        actorId: ev.actorId,
        actorUsername: ev.actorUsername,
        actorName: ev.actorName,
        event: ev.event,
        detail: ev.detail,
        createdAt: ev.createdAt,
      });
    }
  }

  const { nowDueAt, today } = shanghaiTodayParts();

  return rows.map((row) => {
    const assignees = assigneesByTask.get(row.id) || [];
    const myEntry = assignees.find((a) => a.userId === user.id) || null;
    const isAssignee = Boolean(myEntry);
    const leadsThisTeam = org.myLeadTeamSet.has(row.teamId);
    const canManageTeam = org.admin || leadsThisTeam;
    const completedAssigneeCount = assignees.filter((a) => a.completed).length;
    const priorityInfo = PRIORITY_MAP.get(row.priority) || TASK_PRIORITIES[2];
    const teamLeaders = org.sortUsers(org.leadsByTeam.get(row.teamId) || new Set()).map((u) => ({
      userId: u.id,
      username: u.username,
      name: u.name,
    }));
    const isOverdue = row.status === 'open' && row.dueAt < nowDueAt;
    const isDueToday = row.status === 'open' && row.dueDate === today;
    const effectiveStartDate =
      row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
        ? row.startDate
        : row.dueDate;
    const durationDays = Math.max(1, daysBetweenYmd(effectiveStartDate, row.dueDate) + 1);
    const sourceLabel =
      row.externalSource === 'feishu_project'
        ? '飞书立项同步'
        : row.externalSource === 'exam_grading'
          ? '在线考试阅卷'
          : row.externalSource === 'homework_grading'
            ? '作业批改任务'
            : row.sourceKind === 'proposed'
              ? '提报审核'
              : '组长/管理员下达';
    const isManagedGrading =
      row.externalSource === 'exam_grading' || row.externalSource === 'homework_grading';

    return {
      id: row.number,
      number: row.number,
      teamId: row.teamId,
      teamName: row.teamName || org.teamById.get(row.teamId)?.name || row.teamId,
      teamLeaders,
      title: row.title,
      description: row.description,
      priority: row.priority,
      priorityLabel: priorityInfo.label,
      priorityRank: priorityInfo.rank,
      startDate: effectiveStartDate,
      dueDate: row.dueDate,
      dueTime: row.dueTime,
      dueAt: row.dueAt,
      durationDays,
      isOverdue,
      isDueToday,
      sourceKind: row.sourceKind,
      sourceLabel,
      externalSource: row.externalSource || '',
      externalId: row.externalId || '',
      externalUrl: row.externalUrl || '',
      status: row.status,
      statusLabel: TASK_STATUS_LABELS[row.status] || row.status,
      assignees,
      isMultiAssignee: assignees.length > 1,
      completedAssigneeCount,
      totalAssigneeCount: assignees.length,
      isAssignee,
      myCompleted: Boolean(myEntry?.completed),
      creatorId: row.creatorId,
      creatorUsername: row.creatorUsername,
      creatorName: row.creatorName,
      targetLeaderId: row.targetLeaderId || null,
      targetLeaderName: row.targetLeaderName || '',
      reviewedBy: row.reviewedBy || null,
      reviewedByName: row.reviewedByName || '',
      reviewedAt: row.reviewedAt || null,
      reviewNote: row.reviewNote || '',
      completedBy: row.completedBy || null,
      completedByName: row.completedByName || '',
      completedAt: row.completedAt || null,
      adminOverride: Boolean(row.adminOverride),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      canEdit: isManagedGrading ? false : canManageTeam,
      canReview: isManagedGrading ? false : row.status === 'pending_review' && canManageTeam,
      canResubmit: isManagedGrading ? false : row.status === 'rejected' && row.creatorId === user.id,
      canDelete: isManagedGrading
        ? false
        : canManageTeam ||
          ((row.status === 'pending_review' || row.status === 'rejected') && row.creatorId === user.id),
      canCompleteWhole: isManagedGrading
        ? false
        : (row.status === 'open' || row.status === 'completed') &&
          (canManageTeam || (assignees.length === 1 && isAssignee)),
      canToggleMyPart: isManagedGrading
        ? false
        : (row.status === 'open' || row.status === 'completed') && isAssignee,
      ...(includeEvents ? { events: eventsByTask.get(row.id) || [] } : {}),
    };
  });
}

const BASE_TASK_SELECT = `
  SELECT t.id, t.number, t.team_id AS teamId, tm.name AS teamName,
    t.title, t.description, t.priority,
    t.start_date AS startDate, t.due_date AS dueDate, t.due_time AS dueTime, t.due_at AS dueAt,
    t.source_kind AS sourceKind, t.status,
    t.external_source AS externalSource, t.external_id AS externalId, t.external_url AS externalUrl,
    t.creator_id AS creatorId, cu.username AS creatorUsername, ${displayNameSql('cu')} AS creatorName,
    t.target_leader_id AS targetLeaderId, ${displayNameSql('lu')} AS targetLeaderName,
    t.reviewed_by AS reviewedBy, ${displayNameSql('ru')} AS reviewedByName,
    t.reviewed_at AS reviewedAt, t.review_note AS reviewNote,
    t.completed_by AS completedBy, ${displayNameSql('du')} AS completedByName,
    t.completed_at AS completedAt,
    t.admin_override AS adminOverride,
    t.created_at AS createdAt, t.updated_at AS updatedAt
  FROM tasks t
  LEFT JOIN pc_teams tm ON tm.id = t.team_id
  JOIN users cu ON cu.id = t.creator_id
  LEFT JOIN users lu ON lu.id = t.target_leader_id
  LEFT JOIN users ru ON ru.id = t.reviewed_by
  LEFT JOIN users du ON du.id = t.completed_by
`;

export function getVisibleTaskRowByNumber(number, user, org) {
  if (!Number.isSafeInteger(number) || number < 1) fail(404, '找不到该任务。');
  const row = db.prepare(`${BASE_TASK_SELECT} WHERE t.number = ?`).get(number);
  if (!row) fail(404, '找不到该任务。');
  if (row.externalSource === 'exam_grading' || row.externalSource === 'homework_grading') {
    const allowedGradingViewer =
      org.admin ||
      row.creatorId === user.id ||
      isDirectAssigneeOfTask(row.id, user.id) ||
      org.myLeadTeamSet.has(row.teamId);
    if (!allowedGradingViewer) {
      fail(
        403,
        row.externalSource === 'homework_grading'
          ? '作业批改任务仅对指派的批改人、派发人、本组组长与管理员可见。'
          : '阅卷任务仅对指派的阅卷人、派发人、本组组长与管理员可见。',
      );
    }
    return row;
  }
  if (!org.admin && !org.visibleTeamSet.has(row.teamId) && !isDirectAssigneeOfTask(row.id, user.id)) {
    fail(403, '只能查看本组任务，跨组查看需要管理员权限。');
  }
  return row;
}

export function getTaskDetail(user, org, number) {
  const row = getVisibleTaskRowByNumber(number, user, org);
  return hydrateTasks([row], user, org, true)[0];
}

function tryAutoApproveTaskInsideTx({
  taskId,
  taskNumber,
  teamId,
  title,
  dueDate,
  dueTime,
  creatorId,
  assigneeIds,
  targetLeaderId = null,
  adminOverride = false,
  org,
  at = now(),
  explicitApprover = null,
}) {
  const matched = explicitApprover || resolveTaskReviewAutoApprover({ teamId, targetLeaderId });
  if (!matched?.user?.id || !assigneeIds.length) return false;
  const approver = matched.user;
  const approverIsAdmin = isTaskAdmin(approver);
  const teamMemberIds = org.membersByTeam.get(teamId) || new Set();
  const teamLeads = org.leadsByTeam.get(teamId) || new Set();
  let usedOverride = Boolean(adminOverride);
  if (approverIsAdmin && !teamLeads.has(approver.id)) usedOverride = true;
  for (const uid of assigneeIds) {
    if (!org.memberById.has(uid) && !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) {
      return false;
    }
    if (!teamMemberIds.has(uid)) {
      if (!approverIsAdmin) return false;
      usedOverride = true;
    }
  }
  const autoNote = formatAutoApprovalNote(matched.note, '已按个人自动审批规则审核通过并下达任务');
  db.prepare(`
    UPDATE tasks
    SET status='open', reviewed_by=?, reviewed_at=?, review_note=?, admin_override=?, updated_at=?
    WHERE id=?
  `).run(approver.id, at, autoNote, usedOverride ? 1 : 0, at, taskId);
  logTaskEvent(taskId, approver.id, 'approved', autoNote, at);
  const teamName = org.teamById.get(teamId)?.name || '任务组';
  createNotification({
    recipients: assigneeIds,
    category: 'task',
    eventType: 'task_assigned',
    title: `你收到新任务 #${taskNumber}：${title}`,
    body: `${getUserDisplayName(approver)} 自动审核通过并下达了「${teamName}」任务 · DDL：${dueDate} ${dueTime} · ${autoNote}`,
    linkUrl: `/tasks/#task/${taskNumber}`,
    actor: approver,
    meta: { taskNumber, teamId },
    at,
  });
  if (!assigneeIds.includes(creatorId)) {
    createNotification({
      recipients: [creatorId],
      category: 'task',
      eventType: 'task_approved',
      title: `你提报的任务 #${taskNumber} 已自动审核通过：${title}`,
      body: `${getUserDisplayName(approver)} 的自动审批规则已批准并正式下达该任务 · ${autoNote}`,
      linkUrl: `/tasks/#task/${taskNumber}`,
      actor: approver,
      meta: { taskNumber, teamId },
      at,
    });
  }
  return true;
}

export function createTask(user, dynamicTeamIds, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const mode = input.mode === 'assign' ? 'assign' : input.mode === 'propose' ? 'propose' : '';
  if (!mode) fail(400, '请指定操作类型：提任务（propose）或下任务（assign）。');

  const title = parseTextField(input.title, '任务事项标题', 160, true);
  const description = parseTextField(input.description ?? '', '任务详细说明', 6000, false);
  const priority = parsePriority(input.priority, 'medium');
  const { dueDate, dueTime, dueAt } = parseDueSchedule(input);
  const startDate = resolveTaskStartDate(input, dueDate, null);
  const assigneeIds = parseAssigneeIds(input.assigneeIds);
  const requestedTeamId = typeof input.teamId === 'string' ? input.teamId.trim() : '';

  return runTx(() => {
    const org = buildOrgSnapshot(user, dynamicTeamIds, false);
    let teamId = requestedTeamId;
    if (!teamId) {
      if (mode === 'assign') {
        if (org.myLeadTeamIds.length === 1) teamId = org.myLeadTeamIds[0];
        else if (org.admin && org.teams.length === 1) teamId = org.teams[0].id;
        else fail(400, '请选择要下达任务的组别。');
      } else {
        if (org.myMemberTeamIds.length === 1) teamId = org.myMemberTeamIds[0];
        else if (org.admin && org.teams.length === 1) teamId = org.teams[0].id;
        else {
          fail(
            400,
            org.myMemberTeamIds.length
              ? '请选择要提报任务的所属组别。'
              : '当前账号尚未归属任何组别，请联系管理员分配组别后再提任务。',
          );
        }
      }
    }
    if (!org.teamById.has(teamId)) fail(404, '所选组别不存在。');

    let adminOverride = false;
    if (mode === 'propose') {
      if (!org.myMemberTeamSet.has(teamId)) {
        if (!org.admin) {
          fail(
            403,
            org.myMemberTeamIds.length
              ? '组员只能给自己的组长提任务，跨组提任务需要管理员权限。'
              : '当前账号尚未归属任何组别，请联系管理员分配组别后再提任务。',
          );
        }
        adminOverride = true;
      }
    } else if (!org.myLeadTeamSet.has(teamId)) {
      if (!org.admin) {
        fail(
          403,
          org.myLeadTeamIds.length
            ? '组长只能给自己的组员下任务，跨组下任务需要管理员权限。'
            : '普通组员不能直接下任务，请使用「提任务」提交给自己的组长审核。',
        );
      }
      adminOverride = true;
    }

    const crossMemberOverride = validateAssigneesForTeam(org, teamId, assigneeIds, org.admin);
    if (crossMemberOverride) adminOverride = true;

    const teamLeadSet = org.leadsByTeam.get(teamId) || new Set();
    let targetLeaderId = null;
    if (mode === 'propose') {
      if (input.targetLeaderId !== undefined && input.targetLeaderId !== null && input.targetLeaderId !== '') {
        const lid = Number(input.targetLeaderId);
        if (!Number.isSafeInteger(lid) || !teamLeadSet.has(lid)) {
          fail(400, '所选审核人不是该组的组长。');
        }
        targetLeaderId = lid;
      } else if (teamLeadSet.size === 1) {
        targetLeaderId = [...teamLeadSet][0];
      }
    }

    const status = mode === 'propose' ? 'pending_review' : 'open';
    const sourceKind = mode === 'propose' ? 'proposed' : 'assigned';
    const nextNum = nextTaskNumber();
    const at = now();
    const res = db
      .prepare(`
        INSERT INTO tasks(
          number, team_id, title, description, priority,
          start_date, due_date, due_time, due_at, source_kind, status,
          creator_id, target_leader_id, admin_override, created_at, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        nextNum,
        teamId,
        title,
        description,
        priority,
        startDate,
        dueDate,
        dueTime,
        dueAt,
        sourceKind,
        status,
        user.id,
        targetLeaderId,
        adminOverride ? 1 : 0,
        at,
        at,
      );
    const taskId = Number(res.lastInsertRowid);
    const insertAssignee = db.prepare(
      'INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, NULL, ?)',
    );
    for (const uid of assigneeIds) {
      insertAssignee.run(taskId, uid, at);
    }
    logTaskEvent(
      taskId,
      user.id,
      mode === 'propose' ? 'proposed' : 'assigned',
      adminOverride ? '管理员越权创建' : '',
      at,
    );
    const teamName = org.teamById.get(teamId)?.name || '任务组';
    const prioLabel = PRIORITY_MAP.get(priority)?.label || priority;
    const taskLink = `/tasks/#task/${nextNum}`;
    if (mode === 'propose') {
      const autoApproved = tryAutoApproveTaskInsideTx({
        taskId,
        taskNumber: nextNum,
        teamId,
        title,
        dueDate,
        dueTime,
        creatorId: user.id,
        assigneeIds,
        targetLeaderId,
        adminOverride,
        org,
        at,
      });
      if (!autoApproved) {
        const reviewers = targetLeaderId ? [targetLeaderId] : [...teamLeadSet];
        createNotification({
          recipients: reviewers,
          category: 'task',
          eventType: 'task_proposed',
          title: `有新任务待你审核 #${nextNum}：${title}`,
          body: `${getUserDisplayName(user)} 向「${teamName}」提报了任务 · 优先级：${prioLabel} · DDL：${dueDate} ${dueTime}`,
          linkUrl: taskLink,
          actor: user,
          meta: { taskNumber: nextNum, teamId, teamName },
          at,
        });
      }
    } else {
      createNotification({
        recipients: assigneeIds,
        category: 'task',
        eventType: 'task_assigned',
        title: `你收到新任务 #${nextNum}：${title}`,
        body: `${getUserDisplayName(user)} 下发了「${teamName}」任务 · 优先级：${prioLabel} · DDL：${dueDate} ${dueTime}`,
        linkUrl: taskLink,
        actor: user,
        meta: { taskNumber: nextNum, teamId, teamName },
        at,
      });
    }
    return { task: getTaskDetail(user, org, nextNum) };
  });
}

function checkExpectedVersion(input, row) {
  if (
    typeof input.expectedUpdatedAt === 'string' &&
    input.expectedUpdatedAt &&
    input.expectedUpdatedAt !== row.updatedAt
  ) {
    fail(409, '该任务已被其他人更新，请刷新后再操作。');
  }
}

export function actOnTask(user, dynamicTeamIds, number, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const action = String(input.action || '').trim();

  return runTx(() => {
    const org = buildOrgSnapshot(user, dynamicTeamIds, false);
    const row = getVisibleTaskRowByNumber(number, user, org);
    if (row.externalSource === 'exam_grading') {
      fail(
        409,
        '在线考试阅卷任务由在线考试中心自动同步状态，请前往在线阅卷工作台评分结单，或由组长在考试审批页撤回。',
      );
    }
    if (row.externalSource === 'homework_grading') {
      fail(
        409,
        '作业批改任务由作业中心自动同步状态，请前往作业批改工作台评分结单，或由组长在作业批改页撤回。',
      );
    }
    const leadsThisTeam = org.myLeadTeamSet.has(row.teamId);
    const canManageTeam = org.admin || leadsThisTeam;
    const at = now();

    if (action === 'edit') {
      if (!canManageTeam) {
        fail(403, '只有本组组长或管理员可以更改人员、任务内容、优先级和截止时间。');
      }
      checkExpectedVersion(input, row);

      let nextTeamId = row.teamId;
      let usedOverride = Boolean(row.adminOverride);
      if (input.teamId !== undefined && String(input.teamId).trim() !== row.teamId) {
        if (!org.admin) {
          fail(403, '只有管理员可以将任务调整到其他组别。');
        }
        nextTeamId = String(input.teamId).trim();
        if (!org.teamById.has(nextTeamId)) fail(404, '目标组别不存在。');
        usedOverride = true;
      }

      const nextTitle =
        input.title !== undefined
          ? parseTextField(input.title, '任务事项标题', 160, true)
          : row.title;
      const nextDesc =
        input.description !== undefined
          ? parseTextField(input.description, '任务详细说明', 6000, false)
          : row.description;
      const nextPriority =
        input.priority !== undefined ? parsePriority(input.priority, row.priority) : row.priority;

      const hasScheduleChange =
        input.dueDate !== undefined || input.dueTime !== undefined || input.ddl !== undefined;
      const schedule = hasScheduleChange
        ? parseDueSchedule(input, row.dueDate, row.dueTime)
        : { dueDate: row.dueDate, dueTime: row.dueTime, dueAt: row.dueAt };
      const prevStartDate =
        row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
          ? row.startDate
          : row.dueDate;
      const nextStartDate = resolveTaskStartDate(input, schedule.dueDate, prevStartDate);

      let nextAssigneeIds = null;
      if (input.assigneeIds !== undefined) {
        nextAssigneeIds = parseAssigneeIds(input.assigneeIds);
        const crossOverride = validateAssigneesForTeam(org, nextTeamId, nextAssigneeIds, org.admin);
        if (crossOverride) usedOverride = true;
      } else if (nextTeamId !== row.teamId) {
        const currentIds = db
          .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
          .all(row.id)
          .map((r) => r.userId);
        const crossOverride = validateAssigneesForTeam(org, nextTeamId, currentIds, org.admin);
        if (crossOverride) usedOverride = true;
      }

      const changes = [];
      if (nextTeamId !== row.teamId) changes.push(`组别→${org.teamById.get(nextTeamId)?.name}`);
      if (nextTitle !== row.title || nextDesc !== row.description) changes.push('任务内容');
      if (nextPriority !== row.priority) changes.push(`优先级→${PRIORITY_MAP.get(nextPriority)?.label}`);
      if (nextStartDate !== prevStartDate) changes.push(`开始日期→${nextStartDate}`);
      if (schedule.dueAt !== row.dueAt) changes.push(`DDL→${schedule.dueDate} ${schedule.dueTime}`);
      if (nextAssigneeIds) changes.push('执行人员');

      // 若调整了组别且原指定审核组长不属于新组，重算审核组长
      let nextTargetLeaderId = row.targetLeaderId;
      if (nextTeamId !== row.teamId) {
        const nextLeads = org.leadsByTeam.get(nextTeamId) || new Set();
        if (!nextTargetLeaderId || !nextLeads.has(nextTargetLeaderId)) {
          nextTargetLeaderId = nextLeads.size === 1 ? [...nextLeads][0] : null;
        }
      }

      db.prepare(`
        UPDATE tasks
        SET team_id=?, target_leader_id=?, title=?, description=?, priority=?,
            start_date=?, due_date=?, due_time=?, due_at=?, admin_override=?, updated_at=?
        WHERE id=?
      `).run(
        nextTeamId,
        nextTargetLeaderId,
        nextTitle,
        nextDesc,
        nextPriority,
        nextStartDate,
        schedule.dueDate,
        schedule.dueTime,
        schedule.dueAt,
        usedOverride ? 1 : 0,
        at,
        row.id,
      );

      const prevAssigneeIds = db
        .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
        .all(row.id)
        .map((r) => r.userId);
      if (changes.length) {
        logTaskEvent(row.id, user.id, 'edited', `更新了${changes.join('、')}`, at);
      }

      if (nextAssigneeIds) {
        replaceTaskAssignees(row.id, nextAssigneeIds, true, at);
        const hasPendingAssignee = Boolean(
          db
            .prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND completed_at IS NULL LIMIT 1')
            .get(row.id),
        );
        const totalAssignees = db
          .prepare('SELECT COUNT(*) AS n FROM task_assignees WHERE task_id=?')
          .get(row.id).n;
        if (row.status === 'open' && totalAssignees > 0 && !hasPendingAssignee) {
          db.prepare(
            "UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?",
          ).run(user.id, at, at, row.id);
          logTaskEvent(row.id, user.id, 'completed', '人员调整后当前执行人均已完成，任务归入已完成', at);
        } else if (row.status === 'completed' && hasPendingAssignee) {
          db.prepare(
            "UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?",
          ).run(at, row.id);
          logTaskEvent(row.id, user.id, 'reopened', '新增待完成执行人，任务移回未完成', at);
        }
      }

      const taskLink = `/tasks/#task/${number}`;
      const nextTeamName = org.teamById.get(nextTeamId)?.name || '任务组';
      const finalAssignees = nextAssigneeIds || prevAssigneeIds;
      const prevSet = new Set(prevAssigneeIds);
      const nextSet = new Set(finalAssignees);
      const addedAssignees = finalAssignees.filter((id) => !prevSet.has(id));
      const removedAssignees = prevAssigneeIds.filter((id) => !nextSet.has(id));
      const keptAssignees = finalAssignees.filter((id) => prevSet.has(id));
      if (addedAssignees.length) {
        createNotification({
          recipients: addedAssignees,
          category: 'task',
          eventType: 'task_assigned',
          title: `你被分配到任务 #${number}：${nextTitle}`,
          body: `${getUserDisplayName(user)} 将你加入「${nextTeamName}」任务执行人 · DDL：${schedule.dueDate} ${schedule.dueTime}`,
          linkUrl: taskLink,
          actor: user,
          meta: { taskNumber: number, teamId: nextTeamId },
          at,
        });
      }
      if (removedAssignees.length) {
        createNotification({
          recipients: removedAssignees,
          category: 'task',
          eventType: 'task_unassigned',
          title: `你已从任务 #${number} 执行人中移出：${row.title}`,
          body: `${getUserDisplayName(user)} 将你移出了该任务执行人列表`,
          linkUrl: '/tasks/',
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      if (changes.length && keptAssignees.length) {
        createNotification({
          recipients: keptAssignees,
          category: 'task',
          eventType: 'task_updated',
          title: `任务 #${number} 有更新：${nextTitle}`,
          body: `${getUserDisplayName(user)} 更新了${changes.join('、')}`,
          linkUrl: taskLink,
          actor: user,
          meta: { taskNumber: number, teamId: nextTeamId },
          at,
        });
      }

      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'review') {
      if (!canManageTeam) {
        fail(403, '只有本组组长或管理员可以审核提报的任务。');
      }
      checkExpectedVersion(input, row);
      if (row.status !== 'pending_review') {
        fail(409, '该任务当前不在待审核状态。');
      }
      const decision = String(input.decision || '').trim();
      if (!['approve', 'reject'].includes(decision)) {
        fail(400, '请选择审核结果：通过（approve）或驳回（reject）。');
      }
      const reviewNote = parseTextField(input.note ?? input.reviewNote ?? '', '审核备注', 1000, false);

      if (decision === 'reject') {
        db.prepare(`
          UPDATE tasks
          SET status='rejected', reviewed_by=?, reviewed_at=?, review_note=?, updated_at=?
          WHERE id=?
        `).run(user.id, at, reviewNote, at, row.id);
        logTaskEvent(row.id, user.id, 'rejected', reviewNote || '审核未通过', at);
        createNotification({
          recipients: [row.creatorId],
          category: 'task',
          eventType: 'task_rejected',
          title: `你提报的任务 #${number} 被驳回：${row.title}`,
          body: `${getUserDisplayName(user)} 驳回了该任务${reviewNote ? ' · 原因：' + reviewNote : ''}`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
        return { task: getTaskDetail(user, org, number) };
      }

      // approve: 即使原样通过也按当前名册复核全部执行人是否属于本组（组长不可批准跨组或已退组人员）
      const nextTitle =
        input.title !== undefined
          ? parseTextField(input.title, '任务事项标题', 160, true)
          : row.title;
      const nextDesc =
        input.description !== undefined
          ? parseTextField(input.description, '任务详细说明', 6000, false)
          : row.description;
      const nextPriority =
        input.priority !== undefined ? parsePriority(input.priority, row.priority) : row.priority;
      const hasSchedule =
        input.dueDate !== undefined || input.dueTime !== undefined || input.ddl !== undefined;
      const schedule = hasSchedule
        ? parseDueSchedule(input, row.dueDate, row.dueTime)
        : { dueDate: row.dueDate, dueTime: row.dueTime, dueAt: row.dueAt };
      const prevReviewStartDate =
        row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
          ? row.startDate
          : row.dueDate;
      const nextReviewStartDate = resolveTaskStartDate(input, schedule.dueDate, prevReviewStartDate);

      let usedOverride = Boolean(row.adminOverride);
      if (org.admin && !leadsThisTeam) usedOverride = true;

      const effectiveAssigneeIds =
        input.assigneeIds !== undefined
          ? parseAssigneeIds(input.assigneeIds)
          : db
              .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
              .all(row.id)
              .map((r) => r.userId);
      if (!effectiveAssigneeIds.length) fail(400, '请至少选择一位任务执行人。');
      const crossOverride = validateAssigneesForTeam(org, row.teamId, effectiveAssigneeIds, org.admin);
      if (crossOverride) usedOverride = true;
      if (input.assigneeIds !== undefined) {
        replaceTaskAssignees(row.id, effectiveAssigneeIds, false, at);
      }

      db.prepare(`
        UPDATE tasks
        SET title=?, description=?, priority=?,
            start_date=?, due_date=?, due_time=?, due_at=?,
            status='open', reviewed_by=?, reviewed_at=?, review_note=?,
            admin_override=?, updated_at=?
        WHERE id=?
      `).run(
        nextTitle,
        nextDesc,
        nextPriority,
        nextReviewStartDate,
        schedule.dueDate,
        schedule.dueTime,
        schedule.dueAt,
        user.id,
        at,
        reviewNote,
        usedOverride ? 1 : 0,
        at,
        row.id,
      );
      logTaskEvent(row.id, user.id, 'approved', reviewNote || '审核通过并下达任务', at);
      const approveTeamName = org.teamById.get(row.teamId)?.name || '任务组';
      createNotification({
        recipients: effectiveAssigneeIds,
        category: 'task',
        eventType: 'task_assigned',
        title: `你收到新任务 #${number}：${nextTitle}`,
        body: `${getUserDisplayName(user)} 审核通过并下达了「${approveTeamName}」任务 · DDL：${schedule.dueDate} ${schedule.dueTime}${reviewNote ? ' · 备注：' + reviewNote : ''}`,
        linkUrl: `/tasks/#task/${number}`,
        actor: user,
        meta: { taskNumber: number, teamId: row.teamId },
        at,
      });
      if (!effectiveAssigneeIds.includes(row.creatorId)) {
        createNotification({
          recipients: [row.creatorId],
          category: 'task',
          eventType: 'task_approved',
          title: `你提报的任务 #${number} 已审核通过：${nextTitle}`,
          body: `${getUserDisplayName(user)} 已批准并正式下达该任务${reviewNote ? ' · 备注：' + reviewNote : ''}`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'resubmit') {
      if (row.creatorId !== user.id && !canManageTeam) {
        fail(403, '只有原提报人、本组组长或管理员可以重新提交该任务。');
      }
      checkExpectedVersion(input, row);
      if (!org.admin && !org.myMemberTeamSet.has(row.teamId)) {
        fail(403, '你已不在该组别中，无法重新提交该组任务。');
      }
      if (row.status !== 'rejected') {
        fail(409, '只有已驳回的任务可以修改后重新提交审核。');
      }
      const nextTitle =
        input.title !== undefined
          ? parseTextField(input.title, '任务事项标题', 160, true)
          : row.title;
      const nextDesc =
        input.description !== undefined
          ? parseTextField(input.description, '任务详细说明', 6000, false)
          : row.description;
      const nextPriority =
        input.priority !== undefined ? parsePriority(input.priority, row.priority) : row.priority;
      const hasSchedule =
        input.dueDate !== undefined || input.dueTime !== undefined || input.ddl !== undefined;
      const schedule = hasSchedule
        ? parseDueSchedule(input, row.dueDate, row.dueTime)
        : { dueDate: row.dueDate, dueTime: row.dueTime, dueAt: row.dueAt };
      const prevResubmitStartDate =
        row.startDate && isValidCalendarDate(row.startDate) && row.startDate <= row.dueDate
          ? row.startDate
          : row.dueDate;
      const nextResubmitStartDate = resolveTaskStartDate(input, schedule.dueDate, prevResubmitStartDate);

      let usedOverride = Boolean(row.adminOverride);
      const effectiveAssigneeIds =
        input.assigneeIds !== undefined
          ? parseAssigneeIds(input.assigneeIds)
          : db
              .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
              .all(row.id)
              .map((r) => r.userId);
      const crossOverride = validateAssigneesForTeam(org, row.teamId, effectiveAssigneeIds, org.admin);
      if (crossOverride) usedOverride = true;
      if (input.assigneeIds !== undefined) {
        replaceTaskAssignees(row.id, effectiveAssigneeIds, false, at);
      }

      const teamLeads = org.leadsByTeam.get(row.teamId) || new Set();
      let nextTargetLeaderId =
        row.targetLeaderId && teamLeads.has(row.targetLeaderId) ? row.targetLeaderId : null;
      if (!nextTargetLeaderId && teamLeads.size === 1) nextTargetLeaderId = [...teamLeads][0];

      db.prepare(`
        UPDATE tasks
        SET title=?, description=?, priority=?,
            start_date=?, due_date=?, due_time=?, due_at=?, target_leader_id=?,
            status='pending_review', reviewed_by=NULL, reviewed_at=NULL, review_note='',
            admin_override=?, updated_at=?
        WHERE id=?
      `).run(
        nextTitle,
        nextDesc,
        nextPriority,
        nextResubmitStartDate,
        schedule.dueDate,
        schedule.dueTime,
        schedule.dueAt,
        nextTargetLeaderId,
        usedOverride ? 1 : 0,
        at,
        row.id,
      );
      logTaskEvent(row.id, user.id, 'resubmitted', '修改后重新提交组长审核', at);
      const autoApproved = tryAutoApproveTaskInsideTx({
        taskId: row.id,
        taskNumber: number,
        teamId: row.teamId,
        title: nextTitle,
        dueDate: schedule.dueDate,
        dueTime: schedule.dueTime,
        creatorId: row.creatorId,
        assigneeIds: effectiveAssigneeIds,
        targetLeaderId: nextTargetLeaderId,
        adminOverride: usedOverride,
        org,
        at,
      });
      if (!autoApproved) {
        createNotification({
          recipients: nextTargetLeaderId ? [nextTargetLeaderId] : [...teamLeads],
          category: 'task',
          eventType: 'task_resubmitted',
          title: `任务 #${number} 已修改并重新提交审核：${nextTitle}`,
          body: `${getUserDisplayName(user)} 重新提交了任务，请前往审核`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'complete') {
      checkExpectedVersion(input, row);
      if (row.status !== 'open' && row.status !== 'completed') {
        fail(409, '待审核或已驳回的任务无法标记完成状态。');
      }
      const assigneeRows = db
        .prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=?')
        .all(row.id);
      const isAssignee = assigneeRows.some((a) => a.userId === user.id);
      const isSingleAssignee = assigneeRows.length === 1 && isAssignee;
      if (!canManageTeam && !isSingleAssignee) {
        fail(
          403,
          isAssignee
            ? '多人任务请点击「完成我的部分」，或由组长/管理员整单标记完成。'
            : '只有任务执行人、本组组长或管理员可以更新任务完成状态。',
        );
      }
      const done = parseStrictBoolean(input.done, '完成状态');
      if (done) {
        if (row.status === 'completed') {
          return { task: getTaskDetail(user, org, number) };
        }
        db.prepare('UPDATE task_assignees SET completed_at = COALESCE(completed_at, ?) WHERE task_id = ?').run(
          at,
          row.id,
        );
        db.prepare(
          "UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?",
        ).run(user.id, at, at, row.id);
        logTaskEvent(row.id, user.id, 'completed', '标记任务为已完成', at);
      } else {
        if (row.status === 'open' && assigneeRows.every((a) => !a.completedAt)) {
          return { task: getTaskDetail(user, org, number) };
        }
        db.prepare('UPDATE task_assignees SET completed_at = NULL WHERE task_id = ?').run(row.id);
        db.prepare(
          "UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?",
        ).run(at, row.id);
        logTaskEvent(row.id, user.id, 'reopened', '将任务移回未完成', at);
      }
      createNotification({
        recipients: [
          row.creatorId,
          ...(org.leadsByTeam.get(row.teamId) || []),
          ...assigneeRows.map((a) => a.userId),
        ],
        category: 'task',
        eventType: done ? 'task_completed' : 'task_reopened',
        title: done ? `任务 #${number} 已完成：${row.title}` : `任务 #${number} 已重新打开：${row.title}`,
        body: `${getUserDisplayName(user)} ${done ? '将任务标记为已完成' : '将任务移回未完成'}`,
        linkUrl: `/tasks/#task/${number}`,
        actor: user,
        meta: { taskNumber: number, teamId: row.teamId },
        at,
      });
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'toggle_my_done') {
      checkExpectedVersion(input, row);
      if (row.status !== 'open' && row.status !== 'completed') {
        fail(409, '待审核或已驳回的任务无法标记完成状态。');
      }
      const myAssignment = db
        .prepare('SELECT user_id AS userId, completed_at AS completedAt FROM task_assignees WHERE task_id=? AND user_id=?')
        .get(row.id, user.id);
      if (!myAssignment) {
        fail(403, '你不在该任务的执行人员名单中。');
      }
      const done = parseStrictBoolean(input.done, '个人完成状态');
      if (Boolean(myAssignment.completedAt) === done) {
        return { task: getTaskDetail(user, org, number) };
      }
      db.prepare('UPDATE task_assignees SET completed_at=? WHERE task_id=? AND user_id=?').run(
        done ? at : null,
        row.id,
        user.id,
      );

      const remaining = db
        .prepare('SELECT 1 FROM task_assignees WHERE task_id=? AND completed_at IS NULL LIMIT 1')
        .get(row.id);
      const allTaskAssignees = db
        .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
        .all(row.id)
        .map((r) => r.userId);
      if (!remaining) {
        db.prepare(
          "UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?",
        ).run(user.id, at, at, row.id);
        logTaskEvent(row.id, user.id, 'completed', '全部执行人已完成，任务归入已完成', at);
        createNotification({
          recipients: [row.creatorId, ...(org.leadsByTeam.get(row.teamId) || []), ...allTaskAssignees],
          category: 'task',
          eventType: 'task_completed',
          title: `任务 #${number} 已全部完成：${row.title}`,
          body: `${getUserDisplayName(user)} 完成了最后一项负责部分，任务已归入已完成`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      } else {
        const wasCompleted = row.status === 'completed';
        db.prepare(
          "UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?",
        ).run(at, row.id);
        logTaskEvent(
          row.id,
          user.id,
          done ? 'member_done' : 'member_undone',
          done ? '完成了个人负责部分' : wasCompleted ? '撤回个人完成状态，任务移回未完成' : '撤回个人完成状态',
          at,
        );
        createNotification({
          recipients: [row.creatorId, ...(org.leadsByTeam.get(row.teamId) || [])],
          category: 'task',
          eventType: done ? 'task_member_done' : 'task_member_undone',
          title: `任务 #${number} 进度更新：${row.title}`,
          body: `${getUserDisplayName(user)} ${done ? '完成了个人负责部分' : '撤回了个人完成状态'}`,
          linkUrl: `/tasks/#task/${number}`,
          actor: user,
          meta: { taskNumber: number, teamId: row.teamId },
          at,
        });
      }
      return { task: getTaskDetail(user, org, number) };
    }

    if (action === 'delete') {
      checkExpectedVersion(input, row);
      const canSelfDeletePending =
        (row.status === 'pending_review' || row.status === 'rejected') && row.creatorId === user.id;
      if (!canManageTeam && !canSelfDeletePending) {
        fail(403, '只有本组组长、管理员或待审任务的提报人可以删除该任务。');
      }
      const deletedAssignees = db
        .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
        .all(row.id)
        .map((r) => r.userId);
      db.prepare('DELETE FROM tasks WHERE id=?').run(row.id);
      createNotification({
        recipients: [row.creatorId, ...deletedAssignees],
        category: 'task',
        eventType: 'task_deleted',
        title: `任务 #${number} 已被删除：${row.title}`,
        body: `${getUserDisplayName(user)} 删除了该任务`,
        linkUrl: '/tasks/',
        actor: user,
        meta: { taskNumber: number, teamId: row.teamId },
        at,
      });
      return { deleted: true, number };
    }

    fail(400, '不支持的任务操作。');
  });
}

export function listTasksPayload(user, org, params, feishuProjectSync = null) {
  const dimension = params.get('dimension') === 'group' ? 'group' : 'personal';
  const bucket = ['incomplete', 'completed', 'pending'].includes(params.get('bucket'))
    ? params.get('bucket')
    : 'incomplete';
  const sort = ['due', 'priority', 'newest', 'updated'].includes(params.get('sort'))
    ? params.get('sort')
    : 'due';
  const priorityFilter = (params.get('priority') || '').trim();
  if (priorityFilter && !PRIORITY_MAP.has(priorityFilter)) {
    fail(400, '无效的优先级筛选条件。');
  }
  const query = (params.get('q') || '').trim().slice(0, 200).toLowerCase();

  const rawTeamFilter = (params.get('teamId') || '').trim();
  if (rawTeamFilter && rawTeamFilter !== 'all') {
    if (!org.teamById.has(rawTeamFilter)) fail(404, '所选组别不存在。');
    if (!org.admin && !org.visibleTeamSet.has(rawTeamFilter)) {
      fail(403, '只能查看自己所属组的任务，跨组查看需要管理员权限。');
    }
  }

  const visibleTeams = org.visibleTeamIds.map((tid) => {
    const team = org.teamById.get(tid);
    const leaders = org.sortUsers(org.leadsByTeam.get(tid) || new Set()).map((u) => ({
      userId: u.id,
      username: u.username,
      name: u.name,
    }));
    const members = org.sortUsers(org.membersByTeam.get(tid) || new Set()).map((u) => ({
      userId: u.id,
      username: u.username,
      name: u.name,
      isLeader: (org.leadsByTeam.get(tid) || new Set()).has(u.id),
      isManualMember: org.manualPairSet.has(`${tid}:${u.id}`),
    }));
    return {
      id: team.id,
      name: team.name,
      isMember: org.myMemberTeamSet.has(team.id),
      isLeader: org.myLeadTeamSet.has(team.id),
      canManageMembers: Boolean(
        !user.personalOnly && (org.admin || canManageDuties(user) || leadsOrgTeam(user.id, team.id)),
      ),
      leaderOverridden: org.leaderOverrideTeamSet.has(team.id),
      leaders,
      members,
    };
  });

  // 收集当前可见范围内的成员列表（组员/组长仅可见本组成员；管理员可见全部成员）
  const visibleUsersMap = new Map();
  if (org.admin) {
    for (const m of org.memberById.values()) {
      const uTeams = org
        .sortTeamIds(org.memberTeamsByUser.get(m.id) || new Set())
        .map((tid) => ({ id: tid, name: org.teamById.get(tid)?.name || tid }));
      const uLeadTeams = org.sortTeamIds(org.leadTeamsByUser.get(m.id) || new Set());
      visibleUsersMap.set(m.id, {
        id: m.id,
        username: m.username,
        name: m.name,
        teams: uTeams,
        leadTeamIds: uLeadTeams,
      });
    }
  } else {
    for (const tid of org.visibleTeamIds) {
      for (const u of org.sortUsers(org.membersByTeam.get(tid) || new Set())) {
        if (!visibleUsersMap.has(u.id)) {
          const uTeams = org
            .sortTeamIds(org.memberTeamsByUser.get(u.id) || new Set())
            .filter((id) => org.visibleTeamSet.has(id))
            .map((id) => ({ id, name: org.teamById.get(id)?.name || id }));
          const uLeadTeams = org
            .sortTeamIds(org.leadTeamsByUser.get(u.id) || new Set())
            .filter((id) => org.visibleTeamSet.has(id));
          visibleUsersMap.set(u.id, {
            id: u.id,
            username: u.username,
            name: u.name,
            teams: uTeams,
            leadTeamIds: uLeadTeams,
          });
        }
      }
    }
  }
  const visibleUsers = [...visibleUsersMap.values()].sort(
    (a, b) => (a.id === user.id ? -1 : b.id === user.id ? 1 : 0) || a.name.localeCompare(b.name, 'zh-CN'),
  );

  const rawUserFilter = (params.get('userId') || '').trim();
  let selectedUserId = null; // null represents 'all' in personal view
  if (dimension === 'personal') {
    if (!rawUserFilter || rawUserFilter === 'me') {
      selectedUserId = user.id;
    } else if (rawUserFilter === 'all') {
      selectedUserId = null;
    } else {
      const uid = Number(rawUserFilter);
      if (!Number.isSafeInteger(uid) || uid < 1) fail(400, '所选成员编号无效。');
      if (!org.admin && uid !== user.id && !visibleUsersMap.has(uid)) {
        fail(403, '只能查看本组成员的个人任务表，跨组查看需要管理员权限。');
      }
      selectedUserId = uid;
    }
  }

  let selectedTeamId = '';
  if (rawTeamFilter && rawTeamFilter !== 'all') {
    selectedTeamId = rawTeamFilter;
  } else if (dimension === 'group' && !rawTeamFilter && visibleTeams.length === 1) {
    selectedTeamId = visibleTeams[0].id;
  }

  // 查询当前账号可见范围内的全部任务（本组任务 + 管理员跨组直接指派给本人的任务）
  let rawRows = [];
  if (org.admin) {
    rawRows = db.prepare(`${BASE_TASK_SELECT} ORDER BY t.due_at ASC, t.number DESC`).all();
  } else if (org.visibleTeamIds.length > 0) {
    const teamPlaceholders = org.visibleTeamIds.map(() => '?').join(',');
    rawRows = db
      .prepare(`
        ${BASE_TASK_SELECT}
        WHERE t.team_id IN (${teamPlaceholders})
           OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)
        ORDER BY t.due_at ASC, t.number DESC
      `)
      .all(...org.visibleTeamIds, user.id);
  } else {
    rawRows = db
      .prepare(`
        ${BASE_TASK_SELECT}
        WHERE EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?)
        ORDER BY t.due_at ASC, t.number DESC
      `)
      .all(user.id);
  }

  if (!org.admin) {
    rawRows = rawRows.filter((row) => {
      if (row.externalSource !== 'exam_grading' && row.externalSource !== 'homework_grading') return true;
      return (
        row.creatorId === user.id ||
        org.myLeadTeamSet.has(row.teamId) ||
        isDirectAssigneeOfTask(row.id, user.id)
      );
    });
  }

  const allVisibleTasks = hydrateTasks(rawRows, user, org, false);

  // 统计汇总（全局可见、我的个人、各组别、各成员）
  const teamStats = Object.fromEntries(
    visibleTeams.map((t) => [
      t.id,
      {
        incomplete: 0,
        completed: 0,
        pendingReview: 0,
        rejected: 0,
        overdue: 0,
      },
    ]),
  );
  const memberStats = Object.fromEntries(
    visibleUsers.map((u) => [
      u.id,
      {
        incomplete: 0,
        completed: 0,
        pendingReview: 0,
        overdue: 0,
      },
    ]),
  );

  const mySummary = {
    assignedIncomplete: 0,
    assignedCompleted: 0,
    assignedOverdue: 0,
    assignedDueToday: 0,
    toReviewCount: 0,
    myProposedPending: 0,
    myProposedRejected: 0,
  };

  for (const task of allVisibleTasks) {
    const ts = teamStats[task.teamId];
    if (ts) {
      if (task.status === 'open') {
        ts.incomplete++;
        if (task.isOverdue) ts.overdue++;
      } else if (task.status === 'completed') {
        ts.completed++;
      } else if (task.status === 'pending_review') {
        ts.pendingReview++;
      } else if (task.status === 'rejected') {
        ts.rejected++;
      }
    }
    if (task.canReview) mySummary.toReviewCount++;
    if (task.creatorId === user.id && task.status === 'pending_review') mySummary.myProposedPending++;
    if (task.creatorId === user.id && task.status === 'rejected') mySummary.myProposedRejected++;

    for (const a of task.assignees) {
      const ms = memberStats[a.userId];
      if (ms) {
        if (task.status === 'open') {
          ms.incomplete++;
          if (task.isOverdue) ms.overdue++;
        } else if (task.status === 'completed') {
          ms.completed++;
        } else if (task.status === 'pending_review') {
          ms.pendingReview++;
        }
      }
      if (a.userId === user.id) {
        if (task.status === 'open') {
          mySummary.assignedIncomplete++;
          if (task.isOverdue) mySummary.assignedOverdue++;
          if (task.isDueToday) mySummary.assignedDueToday++;
        } else if (task.status === 'completed') {
          mySummary.assignedCompleted++;
        }
      }
    }
  }

  // 按当前视角（个人 vs 组别）过滤范围：组别视角下非管理员严格只展示所属组任务
  let scopedTasks = allVisibleTasks.filter((task) => {
    if (dimension === 'group' && !org.admin && !org.visibleTeamSet.has(task.teamId)) return false;
    if (selectedTeamId && task.teamId !== selectedTeamId) return false;
    if (dimension === 'personal' && selectedUserId !== null) {
      if (bucket === 'pending' && selectedUserId === user.id) {
        return (
          task.assignees.some((a) => a.userId === user.id) ||
          task.creatorId === user.id ||
          task.canReview
        );
      }
      return task.assignees.some((a) => a.userId === selectedUserId);
    }
    if (dimension === 'personal' && selectedUserId === null && !org.admin && !org.visibleTeamSet.has(task.teamId)) {
      return false;
    }
    return true;
  });

  if (priorityFilter) {
    scopedTasks = scopedTasks.filter((task) => task.priority === priorityFilter);
  }

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    scopedTasks = scopedTasks.filter((task) => {
      const hay = [
        `#${task.number}`,
        task.title,
        task.description,
        task.teamName,
        task.priorityLabel,
        task.creatorName,
        task.creatorUsername,
        ...task.assignees.map((a) => `${a.name} ${a.username}`),
      ]
        .join(' ')
        .toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }

  // 计算当前筛选维度下三大分开收录桶的数量
  const bucketCounts = {
    incomplete: 0,
    completed: 0,
    pending: 0,
    pendingReview: 0,
    rejected: 0,
    overdue: 0,
  };
  for (const task of scopedTasks) {
    if (task.status === 'open') {
      bucketCounts.incomplete++;
      if (task.isOverdue) bucketCounts.overdue++;
    } else if (task.status === 'completed') {
      bucketCounts.completed++;
    } else if (task.status === 'pending_review') {
      bucketCounts.pending++;
      bucketCounts.pendingReview++;
    } else if (task.status === 'rejected') {
      bucketCounts.pending++;
      bucketCounts.rejected++;
    }
  }

  // 严格按「未完成」「已完成」「待审核」分开收录输出
  const tasks = scopedTasks.filter((task) => {
    if (bucket === 'incomplete') return task.status === 'open';
    if (bucket === 'completed') return task.status === 'completed';
    return task.status === 'pending_review' || task.status === 'rejected';
  });

  tasks.sort((a, b) => {
    if (bucket === 'pending' && a.status !== b.status) {
      return a.status === 'pending_review' ? -1 : 1;
    }
    if (sort === 'priority') {
      return a.priorityRank - b.priorityRank || a.dueAt.localeCompare(b.dueAt) || b.number - a.number;
    }
    if (sort === 'newest') {
      return b.createdAt.localeCompare(a.createdAt) || b.number - a.number;
    }
    if (sort === 'updated') {
      return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
    }
    // sort === 'due'
    return a.dueAt.localeCompare(b.dueAt) || a.priorityRank - b.priorityRank || b.number - a.number;
  });

  const { today, currentMonth } = shanghaiTodayParts();
  const canManageRoster = Boolean(
    !user.personalOnly &&
      (org.admin || canManageDuties(user) || visibleTeams.some((t) => leadsOrgTeam(user.id, t.id))),
  );

  return {
    today,
    currentMonth,
    priorities: TASK_PRIORITIES,
    user: {
      id: user.id,
      username: user.username,
      name: user.name || user.username,
      role: user.role,
      personalOnly: Boolean(user.personalOnly),
      isAdmin: org.admin,
      canManageRoster,
      leadTeamIds: org.myLeadTeamIds,
      memberTeamIds: org.myMemberTeamIds,
      canPropose: org.admin || org.myMemberTeamIds.length > 0,
      canAssign: org.admin || org.myLeadTeamIds.length > 0,
    },
    teams: visibleTeams.map((t) => ({
      ...t,
      stats: teamStats[t.id] || {
        incomplete: 0,
        completed: 0,
        pendingReview: 0,
        rejected: 0,
        overdue: 0,
      },
    })),
    members: visibleUsers.map((u) => ({
      ...u,
      stats: memberStats[u.id] || { incomplete: 0, completed: 0, pendingReview: 0, overdue: 0 },
    })),
    allUsers: canManageRoster
      ? [...org.memberById.values()]
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username))
          .map((u) => ({
            id: u.id,
            username: u.username,
            name: u.name,
            departments: u.departments,
            teamIds: org.sortTeamIds(org.memberTeamsByUser.get(u.id) || new Set()),
            leadTeamIds: org.sortTeamIds(org.leadTeamsByUser.get(u.id) || new Set()),
          }))
      : [],
    mySummary,
    bucketCounts,
    dimension,
    bucket,
    selectedTeamId: selectedTeamId || 'all',
    selectedUserId: dimension === 'personal' ? (selectedUserId === null ? 'all' : selectedUserId) : null,
    feishuProjectSync,
    tasks,
  };
}

// ---------------------------------------------------------------------------
// Cross-module hooks for Managed Grading Tasks (caller manages transaction)
// ---------------------------------------------------------------------------
function createManagedGradingTaskInsideTx(
  {
    teamId,
    creatorId,
    assigneeId,
    title,
    description = '',
    priority = 'medium',
    dueDate = '',
    dueTime = '23:59',
    assignmentId,
    linkUrl,
    at = now(),
  },
  { externalSource, defaultTitle, assignedDetail },
) {
  let resolvedTeamId = String(teamId || '').trim();
  if (!resolvedTeamId || !db.prepare("SELECT 1 FROM pc_teams WHERE id=? AND id<>''").get(resolvedTeamId)) {
    const fallbackTeam = db.prepare("SELECT id FROM pc_teams WHERE id<>'' ORDER BY id ASC LIMIT 1").get();
    resolvedTeamId = fallbackTeam?.id || ensureTeamByName('机械组');
  }
  const { today } = shanghaiTodayParts();
  const safeDueDate = dueDate && isValidCalendarDate(dueDate) ? dueDate : addDaysYmd(today, 3);
  const safeDueTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(dueTime || ''))
    ? String(dueTime)
    : '23:59';
  const startDate = today <= safeDueDate ? today : safeDueDate;
  const dueAt = `${safeDueDate}T${safeDueTime}:00+08:00`;
  const safePriority = PRIORITY_MAP.has(priority) ? priority : 'medium';
  const safeTitle = String(title || defaultTitle).trim().slice(0, 160);
  const safeDesc = String(description || '').trim().slice(0, 4000);
  const nextNum = nextTaskNumber();

  const res = db
    .prepare(`
      INSERT INTO tasks(
        number, team_id, title, description, priority,
        start_date, due_date, due_time, due_at, source_kind, status,
        creator_id, target_leader_id, admin_override,
        external_source, external_id, external_url, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', 'open', ?, NULL, 0, ?, ?, ?, ?, ?)
    `)
    .run(
      nextNum,
      resolvedTeamId,
      safeTitle,
      safeDesc,
      safePriority,
      startDate,
      safeDueDate,
      safeDueTime,
      dueAt,
      creatorId,
      externalSource,
      String(assignmentId || ''),
      String(linkUrl || ''),
      at,
      at,
    );
  const taskId = Number(res.lastInsertRowid);
  db.prepare('INSERT INTO task_assignees(task_id, user_id, completed_at, assigned_at) VALUES(?, ?, NULL, ?)').run(
    taskId,
    assigneeId,
    at,
  );
  logTaskEvent(taskId, creatorId, 'assigned', assignedDetail, at);
  return {
    taskId,
    taskNumber: nextNum,
    teamId: resolvedTeamId,
    dueDate: safeDueDate,
    dueTime: safeDueTime,
  };
}

function syncManagedGradingTaskInsideTx(
  { taskId, actorId, completed, at = now() },
  { completedDetail, reopenedDetail },
) {
  if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) < 1) return;
  const row = db.prepare('SELECT id, status FROM tasks WHERE id=?').get(taskId);
  if (!row) return;
  if (completed) {
    if (row.status === 'completed') return;
    db.prepare('UPDATE task_assignees SET completed_at=COALESCE(completed_at, ?) WHERE task_id=?').run(
      at,
      row.id,
    );
    db.prepare(
      "UPDATE tasks SET status='completed', completed_by=?, completed_at=?, updated_at=? WHERE id=?",
    ).run(actorId, at, at, row.id);
    logTaskEvent(row.id, actorId, 'completed', completedDetail, at);
  } else if (row.status === 'completed') {
    db.prepare('UPDATE task_assignees SET completed_at=NULL WHERE task_id=?').run(row.id);
    db.prepare(
      "UPDATE tasks SET status='open', completed_by=NULL, completed_at=NULL, updated_at=? WHERE id=?",
    ).run(at, row.id);
    logTaskEvent(row.id, actorId, 'reopened', reopenedDetail, at);
  }
}

function cancelManagedGradingTaskInsideTx({ taskId }) {
  if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) < 1) return;
  db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
}

export function createExamGradingTaskInsideTx(options) {
  return createManagedGradingTaskInsideTx(options, {
    externalSource: 'exam_grading',
    defaultTitle: '在线考试阅卷任务',
    assignedDetail: '由在线考试中心下发阅卷任务',
  });
}

export function syncExamGradingTaskInsideTx(options) {
  return syncManagedGradingTaskInsideTx(options, {
    completedDetail: '在线阅卷任务已全部批改完成，系统自动结单',
    reopenedDetail: '阅卷任务存在未完成项，已重新打开',
  });
}

export function cancelExamGradingTaskInsideTx(options) {
  return cancelManagedGradingTaskInsideTx(options);
}

export function createHomeworkGradingTaskInsideTx(options) {
  return createManagedGradingTaskInsideTx(options, {
    externalSource: 'homework_grading',
    defaultTitle: '作业批改任务',
    assignedDetail: '由作业中心下发作业批改任务',
  });
}

export function syncHomeworkGradingTaskInsideTx(options) {
  return syncManagedGradingTaskInsideTx(options, {
    completedDetail: '作业批改任务已全部批改完成，系统自动结单',
    reopenedDetail: '作业批改任务存在未完成项，已重新打开',
  });
}

export function cancelHomeworkGradingTaskInsideTx(options) {
  return cancelManagedGradingTaskInsideTx(options);
}

let autoApprovalRegistered = false;

export function registerTaskAutoApprovalHandler() {
  if (autoApprovalRegistered) return;
  autoApprovalRegistered = true;
  registerAutoApprovalHandler('task_review', {
    applyPending: (approver, scopeId, customNote) =>
      runTx(() => {
        const org = buildOrgSnapshot(approver, null, false);
        const rows =
          scopeId === '*'
            ? db
                .prepare(`
                  SELECT id, number, team_id AS teamId, title, due_date AS dueDate, due_time AS dueTime,
                         creator_id AS creatorId, target_leader_id AS targetLeaderId, admin_override AS adminOverride
                  FROM tasks
                  WHERE status = 'pending_review' AND external_source NOT IN ('exam_grading', 'homework_grading')
                  ORDER BY created_at ASC, id ASC
                `)
                .all()
            : db
                .prepare(`
                  SELECT id, number, team_id AS teamId, title, due_date AS dueDate, due_time AS dueTime,
                         creator_id AS creatorId, target_leader_id AS targetLeaderId, admin_override AS adminOverride
                  FROM tasks
                  WHERE status = 'pending_review' AND team_id = ? AND external_source NOT IN ('exam_grading', 'homework_grading')
                  ORDER BY created_at ASC, id ASC
                `)
                .all(scopeId);
        let approvedCount = 0;
        let skippedCount = 0;
        const at = now();
        for (const row of rows) {
          const canManage = org.admin || org.myLeadTeamSet.has(row.teamId);
          if (!canManage) {
            skippedCount++;
            continue;
          }
          const assigneeIds = db
            .prepare('SELECT user_id AS userId FROM task_assignees WHERE task_id=?')
            .all(row.id)
            .map((r) => r.userId);
          const ok = tryAutoApproveTaskInsideTx({
            taskId: row.id,
            taskNumber: row.number,
            teamId: row.teamId,
            title: row.title,
            dueDate: row.dueDate,
            dueTime: row.dueTime,
            creatorId: row.creatorId,
            assigneeIds,
            targetLeaderId: row.targetLeaderId,
            adminOverride: Boolean(row.adminOverride),
            org,
            at,
            explicitApprover: { user: approver, note: customNote || '' },
          });
          if (ok) approvedCount++;
          else skippedCount++;
        }
        return { approvedCount, skippedCount };
      }),
  });
}
