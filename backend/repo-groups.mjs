import { db } from './store.mjs';
import { fail } from './auth.mjs';

const CANONICAL_ORDER = ['机械组', '硬件组', '电控组', '算法组', '宣运组'];

function hasTable(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

export function parseDepartmentList(raw) {
  const text = String(raw || '').trim();
  if (!text || text === '[]') return [];
  return text.split('、').map(item => item.trim()).filter(Boolean);
}

function sortGroups(values) {
  const rank = name => {
    const index = CANONICAL_ORDER.indexOf(name);
    return index === -1 ? CANONICAL_ORDER.length : index;
  };
  return [...values].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh-CN'));
}

export function isRepoGroupAdmin(user) {
  return Boolean(user && !user.personalOnly && user.role === 'admin');
}

export function userGroups(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1) return [];
  const groups = new Set();
  let hasDirectoryRecord = false;
  if (hasTable('feishu_directory_members')) {
    const row = db.prepare('SELECT departments FROM feishu_directory_members WHERE user_id=? AND listed=1').get(userId);
    if (row) {
      hasDirectoryRecord = true;
      for (const name of parseDepartmentList(row.departments)) groups.add(name);
    }
  }
  // Only fall back to procurement team member/lead assignments when the user has no active Feishu directory record.
  // Cross-team duties such as storekeeper or buyer never confer repository group ownership.
  if (!hasDirectoryRecord && hasTable('pc_assignments') && hasTable('pc_teams')) {
    for (const row of db.prepare("SELECT t.name FROM pc_assignments a JOIN pc_teams t ON t.id=a.team_id WHERE a.user_id=? AND a.role IN ('member','lead') AND t.name<>''").all(userId)) {
      if (row.name?.trim()) groups.add(row.name.trim());
    }
  }
  return sortGroups(groups);
}

export function selectableRepoGroups() {
  const groups = new Set();
  if (hasTable('feishu_directory_members')) {
    for (const row of db.prepare("SELECT DISTINCT departments FROM feishu_directory_members WHERE listed=1 AND departments<>''").all()) {
      for (const name of parseDepartmentList(row.departments)) groups.add(name);
    }
  }
  if (hasTable('pc_teams')) {
    for (const row of db.prepare("SELECT name FROM pc_teams WHERE name<>''").all()) {
      if (row.name?.trim()) groups.add(row.name.trim());
    }
  }
  return sortGroups(groups);
}

export function availableRepoGroups() {
  const groups = new Set(selectableRepoGroups());
  for (const row of db.prepare("SELECT DISTINCT group_name FROM repos WHERE status='ready' AND group_name<>''").all()) {
    if (row.group_name?.trim()) groups.add(row.group_name.trim());
  }
  return sortGroups(groups);
}

export function hasDirectoryGroups() {
  if (process.env.FEISHU_PROCUREMENT_GROUP_SOURCE?.trim() === 'cli') return true;
  if (hasTable('feishu_directory_members')) {
    for (const row of db.prepare("SELECT DISTINCT departments FROM feishu_directory_members WHERE listed=1 AND departments<>''").all()) {
      if (parseDepartmentList(row.departments).length) return true;
    }
  }
  if (hasTable('pc_assignments') && hasTable('pc_teams')) {
    const assigned = db.prepare("SELECT 1 FROM pc_assignments a JOIN pc_teams t ON t.id=a.team_id WHERE a.role IN ('member','lead') AND t.name<>'' LIMIT 1").get();
    if (assigned) return true;
  }
  return false;
}

export function resolveCreateRepoGroup(user, rawGroup) {
  if (rawGroup !== undefined && rawGroup !== null && typeof rawGroup !== 'string') {
    fail(400, '所属组无效。');
  }
  const hasExplicit = rawGroup !== undefined && rawGroup !== null;
  const requested = hasExplicit ? rawGroup.trim() : '';
  const known = selectableRepoGroups();
  if (isRepoGroupAdmin(user)) {
    if (requested && !known.includes(requested)) fail(400, '所选所属组不存在。');
    return requested;
  }
  const own = userGroups(user?.id);
  if (own.length > 0) {
    if (!hasExplicit) {
      if (own.length === 1) return own[0];
      fail(400, '请选择要创建仓库的所属组。');
    }
    if (!requested) fail(403, '只有管理员才能创建不限组的公共仓库，请选择本人所属组。');
    if (!own.includes(requested)) fail(403, '只能创建本人所属组的仓库，跨组创建需要管理员权限。');
    return requested;
  }
  if (requested) fail(403, '只能创建本人所属组的仓库，当前账号尚未归属该组，需要管理员权限。');
  if (hasDirectoryGroups()) fail(403, '当前账号尚未归属任何组，无法创建仓库，请联系管理员分配所属组或由管理员创建。');
  return '';
}

export function resolveForkRepoGroup(user, sourceRepo, rawGroup) {
  if (rawGroup !== undefined && rawGroup !== null) {
    return resolveCreateRepoGroup(user, rawGroup);
  }
  const sourceGroup = typeof sourceRepo?.group_name === 'string' ? sourceRepo.group_name.trim() : '';
  if (isRepoGroupAdmin(user)) {
    const known = selectableRepoGroups();
    return sourceGroup && known.includes(sourceGroup) ? sourceGroup : '';
  }
  const own = userGroups(user?.id);
  if (own.length > 0) {
    return own.includes(sourceGroup) ? sourceGroup : own[0];
  }
  return resolveCreateRepoGroup(user, undefined);
}

export function resolveUpdateRepoGroup(user, repo, rawGroup) {
  if (typeof rawGroup !== 'string') fail(400, '所属组无效。');
  const nextGroup = rawGroup.trim();
  const currentGroup = repo.group_name || '';
  if (nextGroup === currentGroup) return currentGroup;
  const known = selectableRepoGroups();
  if (isRepoGroupAdmin(user)) {
    if (nextGroup && !known.includes(nextGroup)) fail(400, '所选所属组不存在。');
    return nextGroup;
  }
  const own = userGroups(user?.id);
  if (!currentGroup || !own.includes(currentGroup)) {
    fail(403, '只有管理员可以调整当前仓库的所属组。');
  }
  if (!nextGroup || !own.includes(nextGroup)) {
    fail(403, '只能将仓库归属到本人所属组，跨组调整需要管理员权限。');
  }
  return nextGroup;
}
