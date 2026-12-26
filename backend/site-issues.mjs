import { db, ensureColumn, now, repository } from './store.mjs';
import { authenticate, requireOrigin, body, json, fail } from './auth.mjs';
import { isFullSiteAdmin as isSiteAdmin } from './core/authz.mjs';
import { field, nextNumber, deliver, transaction } from './collab-store.mjs';
import {
  ISSUE_COMPLETION_STATES,
  validCompletionIds,
  completionLabelMap,
  issueDetails,
  editIssue,
  canTriageRepoIssue,
  canManageRepoIssue,
} from './issue-project.mjs';
import { namePattern } from './git.mjs';
import { getUserDisplayName, notifyRepoChange, notifySiteAdmins, parseTextMentions } from './notifications.mjs';

export const SITE_ISSUE_CATEGORIES = [
  { id: 'bug', label: 'Bug 反馈' },
  { id: 'feature', label: '功能建议' },
  { id: 'ui', label: '界面体验' },
  { id: 'procurement', label: '采购与入库' },
  { id: 'feedback', label: '使用反馈' },
  { id: 'other', label: '其他' },
];
const validCategoryIds = new Set(SITE_ISSUE_CATEGORIES.map(c => c.id));
const categoryLabelMap = Object.fromEntries(SITE_ISSUE_CATEGORIES.map(c => [c.id, c.label]));

db.exec(`
  CREATE TABLE IF NOT EXISTS site_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number INTEGER NOT NULL UNIQUE,
    author_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'feedback'
      CHECK(category IN ('bug','feature','ui','procurement','feedback','other')),
    state TEXT NOT NULL DEFAULT 'open'
      CHECK(state IN ('open','closed')),
    completion TEXT NOT NULL DEFAULT 'todo'
      CHECK(completion IN ('todo','in_progress','done','deferred')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    closed_by INTEGER REFERENCES users(id),
    completed_at TEXT,
    completed_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS site_issues_state_updated ON site_issues(state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS site_issues_author ON site_issues(author_id);

  CREATE TABLE IF NOT EXISTS site_issue_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id INTEGER NOT NULL REFERENCES site_issues(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    event TEXT NOT NULL DEFAULT 'comment',
    body TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS site_issue_comments_issue ON site_issue_comments(issue_id, id);
`);
ensureColumn('site_issues', 'completion', "TEXT NOT NULL DEFAULT 'todo' CHECK(completion IN ('todo','in_progress','done','deferred'))");
ensureColumn('site_issues', 'completed_at', 'TEXT');
ensureColumn('site_issues', 'completed_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');

export function transferSiteIssuesOnClaim(reserved, target) {
  if (!reserved || !target || reserved === target) return;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='site_issues'").get()) {
    db.prepare('UPDATE site_issues SET author_id=? WHERE author_id=?').run(target, reserved);
    db.prepare('UPDATE site_issues SET closed_by=? WHERE closed_by=?').run(target, reserved);
    db.prepare('UPDATE site_issues SET completed_by=? WHERE completed_by=?').run(target, reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='site_issue_comments'").get()) {
    db.prepare('UPDATE site_issue_comments SET user_id=? WHERE user_id=?').run(target, reserved);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='issues'").get()) {
    db.prepare('UPDATE issues SET author_id=? WHERE author_id=?').run(target, reserved);
    db.prepare('UPDATE issues SET completed_by=? WHERE completed_by=?').run(target, reserved);
  }
}

function requireIssueUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问或提交 Issue。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function assertIssueServiceUser(user) {
  if (!user?.id) fail(401, '请先登录后再访问或提交 Issue。');
  if (user.agency) fail(403, '代理身份无权访问 Issue 中心。');
}

function findIssueRepo(name) {
  const repo = repository(name);
  if (!repo || repo.kind !== 'files') return null;
  return repo;
}

function resolveIssueRepo(repoName) {
  const normalized = typeof repoName === 'string' ? repoName.trim() : '';
  if (!normalized || !namePattern.test(normalized)) fail(404, '找不到该仓库。');
  const repo = findIssueRepo(normalized);
  if (!repo) fail(404, '找不到该仓库。');
  return repo;
}

function parseIssueNumber(value, notFoundMessage) {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 1) return value;
    fail(404, notFoundMessage);
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  fail(404, notFoundMessage);
}

function readQueryParam(source, key) {
  if (!source) return null;
  if (typeof source.get === 'function') {
    const val = source.get(key);
    return val === undefined || val === null ? null : String(val);
  }
  const val = source[key];
  return val === undefined || val === null ? null : String(val);
}

function authorDisplaySql(alias = 'u') {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.username)`;
}

function listIssueHubRepos() {
  return db.prepare(`
    SELECT r.id, r.name, r.description, r.kind,
      (SELECT COUNT(*) FROM issues i WHERE i.repo_id=r.id AND i.state='open') AS openCount,
      (SELECT COUNT(*) FROM issues i WHERE i.repo_id=r.id AND i.state='closed') AS closedCount
    FROM repos r
    WHERE r.status='ready' AND r.kind='files'
    ORDER BY openCount DESC, r.name ASC
  `).all();
}

function siteIssueDetail(user, number) {
  if (!Number.isInteger(number) || number < 1) fail(404, '找不到该网站 Issue。');
  const row = db.prepare(`
    SELECT s.id, s.number, s.author_id AS authorId, u.username AS author,
      ${authorDisplaySql('u')} AS authorName,
      s.title, s.body, s.category, s.state, s.completion,
      s.created_at AS createdAt, s.updated_at AS updatedAt,
      s.closed_at AS closedAt, cu.username AS closedBy, ${authorDisplaySql('cu')} AS closedByName,
      s.completed_at AS completedAt, mu.username AS completedBy, ${authorDisplaySql('mu')} AS completedByName
    FROM site_issues s
    JOIN users u ON u.id=s.author_id
    LEFT JOIN users cu ON cu.id=s.closed_by
    LEFT JOIN users mu ON mu.id=s.completed_by
    WHERE s.number=?
  `).get(number);
  if (!row) fail(404, '找不到该网站 Issue。');
  const posts = db.prepare(`
    SELECT c.id, c.user_id AS userId, u.username AS author, ${authorDisplaySql('u')} AS authorName,
      c.event, c.body, c.created_at AS createdAt
    FROM site_issue_comments c
    JOIN users u ON u.id=c.user_id
    WHERE c.issue_id=?
    ORDER BY c.id ASC
  `).all(row.id);
  const canManage = row.authorId === user.id || isSiteAdmin(user);
  const completion = validCompletionIds.has(row.completion) ? row.completion : 'todo';
  return {
    target: 'site',
    repo: '',
    targetLabel: '网站本体 · gitpolar',
    number: row.number,
    id: row.number,
    authorId: row.authorId,
    author: row.author,
    authorName: row.authorName,
    title: row.title,
    body: row.body,
    category: row.category,
    categoryLabel: categoryLabelMap[row.category] || row.category,
    state: row.state,
    completion,
    completionLabel: completionLabelMap[completion] || '待处理',
    completedAt: row.completedAt || null,
    completedBy: row.completedBy || '',
    completedByName: row.completedByName || '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt || null,
    closedBy: row.closedBy || '',
    closedByName: row.closedByName || '',
    labels: [],
    assignees: [],
    posts,
    commentCount: posts.filter(p => p.event === 'comment').length,
    canEdit: canManage,
    canToggleState: canManage,
    canMarkCompletion: canManage,
    canManageMetadata: false,
  };
}

function repoIssueDetail(user, repo, number) {
  if (!Number.isInteger(number) || number < 1) fail(404, '找不到该仓库 Issue。');
  const raw = issueDetails(repo, number);
  const authorRow = db.prepare(`SELECT username, ${authorDisplaySql('users')} AS authorName FROM users WHERE id=?`).get(raw.author_id);
  const postAuthors = new Map(
    db.prepare(`SELECT username, ${authorDisplaySql('users')} AS name FROM users`).all().map(u => [u.username, u.name])
  );
  const posts = (raw.posts || []).map(p => ({
    ...p,
    authorName: postAuthors.get(p.author) || p.author,
  }));
  const lastPostAt = posts.length ? posts[posts.length - 1].createdAt : raw.created_at;
  const canManage = canManageRepoIssue(repo, user, raw.author_id);
  const canTriage = canTriageRepoIssue(repo, user);
  const completion = validCompletionIds.has(raw.completion) ? raw.completion : 'todo';
  return {
    target: 'repo',
    repo: repo.name,
    targetLabel: repo.name,
    number: raw.number,
    id: raw.number,
    authorId: raw.author_id,
    author: raw.author,
    authorName: authorRow?.authorName || raw.author,
    title: raw.title,
    body: raw.body,
    category: '',
    categoryLabel: '',
    state: raw.state,
    completion,
    completionLabel: completionLabelMap[completion] || '待处理',
    completedAt: raw.completedAt || null,
    completedBy: raw.completedBy || '',
    completedByName: raw.completedByName || '',
    createdAt: raw.created_at,
    updatedAt: lastPostAt > raw.created_at ? lastPostAt : raw.created_at,
    labels: raw.labels || [],
    assignees: raw.assignees || [],
    availableLabels: raw.availableLabels || [],
    members: canTriage ? (raw.members || []) : [],
    posts,
    commentCount: posts.filter(p => p.event === 'comment').length,
    canEdit: canManage,
    canToggleState: canManage,
    canMarkCompletion: canManage,
    canManageMetadata: canTriage,
  };
}

function queryHubCounts(userId) {
  const siteAgg = db.prepare(`
    SELECT
      SUM(CASE WHEN state='open' THEN 1 ELSE 0 END) AS siteOpen,
      SUM(CASE WHEN state='closed' THEN 1 ELSE 0 END) AS siteClosed,
      SUM(CASE WHEN completion='done' THEN 1 ELSE 0 END) AS siteDone,
      SUM(CASE WHEN author_id=? AND state='open' THEN 1 ELSE 0 END) AS siteMineOpen,
      SUM(CASE WHEN author_id=? AND state='closed' THEN 1 ELSE 0 END) AS siteMineClosed
    FROM site_issues
  `).get(userId, userId);
  const repoAgg = db.prepare(`
    SELECT
      SUM(CASE WHEN i.state='open' THEN 1 ELSE 0 END) AS repoOpen,
      SUM(CASE WHEN i.state='closed' THEN 1 ELSE 0 END) AS repoClosed,
      SUM(CASE WHEN i.completion='done' THEN 1 ELSE 0 END) AS repoDone,
      SUM(CASE WHEN i.author_id=? AND i.state='open' THEN 1 ELSE 0 END) AS repoMineOpen,
      SUM(CASE WHEN i.author_id=? AND i.state='closed' THEN 1 ELSE 0 END) AS repoMineClosed
    FROM issues i
    JOIN repos r ON r.id=i.repo_id
    WHERE r.status='ready' AND r.kind='files'
  `).get(userId, userId);
  const siteOpen = Number(siteAgg?.siteOpen || 0);
  const siteClosed = Number(siteAgg?.siteClosed || 0);
  const siteDone = Number(siteAgg?.siteDone || 0);
  const repoOpen = Number(repoAgg?.repoOpen || 0);
  const repoClosed = Number(repoAgg?.repoClosed || 0);
  const repoDone = Number(repoAgg?.repoDone || 0);
  const mineOpen = Number(siteAgg?.siteMineOpen || 0) + Number(repoAgg?.repoMineOpen || 0);
  const mineClosed = Number(siteAgg?.siteMineClosed || 0) + Number(repoAgg?.repoMineClosed || 0);
  return {
    allOpen: siteOpen + repoOpen,
    allClosed: siteClosed + repoClosed,
    allDone: siteDone + repoDone,
    siteOpen,
    siteClosed,
    siteDone,
    repoOpen,
    repoClosed,
    repoDone,
    mineOpen,
    mineClosed,
  };
}

function listIssueHub(user, params = {}) {
  const rawScope = readQueryParam(params, 'scope') ?? readQueryParam(params, 'target');
  const scope = (rawScope || '').trim() || 'all';
  if (!['all', 'site', 'repo'].includes(scope)) fail(400, '无效的筛选范围。');
  const repoFilter = (readQueryParam(params, 'repo') || '').trim();
  const stateFilter = readQueryParam(params, 'state') || 'open';
  if (!['open', 'closed', 'all'].includes(stateFilter)) fail(400, '无效的状态筛选。');
  const completionFilter = (readQueryParam(params, 'completion') || '').trim();
  if (completionFilter && !validCompletionIds.has(completionFilter)) fail(400, '无效的完成情况筛选。');
  const categoryFilter = (readQueryParam(params, 'category') || '').trim();
  if (categoryFilter && !validCategoryIds.has(categoryFilter)) fail(400, '无效的网站 Issue 分类。');
  const rawMine = params && typeof params.get !== 'function' ? params.mine : readQueryParam(params, 'mine');
  const mineOnly = rawMine === '1' || rawMine === 1 || rawMine === true;
  const query = (readQueryParam(params, 'q') || '').trim().slice(0, 200).toLowerCase();
  const sort = readQueryParam(params, 'sort') || 'updated';
  if (!['updated', 'newest', 'oldest'].includes(sort)) fail(400, '无效的排序方式。');
  const rawLimit = readQueryParam(params, 'limit');
  const rawOffset = readQueryParam(params, 'offset');
  const limit = rawLimit !== null ? Math.min(500, Math.max(1, Number.parseInt(rawLimit, 10) || 200)) : 200;
  const offset = rawOffset !== null ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0;

  const counts = queryHubCounts(user.id);
  const adminUser = isSiteAdmin(user);
  const repos = listIssueHubRepos();
  const repoTriageMap = new Map();
  for (const r of repos) {
    const fullRepo = repository(r.name);
    repoTriageMap.set(r.name, Boolean(fullRepo && canTriageRepoIssue(fullRepo, user)));
  }

  const includeSite = !repoFilter && scope !== 'repo';
  const includeRepo = scope !== 'site' && !categoryFilter;

  const siteRows = includeSite
    ? (() => {
        const where = [];
        const args = [];
        if (categoryFilter) { where.push('s.category=?'); args.push(categoryFilter); }
        if (mineOnly) { where.push('s.author_id=?'); args.push(user.id); }
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
        return db.prepare(`
          SELECT s.number, s.author_id AS authorId, u.username AS author, ${authorDisplaySql('u')} AS authorName,
            s.title, s.category, s.state, s.completion,
            s.completed_at AS completedAt, ${authorDisplaySql('mu')} AS completedByName,
            s.created_at AS createdAt, s.updated_at AS updatedAt,
            (SELECT COUNT(*) FROM site_issue_comments c WHERE c.issue_id=s.id AND c.event='comment') AS commentCount
          FROM site_issues s
          JOIN users u ON u.id=s.author_id
          LEFT JOIN users mu ON mu.id=s.completed_by
          ${whereSql}
        `).all(...args).map(r => {
          const completion = validCompletionIds.has(r.completion) ? r.completion : 'todo';
          const canManage = r.authorId === user.id || adminUser;
          return {
            target: 'site',
            repo: '',
            targetLabel: '网站本体',
            number: r.number,
            id: r.number,
            authorId: r.authorId,
            author: r.author,
            authorName: r.authorName,
            title: r.title,
            category: r.category,
            categoryLabel: categoryLabelMap[r.category] || r.category,
            state: r.state,
            completion,
            completionLabel: completionLabelMap[completion] || '待处理',
            completedAt: r.completedAt || null,
            completedByName: r.completedByName || '',
            canMarkCompletion: canManage,
            labels: [],
            assignees: [],
            commentCount: Number(r.commentCount || 0),
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          };
        });
      })()
    : [];

  const repoRows = includeRepo
    ? (() => {
        const where = ["r.status='ready'", "r.kind='files'"];
        const args = [];
        if (repoFilter) { where.push('r.name=?'); args.push(repoFilter); }
        if (mineOnly) { where.push('i.author_id=?'); args.push(user.id); }
        return db.prepare(`
          SELECT i.id AS rowId, i.number, i.author_id AS authorId, r.name AS repo,
            u.username AS author, ${authorDisplaySql('u')} AS authorName,
            i.title, i.state, i.completion, i.completed_at AS completedAt,
            ${authorDisplaySql('mu')} AS completedByName, i.created_at AS createdAt,
            COALESCE((SELECT MAX(p.created_at) FROM collab_posts p WHERE p.repo_id=i.repo_id AND p.kind='issues' AND p.number=i.number), i.created_at) AS updatedAt,
            (SELECT COUNT(*) FROM collab_posts p WHERE p.repo_id=i.repo_id AND p.kind='issues' AND p.number=i.number AND p.event='comment') AS commentCount,
            (SELECT json_group_array(json_object('id', l.id, 'name', l.name, 'color', l.color)) FROM issue_labels x JOIN repo_labels l ON x.label_id=l.id WHERE x.issue_id=i.id) AS labelsJson,
            (SELECT json_group_array(a.username) FROM issue_assignees x JOIN users a ON x.user_id=a.id WHERE x.issue_id=i.id) AS assigneesJson
          FROM issues i
          JOIN repos r ON r.id=i.repo_id
          JOIN users u ON u.id=i.author_id
          LEFT JOIN users mu ON mu.id=i.completed_by
          WHERE ${where.join(' AND ')}
        `).all(...args).map(r => {
          const completion = validCompletionIds.has(r.completion) ? r.completion : 'todo';
          const canManage = r.authorId === user.id || Boolean(repoTriageMap.get(r.repo));
          return {
            target: 'repo',
            repo: r.repo,
            targetLabel: r.repo,
            number: r.number,
            id: r.number,
            authorId: r.authorId,
            author: r.author,
            authorName: r.authorName,
            title: r.title,
            category: '',
            categoryLabel: '',
            state: r.state,
            completion,
            completionLabel: completionLabelMap[completion] || '待处理',
            completedAt: r.completedAt || null,
            completedByName: r.completedByName || '',
            canMarkCompletion: canManage,
            labels: JSON.parse(r.labelsJson || '[]'),
            assignees: JSON.parse(r.assigneesJson || '[]'),
            commentCount: Number(r.commentCount || 0),
            createdAt: r.createdAt,
            updatedAt: r.updatedAt > r.createdAt ? r.updatedAt : r.createdAt,
          };
        });
      })()
    : [];

  let filtered = [...siteRows, ...repoRows];
  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    filtered = filtered.filter(item => {
      const hay = [
        item.title,
        `#${item.number}`,
        item.repo,
        item.targetLabel,
        item.categoryLabel,
        item.completionLabel,
        item.author,
        item.authorName,
        ...(item.labels || []).map(l => l.name || ''),
      ].join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  let scopedOpenCount = 0;
  let scopedClosedCount = 0;
  for (const item of filtered) {
    if (!completionFilter || item.completion === completionFilter) {
      if (item.state === 'open') scopedOpenCount++;
      else if (item.state === 'closed') scopedClosedCount++;
    }
  }
  if (stateFilter !== 'all') {
    filtered = filtered.filter(x => x.state === stateFilter);
  }
  const completionCounts = { todo: 0, in_progress: 0, done: 0, deferred: 0 };
  for (const item of filtered) {
    if (Object.hasOwn(completionCounts, item.completion)) completionCounts[item.completion]++;
  }
  if (completionFilter) {
    filtered = filtered.filter(x => x.completion === completionFilter);
  }

  filtered.sort((a, b) => {
    if (sort === 'newest') return b.createdAt.localeCompare(a.createdAt) || b.number - a.number;
    if (sort === 'oldest') return a.createdAt.localeCompare(b.createdAt) || a.number - b.number;
    return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
  });

  const total = filtered.length;
  const pageItems = filtered.slice(offset, offset + limit);

  return {
    user: {
      id: user.id,
      username: user.username,
      name: user.name || user.username,
      role: user.role,
      personalOnly: Boolean(user.personalOnly),
      isAdmin: adminUser,
    },
    categories: SITE_ISSUE_CATEGORIES,
    completionStates: ISSUE_COMPLETION_STATES,
    counts,
    scopedCounts: { open: scopedOpenCount, closed: scopedClosedCount, total: scopedOpenCount + scopedClosedCount },
    completionCounts,
    repos,
    total,
    limit,
    offset,
    hasMore: offset + pageItems.length < total,
    issues: pageItems,
  };
}

function createIssueInHub(user, input, changed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const target = input.target === 'repo' ? 'repo' : input.target === 'site' ? 'site' : '';
  if (!target) fail(400, '请选择 Issue 所属目标（网站本体或具体仓库）。');
  const title = field(input.title, 160, 'Issue 标题');
  const textBody = field(input.body ?? '', 6000, 'Issue 描述', false);

  if (target === 'site') {
    const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : 'feedback';
    if (!validCategoryIds.has(category)) fail(400, '无效的网站 Issue 分类。');
    const createdNumber = transaction(() => {
      const num = db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM site_issues').get().n;
      const at = now();
      db.prepare(`INSERT INTO site_issues(number, author_id, title, body, category, state, created_at, updated_at)
        VALUES(?,?,?,?,?,'open',?,?)`).run(num, user.id, title, textBody, category, at, at);
      const mentioned = parseTextMentions(textBody).map(u => u.id);
      notifySiteAdmins({
        actor: user,
        category: 'issue',
        eventType: 'site_issue_opened',
        title: `新网站 Issue #${num}（${categoryLabelMap[category] || category}）：${title}`,
        body: textBody || `${getUserDisplayName(user)} 提交了一条网站 Issue`,
        linkUrl: `/issues/#site/${num}`,
        extraRecipients: mentioned,
        meta: { target: 'site', number: num, category },
      });
      return num;
    });
    return { issue: siteIssueDetail(user, createdNumber) };
  }

  const repoName = typeof input.repo === 'string' ? input.repo.trim() : '';
  if (!repoName || !namePattern.test(repoName)) fail(400, '请选择有效的目标仓库。');
  const repo = findIssueRepo(repoName);
  if (!repo) fail(404, '找不到目标仓库。');

  const createdNumber = transaction(() => {
    const num = nextNumber(repo);
    const at = now();
    const res = db.prepare('INSERT INTO issues(number,repo_id,author_id,title,body,created_at) VALUES(?,?,?,?,?,?)')
      .run(num, repo.id, user.id, title, textBody, at);
    const issueId = Number(res.lastInsertRowid);
    if (Array.isArray(input.labels) && input.labels.length && canTriageRepoIssue(repo, user)) {
      const validIds = new Set(db.prepare('SELECT id FROM repo_labels WHERE repo_id=?').all(repo.id).map(l => l.id));
      for (const lid of new Set(input.labels.slice(0, 32))) {
        if (validIds.has(Number(lid))) {
          db.prepare('INSERT OR IGNORE INTO issue_labels(issue_id,label_id) VALUES(?,?)').run(issueId, Number(lid));
        }
      }
    }
    deliver(repo, 'issues', num, title, user, [], textBody);
    notifyRepoChange({
      repo,
      actor: user,
      category: 'issue',
      eventType: 'repo_issue_opened',
      title: `仓库「${repo.name}」新增 Issue #${num}：${title}`,
      body: textBody || `${getUserDisplayName(user)} 在「${repo.name}」提出了新 Issue`,
      linkUrl: `/issues/#repo/${encodeURIComponent(repo.name)}/${num}`,
      mentionText: textBody,
      meta: { target: 'repo', number: num },
    });
    return num;
  });
  if (typeof changed === 'function') changed(repo.name);
  return { issue: repoIssueDetail(user, repo, createdNumber) };
}

function actOnSiteIssue(user, number, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  return transaction(() => {
    const row = db.prepare('SELECT * FROM site_issues WHERE number=?').get(number);
    if (!row) fail(404, '找不到该网站 Issue。');
    const canManage = row.author_id === user.id || isSiteAdmin(user);
    const at = now();

    const commenters = db.prepare('SELECT DISTINCT user_id FROM site_issue_comments WHERE issue_id=?').all(row.id).map(r => r.user_id);
    const baseRecipients = [row.author_id, ...commenters];
    const siteLink = `/issues/#site/${number}`;
    const actorName = getUserDisplayName(user);

    if (input.action === 'comment') {
      const commentBody = field(input.body, 6000, '评论内容');
      db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, user.id, 'comment', commentBody, at);
      db.prepare('UPDATE site_issues SET updated_at=? WHERE id=?').run(at, row.id);
      const mentioned = parseTextMentions(commentBody).map(u => u.id);
      notifySiteAdmins({
        actor: user,
        category: 'issue',
        eventType: 'site_issue_comment',
        title: `网站 Issue #${number} 有新评论：${row.title}`,
        body: `${actorName}：${commentBody}`,
        linkUrl: siteLink,
        extraRecipients: [...baseRecipients, ...mentioned],
        meta: { target: 'site', number },
      });
    } else if (input.action === 'completion') {
      if (!canManage) fail(403, '只有 Issue 提交人或网站管理员可以标记完成情况。');
      const nextComp = typeof input.completion === 'string' ? input.completion.trim() : '';
      if (!validCompletionIds.has(nextComp)) fail(400, '完成情况状态无效。');
      const note = input.body !== undefined ? field(input.body, 6000, '评论', false) : '';
      const wantClose = input.close === true && row.state !== 'closed';
      const wantReopen = input.reopen === true && row.state !== 'open';
      const curComp = validCompletionIds.has(row.completion) ? row.completion : 'todo';
      if (curComp === nextComp && !wantClose && !wantReopen) {
        if (note) {
          db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
            .run(row.id, user.id, 'comment', note, at);
          db.prepare('UPDATE site_issues SET updated_at=? WHERE id=?').run(at, row.id);
          const mentioned = parseTextMentions(note).map(u => u.id);
          notifySiteAdmins({
            actor: user,
            category: 'issue',
            eventType: 'site_issue_comment',
            title: `网站 Issue #${number} 有新评论：${row.title}`,
            body: `${actorName}：${note}`,
            linkUrl: siteLink,
            extraRecipients: [...baseRecipients, ...mentioned],
            meta: { target: 'site', number },
          });
        }
        return { issue: siteIssueDetail(user, number) };
      }
      if (note) {
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'comment', note, at);
      }
      const compLabel = completionLabelMap[nextComp] || nextComp;
      if (curComp !== nextComp) {
        if (nextComp === 'done') {
          db.prepare('UPDATE site_issues SET completion=?, completed_at=?, completed_by=?, updated_at=? WHERE id=?')
            .run('done', at, user.id, at, row.id);
        } else {
          db.prepare('UPDATE site_issues SET completion=?, completed_at=NULL, completed_by=NULL, updated_at=? WHERE id=?')
            .run(nextComp, at, row.id);
        }
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'completion', compLabel, at);
      }
      if (wantClose) {
        db.prepare('UPDATE site_issues SET state=?, closed_at=?, closed_by=?, updated_at=? WHERE id=?')
          .run('closed', at, user.id, at, row.id);
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'closed', '', at);
      } else if (wantReopen) {
        db.prepare('UPDATE site_issues SET state=?, closed_at=NULL, closed_by=NULL, updated_at=? WHERE id=?')
          .run('open', at, row.id);
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'reopened', '', at);
      }
      const mentioned = note ? parseTextMentions(note).map(u => u.id) : [];
      notifySiteAdmins({
        actor: user,
        category: 'issue',
        eventType: 'site_issue_completion',
        title: `网站 Issue #${number} 完成情况更新为「${compLabel}」：${row.title}`,
        body: note ? `${actorName}：${note}` : `${actorName} 将该网站 Issue 标记为「${compLabel}」`,
        linkUrl: siteLink,
        extraRecipients: [...baseRecipients, ...mentioned],
        meta: { target: 'site', number, completion: nextComp },
      });
    } else if (input.action === 'state') {
      if (!canManage) fail(403, '只有 Issue 提交人或网站管理员可以关闭或重新打开。');
      if (!['open', 'closed'].includes(input.state)) fail(400, '状态值无效。');
      const note = input.body !== undefined ? field(input.body, 6000, '评论', false) : '';
      const optComp = input.completion !== undefined && input.completion !== '' ? String(input.completion).trim() : '';
      if (optComp && !validCompletionIds.has(optComp)) fail(400, '完成情况状态无效。');
      const curComp = validCompletionIds.has(row.completion) ? row.completion : 'todo';
      const compChanged = Boolean(optComp && optComp !== curComp);
      if (row.state === input.state && !compChanged) {
        if (note) {
          db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
            .run(row.id, user.id, 'comment', note, at);
          db.prepare('UPDATE site_issues SET updated_at=? WHERE id=?').run(at, row.id);
          const mentioned = parseTextMentions(note).map(u => u.id);
          notifySiteAdmins({
            actor: user,
            category: 'issue',
            eventType: 'site_issue_comment',
            title: `网站 Issue #${number} 有新评论：${row.title}`,
            body: `${actorName}：${note}`,
            linkUrl: siteLink,
            extraRecipients: [...baseRecipients, ...mentioned],
            meta: { target: 'site', number },
          });
        }
        return { issue: siteIssueDetail(user, number) };
      }
      if (note) {
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'comment', note, at);
      }
      if (compChanged) {
        if (optComp === 'done') {
          db.prepare('UPDATE site_issues SET completion=?, completed_at=?, completed_by=?, updated_at=? WHERE id=?')
            .run('done', at, user.id, at, row.id);
        } else {
          db.prepare('UPDATE site_issues SET completion=?, completed_at=NULL, completed_by=NULL, updated_at=? WHERE id=?')
            .run(optComp, at, row.id);
        }
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'completion', completionLabelMap[optComp] || optComp, at);
      }
      if (row.state !== input.state) {
        if (input.state === 'closed') {
          db.prepare('UPDATE site_issues SET state=?, closed_at=?, closed_by=?, updated_at=? WHERE id=?')
            .run('closed', at, user.id, at, row.id);
        } else {
          db.prepare('UPDATE site_issues SET state=?, closed_at=NULL, closed_by=NULL, updated_at=? WHERE id=?')
            .run('open', at, row.id);
        }
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, input.state === 'closed' ? 'closed' : 'reopened', '', at);
      }
      const mentioned = note ? parseTextMentions(note).map(u => u.id) : [];
      notifySiteAdmins({
        actor: user,
        category: 'issue',
        eventType: input.state === 'closed' ? 'site_issue_closed' : 'site_issue_reopened',
        title: `网站 Issue #${number} ${input.state === 'closed' ? '已关闭' : '已重新打开'}：${row.title}`,
        body: note ? `${actorName}：${note}` : `${actorName} ${input.state === 'closed' ? '关闭了' : '重新打开了'}该网站 Issue`,
        linkUrl: siteLink,
        extraRecipients: [...baseRecipients, ...mentioned],
        meta: { target: 'site', number },
      });
    } else if (input.action === 'edit') {
      if (!canManage) fail(403, '只有 Issue 提交人或网站管理员可以编辑此 Issue。');
      if (
        typeof input.expectedUpdatedAt === 'string' &&
        input.expectedUpdatedAt &&
        input.expectedUpdatedAt !== row.updated_at
      ) {
        fail(409, '此 Issue 已被其他人更新，请刷新后再保存修改。');
      }
      const nextTitle = field(input.title, 160, 'Issue 标题');
      const nextBody = field(input.body ?? '', 6000, 'Issue 描述', false);
      const nextCat = input.category !== undefined ? String(input.category).trim() : row.category;
      if (!validCategoryIds.has(nextCat)) fail(400, '无效的网站 Issue 分类。');
      db.prepare('UPDATE site_issues SET title=?, body=?, category=?, updated_at=? WHERE id=?')
        .run(nextTitle, nextBody, nextCat, at, row.id);
      db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, user.id, 'edited', '', at);
      notifySiteAdmins({
        actor: user,
        category: 'issue',
        eventType: 'site_issue_edited',
        title: `网站 Issue #${number} 内容已更新：${nextTitle}`,
        body: `${actorName} 编辑了该网站 Issue`,
        linkUrl: siteLink,
        extraRecipients: baseRecipients,
        meta: { target: 'site', number },
      });
    } else if (input.action === 'category') {
      if (!canManage) fail(403, '只有 Issue 提交人或网站管理员可以修改分类。');
      const nextCat = String(input.category || '').trim();
      if (!validCategoryIds.has(nextCat)) fail(400, '无效的网站 Issue 分类。');
      if (nextCat === row.category) return { issue: siteIssueDetail(user, number) };
      db.prepare('UPDATE site_issues SET category=?, updated_at=? WHERE id=?').run(nextCat, at, row.id);
      db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, user.id, 'category', categoryLabelMap[nextCat] || nextCat, at);
      notifySiteAdmins({
        actor: user,
        category: 'issue',
        eventType: 'site_issue_category',
        title: `网站 Issue #${number} 分类变更为「${categoryLabelMap[nextCat] || nextCat}」`,
        body: `${actorName} 修改了「${row.title}」的分类`,
        linkUrl: siteLink,
        extraRecipients: baseRecipients,
        meta: { target: 'site', number },
      });
    } else {
      fail(400, '不支持的 Issue 操作。');
    }
    return { issue: siteIssueDetail(user, number) };
  });
}

function actOnRepoIssue(user, repo, number, input, changed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  const existing = db.prepare('SELECT id, author_id FROM issues WHERE repo_id=? AND number=?').get(repo.id, number);
  if (!existing) fail(404, '找不到该仓库 Issue。');
  if (input.action === 'comment') {
    // Any authenticated user can comment on any repository issue.
  } else if (input.action === 'state' || input.action === 'edit' || input.action === 'completion') {
    if (!canManageRepoIssue(repo, user, existing.author_id)) {
      fail(403, '只有 Issue 提交人、团队协作者或管理员可以执行此操作。');
    }
  } else if (input.action === 'metadata') {
    if (!canTriageRepoIssue(repo, user)) {
      fail(403, '只有团队协作者或管理员可以修改仓库标签与负责人。');
    }
  } else {
    fail(400, '不支持的 Issue 操作。');
  }
  editIssue(repo, user, number, input);
  if (typeof changed === 'function') changed(repo.name);
  return { issue: repoIssueDetail(user, repo, number) };
}

function getSiteIssue(user, number) {
  const num = parseIssueNumber(number, '找不到该网站 Issue。');
  return { issue: siteIssueDetail(user, num) };
}

function getRepoIssue(user, repoName, number) {
  const repo = resolveIssueRepo(repoName);
  const num = parseIssueNumber(number, '找不到该仓库 Issue。');
  return { issue: repoIssueDetail(user, repo, num) };
}

function actOnRepoIssueByName(user, repoName, number, input, changed) {
  const repo = resolveIssueRepo(repoName);
  const num = parseIssueNumber(number, '找不到该仓库 Issue。');
  return actOnRepoIssue(user, repo, num, input, changed);
}

export const issueHubService = {
  async list(user, query = {}) {
    assertIssueServiceUser(user);
    return listIssueHub(user, query);
  },
  async create(user, input, changed) {
    assertIssueServiceUser(user);
    return createIssueInHub(user, input, changed);
  },
  async getSite(user, number) {
    assertIssueServiceUser(user);
    return getSiteIssue(user, number);
  },
  async actSite(user, number, input) {
    assertIssueServiceUser(user);
    const num = parseIssueNumber(number, '找不到该网站 Issue。');
    return actOnSiteIssue(user, num, input);
  },
  async getRepo(user, repoName, number) {
    assertIssueServiceUser(user);
    return getRepoIssue(user, repoName, number);
  },
  async actRepo(user, repoName, number, input, changed) {
    assertIssueServiceUser(user);
    return actOnRepoIssueByName(user, repoName, number, input, changed);
  },
};

export async function issueHubApi(req, res, pathname, params, changed) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const user = requireIssueUser(req, mutate);
  const sub = pathname.slice('/api/issue-hub'.length);

  if (sub === '' || sub === '/') {
    if (req.method === 'GET') return json(res, listIssueHub(user, params));
    if (req.method === 'POST') return json(res, createIssueInHub(user, await body(req), changed), 201);
    fail(405, '不支持此请求方法。');
  }

  const siteMatch = /^\/site\/([1-9]\d*)$/.exec(sub);
  if (siteMatch) {
    const number = Number(siteMatch[1]);
    if (req.method === 'GET') return json(res, getSiteIssue(user, number));
    if (req.method === 'POST') return json(res, actOnSiteIssue(user, number, await body(req)));
    fail(405, '不支持此请求方法。');
  }

  const repoMatch = /^\/repo\/([^/]+)\/([1-9]\d*)$/.exec(sub);
  if (repoMatch && namePattern.test(repoMatch[1])) {
    const number = Number(repoMatch[2]);
    if (req.method === 'GET') return json(res, getRepoIssue(user, repoMatch[1], number));
    if (req.method === 'POST') return json(res, actOnRepoIssueByName(user, repoMatch[1], number, await body(req), changed));
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到该 Issue 接口。');
}
