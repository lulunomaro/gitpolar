import { db, repository } from './store.mjs';
import { body, fail, json, requireAuth } from './auth.mjs';
import { branches, canContribute, git, fileContent, resolveRef } from './git.mjs';
import { canManage, field, inboxSettings, requireManager } from './collab-store.mjs';
import { forkNetwork, forkRepository, prepareContribution } from './forks.mjs';
import { createPull, listPulls, pullDetail, actOnPull } from './code-pulls.mjs';
import { issueDetails, editIssue, createLabel, projects, projectAction } from './issue-project.mjs';
import { workflows, ciRuns, ciEnabled, manualRun, autoRun, pullChecks, alerts, importSarif } from './ci.mjs';
import { createNotification, getSiteAdminIds, getUserDisplayName, notifyRepoChange } from './notifications.mjs';

const noopChanged = () => {};
const asCollabObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

function resolveChanged(changed) {
  if (typeof changed === 'function') return changed;
  if (typeof changed?.changed === 'function') return changed.changed;
  return noopChanged;
}

export function assertCollabActor(user) {
  if (!user || typeof user !== 'object' || !Number.isSafeInteger(Number(user.id)) || Number(user.id) < 1) {
    fail(401, '请登录或使用 gitpolar 访问令牌。');
  }
  if (user.personalOnly || user.agency) fail(403, '个人工作区或外部协作账号无权访问团队仓库协作功能。');
  return user;
}

function resolveCollabRepo(repoName) {
  const repo = typeof repoName === 'string' && repoName ? repository(repoName) : null;
  if (!repo) fail(404, '找不到该仓库。');
  return repo;
}

function assertCodePullRepo(repo) {
  if (repo.kind === 'album') fail(409, '请使用相册的评审流程。');
  return repo;
}

function normalizePullNumber(rawNumber) {
  const num = typeof rawNumber === 'string' && /^[1-9]\d*$/.test(rawNumber.trim()) ? Number(rawNumber.trim()) : rawNumber;
  if (!Number.isSafeInteger(num) || num < 1) fail(404, '找不到该合并请求。');
  return num;
}

const SERVICE_PULL_ACTION_MAP = new Map([
  ['comment', 'comment'], ['approve', 'approve'], ['request_changes', 'changes'],
  ['changes', 'changes'], ['merge', 'merge'], ['close', 'close'], ['reopen', 'reopen'],
]);

function queryCollabInbox(user) {
  const items = db
    .prepare(
      `SELECT n.id,r.name AS repo,n.kind,n.number,n.title,n.reason,n.unread,n.updated_at FROM collab_inbox n JOIN repos r ON r.id=n.repo_id WHERE n.user_id=? AND r.status='ready' ORDER BY n.updated_at DESC`,
    )
    .all(user.id);
  return { items, settings: inboxSettings(user.id) };
}

async function queryGlobalPulls() {
  return { pulls: await listPulls() };
}

async function executeForkRepo(repo, user, input, changed) {
  if (!canContribute(user)) fail(403, '此账号没有投稿权限。');
  const values = asCollabObject(input);
  const isContribution = values.mode === 'contribution';
  const data = isContribution
    ? await prepareContribution(repo, user, values)
    : await forkRepository(repo, user, values.name, values.group);
  resolveChanged(changed)(repo.name);
  return { data, status: isContribution ? 200 : 201 };
}

async function queryRepoPulls(repo) {
  assertCodePullRepo(repo);
  return { pulls: await listPulls(repo) };
}

async function executeCreatePull(repo, user, input, changed) {
  if (!canContribute(user)) fail(403, '此账号没有投稿权限。');
  assertCodePullRepo(repo);
  const pr = await createPull(repo, user, asCollabObject(input));
  await pullChecks(repo, pr.number, pr.base, pr.head_oid);
  resolveChanged(changed)(repo.name);
  return pr;
}

async function queryRepoPull(repo, rawNumber, path = null) {
  assertCodePullRepo(repo);
  const n = normalizePullNumber(rawNumber);
  return pullDetail(repo, n, path || null);
}

async function executeActPull(repo, user, rawNumber, pullAction, input, changed, { allowResolve = false } = {}) {
  if (user.role === 'reader') fail(403, '此账号只有读取权限。');
  if (!canContribute(user)) fail(403, '此账号没有投稿权限。');
  assertCodePullRepo(repo);
  const n = normalizePullNumber(rawNumber);
  const rawAct = typeof pullAction === 'string' ? pullAction.trim() : '';
  const mappedAction = allowResolve && rawAct === 'resolve' ? 'resolve' : SERVICE_PULL_ACTION_MAP.get(rawAct);
  if (!mappedAction) fail(404, '不支持此合并请求操作。');
  const pr = await actOnPull(repo, user, n, mappedAction, asCollabObject(input));
  if (mappedAction === 'merge' || mappedAction === 'resolve') {
    await autoRun(repo, pr.base, pr.merged_oid);
  }
  resolveChanged(changed)(repo.name);
  return pr;
}

export async function globalCollab(req, res, path) {
  const user = requireAuth(req, res);
  if (path === '/api/pulls' && req.method === 'GET') return json(res, await queryGlobalPulls());
  if (path === '/api/inbox' && req.method === 'GET') return json(res, queryCollabInbox(user));
  fail(404, '找不到该协作接口。');
}

export function updateInbox(user, v) {
  if (v.action === 'settings') {
    if (typeof v.watching !== 'boolean' || typeof v.participating !== 'boolean')
      fail(400, '通知设置无效。');
    db.prepare(
      'INSERT INTO inbox_settings VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET watching=excluded.watching, participating=excluded.participating',
    ).run(user.id, +v.watching, +v.participating);
  } else if (v.action === 'read-all')
    db.prepare('UPDATE collab_inbox SET unread=0 WHERE user_id=?').run(user.id);
  else if (['read', 'unread'].includes(v.action)) {
    if (
      !db
        .prepare('UPDATE collab_inbox SET unread=? WHERE id=? AND user_id=?')
        .run(+(v.action === 'unread'), Number(v.id), user.id).changes
    )
      fail(404, '找不到该通知。');
  } else fail(400, '不支持此收件箱操作。');
  return { ok: true };
}

const packageList = (repo) =>
  db
    .prepare(
      `SELECT p.*,u.username AS author FROM repo_packages p JOIN users u ON u.id=p.publisher WHERE repo_id=? ORDER BY id DESC`,
    )
    .all(repo.id);

async function publish(repo, user, v) {
  for (const key of ['name', 'version'])
    if (typeof v[key] !== 'string' || !/^[\w][\w.+-]{0,79}$/.test(v[key]))
      fail(400, key === 'name' ? '软件包名称无效。' : '软件包版本无效。');
  const oid = await resolveRef(repo, field(v.ref, 255, 'Git 引用')),
    path = field(v.path, 1000, '文件');
  const file = await fileContent(repo, oid, path);
  if (file.lfs && !file.lfsAvailable) fail(409, 'LFS 文件不可用。');
  if (
    db
      .prepare('SELECT 1 FROM repo_packages WHERE repo_id=? AND name=? AND version=?')
      .get(repo.id, v.name, v.version)
  )
    fail(409, '此软件包版本已存在。');
  // Keep the commit reachable even if the publishing branch is deleted.
  await git(repo.name, ['update-ref', 'refs/gitpolar/packages/' + oid, oid]);
  const created = db
    .prepare(
      'INSERT OR IGNORE INTO repo_packages(repo_id,name,version,path,oid,size,publisher,created_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(repo.id, v.name, v.version, path, oid, file.size, user.id, new Date().toISOString());
  if (!created.changes) fail(409, '此软件包版本已存在。');
  notifyRepoChange({
    repo,
    actor: user,
    eventType: 'repo_package_published',
    title: `仓库「${repo.name}」发布了软件包 ${v.name}@${v.version}`,
    body: `${getUserDisplayName(user)} 从 ${v.ref} 发布了 ${path}`,
    linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/packages`,
    meta: { packageName: v.name, version: v.version },
  });
  return { id: Number(created.lastInsertRowid) };
}

export const collaborationRoute =
  /^(?:issues\/\d+|labels|pulls(?:\/.*)?|forks|projects(?:\/.*)?|packages|actions(?:\/runs)?|security(?:\/alerts\/\d+|\/sarif|\/reports(?:\/\d+)?)?|rules)$/;

export async function repoCollab(req, res, repo, user, action, params, changed) {
  const method = req.method,
    [area, sub, third] = action.split('/'),
    n = Number(sub);
  const onChanged = resolveChanged(changed);
  const send = (data, status = 200) => {
    if (method !== 'GET') onChanged(repo.name);
    return json(res, data, status);
  };
  if (area === 'issues' && n) {
    if (method === 'GET') return send(issueDetails(repo, n));
    if (method === 'POST') return send(editIssue(repo, user, n, await body(req)));
  }
  if (area === 'labels' && method === 'POST') return send(createLabel(repo, await body(req)), 201);
  if (area === 'forks') {
    if (method === 'GET') return send({ network: forkNetwork(repo) });
    if (method === 'POST') {
      const { data, status } = await executeForkRepo(repo, user, await body(req), onChanged);
      return json(res, data, status);
    }
  }
  if (area === 'pulls') {
    assertCodePullRepo(repo);
    if (!sub && method === 'GET') return json(res, await queryRepoPulls(repo));
    if (!sub && method === 'POST') {
      return json(res, await executeCreatePull(repo, user, await body(req), onChanged), 201);
    }
    if (n > 0 && !third && method === 'GET') {
      return json(res, await queryRepoPull(repo, n, params.get('path')));
    }
    if (n > 0 && third && method === 'POST') {
      return json(
        res,
        await executeActPull(repo, user, n, third, await body(req), onChanged, { allowResolve: true }),
      );
    }
  }
  if (area === 'projects') {
    if (!sub && method === 'GET') return send({ projects: projects(repo) });
    if (method === 'POST' && /^projects(?:\/[1-9]\d*\/items(?:\/[1-9]\d*)?)?$/.test(action))
      return send(
        projectAction(repo, user, n, Number(action.split('/')[3]), await body(req)),
        third && action.split('/')[3] ? 200 : 201,
      );
  }
  if (area === 'packages') {
    if (method === 'GET') return send({ packages: packageList(repo) });
    if (method === 'POST') return send(await publish(repo, user, await body(req)), 201);
  }
  if (area === 'actions') {
    if (!sub && method === 'GET') {
      const list = await branches(repo),
        ref =
          list.find((b) => b.name === params.get('branch')) ||
          list.find((b) => b.name === 'main') ||
          list[0];
      return send({
        runs: ciRuns(repo),
        workflows: await workflows(repo, ref?.oid),
        branch: ref?.name,
        auto: ciEnabled(repo),
        manage: canManage(repo, user),
      });
    }
    if (sub === 'runs' && method === 'POST') return send(await manualRun(repo, await body(req)), 202);
  }
  if (area === 'security') {
    if (!sub && method === 'GET') {
      const reports = db
        .prepare(
          'SELECT p.id,p.title,p.body,p.state,u.username AS author FROM private_reports p JOIN users u ON u.id=p.author_id WHERE p.repo_id=? AND (p.author_id=? OR ?=1) ORDER BY p.id DESC',
        )
        .all(repo.id, user.id, +canManage(repo, user));
      const listing = await branches(repo),
        ref = listing.find((b) => b.name === 'main') || listing[0];
      const policy = ref
        ? (
            await git(repo.name, [
              'ls-tree',
              '-r',
              '--name-only',
              ref.oid,
              '--',
              'SECURITY.md',
              '.github/SECURITY.md',
              'docs/SECURITY.md',
            ])
          )
            .trim()
            .split('\n')[0]
        : '';
      return send({
        alerts: alerts(repo),
        reports,
        manage: canManage(repo, user),
        policy,
        ref: ref?.oid,
      });
    }
    if (sub === 'reports' && method === 'POST') {
      const v = await body(req);
      if (third) {
        requireManager(repo, user);
        if (!['open', 'resolved'].includes(v.state)) fail(400, '报告状态无效。');
        const existingReport = db
          .prepare('SELECT id, author_id, title FROM private_reports WHERE id=? AND repo_id=?')
          .get(Number(third), repo.id);
        if (
          !db
            .prepare('UPDATE private_reports SET state=? WHERE id=? AND repo_id=?')
            .run(v.state, Number(third), repo.id).changes
        )
          fail(404, '找不到该报告。');
        if (existingReport) {
          createNotification({
            recipients: [existingReport.author_id],
            category: 'repo',
            eventType: 'repo_security_report_state',
            title: `仓库「${repo.name}」私密安全报告已${v.state === 'resolved' ? '标记为已解决' : '重新打开'}`,
            body: `${getUserDisplayName(user)} 更新了报告「${existingReport.title}」的状态`,
            linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/security`,
            actor: user,
            meta: { repo: repo.name, reportId: existingReport.id },
          });
        }
      } else {
        const repTitle = field(v.title, 160, '标题');
        const repBody = field(v.body, 6000, '报告');
        db.prepare(
          'INSERT INTO private_reports(repo_id,author_id,title,body,created_at) VALUES(?,?,?,?,?)',
        ).run(
          repo.id,
          user.id,
          repTitle,
          repBody,
          new Date().toISOString(),
        );
        createNotification({
          recipients: [repo.creator_id, ...getSiteAdminIds()],
          category: 'repo',
          eventType: 'repo_security_report',
          title: `仓库「${repo.name}」收到私密安全报告：${repTitle}`,
          body: `${getUserDisplayName(user)} 提交了一份私密安全报告，请仓库维护者查看`,
          linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/security`,
          actor: user,
          meta: { repo: repo.name },
        });
      }
      return send({ ok: true }, third ? 200 : 201);
    }
    if (sub === 'sarif' && method === 'POST')
      return send(await importSarif(repo, await body(req, 8 * 1024 * 1024)), 201);
    if (sub === 'alerts' && method === 'POST') {
      const v = await body(req);
      if (!['open', 'dismissed'].includes(v.state)) fail(400, '告警状态无效。');
      if (
        !db
          .prepare('UPDATE scan_alerts SET state=? WHERE id=? AND repo_id=?')
          .run(v.state, Number(third), repo.id).changes
      )
        fail(404, '找不到该告警。');
      return send({ ok: true });
    }
  }
  if (area === 'rules') {
    if (method === 'GET')
      return send({
        canManage: canManage(repo, user),
        auto: ciEnabled(repo),
        requireReview: Boolean(
          db.prepare('SELECT require_review FROM repo_rules WHERE repo_id=?').get(repo.id)
            ?.require_review,
        ),
      });
    if (method === 'PUT') {
      requireManager(repo, user);
      const v = await body(req);
      if (typeof v.auto !== 'boolean' || typeof v.requireReview !== 'boolean')
        fail(400, '仓库规则无效。');
      db.prepare(
        'INSERT INTO repo_rules VALUES(?,?) ON CONFLICT(repo_id) DO UPDATE SET require_review=excluded.require_review',
      ).run(repo.id, +v.requireReview);
      db.prepare(
        'INSERT INTO ci_settings VALUES(?,?) ON CONFLICT(repo_id) DO UPDATE SET auto=excluded.auto',
      ).run(repo.id, +v.auto);
      notifyRepoChange({
        repo,
        actor: user,
        eventType: 'repo_rules',
        title: `仓库「${repo.name}」合并与自动化规则已更新`,
        body: `${getUserDisplayName(user)} 更新了仓库规则（评审要求：${v.requireReview ? '开启' : '关闭'}，自动检查：${v.auto ? '开启' : '关闭'}）`,
        linkUrl: `/#/repos/${encodeURIComponent(repo.name)}/settings`,
      });
      return send({ ok: true });
    }
  }
  fail(405, '不支持此仓库操作。');
}

/**
 * @brief      仓库协作与合并请求（Inbox / Forks / Pulls）零流直调服务接口。
 */
export const collaborationService = Object.freeze({
  getInbox(user) {
    assertCollabActor(user);
    return queryCollabInbox(user);
  },
  async listGlobalPulls(user) {
    assertCollabActor(user);
    return queryGlobalPulls();
  },
  async forkRepo(user, repoName, input, changed) {
    assertCollabActor(user);
    const { data } = await executeForkRepo(resolveCollabRepo(repoName), user, input, changed);
    return data;
  },
  async listRepoPulls(user, repoName) {
    assertCollabActor(user);
    return queryRepoPulls(resolveCollabRepo(repoName));
  },
  async createRepoPull(user, repoName, input, changed) {
    assertCollabActor(user);
    return executeCreatePull(resolveCollabRepo(repoName), user, input, changed);
  },
  async getRepoPull(user, repoName, number, query = {}) {
    assertCollabActor(user);
    const path = query instanceof URLSearchParams ? query.get('path') : query?.path;
    return queryRepoPull(resolveCollabRepo(repoName), number, path || null);
  },
  async actOnRepoPull(user, repoName, number, pullAction, input, changed) {
    assertCollabActor(user);
    return executeActPull(resolveCollabRepo(repoName), user, number, pullAction, input, changed);
  },
});
