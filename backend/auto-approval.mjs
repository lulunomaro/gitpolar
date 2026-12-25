/**
 * @file       auto-approval.mjs
 * @brief      全站统一自动审批规则存储、实时权限校验、自动审批人解析与现有待办批量执行模块。
 * @note       本模块不反向导入各业务模块，避免 ESM 循环依赖；各业务模块通过 registerAutoApprovalHandler
 *             注册「统计待审」与「立即审批现有待办」回调，并在审批入口调用本模块的解析函数。
 */

import { db, getAccountAccess, now } from './store.mjs';
import { fail } from './auth.mjs';
import { runTx } from './core/tx.mjs';
import { isFullSiteAdmin } from './core/authz.mjs';
import { sortTeamRows, syncOrgTeamsFromDirectory } from './org-duties.mjs';
import { authProvider } from './config.mjs';
import { isAlbumReviewer } from './album-reviewers.mjs';

export const AUTO_APPROVAL_TYPES = [
  'procurement_lead',
  'procurement_chief',
  'cnc_lead',
  'cnc_manager',
  'task_review',
  'exam_attempt',
  'homework_submission',
  'album_pull',
  'code_pull_review',
];

const AUTO_APPROVAL_TYPE_SET = new Set(AUTO_APPROVAL_TYPES);

const GROUP_ORDER = [
  { key: 'procurement', label: '采购与 CNC', icon: 'project', description: '采购申请与 CNC 加工单的组长初审及负责人终审' },
  { key: 'tasks', label: '任务中心', icon: 'tasklist', description: '组员向本组组长提报的任务审核' },
  { key: 'exams', label: '在线考试', icon: 'shield-check', description: '考生交卷后的考卷审批（审批通过后即可下发阅卷）' },
  { key: 'homework', label: '作业中心', icon: 'pencil', description: '成员提交作业后的作业审批（审批通过后即可下发批改）' },
  { key: 'repos', label: '相册与代码评审', icon: 'git-pull-request', description: '相册投稿审核合并与开启评审要求仓库的合并请求评审' },
];

const TRACK_TO_TEAM_NAME = {
  mechanical: '机械组',
  embedded: '电控组',
  algorithm: '算法组',
  hardware: '硬件组',
  media: '宣运组',
};

const MAX_NOTE_LEN = 200;

db.exec(`
  CREATE TABLE IF NOT EXISTS user_auto_approvals (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    approval_type TEXT NOT NULL CHECK(approval_type IN (
      'procurement_lead',
      'procurement_chief',
      'cnc_lead',
      'cnc_manager',
      'task_review',
      'exam_attempt',
      'homework_submission',
      'album_pull',
      'code_pull_review'
    )),
    scope_id TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (user_id, approval_type, scope_id)
  );
  CREATE INDEX IF NOT EXISTS user_auto_approvals_lookup
    ON user_auto_approvals(approval_type, scope_id, enabled, updated_at, user_id);
`);

const handlers = new Map();

/**
 * @brief      由各业务模块注册针对某审批类型的待办统计与立即自动审批执行器
 */
export function registerAutoApprovalHandler(approvalType, handler) {
  if (!AUTO_APPROVAL_TYPE_SET.has(approvalType)) {
    throw new Error(`未知自动审批类型：${approvalType}`);
  }
  handlers.set(approvalType, {
    countPending: typeof handler?.countPending === 'function' ? handler.countPending : null,
    applyPending: typeof handler?.applyPending === 'function' ? handler.applyPending : null,
  });
}

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name=?").get(name));
}

function isSuperAdminUser(user) {
  return Boolean(user && !user.personalOnly && user.superAdmin);
}

function isReachableTeamUser(userId) {
  const acc = getAccountAccess(userId);
  if (!acc?.user?.id || acc.user.personalOnly) return null;
  if (authProvider === 'feishu' && acc.directoryRemoved && !acc.user.superAdmin) return null;
  return acc.user;
}

function defaultTeamIdForTrack(track) {
  const name = TRACK_TO_TEAM_NAME[track];
  if (!name || !hasTable('pc_teams')) return '';
  return db.prepare('SELECT id FROM pc_teams WHERE name=?').get(name)?.id || '';
}

function loadTeamMap() {
  if (!hasTable('pc_teams')) return new Map();
  const rows = sortTeamRows(db.prepare("SELECT id, name FROM pc_teams WHERE id<>'' AND name<>''").all());
  return new Map(rows.map((r) => [r.id, r.name]));
}

function readUserRuleMap(userId) {
  const rows = db.prepare(
    'SELECT approval_type AS approvalType, scope_id AS scopeId, enabled, note, updated_at AS updatedAt FROM user_auto_approvals WHERE user_id=?'
  ).all(userId);
  const map = new Map();
  for (const r of rows) {
    map.set(`${r.approvalType}::${r.scopeId}`, {
      enabled: Boolean(r.enabled),
      note: r.note || '',
      updatedAt: r.updatedAt || '',
    });
  }
  return map;
}

/**
 * @brief      格式化自动审批写入时间线/审批记录的备注，确保可审计可追溯
 */
export function formatAutoApprovalNote(customNote = '', fallback = '按个人自动审批规则自动通过') {
  const trimmed = String(customNote || '').trim().slice(0, MAX_NOTE_LEN);
  if (!trimmed) return `【自动审批】${fallback}`;
  return trimmed.startsWith('【自动审批】') ? trimmed : `【自动审批】${trimmed}`;
}

/**
 * @brief      列出用户当前实际拥有的全部可管理审批项（严格基于实时职务与权限计算）
 */
export function listUserApprovalCapabilities(user) {
  if (!user?.id || user.personalOnly) return [];
  const liveUser = isReachableTeamUser(user.id);
  if (!liveUser) return [];

  syncOrgTeamsFromDirectory();
  const teamMap = loadTeamMap();
  const superAdmin = isSuperAdminUser(liveUser);
  const fullAdmin = isFullSiteAdmin(liveUser);

  const items = [];
  const seen = new Set();
  const addItem = (item) => {
    const key = `${item.approvalType}::${item.scopeId}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  // 1. 采购与 CNC：车组初审（pc_effective_team_leads + superAdmin）
  const pcLeadTeamIds = hasTable('pc_effective_team_leads')
    ? sortTeamRows(
        db.prepare(`
          SELECT DISTINCT t.id, t.name
          FROM pc_effective_team_leads l
          JOIN pc_teams t ON t.id = l.team_id
          WHERE l.user_id = ? AND t.id <> '' AND t.name <> ''
        `).all(liveUser.id)
      ).map((r) => r.id)
    : [];

  for (const teamId of pcLeadTeamIds) {
    const teamName = teamMap.get(teamId) || teamId;
    addItem({
      approvalType: 'procurement_lead',
      scopeId: teamId,
      groupKey: 'procurement',
      title: '采购申请 · 组长初审',
      scopeLabel: teamName,
      roleLabel: '车组组长',
      isAdminGlobal: false,
      description: `「${teamName}」成员提交普通采购申请后，自动完成组长初审并流转至采购负责人。`,
      linkUrl: '/procurement/#inbox',
    });
  }
  if (superAdmin) {
    addItem({
      approvalType: 'procurement_lead',
      scopeId: '*',
      groupKey: 'procurement',
      title: '采购申请 · 组长初审',
      scopeLabel: '全部车组（超管全局）',
      roleLabel: '超级管理员',
      isAdminGlobal: true,
      description: '任意车组提交普通采购申请后，以超级管理员身份自动代审通过（本人非本组组长时的个人申请除外）。',
      linkUrl: '/procurement/#inbox',
    });
  }

  // 2. 采购终审（pc_effective_chiefs + superAdmin）
  const isChief = hasTable('pc_effective_chiefs')
    && Boolean(db.prepare('SELECT 1 FROM pc_effective_chiefs WHERE user_id=? LIMIT 1').get(liveUser.id));
  if (isChief || superAdmin) {
    addItem({
      approvalType: 'procurement_chief',
      scopeId: '',
      groupKey: 'procurement',
      title: '采购申请 · 采购终审',
      scopeLabel: '全队采购单',
      roleLabel: isChief ? '采购负责人' : '超级管理员',
      isAdminGlobal: !isChief && superAdmin,
      description: '采购单通过组长初审后，自动完成采购终审并转入下单 / 待入库阶段（送报核对中的单据除外）。',
      linkUrl: '/procurement/#inbox',
    });
  }

  // 3. CNC 加工初审（pc_effective_team_leads + superAdmin）
  for (const teamId of pcLeadTeamIds) {
    const teamName = teamMap.get(teamId) || teamId;
    addItem({
      approvalType: 'cnc_lead',
      scopeId: teamId,
      groupKey: 'procurement',
      title: 'CNC 加工单 · 组长初审',
      scopeLabel: teamName,
      roleLabel: '车组组长',
      isAdminGlobal: false,
      description: `「${teamName}」提交 CNC 加工单后，自动完成组长初审并流转至 CNC 负责人。`,
      linkUrl: '/procurement/#inbox',
    });
  }
  if (superAdmin) {
    addItem({
      approvalType: 'cnc_lead',
      scopeId: '*',
      groupKey: 'procurement',
      title: 'CNC 加工单 · 组长初审',
      scopeLabel: '全部车组（超管全局）',
      roleLabel: '超级管理员',
      isAdminGlobal: true,
      description: '任意车组提交 CNC 加工单后，以超级管理员身份自动代审通过并流转至 CNC 负责人。',
      linkUrl: '/procurement/#inbox',
    });
  }

  // 4. CNC 负责人审批（pc_effective_cnc_managers + superAdmin）
  const isCncMgr = hasTable('pc_effective_cnc_managers')
    && Boolean(db.prepare('SELECT 1 FROM pc_effective_cnc_managers WHERE user_id=? LIMIT 1').get(liveUser.id));
  if (isCncMgr || superAdmin) {
    addItem({
      approvalType: 'cnc_manager',
      scopeId: '',
      groupKey: 'procurement',
      title: 'CNC 加工单 · CNC 负责人审批',
      scopeLabel: '全队 CNC 加工单',
      roleLabel: isCncMgr ? 'CNC 负责人' : '超级管理员',
      isAdminGlobal: !isCncMgr && superAdmin,
      description: 'CNC 加工单通过组长初审后，自动审批通过并进入加工中状态。',
      linkUrl: '/procurement/#inbox',
    });
  }

  // 5. 任务中心：提报任务审核（task_effective_team_leads + fullAdmin）
  const taskLeadTeamIds = hasTable('task_effective_team_leads')
    ? sortTeamRows(
        db.prepare(`
          SELECT DISTINCT t.id, t.name
          FROM task_effective_team_leads l
          JOIN pc_teams t ON t.id = l.team_id
          WHERE l.user_id = ? AND t.id <> '' AND t.name <> ''
        `).all(liveUser.id)
      ).map((r) => r.id)
    : [];

  for (const teamId of taskLeadTeamIds) {
    const teamName = teamMap.get(teamId) || teamId;
    addItem({
      approvalType: 'task_review',
      scopeId: teamId,
      groupKey: 'tasks',
      title: '提报任务审核',
      scopeLabel: teamName,
      roleLabel: '任务组长',
      isAdminGlobal: false,
      description: `「${teamName}」组员提报或修改重提任务后，自动审核通过并立即正式生效。`,
      linkUrl: '/tasks/',
    });
  }
  if (fullAdmin) {
    addItem({
      approvalType: 'task_review',
      scopeId: '*',
      groupKey: 'tasks',
      title: '提报任务审核',
      scopeLabel: '全部组别（管理员全局）',
      roleLabel: '管理员',
      isAdminGlobal: true,
      description: '任意组别成员提报或重提任务后，以管理员身份自动审核通过并立即下达。',
      linkUrl: '/tasks/',
    });
  }

  // 6 & 7. 在线考试 & 作业中心（org_team_leaders + fullAdmin）
  const orgLeadTeamIds = hasTable('org_team_leaders')
    ? sortTeamRows(
        db.prepare(`
          SELECT DISTINCT t.id, t.name
          FROM org_team_leaders l
          JOIN pc_teams t ON t.id = l.team_id
          WHERE l.user_id = ? AND t.id <> '' AND t.name <> ''
        `).all(liveUser.id)
      ).map((r) => r.id)
    : [];

  for (const teamId of orgLeadTeamIds) {
    const teamName = teamMap.get(teamId) || teamId;
    addItem({
      approvalType: 'exam_attempt',
      scopeId: teamId,
      groupKey: 'exams',
      title: '在线考试 · 考卷审批',
      scopeLabel: teamName,
      roleLabel: '组长',
      isAdminGlobal: false,
      description: `「${teamName}」考生交卷（含超时或切屏自动交卷）后，自动审批通过并开放阅卷任务下发。`,
      linkUrl: '/exams/',
    });
  }
  if (fullAdmin) {
    addItem({
      approvalType: 'exam_attempt',
      scopeId: '*',
      groupKey: 'exams',
      title: '在线考试 · 考卷审批',
      scopeLabel: '全部考试（含全队考试）',
      roleLabel: '管理员',
      isAdminGlobal: true,
      description: '任意场次（含未绑定单组的全队考试）考生交卷后，以管理员身份自动审批通过。',
      linkUrl: '/exams/',
    });
  }

  for (const teamId of orgLeadTeamIds) {
    const teamName = teamMap.get(teamId) || teamId;
    addItem({
      approvalType: 'homework_submission',
      scopeId: teamId,
      groupKey: 'homework',
      title: '作业中心 · 作业提交审批',
      scopeLabel: teamName,
      roleLabel: '组长',
      isAdminGlobal: false,
      description: `「${teamName}」成员提交或重交作业后，自动审批通过并可直接安排批改。`,
      linkUrl: '/homework/',
    });
  }
  if (fullAdmin) {
    addItem({
      approvalType: 'homework_submission',
      scopeId: '*',
      groupKey: 'homework',
      title: '作业中心 · 作业提交审批',
      scopeLabel: '全部作业（含全队作业）',
      roleLabel: '管理员',
      isAdminGlobal: true,
      description: '任意作业（含未绑定单组的全队作业）收到提交后，以管理员身份自动审批通过。',
      linkUrl: '/homework/',
    });
  }

  // 8. 活动相册投稿审核（相册创建人、共同审核人或超管）
  if (hasTable('repos')) {
    const canReviewAlbums = liveUser.role !== 'reader' || liveUser.contributor === true;
    const ownAlbums = canReviewAlbums
      ? hasTable('album_reviewers')
        ? db.prepare(`
            SELECT r.id, r.name
            FROM repos r
            WHERE r.status='ready' AND r.kind='album'
              AND (
                r.creator_id=?
                OR EXISTS (
                  SELECT 1 FROM album_reviewers ar
                  WHERE ar.repo_id=r.id AND ar.user_id=?
                )
              )
            ORDER BY r.name
          `).all(liveUser.id, liveUser.id)
        : db.prepare("SELECT id, name FROM repos WHERE status='ready' AND kind='album' AND creator_id=? ORDER BY name").all(liveUser.id)
      : [];
    for (const album of ownAlbums) {
      addItem({
        approvalType: 'album_pull',
        scopeId: album.id,
        groupKey: 'repos',
        title: '活动相册 · 投稿审核合并',
        scopeLabel: `相册「${album.name}」`,
        roleLabel: '相册负责人',
        isAdminGlobal: false,
        description: `成员向相册「${album.name}」提交新照片投稿时，自动审核并合并入主相册。`,
        linkUrl: `/albums/?repo=${encodeURIComponent(album.name)}#/pulls`,
      });
    }
    if (superAdmin) {
      const anyAlbum = db.prepare("SELECT 1 FROM repos WHERE status='ready' AND kind='album' LIMIT 1").get();
      if (anyAlbum) {
        addItem({
          approvalType: 'album_pull',
          scopeId: '*',
          groupKey: 'repos',
          title: '活动相册 · 投稿审核合并',
          scopeLabel: '全部活动相册（超管全局）',
          roleLabel: '超级管理员',
          isAdminGlobal: true,
          description: '任意活动相册收到照片投稿时，以超级管理员身份自动审核合并。',
          linkUrl: '/albums/',
        });
      }
    }
  }

  // 9. 代码仓库合并请求评审（仅展示已开启「合并前需要评审」且由当前用户管理的仓库）
  if (hasTable('repos') && hasTable('repo_rules')) {
    const reviewRepos = db.prepare(`
      SELECT r.id, r.name, r.creator_id AS creatorId
      FROM repos r
      JOIN repo_rules rr ON rr.repo_id = r.id
      WHERE r.status = 'ready' AND r.kind <> 'album' AND rr.require_review = 1
        AND (? = 1 OR (? <> 'reader' AND r.creator_id = ?))
      ORDER BY r.name
    `).all(fullAdmin ? 1 : 0, liveUser.role, liveUser.id);
    for (const repo of reviewRepos) {
      const isCreator = repo.creatorId === liveUser.id;
      addItem({
        approvalType: 'code_pull_review',
        scopeId: repo.id,
        groupKey: 'repos',
        title: '代码仓库 · 合并请求自动评审',
        scopeLabel: `仓库「${repo.name}」`,
        roleLabel: isCreator ? '仓库负责人' : '管理员',
        isAdminGlobal: !isCreator && fullAdmin,
        description: `其他成员向开启评审要求的仓库「${repo.name}」发起合并请求时，自动给出评审通过（本人发起的 PR 除外）。`,
        linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/pulls`,
      });
    }
  }

  return items;
}

export function hasAnyApprovalPermission(user) {
  return listUserApprovalCapabilities(user).length > 0;
}

/**
 * @brief      纯 SQLite 同步统计单个规则下的当前待审批数量（album_pull 由注册的异步回调补充）
 */
function countPendingSync(user, cap) {
  const { approvalType, scopeId } = cap;
  try {
    if (approvalType === 'procurement_lead' || approvalType === 'cnc_lead') {
      if (!hasTable('pc_requests')) return 0;
      const kind = approvalType === 'cnc_lead' ? 'cnc' : 'procurement';
      if (scopeId === '*') {
        // 超管全局：排除「本人不是本组正式组长却提交的本人申请」
        if (!hasTable('pc_effective_team_leads')) {
          return Number(db.prepare(`
            SELECT COUNT(*) AS n
            FROM pc_requests r
            WHERE r.trashed_at IS NULL AND r.request_kind = ? AND r.state = 'submitted'
              AND r.applicant_id <> ?
          `).get(kind, user.id)?.n || 0);
        }
        return Number(db.prepare(`
          SELECT COUNT(*) AS n
          FROM pc_requests r
          WHERE r.trashed_at IS NULL AND r.request_kind = ? AND r.state = 'submitted'
            AND (r.applicant_id <> ? OR EXISTS (
              SELECT 1 FROM pc_effective_team_leads l WHERE l.team_id = r.team_id AND l.user_id = ?
            ))
        `).get(kind, user.id, user.id)?.n || 0);
      }
      return Number(db.prepare(`
        SELECT COUNT(*) AS n
        FROM pc_requests
        WHERE trashed_at IS NULL AND request_kind = ? AND state = 'submitted' AND team_id = ?
      `).get(kind, scopeId)?.n || 0);
    }

    if (approvalType === 'procurement_chief') {
      if (!hasTable('pc_requests')) return 0;
      return Number(db.prepare(`
        SELECT COUNT(*) AS n
        FROM pc_requests
        WHERE trashed_at IS NULL AND request_kind = 'procurement' AND state = 'approved'
      `).get()?.n || 0);
    }

    if (approvalType === 'cnc_manager') {
      if (!hasTable('pc_requests')) return 0;
      return Number(db.prepare(`
        SELECT COUNT(*) AS n
        FROM pc_requests
        WHERE trashed_at IS NULL AND request_kind = 'cnc' AND state = 'approved'
      `).get()?.n || 0);
    }

    if (approvalType === 'task_review') {
      if (!hasTable('tasks')) return 0;
      if (scopeId === '*') {
        return Number(db.prepare(`
          SELECT COUNT(*) AS n
          FROM tasks
          WHERE status = 'pending_review' AND external_source NOT IN ('exam_grading', 'homework_grading')
        `).get()?.n || 0);
      }
      return Number(db.prepare(`
        SELECT COUNT(*) AS n
        FROM tasks
        WHERE status = 'pending_review' AND team_id = ? AND external_source NOT IN ('exam_grading', 'homework_grading')
      `).get(scopeId)?.n || 0);
    }

    if (approvalType === 'exam_attempt') {
      if (!hasTable('exam_attempts') || !hasTable('exams')) return 0;
      const rows = db.prepare(`
        SELECT e.team_id AS teamId, e.track
        FROM exam_attempts a
        JOIN exams e ON e.id = a.exam_id
        WHERE a.is_active = 1
          AND a.status IN ('submitted', 'terminated_violation')
          AND a.review_status IN ('pending_approval', 'none')
      `).all();
      if (scopeId === '*') return rows.length;
      return rows.filter((r) => (r.teamId || defaultTeamIdForTrack(r.track)) === scopeId).length;
    }

    if (approvalType === 'homework_submission') {
      if (!hasTable('homework_submissions') || !hasTable('homeworks')) return 0;
      const rows = db.prepare(`
        SELECT h.team_id AS teamId, h.track
        FROM homework_submissions s
        JOIN homeworks h ON h.id = s.homework_id
        WHERE s.status = 'submitted'
          AND s.review_status IN ('pending_approval', 'none')
      `).all();
      if (scopeId === '*') return rows.length;
      return rows.filter((r) => (r.teamId || defaultTeamIdForTrack(r.track)) === scopeId).length;
    }

    if (approvalType === 'code_pull_review') {
      if (!hasTable('code_pulls') || !hasTable('collab_posts')) return 0;
      return Number(db.prepare(`
        SELECT COUNT(*) AS n
        FROM code_pulls p
        WHERE p.repo_id = ? AND p.state = 'open' AND p.author_id <> ?
          AND NOT EXISTS (
            SELECT 1 FROM collab_posts c
            WHERE c.repo_id = p.repo_id AND c.kind = 'pulls' AND c.number = p.number
              AND c.oid = p.head_oid AND c.event = 'approve'
          )
      `).get(scopeId, user.id)?.n || 0);
    }
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (!/no such table/i.test(msg)) {
      console.error('[auto-approval] countPendingSync failed:', cap.approvalType, msg);
    }
    return 0;
  }
  return 0;
}

function summarizePendingTotals(rules) {
  // 对同一审批类型：若存在 scopeId='*' 的全局规则，避免与同类型单组规则重复累加
  const byType = new Map();
  for (const r of rules) {
    if (!byType.has(r.approvalType)) byType.set(r.approvalType, []);
    byType.get(r.approvalType).push(r);
  }
  let pendingTotal = 0;
  let enabledPendingTotal = 0;
  for (const list of byType.values()) {
    const globalRule = list.find((r) => r.scopeId === '*');
    if (globalRule) {
      pendingTotal += globalRule.pendingCount;
      if (globalRule.enabled) {
        enabledPendingTotal += globalRule.pendingCount;
      } else {
        for (const r of list) {
          if (r.scopeId !== '*' && r.enabled) enabledPendingTotal += r.pendingCount;
        }
      }
    } else {
      for (const r of list) {
        pendingTotal += r.pendingCount;
        if (r.enabled) enabledPendingTotal += r.pendingCount;
      }
    }
  }
  return { pendingTotal, enabledPendingTotal };
}

/**
 * @brief      供 /api/profiles/:username 快速返回同步摘要（零额外异步 Git I/O）
 */
export function getAutoApprovalSummarySync(user) {
  const caps = listUserApprovalCapabilities(user);
  if (!caps.length) {
    return {
      hasPermissions: false,
      totalCount: 0,
      enabledCount: 0,
      pendingCount: 0,
      enabledPendingCount: 0,
    };
  }
  const saved = readUserRuleMap(user.id);
  const rules = caps.map((cap) => {
    const cur = saved.get(`${cap.approvalType}::${cap.scopeId}`);
    return {
      ...cap,
      enabled: Boolean(cur?.enabled),
      pendingCount: countPendingSync(user, cap),
    };
  });
  const { pendingTotal, enabledPendingTotal } = summarizePendingTotals(rules);
  return {
    hasPermissions: true,
    totalCount: rules.length,
    enabledCount: rules.filter((r) => r.enabled).length,
    pendingCount: pendingTotal,
    enabledPendingCount: enabledPendingTotal,
  };
}

/**
 * @brief      返回当前用户完整的自动审批配置面板数据（含实时待审批数量与分组结构）
 */
export async function getMyAutoApprovals(user) {
  const caps = listUserApprovalCapabilities(user);
  const saved = readUserRuleMap(user.id);
  const rules = [];
  for (const cap of caps) {
    const key = `${cap.approvalType}::${cap.scopeId}`;
    const cur = saved.get(key);
    const handler = handlers.get(cap.approvalType);
    let pendingCount = 0;
    if (handler?.countPending) {
      try {
        pendingCount = Number(await handler.countPending(user, cap.scopeId)) || 0;
      } catch (err) {
        console.error('[auto-approval] handler.countPending failed:', cap.approvalType, err?.message || err);
        pendingCount = 0;
      }
    } else {
      pendingCount = countPendingSync(user, cap);
    }
    rules.push({
      ...cap,
      key,
      enabled: Boolean(cur?.enabled),
      note: cur?.note || '',
      updatedAt: cur?.updatedAt || '',
      pendingCount,
    });
  }

  const { pendingTotal, enabledPendingTotal } = summarizePendingTotals(rules);
  const groups = GROUP_ORDER
    .map((g) => ({
      ...g,
      rules: rules.filter((r) => r.groupKey === g.key),
    }))
    .filter((g) => g.rules.length > 0);

  return {
    hasPermissions: rules.length > 0,
    summary: {
      totalCount: rules.length,
      enabledCount: rules.filter((r) => r.enabled).length,
      pendingCount: pendingTotal,
      enabledPendingCount: enabledPendingTotal,
    },
    groups,
    rules,
  };
}

function cleanNote(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') fail(400, '自动审批备注格式无效。');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) fail(400, '自动审批备注包含非法控制字符。');
  const trimmed = raw.trim();
  if (trimmed.length > MAX_NOTE_LEN) fail(400, `自动审批备注最多 ${MAX_NOTE_LEN} 个字符。`);
  return trimmed;
}

/**
 * @brief      保存当前用户的自动审批配置（单条、批量或一键全部开关）
 */
export async function updateMyAutoApprovals(user, input) {
  if (!user?.id || user.personalOnly) fail(403, '个人工作台账号无法配置团队自动审批。');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');

  const caps = listUserApprovalCapabilities(user);
  if (!caps.length) fail(403, '当前账号暂无任何审批权限。');
  const capByKey = new Map(caps.map((c) => [`${c.approvalType}::${c.scopeId}`, c]));
  const existingMap = readUserRuleMap(user.id);
  const at = now();

  const updates = [];
  if (typeof input.setAllEnabled === 'boolean') {
    const groupFilter = typeof input.groupKey === 'string' && input.groupKey.trim() ? input.groupKey.trim() : '';
    const targets = groupFilter ? caps.filter((c) => c.groupKey === groupFilter) : caps;
    if (!targets.length) fail(404, '当前账号在该分类下没有可配置的审批项。');
    const sharedNote = cleanNote(input.note);
    for (const cap of targets) {
      const prev = existingMap.get(`${cap.approvalType}::${cap.scopeId}`);
      updates.push({
        approvalType: cap.approvalType,
        scopeId: cap.scopeId,
        enabled: input.setAllEnabled,
        note: sharedNote !== undefined ? sharedNote : (prev?.note || ''),
      });
    }
  } else {
    const rawList = Array.isArray(input.rules) ? input.rules : [input];
    if (!rawList.length || rawList.length > 200) fail(400, '请提供至少一条有效的自动审批配置。');
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(400, '规则项格式无效。');
      const approvalType = String(entry.approvalType || '').trim();
      const scopeId = entry.scopeId === undefined || entry.scopeId === null ? '' : String(entry.scopeId).trim();
      if (!AUTO_APPROVAL_TYPE_SET.has(approvalType)) fail(400, `未知的自动审批类型：${approvalType}`);
      const key = `${approvalType}::${scopeId}`;
      if (!capByKey.has(key)) fail(403, '当前账号无权配置该审批项的自动审批。');
      const prev = existingMap.get(key);
      const nextEnabled = entry.enabled !== undefined ? entry.enabled : (prev?.enabled ?? false);
      if (typeof nextEnabled !== 'boolean') fail(400, '自动审批开关必须为布尔值。');
      const nextNote = cleanNote(entry.note);
      updates.push({
        approvalType,
        scopeId,
        enabled: nextEnabled,
        note: nextNote !== undefined ? nextNote : (prev?.note || ''),
      });
    }
  }

  runTx(() => {
    const stmt = db.prepare(`
      INSERT INTO user_auto_approvals(user_id, approval_type, scope_id, enabled, note, updated_at)
      VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, approval_type, scope_id) DO UPDATE SET
        enabled = excluded.enabled,
        note = excluded.note,
        updated_at = excluded.updated_at
    `);
    for (const u of updates) {
      stmt.run(user.id, u.approvalType, u.scopeId, u.enabled ? 1 : 0, u.note, at);
    }
  });

  return getMyAutoApprovals(user);
}

/**
 * @brief      对当前已开启自动审批的规则，立即自动处理现有的待审批项
 */
export async function applyPendingAutoApprovals(user, input = {}) {
  if (!user?.id || user.personalOnly) fail(403, '个人工作台账号无法执行团队自动审批。');
  if (input && (typeof input !== 'object' || Array.isArray(input))) fail(400, '请求格式无效。');

  const liveUser = isReachableTeamUser(user.id);
  if (!liveUser) fail(403, '当前账号不可执行审批操作。');

  const caps = listUserApprovalCapabilities(liveUser);
  if (!caps.length) fail(403, '当前账号暂无任何审批权限。');
  const saved = readUserRuleMap(liveUser.id);

  const filterType = typeof input?.approvalType === 'string' && input.approvalType.trim() ? input.approvalType.trim() : '';
  const filterScope = input?.scopeId !== undefined && input?.scopeId !== null ? String(input.scopeId).trim() : null;
  const filterGroup = typeof input?.groupKey === 'string' && input.groupKey.trim() ? input.groupKey.trim() : '';

  if (filterType && !AUTO_APPROVAL_TYPE_SET.has(filterType)) {
    fail(400, `未知的自动审批类型：${filterType}`);
  }

  let selected = caps.filter((cap) => {
    if (filterType && cap.approvalType !== filterType) return false;
    if (filterScope !== null && cap.scopeId !== filterScope) return false;
    if (filterGroup && cap.groupKey !== filterGroup) return false;
    return true;
  });

  if ((filterType || filterGroup) && !selected.length) {
    fail(403, '当前账号无权操作指定的审批范围。');
  }

  // 只处理已开启自动审批的规则
  selected = selected
    .map((cap) => {
      const cur = saved.get(`${cap.approvalType}::${cap.scopeId}`);
      return { ...cap, enabled: Boolean(cur?.enabled), note: cur?.note || '' };
    })
    .filter((cap) => cap.enabled);

  // 先执行初审类再执行终审类，确保采购/CNC 从一审顺畅衔接二审
  const orderIndex = (type) => AUTO_APPROVAL_TYPES.indexOf(type);
  selected.sort((a, b) => orderIndex(a.approvalType) - orderIndex(b.approvalType)
    || Number(a.scopeId === '*') - Number(b.scopeId === '*'));

  let approvedTotal = 0;
  let skippedTotal = 0;
  const details = [];

  for (const rule of selected) {
    const handler = handlers.get(rule.approvalType);
    if (!handler?.applyPending) continue;
    const outcome = await handler.applyPending(liveUser, rule.scopeId, rule.note);
    const approvedCount = Number(outcome?.approvedCount || 0);
    const skippedCount = Number(outcome?.skippedCount || 0);
    approvedTotal += approvedCount;
    skippedTotal += skippedCount;
    if (approvedCount > 0 || skippedCount > 0) {
      details.push({
        approvalType: rule.approvalType,
        scopeId: rule.scopeId,
        title: rule.title,
        scopeLabel: rule.scopeLabel,
        approvedCount,
        skippedCount,
      });
    }
  }

  return {
    ok: true,
    approvedTotal,
    skippedTotal,
    details,
    state: await getMyAutoApprovals(liveUser),
  };
}

// ---------------------------------------------------------------------------
// 各业务模块自动审批人实时解析（均强制复核实时权限，绝不轻信陈旧规则行）
// ---------------------------------------------------------------------------

function queryEnabledRuleRows(approvalType, scopeIds) {
  const uniqueScopes = [...new Set(scopeIds.filter((s) => s !== null && s !== undefined))];
  if (!uniqueScopes.length) return [];
  const placeholders = uniqueScopes.map(() => '?').join(',');
  return db.prepare(`
    SELECT user_id AS userId, scope_id AS scopeId, note, updated_at AS updatedAt
    FROM user_auto_approvals
    WHERE approval_type = ? AND enabled = 1 AND scope_id IN (${placeholders})
    ORDER BY (scope_id = '*') ASC, updated_at ASC, user_id ASC
  `).all(approvalType, ...uniqueScopes);
}

/**
 * @brief      解析采购/CNC 组长初审自动审批人（优先正式车组组长，其次超管全局且禁止超管越权自批）
 */
export function resolveProcurementLeadAutoApprover({ teamId, requestKind = 'procurement', applicantId = null }) {
  if (!teamId) return null;
  const approvalType = requestKind === 'cnc' ? 'cnc_lead' : 'procurement_lead';
  const rows = queryEnabledRuleRows(approvalType, [teamId, '*']);
  if (!rows.length) return null;

  const formalLeadSet = hasTable('pc_effective_team_leads')
    ? new Set(db.prepare('SELECT user_id FROM pc_effective_team_leads WHERE team_id=?').all(teamId).map((r) => r.user_id))
    : new Set();

  let fallbackOverride = null;
  for (const row of rows) {
    const liveUser = isReachableTeamUser(row.userId);
    if (!liveUser) continue;
    const isFormalLead = formalLeadSet.has(liveUser.id);
    if (isFormalLead && (row.scopeId === teamId || (row.scopeId === '*' && isSuperAdminUser(liveUser)))) {
      return { user: liveUser, note: row.note || '', override: false };
    }
    if (!fallbackOverride && row.scopeId === '*' && isSuperAdminUser(liveUser) && liveUser.id !== applicantId) {
      fallbackOverride = { user: liveUser, note: row.note || '', override: true };
    }
  }
  return fallbackOverride;
}

/**
 * @brief      解析采购终审 / CNC 负责人审批自动审批人（优先正式负责人，其次超管）
 */
export function resolveProcurementHandlerAutoApprover({ requestKind = 'procurement' }) {
  const isCnc = requestKind === 'cnc';
  const approvalType = isCnc ? 'cnc_manager' : 'procurement_chief';
  const rows = queryEnabledRuleRows(approvalType, ['']);
  if (!rows.length) return null;

  const viewName = isCnc ? 'pc_effective_cnc_managers' : 'pc_effective_chiefs';
  const formalSet = hasTable(viewName)
    ? new Set(db.prepare(`SELECT user_id FROM ${viewName}`).all().map((r) => r.user_id))
    : new Set();

  let fallbackOverride = null;
  for (const row of rows) {
    const liveUser = isReachableTeamUser(row.userId);
    if (!liveUser) continue;
    if (formalSet.has(liveUser.id)) {
      return { user: liveUser, note: row.note || '', override: false };
    }
    if (!fallbackOverride && isSuperAdminUser(liveUser)) {
      fallbackOverride = { user: liveUser, note: row.note || '', override: true };
    }
  }
  return fallbackOverride;
}

/**
 * @brief      解析任务提报自动审核人（指定了审核组长时优先匹配该组长；否则匹配任意有效组长，再回退管理员全局）
 */
export function resolveTaskReviewAutoApprover({ teamId, targetLeaderId = null }) {
  if (!teamId) return null;
  const rows = queryEnabledRuleRows('task_review', [teamId, '*']);
  if (!rows.length) return null;

  const effectiveLeadSet = hasTable('task_effective_team_leads')
    ? new Set(db.prepare('SELECT user_id FROM task_effective_team_leads WHERE team_id=?').all(teamId).map((r) => r.user_id))
    : new Set();

  // 若提报时明确指定了某位组长，优先检查该指定组长是否开启了自动审批
  if (Number.isSafeInteger(targetLeaderId) && targetLeaderId > 0) {
    for (const row of rows) {
      if (row.userId !== targetLeaderId) continue;
      const liveUser = isReachableTeamUser(row.userId);
      if (!liveUser) continue;
      if (effectiveLeadSet.has(liveUser.id) && (row.scopeId === teamId || (row.scopeId === '*' && isFullSiteAdmin(liveUser)))) {
        return { user: liveUser, note: row.note || '', override: false };
      }
    }
    // 明确指定了未开启自动审批的组长：仍允许管理员全局兜底自动审批，但不由其他组长越俎代庖
    for (const row of rows) {
      if (row.scopeId !== '*') continue;
      const liveUser = isReachableTeamUser(row.userId);
      if (!liveUser || !isFullSiteAdmin(liveUser)) continue;
      return { user: liveUser, note: row.note || '', override: !effectiveLeadSet.has(liveUser.id) };
    }
    return null;
  }

  let fallbackAdmin = null;
  for (const row of rows) {
    const liveUser = isReachableTeamUser(row.userId);
    if (!liveUser) continue;
    const isLead = effectiveLeadSet.has(liveUser.id);
    if (isLead && (row.scopeId === teamId || (row.scopeId === '*' && isFullSiteAdmin(liveUser)))) {
      return { user: liveUser, note: row.note || '', override: false };
    }
    if (!fallbackAdmin && row.scopeId === '*' && isFullSiteAdmin(liveUser)) {
      fallbackAdmin = { user: liveUser, note: row.note || '', override: true };
    }
  }
  return fallbackAdmin;
}

/**
 * @brief      解析在线考试 / 作业中心自动审批人（优先本组组长，其次管理员全局；未绑定组别仅匹配管理员全局）
 */
function resolveOrgTeamScopedAutoApprover(approvalType, teamId) {
  const scopes = teamId ? [teamId, '*'] : ['*'];
  const rows = queryEnabledRuleRows(approvalType, scopes);
  if (!rows.length) return null;

  const orgLeadSet = teamId && hasTable('org_team_leaders')
    ? new Set(db.prepare('SELECT user_id FROM org_team_leaders WHERE team_id=?').all(teamId).map((r) => r.user_id))
    : new Set();

  let fallbackAdmin = null;
  for (const row of rows) {
    const liveUser = isReachableTeamUser(row.userId);
    if (!liveUser) continue;
    const isLead = Boolean(teamId && orgLeadSet.has(liveUser.id));
    if (isLead && (row.scopeId === teamId || (row.scopeId === '*' && isFullSiteAdmin(liveUser)))) {
      return { user: liveUser, note: row.note || '', override: false };
    }
    if (!fallbackAdmin && row.scopeId === '*' && isFullSiteAdmin(liveUser)) {
      fallbackAdmin = { user: liveUser, note: row.note || '', override: true };
    }
  }
  return fallbackAdmin;
}

export function resolveExamAutoApprover({ teamId = '' }) {
  return resolveOrgTeamScopedAutoApprover('exam_attempt', teamId);
}

export function resolveHomeworkAutoApprover({ teamId = '' }) {
  return resolveOrgTeamScopedAutoApprover('homework_submission', teamId);
}

/**
 * @brief      解析活动相册投稿自动审核人（相册创建人或共同审核人，其次超管全局）
 */
export function resolveAlbumPullAutoApprover({ repo }) {
  if (!repo?.id || repo.kind !== 'album') return null;
  const rows = queryEnabledRuleRows('album_pull', [repo.id, '*']);
  if (!rows.length) return null;

  let fallbackSuper = null;
  for (const row of rows) {
    const liveUser = isReachableTeamUser(row.userId);
    if (!liveUser) continue;
    const isOwnerReviewer =
      (liveUser.role !== 'reader' || liveUser.contributor === true) &&
      isAlbumReviewer(db, repo, liveUser.id);
    if (isOwnerReviewer && (row.scopeId === repo.id || (row.scopeId === '*' && isSuperAdminUser(liveUser)))) {
      return { user: liveUser, note: row.note || '', override: false };
    }
    if (!fallbackSuper && row.scopeId === '*' && isSuperAdminUser(liveUser)) {
      fallbackSuper = { user: liveUser, note: row.note || '', override: true };
    }
  }
  return fallbackSuper;
}

/**
 * @brief      解析代码仓库 PR 自动评审人（仅对开启 require_review 的仓库生效，且禁止评审本人发起的 PR）
 */
export function resolveCodePullAutoApprover({ repo, authorId }) {
  if (!repo?.id || repo.kind === 'album') return null;
  if (!hasTable('repo_rules')) return null;
  const requireReview = Boolean(db.prepare('SELECT require_review FROM repo_rules WHERE repo_id=?').get(repo.id)?.require_review);
  if (!requireReview) return null;

  const rows = queryEnabledRuleRows('code_pull_review', [repo.id]);
  if (!rows.length) return null;

  let fallbackAdmin = null;
  for (const row of rows) {
    if (row.userId === authorId) continue;
    const liveUser = isReachableTeamUser(row.userId);
    if (!liveUser || liveUser.role === 'reader') continue;
    const isCreator = liveUser.id === repo.creator_id;
    if (isCreator) {
      return { user: liveUser, note: row.note || '', override: false };
    }
    if (!fallbackAdmin && isFullSiteAdmin(liveUser)) {
      fallbackAdmin = { user: liveUser, note: row.note || '', override: true };
    }
  }
  return fallbackAdmin;
}
