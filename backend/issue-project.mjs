import { db, now } from './store.mjs';
import { fail } from './auth.mjs';
import { field, members, deliver, post, thread, transaction } from './collab-store.mjs';
import { canWriteRepository } from './git.mjs';
import { createNotification, getUserDisplayName, notifyRepoChange } from './notifications.mjs';

export const ISSUE_COMPLETION_STATES = [
  { id: 'todo', label: '待处理' },
  { id: 'in_progress', label: '处理中' },
  { id: 'done', label: '已完成' },
  { id: 'deferred', label: '暂不处理' },
];
export const validCompletionIds = new Set(ISSUE_COMPLETION_STATES.map((c) => c.id));
export const completionLabelMap = Object.fromEntries(ISSUE_COMPLETION_STATES.map((c) => [c.id, c.label]));

export const canTriageRepoIssue = (repo, user) =>
  Boolean(user && !user.personalOnly && (user.superAdmin || user.role === 'admin' || canWriteRepository(repo, user)));

export const canManageRepoIssue = (repo, user, authorId) =>
  Boolean(user && (authorId === user.id || canTriageRepoIssue(repo, user)));

export function issueDetails(repo, n) {
  const issue = db
    .prepare(
      `SELECT i.*, u.username AS author,
        cu.username AS completed_by_username,
        COALESCE(NULLIF(cu.display_name, ''), cu.username) AS completed_by_name
       FROM issues i
       JOIN users u ON u.id=i.author_id
       LEFT JOIN users cu ON cu.id=i.completed_by
       WHERE i.repo_id=? AND i.number=?`,
    )
    .get(repo.id, n);
  if (!issue) fail(404, '找不到该问题。');
  const labels = db
    .prepare(
      'SELECT l.* FROM repo_labels l JOIN issue_labels x ON x.label_id=l.id WHERE x.issue_id=? ORDER BY l.name',
    )
    .all(issue.id);
  const assignees = db
    .prepare(
      'SELECT u.username FROM issue_assignees a JOIN users u ON u.id=a.user_id WHERE issue_id=? ORDER BY u.username',
    )
    .all(issue.id)
    .map((u) => u.username);
  const completion = validCompletionIds.has(issue.completion) ? issue.completion : 'todo';
  return {
    ...issue,
    completion,
    completionLabel: completionLabelMap[completion] || '待处理',
    completedAt: issue.completed_at || null,
    completedBy: issue.completed_by_username || '',
    completedByName: issue.completed_by_name || '',
    labels,
    assignees,
    posts: thread(repo, 'issues', n),
    members: members(),
    availableLabels: db
      .prepare('SELECT id,name,color FROM repo_labels WHERE repo_id=? ORDER BY name')
      .all(repo.id),
  };
}
export function editIssue(repo, user, n, v) {
  return transaction(() => {
    const issue = issueDetails(repo, n);
    const canTriage = canTriageRepoIssue(repo, user);
    const canManage = canManageRepoIssue(repo, user, issue.author_id);
    const lastPostAt = issue.posts.length ? issue.posts[issue.posts.length - 1].createdAt : issue.created_at;
    const currentUpdatedAt = lastPostAt > issue.created_at ? lastPostAt : issue.created_at;
    const prevAssigneeIds = db
      .prepare('SELECT user_id FROM issue_assignees WHERE issue_id=?')
      .all(issue.id)
      .map((a) => a.user_id);
    let event = 'edited',
      text = '';
    if (v.action === 'comment') {
      text = field(v.body, 6000, '评论');
      event = 'comment';
      post(repo, 'issues', n, user, event, text);
    } else if (v.action === 'completion') {
      if (!canManage) fail(403, '只有问题提交人、团队成员或管理员可以标记此问题的完成情况。');
      const nextCompletion = typeof v.completion === 'string' ? v.completion.trim() : '';
      if (!validCompletionIds.has(nextCompletion)) fail(400, '完成情况状态无效。');
      const note = v.body !== undefined ? field(v.body, 6000, '评论', false) : '';
      const wantClose = v.close === true && issue.state !== 'closed';
      const wantReopen = v.reopen === true && issue.state !== 'open';
      if (issue.completion === nextCompletion && !wantClose && !wantReopen) {
        if (!note) return issue;
        text = note;
        post(repo, 'issues', n, user, 'comment', note);
      } else {
        if (note) {
          text = note;
          post(repo, 'issues', n, user, 'comment', note);
        }
        if (issue.completion !== nextCompletion) {
          const at = now();
          if (nextCompletion === 'done') {
            db.prepare('UPDATE issues SET completion=?, completed_at=?, completed_by=? WHERE id=?')
              .run('done', at, user.id, issue.id);
          } else {
            db.prepare('UPDATE issues SET completion=?, completed_at=NULL, completed_by=NULL WHERE id=?')
              .run(nextCompletion, issue.id);
          }
          event = 'completion';
          post(repo, 'issues', n, user, 'completion', completionLabelMap[nextCompletion] || nextCompletion);
        }
        if (wantClose) {
          db.prepare("UPDATE issues SET state='closed' WHERE id=?").run(issue.id);
          event = 'closed';
          post(repo, 'issues', n, user, 'closed', '');
        } else if (wantReopen) {
          db.prepare("UPDATE issues SET state='open' WHERE id=?").run(issue.id);
          event = 'reopened';
          post(repo, 'issues', n, user, 'reopened', '');
        }
      }
    } else if (v.action === 'state' && ['open', 'closed'].includes(v.state)) {
      if (!canManage) fail(403, '只有问题提交人或团队成员可以关闭或重新打开此问题。');
      const note = v.body !== undefined ? field(v.body, 6000, '评论', false) : '';
      const optCompletion = v.completion !== undefined && v.completion !== '' ? String(v.completion).trim() : '';
      if (optCompletion && !validCompletionIds.has(optCompletion)) fail(400, '完成情况状态无效。');
      const completionChanged = Boolean(optCompletion && optCompletion !== issue.completion);
      if (issue.state === v.state && !completionChanged) {
        if (!note) return issue;
        text = note;
        post(repo, 'issues', n, user, 'comment', note);
      } else {
        if (note) {
          text = note;
          post(repo, 'issues', n, user, 'comment', note);
        }
        if (completionChanged) {
          const at = now();
          if (optCompletion === 'done') {
            db.prepare('UPDATE issues SET completion=?, completed_at=?, completed_by=? WHERE id=?')
              .run('done', at, user.id, issue.id);
          } else {
            db.prepare('UPDATE issues SET completion=?, completed_at=NULL, completed_by=NULL WHERE id=?')
              .run(optCompletion, issue.id);
          }
          post(repo, 'issues', n, user, 'completion', completionLabelMap[optCompletion] || optCompletion);
        }
        if (issue.state !== v.state) {
          db.prepare('UPDATE issues SET state=? WHERE id=?').run(v.state, issue.id);
          event = v.state === 'open' ? 'reopened' : 'closed';
          post(repo, 'issues', n, user, event, '');
        } else {
          event = 'completion';
        }
      }
    } else if (v.action === 'metadata') {
      if (!canTriage) fail(403, '只有团队成员或管理员可以修改问题标签和负责人。');
      if (
        !Array.isArray(v.assignees) ||
        !Array.isArray(v.labels) ||
        v.assignees.length > 10 ||
        v.labels.length > 32
      )
        fail(400, '问题标签或负责人设置无效。');
      const allowedAssignees = new Set([...issue.members, ...issue.assignees]);
      db.prepare('DELETE FROM issue_assignees WHERE issue_id=?').run(issue.id);
      for (const name of new Set(v.assignees)) {
        if (!allowedAssignees.has(name)) fail(400, '找不到该团队成员。');
        db.prepare('INSERT INTO issue_assignees SELECT ?,id FROM users WHERE username=?').run(
          issue.id,
          name,
        );
      }
      db.prepare('DELETE FROM issue_labels WHERE issue_id=?').run(issue.id);
      for (const id of new Set(v.labels)) {
        if (!issue.availableLabels.some((l) => l.id === id)) fail(400, '找不到该仓库标签。');
        db.prepare('INSERT INTO issue_labels VALUES(?,?)').run(issue.id, id);
      }
      event = 'updated metadata';
      post(repo, 'issues', n, user, event, '');
    } else if (v.action === 'edit') {
      if (!canManage) fail(403, '只有问题提交人或团队成员可以编辑此问题。');
      if (
        typeof v.expectedUpdatedAt === 'string' &&
        v.expectedUpdatedAt &&
        v.expectedUpdatedAt !== currentUpdatedAt
      ) {
        fail(409, '此 Issue 已被其他人更新，请刷新后再保存修改。');
      }
      db.prepare('UPDATE issues SET title=?,body=? WHERE id=?').run(
        field(v.title, 160, '标题'),
        field(v.body, 6000, '描述', false),
        issue.id,
      );
      post(repo, 'issues', n, user, event, '');
    } else fail(400, '不支持此问题操作。');
    const result = issueDetails(repo, n),
      ids = db
        .prepare('SELECT user_id FROM issue_assignees WHERE issue_id=?')
        .all(issue.id)
        .map((a) => a.user_id);
    deliver(repo, 'issues', n, result.title, user, [issue.author_id, ...ids], text);
    const issueLink = `/issues/#repo/${encodeURIComponent(repo.name)}/${n}`;
    const actorName = getUserDisplayName(user);
    const addedAssignees = ids.filter((id) => !prevAssigneeIds.includes(id));
    if (event === 'updated metadata' && addedAssignees.length) {
      createNotification({
        recipients: addedAssignees,
        category: 'issue',
        eventType: 'repo_issue_assigned',
        title: `你被指派负责「${repo.name}」的 Issue #${n}：${result.title}`,
        body: `${actorName} 将你设为该 Issue 负责人`,
        linkUrl: issueLink,
        actor: user,
        meta: { target: 'repo', repo: repo.name, number: n },
      });
    }
    const eventTitle = event === 'comment'
      ? `仓库「${repo.name}」Issue #${n} 有新评论：${result.title}`
      : event === 'closed'
        ? `仓库「${repo.name}」Issue #${n} 已关闭：${result.title}`
        : event === 'reopened'
          ? `仓库「${repo.name}」Issue #${n} 已重新打开：${result.title}`
          : event === 'completion'
            ? `仓库「${repo.name}」Issue #${n} 完成情况更新为「${result.completionLabel}」：${result.title}`
            : event === 'updated metadata'
              ? `仓库「${repo.name}」Issue #${n} 负责人或标签已更新：${result.title}`
              : `仓库「${repo.name}」Issue #${n} 已编辑：${result.title}`;
    const eventBody = text
      ? `${actorName}：${text}`
      : `${actorName} 更新了仓库「${repo.name}」的 Issue #${n}`;
    notifyRepoChange({
      repo,
      actor: user,
      category: 'issue',
      eventType: `repo_issue_${event.replace(/\s+/g, '_')}`,
      title: eventTitle,
      body: eventBody,
      linkUrl: issueLink,
      extraRecipients: [issue.author_id, ...ids, ...prevAssigneeIds],
      excludeRecipients: event === 'updated metadata' ? addedAssignees : [],
      mentionText: text,
      meta: { target: 'repo', number: n },
    });
    return result;
  });
}
export function createLabel(repo, v) {
  const name = field(v.name, 50, '标签');
  if (!/^[0-9a-f]{6}$/i.test(v.color || '')) fail(400, '请输入六位十六进制颜色值。');
  if (db.prepare('SELECT id FROM repo_labels WHERE repo_id=? AND name=?').get(repo.id, name))
    fail(409, '标签已存在。');
  return {
    id: Number(
      db.prepare('INSERT INTO repo_labels(repo_id,name,color) VALUES(?,?,?)').run(repo.id, name, v.color)
        .lastInsertRowid,
    ),
    name,
    color: v.color,
  };
}
export function projects(repo) {
  const rows = db.prepare('SELECT * FROM repo_projects WHERE repo_id=? ORDER BY id').all(repo.id);
  for (const project of rows) {
    project.fields = db
      .prepare('SELECT id,name,type FROM project_fields WHERE project_id=? ORDER BY id')
      .all(project.id);
    project.views = db
      .prepare('SELECT id,name,layout,status FROM project_views WHERE project_id=? ORDER BY id')
      .all(project.id);
    project.items = db
      .prepare(
        `SELECT x.*,coalesce(i.title,p.title,x.title) AS displayTitle FROM project_items x LEFT JOIN issues i ON x.kind='issues' AND i.repo_id=? AND i.number=x.number LEFT JOIN code_pulls p ON x.kind='pulls' AND p.repo_id=? AND p.number=x.number WHERE x.project_id=? ORDER BY x.id`,
      )
      .all(repo.id, repo.id, project.id);
    const values = db
      .prepare(
        'SELECT v.* FROM project_values v JOIN project_items x ON x.id=v.item_id WHERE x.project_id=?',
      )
      .all(project.id);
    const byId = new Map(project.items.map((i) => [i.id, i]));
    for (const item of project.items) item.values = {};
    for (const v of values) byId.get(v.item_id).values[v.field_id] = v.value;
  }
  return rows;
}
export function projectAction(repo, user, projectId, itemId, v) {
  if (!projectId)
    return {
      id: Number(
        db
          .prepare('INSERT INTO repo_projects(repo_id,title,owner_id) VALUES(?,?,?)')
          .run(repo.id, field(v.title, 100, '项目标题'), user.id).lastInsertRowid,
      ),
    };
  if (!db.prepare('SELECT 1 FROM repo_projects WHERE id=? AND repo_id=?').get(projectId, repo.id))
    fail(404, '找不到该项目。');
  if (v.action === 'field') {
    if (!['text', 'number', 'date'].includes(v.type)) fail(400, '字段类型无效。');
    if (
      !db
        .prepare('INSERT OR IGNORE INTO project_fields(project_id,name,type) VALUES(?,?,?)')
        .run(projectId, field(v.name, 50, '字段名称'), v.type).changes
    )
      fail(409, '字段名称已存在。');
    return { ok: true };
  }
  if (v.action === 'view') {
    if (
      !['board', 'table', 'roadmap'].includes(v.layout) ||
      !['', 'Todo', 'In progress', 'Done'].includes(v.status)
    )
      fail(400, '视图设置无效。');
    if (
      !db
        .prepare('INSERT OR IGNORE INTO project_views(project_id,name,layout,status) VALUES(?,?,?,?)')
        .run(projectId, field(v.name, 50, '视图名称'), v.layout, v.status).changes
    )
      fail(409, '视图名称已存在。');
    return { ok: true };
  }
  if (!itemId) {
    let title = '',
      number = null;
    if (v.kind === 'draft') title = field(v.title, 160, '草稿标题');
    else if (['issues', 'pulls'].includes(v.kind)) {
      number = Number(v.number);
      const item = db
        .prepare(
          `SELECT title FROM ${v.kind === 'issues' ? 'issues' : 'code_pulls'} WHERE repo_id=? AND number=?`,
        )
        .get(repo.id, number);
      if (!item) fail(404, '找不到该问题或合并请求。');
      if (
        db
          .prepare('SELECT 1 FROM project_items WHERE project_id=? AND kind=? AND number=?')
          .get(projectId, v.kind, number)
      )
        fail(409, '项目中已存在此事项。');
      title = item.title;
    } else fail(400, '请选择草稿、问题或合并请求。');
    return {
      id: Number(
        db
          .prepare('INSERT INTO project_items(project_id,title,kind,number) VALUES(?,?,?,?)')
          .run(projectId, title, v.kind, number).lastInsertRowid,
      ),
    };
  }
  if (
    !['Todo', 'In progress', 'Done'].includes(v.status) ||
    !['', 'High', 'Medium', 'Low'].includes(v.priority) ||
    (v.due !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(v.due))
  )
    fail(400, '项目字段无效。');
  return transaction(() => {
    if (
      !db
        .prepare('UPDATE project_items SET status=?,priority=?,due=? WHERE id=? AND project_id=?')
        .run(v.status, v.priority, v.due, itemId, projectId).changes
    )
      fail(404, '找不到该项目事项。');
    const definitions = db.prepare('SELECT * FROM project_fields WHERE project_id=?').all(projectId);
    for (const [id, raw] of Object.entries(v.values || {})) {
      const def = definitions.find((f) => String(f.id) === id),
        value = field(raw, 300, '字段值', false);
      if (
        !def ||
        (value &&
          ((def.type === 'number' && !Number.isFinite(Number(value))) ||
            (def.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value))))
      )
        fail(400, '自定义字段值无效。');
      db.prepare(
        'INSERT INTO project_values VALUES(?,?,?) ON CONFLICT(item_id,field_id) DO UPDATE SET value=excluded.value',
      ).run(itemId, def.id, value);
    }
    return { ok: true };
  });
}
