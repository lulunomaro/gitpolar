import { db, now, repository } from './store.mjs';
import { authenticate, requireOrigin, body, json, fail } from './auth.mjs';
import { field, nextNumber, deliver, transaction } from './collab-store.mjs';
import { issueDetails, editIssue, canTriageRepoIssue, canManageRepoIssue } from './issue-project.mjs';
import { namePattern } from './git.mjs';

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
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    closed_by INTEGER REFERENCES users(id)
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

function requireIssueUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问或提交 Issue。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function isSiteAdmin(user) {
  return Boolean(user && (user.superAdmin || (user.role === 'admin' && !user.personalOnly)));
}

function findIssueRepo(name) {
  const repo = repository(name);
  if (!repo || repo.kind !== 'files') return null;
  return repo;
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
      s.title, s.body, s.category, s.state, s.created_at AS createdAt, s.updated_at AS updatedAt,
      s.closed_at AS closedAt, cu.username AS closedBy, ${authorDisplaySql('cu')} AS closedByName
    FROM site_issues s
    JOIN users u ON u.id=s.author_id
    LEFT JOIN users cu ON cu.id=s.closed_by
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
    canManageMetadata: canTriage,
  };
}

function queryHubCounts(userId) {
  const siteAgg = db.prepare(`
    SELECT
      SUM(CASE WHEN state='open' THEN 1 ELSE 0 END) AS siteOpen,
      SUM(CASE WHEN state='closed' THEN 1 ELSE 0 END) AS siteClosed,
      SUM(CASE WHEN author_id=? AND state='open' THEN 1 ELSE 0 END) AS siteMineOpen,
      SUM(CASE WHEN author_id=? AND state='closed' THEN 1 ELSE 0 END) AS siteMineClosed
    FROM site_issues
  `).get(userId, userId);
  const repoAgg = db.prepare(`
    SELECT
      SUM(CASE WHEN i.state='open' THEN 1 ELSE 0 END) AS repoOpen,
      SUM(CASE WHEN i.state='closed' THEN 1 ELSE 0 END) AS repoClosed,
      SUM(CASE WHEN i.author_id=? AND i.state='open' THEN 1 ELSE 0 END) AS repoMineOpen,
      SUM(CASE WHEN i.author_id=? AND i.state='closed' THEN 1 ELSE 0 END) AS repoMineClosed
    FROM issues i
    JOIN repos r ON r.id=i.repo_id
    WHERE r.status='ready' AND r.kind='files'
  `).get(userId, userId);
  const siteOpen = Number(siteAgg?.siteOpen || 0);
  const siteClosed = Number(siteAgg?.siteClosed || 0);
  const repoOpen = Number(repoAgg?.repoOpen || 0);
  const repoClosed = Number(repoAgg?.repoClosed || 0);
  const mineOpen = Number(siteAgg?.siteMineOpen || 0) + Number(repoAgg?.repoMineOpen || 0);
  const mineClosed = Number(siteAgg?.siteMineClosed || 0) + Number(repoAgg?.repoMineClosed || 0);
  return {
    allOpen: siteOpen + repoOpen,
    allClosed: siteClosed + repoClosed,
    siteOpen,
    siteClosed,
    repoOpen,
    repoClosed,
    mineOpen,
    mineClosed,
  };
}

function listIssueHub(user, params) {
  const scope = params.get('scope') || 'all';
  if (!['all', 'site', 'repo'].includes(scope)) fail(400, '无效的筛选范围。');
  const repoFilter = (params.get('repo') || '').trim();
  const stateFilter = params.get('state') || 'open';
  if (!['open', 'closed', 'all'].includes(stateFilter)) fail(400, '无效的状态筛选。');
  const categoryFilter = (params.get('category') || '').trim();
  if (categoryFilter && !validCategoryIds.has(categoryFilter)) fail(400, '无效的网站 Issue 分类。');
  const mineOnly = params.get('mine') === '1';
  const query = (params.get('q') || '').trim().slice(0, 200).toLowerCase();
  const sort = params.get('sort') || 'updated';
  if (!['updated', 'newest', 'oldest'].includes(sort)) fail(400, '无效的排序方式。');
  const rawLimit = params.get('limit');
  const rawOffset = params.get('offset');
  const limit = rawLimit !== null ? Math.min(500, Math.max(1, Number.parseInt(rawLimit, 10) || 200)) : 200;
  const offset = rawOffset !== null ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0;

  const counts = queryHubCounts(user.id);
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
            s.title, s.category, s.state, s.created_at AS createdAt, s.updated_at AS updatedAt,
            (SELECT COUNT(*) FROM site_issue_comments c WHERE c.issue_id=s.id AND c.event='comment') AS commentCount
          FROM site_issues s
          JOIN users u ON u.id=s.author_id
          ${whereSql}
        `).all(...args).map(r => ({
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
          labels: [],
          assignees: [],
          commentCount: Number(r.commentCount || 0),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        }));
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
            i.title, i.state, i.created_at AS createdAt,
            COALESCE((SELECT MAX(p.created_at) FROM collab_posts p WHERE p.repo_id=i.repo_id AND p.kind='issues' AND p.number=i.number), i.created_at) AS updatedAt,
            (SELECT COUNT(*) FROM collab_posts p WHERE p.repo_id=i.repo_id AND p.kind='issues' AND p.number=i.number AND p.event='comment') AS commentCount,
            (SELECT json_group_array(json_object('id', l.id, 'name', l.name, 'color', l.color)) FROM issue_labels x JOIN repo_labels l ON x.label_id=l.id WHERE x.issue_id=i.id) AS labelsJson,
            (SELECT json_group_array(a.username) FROM issue_assignees x JOIN users a ON x.user_id=a.id WHERE x.issue_id=i.id) AS assigneesJson
          FROM issues i
          JOIN repos r ON r.id=i.repo_id
          JOIN users u ON u.id=i.author_id
          WHERE ${where.join(' AND ')}
        `).all(...args).map(r => ({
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
          labels: JSON.parse(r.labelsJson || '[]'),
          assignees: JSON.parse(r.assigneesJson || '[]'),
          commentCount: Number(r.commentCount || 0),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt > r.createdAt ? r.updatedAt : r.createdAt,
        }));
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
    if (item.state === 'open') scopedOpenCount++;
    else if (item.state === 'closed') scopedClosedCount++;
  }
  if (stateFilter !== 'all') {
    filtered = filtered.filter(x => x.state === stateFilter);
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
      isAdmin: isSiteAdmin(user),
    },
    categories: SITE_ISSUE_CATEGORIES,
    counts,
    scopedCounts: { open: scopedOpenCount, closed: scopedClosedCount, total: scopedOpenCount + scopedClosedCount },
    repos: listIssueHubRepos(),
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
    return num;
  });
  changed(repo.name);
  return { issue: repoIssueDetail(user, repo, createdNumber) };
}

function actOnSiteIssue(user, number, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求格式无效。');
  return transaction(() => {
    const row = db.prepare('SELECT * FROM site_issues WHERE number=?').get(number);
    if (!row) fail(404, '找不到该网站 Issue。');
    const canManage = row.author_id === user.id || isSiteAdmin(user);
    const at = now();

    if (input.action === 'comment') {
      const commentBody = field(input.body, 6000, '评论内容');
      db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, user.id, 'comment', commentBody, at);
      db.prepare('UPDATE site_issues SET updated_at=? WHERE id=?').run(at, row.id);
    } else if (input.action === 'state') {
      if (!canManage) fail(403, '只有 Issue 提交人或网站管理员可以关闭或重新打开。');
      if (!['open', 'closed'].includes(input.state)) fail(400, '状态值无效。');
      const note = input.body !== undefined ? field(input.body, 6000, '评论', false) : '';
      if (row.state === input.state) {
        if (note) {
          db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
            .run(row.id, user.id, 'comment', note, at);
          db.prepare('UPDATE site_issues SET updated_at=? WHERE id=?').run(at, row.id);
        }
        return { issue: siteIssueDetail(user, number) };
      }
      if (note) {
        db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
          .run(row.id, user.id, 'comment', note, at);
      }
      if (input.state === 'closed') {
        db.prepare('UPDATE site_issues SET state=?, closed_at=?, closed_by=?, updated_at=? WHERE id=?')
          .run('closed', at, user.id, at, row.id);
      } else {
        db.prepare('UPDATE site_issues SET state=?, closed_at=NULL, closed_by=NULL, updated_at=? WHERE id=?')
          .run('open', at, row.id);
      }
      db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, user.id, input.state === 'closed' ? 'closed' : 'reopened', '', at);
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
    } else if (input.action === 'category') {
      if (!canManage) fail(403, '只有 Issue 提交人或网站管理员可以修改分类。');
      const nextCat = String(input.category || '').trim();
      if (!validCategoryIds.has(nextCat)) fail(400, '无效的网站 Issue 分类。');
      if (nextCat === row.category) return { issue: siteIssueDetail(user, number) };
      db.prepare('UPDATE site_issues SET category=?, updated_at=? WHERE id=?').run(nextCat, at, row.id);
      db.prepare('INSERT INTO site_issue_comments(issue_id,user_id,event,body,created_at) VALUES(?,?,?,?,?)')
        .run(row.id, user.id, 'category', categoryLabelMap[nextCat] || nextCat, at);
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
  } else if (input.action === 'state' || input.action === 'edit') {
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
  changed(repo.name);
  return { issue: repoIssueDetail(user, repo, number) };
}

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
    if (req.method === 'GET') return json(res, { issue: siteIssueDetail(user, number) });
    if (req.method === 'POST') return json(res, actOnSiteIssue(user, number, await body(req)));
    fail(405, '不支持此请求方法。');
  }

  const repoMatch = /^\/repo\/([^/]+)\/([1-9]\d*)$/.exec(sub);
  if (repoMatch && namePattern.test(repoMatch[1])) {
    const repo = findIssueRepo(repoMatch[1]);
    if (!repo) fail(404, '找不到该仓库。');
    const number = Number(repoMatch[2]);
    if (req.method === 'GET') return json(res, { issue: repoIssueDetail(user, repo, number) });
    if (req.method === 'POST') return json(res, actOnRepoIssue(user, repo, number, await body(req), changed));
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到该 Issue 接口。');
}
