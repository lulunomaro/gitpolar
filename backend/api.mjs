import { globalCollab, updateInbox } from './collaboration.mjs';
import { issueHubApi } from './site-issues.mjs';
import { tasksApi } from './tasks.mjs';
import { examsApi } from './exams.mjs';
import { homeworkApi } from './homework.mjs';
import { devIssuesApi } from './dev-issues.mjs';
import { collabDocsApi } from './collab-docs.mjs';
import { notificationsApi, disconnectUserNotificationStreams, recordRepoParticipant, registerAuxSseStream } from './notifications.mjs';
import { interfaceApi } from './interface.mjs';
import { workbenchApi } from './workbench.mjs';
import { serialBridgeApi } from './serial-bridge.mjs';
import { userMcpSelfApi } from './user-mcp.mjs';
import { db, getUser, userCount } from './store.mjs';
import { namespace, githubConfigured, cookieName, authProvider, personalWorkspacesEnabled } from './config.mjs';
import { requestOrigin } from './request-origin.mjs';
import { authenticate, restoreBrowserSession, requireAuth, requireOrigin, body, json, fail, createUser, checkPassword, newSession, newToken, cookies, hash, setCookie } from './auth.mjs';
import { namePattern, createRepository, describe, canContribute } from './git.mjs';
import { availableRepoGroups, selectableRepoGroups, userGroups, hasDirectoryGroups } from './repo-groups.mjs';
import { uploadLimits } from './repository-uploads.mjs';
import { resolveRepositoryContext } from './repository-context.mjs';
import { adminApi } from './admin.mjs';
import { canAccessDutiesAdmin, isFullSiteAdmin } from './org-duties.mjs';
import { hasAnyApprovalPermission } from './auto-approval.mjs';
import { procurementApi } from './procurement.mjs';
import { warehouseApi } from './feishu-warehouse.mjs';
import { receivingApi } from './warehouse.mjs';
import { feishuCliApi } from './feishu-cli.mjs';
import { dedicatedFeishuLogin, feishuLoginConfigured, feishuCallbackOrigin, hasFeishuIdentity } from './feishu.mjs';
import { firmwareApi } from './firmware.mjs';
import { repositoryName as firmwareRepository } from './firmware-git.mjs';
import { albumList } from './album.mjs';
import { checkAgencyLoginLimit, checkAgencyPassword, clearAgencyLoginFailures, findAgencyLoginRecord, getAgencyAccount, recordAgencyLogin, recordAgencyLoginFailure, toAgencyUser } from './agency.mjs';
import { checkBitLearnerLoginLimit, checkBitLearnerPassword, clearBitLearnerLoginFailures, findBitLearnerLoginRecord, getBitLearnerAccount, recordBitLearnerLogin, recordBitLearnerLoginFailure, toBitLearnerUser } from './bit-learner.mjs';
import { reposApi } from './repos-api.mjs';

// Ordered prefix dispatch table. Keep more specific prefixes before broader ones
// (e.g. '/api/me/mcp-tokens' before '/api/me/', '/api/procurement/feishu/' before '/api/procurement').
// Entries ending with '/' match subpaths only; entries without trailing '/' match exact base or base + '/*'.
const PREFIX_ROUTES = [
  ['/api/issue-hub', (req, res, pathname, params, changed) => issueHubApi(req, res, pathname, params, changed)],
  ['/api/tasks', (req, res, pathname, params) => tasksApi(req, res, pathname, params)],
  ['/api/exams', (req, res, pathname, params) => examsApi(req, res, pathname, params)],
  ['/api/homework', (req, res, pathname, params) => homeworkApi(req, res, pathname, params)],
  ['/api/dev-issues', (req, res, pathname, params) => devIssuesApi(req, res, pathname, params)],
  ['/api/collab-docs', (req, res, pathname, params) => collabDocsApi(req, res, pathname, params)],
  ['/api/notifications', (req, res, pathname, params) => notificationsApi(req, res, pathname, params)],
  ['/api/me/mcp-tokens', (req, res, pathname) => userMcpSelfApi(req, res, pathname)],
  ['/api/me/', (req, res, pathname, params) => interfaceApi(req, res, pathname, params)],
  ['/api/profiles/', (req, res, pathname, params) => interfaceApi(req, res, pathname, params)],
  ['/api/workbench', (req, res, pathname, params) => workbenchApi(req, res, pathname, params)],
  ['/api/serial/bridge', (req, res, pathname) => serialBridgeApi(req, res, pathname)],
  ['/api/feishu-cli/', (req, res, pathname, params) => feishuCliApi(req, res, pathname, params)],
  ['/api/warehouse', (req, res, pathname, params) => receivingApi(req, res, pathname, params)],
  ['/api/procurement/feishu/', (req, res, pathname, params) => warehouseApi(req, res, pathname, params)],
  ['/api/procurement', (req, res, pathname, params, changed) => procurementApi(req, res, pathname, params, changed)],
  ['/api/admin', (req, res, pathname, params, changed) => adminApi(req, res, pathname, params, changed)],
  ['/api/firmware', (req, res, pathname, params, changed) => firmwareApi(req, res, pathname, params, changed)],
];

function matchesPrefix(pathname, prefix) {
  return prefix.endsWith('/')
    ? pathname.startsWith(prefix)
    : pathname === prefix || pathname.startsWith(prefix + '/');
}

function account(req, res, mutate = false) {
  const auth = authenticate(req);
  if (!auth) fail(401, '请登录或使用 gitpolar 访问令牌。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function rejectAgencyOutsideProcurement(req, pathname) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth?.user?.agency) return;
  const preserveRequireAuth = pathname === '/api/users' || pathname === '/api/repos' || pathname.startsWith('/api/repos/')
    || pathname === '/api/tokens' || pathname.startsWith('/api/tokens/') || pathname.startsWith('/api/admin')
    || pathname === '/api/events' || pathname === '/api/repository-context/resolve'
    || pathname === '/api/firmware' || pathname.startsWith('/api/firmware/');
  if (preserveRequireAuth) return;
  const allowed = pathname === '/api/session' || pathname === '/api/logout' || pathname === '/api/health'
    || pathname === '/api/login/agency' || pathname === '/api/me/appearance' || pathname.startsWith('/api/me/appearance/')
    || pathname === '/api/me/mcp-tokens' || pathname.startsWith('/api/me/mcp-tokens/')
    || pathname === '/api/procurement' || pathname.startsWith('/api/procurement/');
  if (!allowed) fail(403, '公司代理账号仅可访问采购工作区。');
}

export async function api(req, res, pathname, params, changed, events) {
  rejectAgencyOutsideProcurement(req, pathname);
  for (const [prefix, handler] of PREFIX_ROUTES) {
    if (matchesPrefix(pathname, prefix)) return handler(req, res, pathname, params, changed);
  }
  if (pathname === '/api/inbox' && req.method === 'PUT') {
    const user = account(req, res, true);
    return json(res, updateInbox(user, await body(req)));
  }
  if (pathname === '/api/inbox' || pathname === '/api/pulls') return globalCollab(req, res, pathname);
  if (pathname === '/api/health') return json(res, { ok: true, service: 'gitpolar', storage: 'git+sqlite+lfs' });
  if (pathname === '/api/albums' && req.method === 'GET') { requireAuth(req, res); return json(res, await albumList()); }
  if (pathname === '/api/session' && req.method === 'GET') {
    const auth = restoreBrowserSession(req, res), origin = requestOrigin(), feishuOrigin = feishuCallbackOrigin(origin);
    const agency = Boolean(auth?.user?.agency);
    const bitLearner = Boolean(auth?.user?.bitLearner);
    const team = !auth?.user?.personalOnly;
    const avatars = auth ? Object.fromEntries(db.prepare('SELECT u.username,a.version FROM profile_avatars a JOIN users u ON u.id=a.user_id WHERE u.id=? OR (?=1 AND NOT EXISTS(SELECT 1 FROM personal_workspaces w WHERE w.user_id=u.id))').all(auth.user.id, +team).map(v => [v.username, v.version])) : {};
    const adminConsole = Boolean(team && !bitLearner && auth?.user && canAccessDutiesAdmin(auth.user));
    const adminDutyOnly = Boolean(adminConsole && auth?.user && !isFullSiteAdmin(auth.user));
    const autoApproval = Boolean(team && !bitLearner && auth?.user && hasAnyApprovalPermission(auth.user));
    return json(res, { avatars, uploadLimits, mode: 'server', namespace, origin: origin.origin, user: auth?.user ? { ...auth.user, login: auth.user.username } : null, authProvider, agencyLoginEnabled: true, bitLearnerLoginEnabled: true, setupRequired: !userCount(), feishuLoginMethod: dedicatedFeishuLogin || feishuLoginConfigured ? 'web' : 'cli', feishuLoginUrl: feishuLoginConfigured ? new URL('/auth/feishu', feishuOrigin).href : null, feishuCallbackUrl: new URL('/auth/feishu/callback', feishuOrigin).href, feishuLinked: Boolean(auth?.user && !bitLearner && (auth.user.personalOnly || hasFeishuIdentity(auth.user.id))), callbackUrl: new URL('/auth/github/callback', origin).href, loginUrl: authProvider !== 'feishu' && githubConfigured ? new URL('/auth/github', origin).href : null, capabilities: { personalWorkbench: agency ? false : personalWorkspacesEnabled, procurement: true, admin: agency || bitLearner ? false : team, adminConsole: agency || bitLearner ? false : adminConsole, adminDutyOnly: agency || bitLearner ? false : adminDutyOnly, autoApproval: agency || bitLearner ? false : autoApproval, repositoryContext: agency ? false : team, git: agency ? false : team, lfs: agency ? false : team, locks: agency ? false : team, cad: agency ? false : team, preview: agency ? false : team, hydratedArchives: agency ? false : team, history: agency ? false : team, ssh: false, issues: agency ? false : true, tasks: agency ? false : true, exams: agency ? false : true, homework: agency ? false : true, devIssues: agency ? false : true, collabDocs: agency ? false : true, notifications: agency ? false : true, pulls: agency ? false : team, firmware: agency ? false : team && Boolean(firmwareRepository) } });
  }
  if (pathname === '/api/setup' && req.method === 'POST') {
    if (authProvider === 'feishu') fail(403, '当前仅支持飞书登录。');
    requireOrigin(req);
    const user = await createUser(await body(req), true);
    newSession(res, user);
    return json(res, { user }, 201);
  }
  if (pathname === '/api/login' && req.method === 'POST') {
    if (authProvider === 'feishu') fail(403, '当前仅支持飞书登录。');
    requireOrigin(req);
    const values = await body(req);
    const record = typeof values.username === 'string' && db.prepare('SELECT * FROM users WHERE username=?').get(values.username);
    if (!record || !await checkPassword(values.password, record.password_hash)) fail(401, '用户名或密码不正确。');
    const user = getUser(record.id);
    newSession(res, user);
    return json(res, { user });
  }
  if (pathname === '/api/login/agency' && req.method === 'POST') {
    requireOrigin(req);
    const values = await body(req);
    const username = typeof values.username === 'string' ? values.username.trim() : '';
    const ip = req.socket.remoteAddress || 'unknown';
    const limit = checkAgencyLoginLimit(ip, username);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      fail(429, '登录尝试过于频繁，请稍后再试。');
    }
    const record = findAgencyLoginRecord(username);
    const validPassword = await checkAgencyPassword(values.password, record?.passwordHash);
    if (!record || !record.enabled || !validPassword) {
      recordAgencyLoginFailure(ip, username);
      fail(401, '账号或密码不正确，或账号已停用。');
    }
    clearAgencyLoginFailures(ip, username);
    recordAgencyLogin(record.id);
    const agencyUser = toAgencyUser(getUser(record.id), getAgencyAccount(record.id));
    newSession(res, agencyUser, 'agency');
    return json(res, { user: agencyUser, redirectTo: '/procurement/' });
  }
  if (pathname === '/api/login/bit-learner' && req.method === 'POST') {
    requireOrigin(req);
    const values = await body(req);
    const username = typeof values.username === 'string' ? values.username.trim() : '';
    const ip = req.socket.remoteAddress || 'unknown';
    const limit = checkBitLearnerLoginLimit(ip, username);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      fail(429, '登录尝试过于频繁，请稍后再试。');
    }
    const record = findBitLearnerLoginRecord(username);
    const validPassword = await checkBitLearnerPassword(values.password, record?.passwordHash);
    if (!record || !record.enabled || !validPassword) {
      recordBitLearnerLoginFailure(ip, username);
      fail(401, '账号或密码不正确，或账号已停用。');
    }
    clearBitLearnerLoginFailures(ip, username);
    recordBitLearnerLogin(record.id);
    const learnerUser = toBitLearnerUser(getUser(record.id), getBitLearnerAccount(record.id));
    newSession(res, learnerUser, 'bit-learner');
    return json(res, { user: learnerUser, redirectTo: personalWorkspacesEnabled ? '/#/workbench' : '/' });
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    const auth = authenticate(req, { includePersonal: true });
    if (!auth) fail(401, '请先登录。');
    if (!auth.token) requireOrigin(req);
    for (const secret of cookies(req, cookieName)) {
      const digest = hash(secret);
      db.prepare('DELETE FROM sessions WHERE hash=? AND user_id=?').run(digest, auth.user.id);
      disconnectUserNotificationStreams(auth.user.id, { sessionHash: digest });
    }
    res.writeHead(204, { 'Set-Cookie': setCookie(cookieName, '', 0) }).end();
    return;
  }
  if (pathname === '/api/users') {
    requireAuth(req, res, req.method !== 'GET', true);
    if (req.method === 'GET') return json(res, { users: db.prepare('SELECT id,username,display_name AS name,role,created_at,github_id FROM users ORDER BY id').all() });
    if (req.method === 'POST') {
      if (authProvider === 'feishu') fail(403, '成员通过飞书登录加入工作区。');
      return json(res, { user: await createUser(await body(req)) }, 201);
    }
  }
  if (pathname === '/api/tokens') {
    const user = account(req, res, req.method !== 'GET');
    if (req.method === 'GET') return json(res, { tokens: db.prepare('SELECT id,name,created_at,last_used FROM tokens WHERE user_id=? ORDER BY created_at DESC').all(user.id) });
    if (req.method === 'POST') return json(res, newToken(user.id, (await body(req)).name), 201);
  }
  const tokenMatch = pathname.match(/^\/api\/tokens\/([a-f0-9]+)$/);
  if (tokenMatch && req.method === 'DELETE') {
    const user = account(req, res, true);
    const existingToken = db.prepare('SELECT hash FROM tokens WHERE id=? AND user_id=?').get(tokenMatch[1], user.id);
    db.prepare('DELETE FROM tokens WHERE id=? AND user_id=?').run(tokenMatch[1], user.id);
    if (existingToken?.hash) disconnectUserNotificationStreams(user.id, { tokenHash: existingToken.hash });
    res.writeHead(204).end();
    return;
  }
  if (pathname === '/api/events' && req.method === 'GET') {
    const user = account(req, res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n');
    req.socket.setTimeout(0);
    const aux = registerAuxSseStream(req, res, user, { requireTeam: true });
    let closed = false;
    let keepAlive;
    const stop = () => { if (closed) return; closed = true; events.off('repository', listener); clearInterval(keepAlive); aux.cleanup(); };
    const listener = name => {
      if (!aux.isValid()) { stop(); return; }
      try { res.write(`event: repository\ndata: ${JSON.stringify({ name })}\n\n`); } catch { stop(); }
    };
    events.on('repository', listener);
    keepAlive = setInterval(() => {
      if (!aux.isValid()) { stop(); return; }
      try { res.write(': keepalive\n\n'); } catch { stop(); }
    }, 25000);
    res.on('close', stop);
    return;
  }
  if (pathname === '/api/repository-context/resolve' && req.method === 'POST') {
    const user = account(req, res, true), result = await resolveRepositoryContext(user, await body(req));
    return json(res, result.body, result.status);
  }
  if (pathname === '/api/repos') {
    const user = account(req, res, req.method !== 'GET');
    if (req.method === 'POST' && !canContribute(user)) fail(403, '此账号不能创建仓库。');
    if (req.method === 'GET') {
      const repos = db.prepare("SELECT * FROM repos WHERE status='ready' ORDER BY created_at DESC").all(), result = [];
      for (let i = 0; i < repos.length; i += 4) result.push(...await Promise.all(repos.slice(i, i + 4).map(r => describe(r, user.id))));
      return json(res, { repos: result.sort((a, b) => b.updated.localeCompare(a.updated)), groups: availableRepoGroups(), selectableGroups: selectableRepoGroups(), userGroups: userGroups(user.id), groupEnforced: hasDirectoryGroups() });
    }
    if (req.method === 'POST') {
      const repo = await createRepository(user, await body(req));
      recordRepoParticipant(repo.id, user.id, 'creator');
      changed(repo.name);
      return json(res, await describe(repo, user.id), 201);
    }
  }
  if (pathname === '/api/issues' && req.method === 'GET') {
    account(req, res);
    return json(res, { issues: db.prepare("SELECT i.number AS id,r.name AS repo,'issues' AS kind,i.title,i.body,i.state,i.completion,i.completed_at AS completedAt,(SELECT json_group_array(l.name) FROM issue_labels x JOIN repo_labels l ON x.label_id=l.id WHERE x.issue_id=i.id) labels,(SELECT json_group_array(a.username) FROM issue_assignees x JOIN users a ON x.user_id=a.id WHERE x.issue_id=i.id) assignees,i.created_at AS createdAt,u.username AS author,COALESCE((SELECT MAX(p.created_at) FROM collab_posts p WHERE p.repo_id=i.repo_id AND p.kind='issues' AND p.number=i.number),i.created_at) AS updated FROM issues i JOIN repos r ON r.id=i.repo_id JOIN users u ON u.id=i.author_id WHERE r.status='ready' ORDER BY updated DESC,i.id DESC").all().map(i => ({ ...i, completion: i.completion || 'todo', labels: JSON.parse(i.labels), assignees: JSON.parse(i.assignees) })) });
  }
  const repoMatch = pathname.match(/^\/api\/repos\/([^/]+)(?:\/(.*))?$/);
  if (repoMatch && namePattern.test(repoMatch[1])) {
    return reposApi(req, res, repoMatch[1], repoMatch[2] || '', params, changed);
  }
  fail(404, '找不到该 API 接口。');
}
