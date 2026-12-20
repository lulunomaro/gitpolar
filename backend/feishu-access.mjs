import { authProvider } from './config.mjs';

const values = name => (process.env[name] || '').split(',').map(v => v.trim()).filter(Boolean);
export function feishuPolicy() {
  const tenants = values('FEISHU_ALLOWED_TENANTS'), members = values('FEISHU_ALLOWED_OPEN_IDS'), admins = values('FEISHU_ADMIN_OPEN_IDS');
  const explicit = Boolean(tenants.length || members.length || admins.length);
  return {admins, explicit, admits(tenant, trusted, ...openIds) {
    return tenants.includes(tenant) || openIds.some(id => members.includes(id)) || (!explicit && Boolean(trusted));
  }};
}

// Account lookup is also used by Git workers that do not import either login handler.
export function prepareFeishuAccounts(db, ensureColumn) {
  db.exec(`CREATE TABLE IF NOT EXISTS feishu_identities (
    open_id TEXT PRIMARY KEY, tenant_key TEXT NOT NULL, user_id INTEGER NOT NULL UNIQUE REFERENCES users(id), created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS feishu_trusted_tenants (
    tenant_key TEXT PRIMARY KEY, created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS feishu_login_subjects (
    tenant_key TEXT NOT NULL, union_id TEXT NOT NULL, open_id TEXT NOT NULL,
    PRIMARY KEY (tenant_key,union_id), UNIQUE(tenant_key,open_id)
  );
  CREATE TABLE IF NOT EXISTS feishu_directory_members (
    tenant_key TEXT NOT NULL, union_id TEXT NOT NULL, user_id INTEGER NOT NULL UNIQUE REFERENCES users(id), departments TEXT NOT NULL,
    pending INTEGER NOT NULL CHECK(pending IN (0,1)), PRIMARY KEY(tenant_key,union_id)
  )`);
  // Legacy snapshots retained directory rows. Only a subsequent complete import can establish an omission.
  ensureColumn('feishu_directory_members', 'listed', 'INTEGER NOT NULL DEFAULT 1 CHECK(listed IN (0,1))');
  // NULL preserves the old policy: a team-bound reader was explicitly limited, a reservation was provisioned as reader.
  ensureColumn('users', 'feishu_read_only', 'INTEGER CHECK(feishu_read_only IN (0,1))');

  const sql = `SELECT u.id,u.username,u.display_name AS name,u.role,u.feishu_read_only,
    f.user_id IS NOT NULL AS bound, w.open_id AS workspaceOpen, w.tenant_key AS tenant,
    d.pending,d.listed, a.user_id IS NOT NULL AS superAdmin, EXISTS(SELECT 1 FROM site_administrators) AS managed,
    t.tenant_key IS NOT NULL AS trusted,
    bl.user_id IS NOT NULL AS isBitLearner, bl.enabled AS bitLearnerEnabled,
    bl.student_no AS bitStudentNo, bl.note AS bitNote,
    (d.union_id <> '' AND d.tenant_key=w.tenant_key AND w.open_id <> ''
      AND (f.user_id IS NULL OR (f.tenant_key=w.tenant_key AND f.open_id=w.open_id))
      AND (su.open_id IS NULL OR su.open_id=w.open_id) AND (so.union_id IS NULL OR so.union_id=d.union_id)) AS matched
    FROM users u LEFT JOIN feishu_identities f ON f.user_id=u.id LEFT JOIN personal_workspaces w ON w.user_id=u.id
    LEFT JOIN feishu_directory_members d ON d.user_id=u.id LEFT JOIN feishu_trusted_tenants t ON t.tenant_key=w.tenant_key
    LEFT JOIN feishu_login_subjects su ON su.tenant_key=d.tenant_key AND su.union_id=d.union_id
    LEFT JOIN feishu_login_subjects so ON so.tenant_key=w.tenant_key AND so.open_id=w.open_id
    LEFT JOIN site_administrators a ON a.user_id=u.id
    LEFT JOIN bit_learner_accounts bl ON bl.user_id=u.id`;
  const one = db.prepare(sql + ' WHERE u.id=?'), all = db.prepare(sql + ' ORDER BY u.id');
  return {
    get(id) { const row = one.get(id); return row && classify(row, feishuPolicy()); },
    list() { const policy = feishuPolicy(); return all.all().map(row => classify(row, policy)); }
  };
}

function classify(row, policy) {
  const {id, username, name} = row;
  if (row.isBitLearner) {
    const activeLearner = row.bitLearnerEnabled === 1;
    const workspace = Boolean(row.workspaceOpen);
    const user = {
      id,
      username,
      name,
      role: 'writer',
      contributor: activeLearner,
      bitLearner: true,
      studentNo: row.bitStudentNo || '',
      note: row.bitNote || '',
    };
    return {
      user,
      access: activeLearner ? 'writer' : 'unlinked',
      feishuTeam: activeLearner,
      feishuBound: false,
      feishuVerified: activeLearner,
      hasWorkspace: workspace,
      explicitReadOnly: false,
      directoryEligible: activeLearner,
      directoryPending: false,
      directoryRemoved: !activeLearner,
      bitLearner: true,
      bitLearnerEnabled: activeLearner,
    };
  }
  const bound = Boolean(row.bound), workspace = Boolean(row.workspaceOpen), superAdmin = Boolean(row.superAdmin);
  const pending = row.pending === 1, removed = row.listed === 0;
  // Workspaces outside the directory are created on verified sign-in. An imported workspace starts pending.
  const verified = bound || (workspace && !pending);
  const eligible = Boolean(row.matched && row.listed && (bound || policy.admits(row.tenant, row.trusted, row.workspaceOpen)));
  const restricted = row.feishu_read_only === 1 || (row.feishu_read_only === null && bound && row.role === 'reader');
  let role = row.role;
  if (superAdmin) role = 'admin';
  else if (role === 'admin' && row.managed) role = bound ? 'writer' : 'reader';
  const feishuTeam = verified && (superAdmin || (bound && (!removed || role === 'admin')) || eligible);
  const local = authProvider === 'local' && !bound && !workspace;
  const team = feishuTeam || local;
  const privileged = role === 'admin' || role === 'writer';
  const contributor = team && (privileged || (eligible && !restricted));
  let access;
  if (privileged && (team || (pending && (eligible || superAdmin)))) access = role;
  else if (contributor) access = 'contributor';
  else if (pending && eligible && !restricted) access = 'pendingContributor';
  else if ((team || (pending && eligible)) && (restricted || local)) access = 'readOnly';
  else if (team) access = 'teamReader';
  else access = workspace ? 'personal' : 'unlinked';
  const user = {id, username, name, role, contributor};
  if (superAdmin) user.superAdmin = true;
  if (verified && workspace && !feishuTeam) user.personalOnly = true;
  return {user,
    access, feishuTeam, feishuBound:bound, feishuVerified:verified, hasWorkspace:workspace, explicitReadOnly:restricted,
    directoryEligible:eligible, directoryPending:pending, directoryRemoved:removed};
}
