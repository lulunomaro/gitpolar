import {
  esc,
  icon,
  repoHref,
  byId,
  count,
  bytes,
  time,
  label,
  accessBadge,
  statusBadge,
  accountName,
  statePanel,
  panelHeader,
  detailRows,
  cell,
  rowAction,
  notice,
} from './format.js';
import { $, state, filters, roles, accessLabels, statuses, isSelf, getPage } from './state.js';
import { openDialog } from './dialog.js';
import { renderAdminCombo } from './combos.js';

export function renderSuperAdmins({ superAdmins, members }) {
  const page = getPage();
  if (!page) return;
  const available = members.some((m) => !superAdmins.some((a) => a.userId === m.id));
  const add = `<button type="button" class="button primary" data-action="add-super-admin"${available ? '' : ' disabled'}>${icon('plus')}添加超级管理员</button>`;
  const rows = superAdmins
    .map((a) => {
      const member = `<strong>${esc(a.name)}</strong><small class="metadata">账号 ${esc(a.userId)}</small>`;
      const action = a.permanent
        ? label('长期维护账号', 'purple')
        : superAdmins.length === 1
          ? '至少保留一人'
          : rowAction('remove-super-admin', a.userId, '移除', `移除 ${a.name} 的超级管理员权限`, true);
      return `<tr>${cell('成员', member, 'lead-cell')}${cell('操作', action, 'action-cell')}</tr>`;
    })
    .join('');
  page.innerHTML = `<section class="panel">${panelHeader('shield', '已授权成员', add)}<div class="table-wrap">
    <table class="records" aria-label="超级管理员名单"><thead><tr><th scope="col">成员</th><th scope="col">操作</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

export function superCandidateLabel(user) {
  return [
    user.name || user.username,
    user.departments,
    user.directoryPending ? '待首次登录' : '',
    `账号 ${user.id}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function showAddSuperAdmin() {
  const { members, superAdmins } = state.data;
  const candidates = members.filter((m) => !superAdmins.some((a) => a.userId === m.id));
  const values = candidates.map(superCandidateLabel);
  openDialog(
    'add-super-admin',
    null,
    '添加超级管理员',
    `<div class="field"><label for="super-member">选择成员</label>${renderAdminCombo({ id: 'super-member', listId: 'super-candidates', name: 'member', values, placeholder: '搜索姓名、部门或账号编号', required: true, inDialog: true })}</div>`,
    '确认添加',
    { focus: '#super-member' },
  );
}

export function showRemoveSuperAdmin(id) {
  const member = (state.data?.superAdmins || []).find((a) => String(a.userId) === String(id));
  if (!member || member.permanent) return;
  openDialog(
    'remove-super-admin',
    { id: member.userId },
    '移除超级管理员权限？',
    notice(`确认移除 ${member.name}（账号 ${member.userId}）的全站管理权限？`),
    '确认移除',
    { danger: true, focus: '#dialog-cancel' },
  );
}

function repositoryRow(row) {
  const name =
    row.status === 'ready'
      ? `<a class="repo-link" href="${esc(repoHref(row.name))}">${esc(row.name)}</a>`
      : `<strong>${esc(row.name)}</strong>`;
  return `<tr>${cell('仓库', `<div class="item-name">${icon('repo')}<div>${name}${row.description ? `<p class="row-description">${esc(row.description)}</p>` : ''}</div></div>`, 'lead-cell')}
    ${cell('状态', statusBadge(row.status))}
    ${cell('分支', `<strong>${count(row.branchCount)}</strong>${row.defaultBranch ? `<small class="metadata mono">${esc(row.defaultBranch)}</small>` : ''}`)}
    ${cell('存储用量', `<span class="nowrap">Git ${bytes(row.gitBytes)}</span><small class="metadata nowrap">LFS ${bytes(row.lfsBytes)}</small>`)}
    ${cell('文件锁', count(row.locks))}${cell('操作', rowAction('repository', row.id, '详情', `查看 ${row.name} 的仓库详情`), 'action-cell')}</tr>`;
}

export function memberDuties(member) {
  return [
    member.clubOffice,
    member.projectManagerDuty && member.clubOffice !== '项管' && '项管',
    member.teamLeadership,
    member.procurementChief && '采购',
    member.cncManager && 'CNC',
    member.cainiaoManager && '菜鸟驿站负责人',
  ]
    .filter(Boolean)
    .join(' · ');
}

function userRow(row) {
  const feishu = row.directoryPending ? '通讯录预建 · 待首次登录' : row.feishuVerified ? '飞书已验证' : '';
  const methods = state.strictFeishu
    ? feishu || '未绑定飞书'
    : [row.localLogin && '本地密码', row.githubConnected && 'GitHub', feishu].filter(Boolean).join(' · ');
  return `<tr>${cell('用户', `<div class="item-name"><span class="avatar-letter" aria-hidden="true">${esc(row.username.slice(0, 1).toUpperCase())}</span><div><strong>${esc(row.username)}</strong> ${isSelf(row) ? label('你') : ''}${row.name ? `<small class="metadata">${esc(row.name)}</small>` : ''}</div></div>`, 'lead-cell')}
    ${cell('职务', esc(memberDuties(row) || '—'))}${cell('团队权限', accessBadge(row.access))}${cell('登录方式', esc(methods || '—') + (row.directoryRemoved ? '<small class="metadata">已移出通讯录</small>' : ''))}
    ${cell('有效会话 / 令牌', `<span class="nowrap">${count(row.activeSessions)} 会话</span><small class="metadata nowrap">${count(row.tokens)} 令牌</small>`)}
    ${cell('操作', rowAction('user', row.id, '管理', `管理用户 ${row.username}`), 'action-cell')}</tr>`;
}

function lockRow(row) {
  return `<tr>${cell('文件路径', `<div class="item-name">${icon('lock')}<code class="file-path" dir="auto">${esc(row.path)}</code></div>`, 'lead-cell')}
    ${cell('仓库', `<a href="${esc(repoHref(row.repositoryName))}">${esc(row.repositoryName)}</a>`)}
    ${cell('持有人', esc(row.ownerName))}${cell('锁定时间', time(row.lockedAt))}
    ${cell('操作', rowAction('unlock', row.id, '强制解锁', `强制解锁 ${row.path}`, true), 'action-cell')}</tr>`;
}

const lists = {
  repositories: {
    title: '仓库列表',
    unit: '个仓库',
    symbol: 'repo',
    search: '搜索仓库名称、描述或创建者',
    filter: '仓库状态',
    options: statuses,
    columns: ['仓库', '状态', '分支', '存储用量', '文件锁', '操作'],
    empty: '还没有仓库',
    hint: '',
    matches: (row, value) => !value || row.status === value,
    terms: (row) => [row.name, row.description, accountName(row.creator)],
    row: repositoryRow,
  },
  users: {
    title: '工作空间成员',
    unit: '位用户',
    symbol: 'people',
    search: '搜索姓名、账号或职务',
    filter: '团队权限',
    options: accessLabels,
    columns: ['用户', '职务', '团队权限', '登录方式', '有效会话 / 令牌', '操作'],
    empty: '暂无用户',
    hint: '',
    matches: (row, value) => !value || row.access === value,
    terms: (row) => [row.username, row.name, memberDuties(row)],
    row: userRow,
  },
  locks: {
    title: '当前文件锁',
    unit: '个文件锁',
    symbol: 'lock',
    search: '搜索文件路径、仓库或持有人',
    columns: ['文件路径', '仓库', '持有人', '锁定时间', '操作'],
    empty: '当前没有文件锁',
    hint: '',
    matches: () => true,
    terms: (row) => [row.path, row.repositoryName, row.ownerName],
    row: lockRow,
  },
};

export function renderList(key, data) {
  const page = getPage();
  const list = lists[key];
  if (!page || !list) return;
  const { query, value } = filters[key];
  const options = list.options
    ? [...list.options]
        .map(([id, text]) => `<option value="${id}"${value === id ? ' selected' : ''}>${esc(text)}</option>`)
        .join('')
    : '';
  page.innerHTML = `<section class="panel list-panel" aria-labelledby="list-title"><div class="list-toolbar">
      <h2 id="list-title">${icon(list.symbol)}${list.title}<span class="quantity" id="row-count"></span></h2>
      <div class="filter-fields"><label class="search-field">${icon('search')}<span class="sr-only">${list.search}</span><input id="list-query" type="search" value="${esc(query)}" placeholder="${list.search}" autocomplete="off"></label>
      ${list.options ? `<label class="select-field"><span class="sr-only">${list.filter}</span><select id="list-filter"><option value="">全部${list.filter.slice(-2)}</option>${options}</select></label>` : ''}</div></div>
    <div id="list-body"></div>
    ${key === 'repositories' ? `<div class="panel-foot">最近扫描 ${time(data.scannedAt)}</div>` : ''}</section>`;
  updateRows();
}

export function updateRows() {
  const key = state.section;
  const list = lists[key];
  if (!list || !state.data) return;
  const rows = state.data[key] || [];
  const filter = filters[key];
  const query = filter.query.trim().toLowerCase();
  const matches = rows.filter(
    (item) =>
      list.matches(item, filter.value) &&
      (!query || list.terms(item).some((term) => String(term || '').toLowerCase().includes(query))),
  );
  const num = $('#row-count');
  if (num) {
    num.textContent =
      matches.length === rows.length ? count(rows.length) : `${count(matches.length)} / ${count(rows.length)}`;
    num.setAttribute('aria-label', `显示 ${count(matches.length)} ${list.unit}，共 ${count(rows.length)} ${list.unit}`);
  }
  const body = $('#list-body');
  if (!body) return;
  if (!rows.length) {
    body.innerHTML = statePanel(list.symbol, list.empty, '');
    return;
  }
  if (!matches.length) {
    body.innerHTML = statePanel(
      'search',
      '没有匹配结果',
      '',
      '<button class="button" type="button" data-action="clear-filter">清除筛选</button>',
    );
    return;
  }
  body.innerHTML = `<div class="table-wrap"><table role="table" aria-labelledby="list-title" class="records ${key}"><thead><tr>${list.columns.map((title) => `<th scope="col">${title}</th>`).join('')}</tr></thead><tbody>${matches.map(list.row).join('')}</tbody></table></div>`;
}

export function clearListFilter() {
  const filter = filters[state.section];
  if (!filter || !state.data) return;
  filter.query = '';
  filter.value = '';
  renderList(state.section, state.data);
  $('#list-query')?.focus();
}

export function showRepository(repo) {
  if (!repo) return;
  const fields = [
    ['状态', statusBadge(repo.status)],
    ['仓库标识', `<code>${esc(repo.id)}</code>`],
    ['创建者', esc(accountName(repo.creator) || '—')],
    ['创建时间', time(repo.createdAt)],
    ['默认分支 / 分支数', `<code>${esc(repo.defaultBranch || '—')}</code> / ${count(repo.branchCount)}`],
    ['Git 仓库', bytes(repo.gitBytes)],
    ['LFS 对象', `${bytes(repo.lfsBytes)} · ${count(repo.lfsObjects)} 个对象`],
    ['未完成的 LFS 对象', count(repo.incompleteLfsObjects)],
    ['文件锁', count(repo.locks)],
  ];
  const clone = repo.cloneUrl
    ? `<div class="clone-block"><h3>克隆地址</h3><div class="code-line"><code>${esc(repo.cloneUrl)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制克隆地址">${icon('copy')}</button></div></div>`
    : '';
  openDialog(
    'repository',
    repo,
    repo.name,
    `${repo.description ? `<p class="dialog-intro">${esc(repo.description)}</p>` : ''}
    ${repo.error ? notice(repo.error, true) : ''}${detailRows(fields)}${clone}
    ${repo.status === 'ready' ? `<a class="text-link" href="${esc(repoHref(repo.name))}">在主站查看仓库${icon('arrow-right')}</a>` : ''}`,
  );
}

function passwordInput(id, title) {
  return `<label class="field" for="${id}">${title}<input id="${id}" name="password" type="password" minlength="10" maxlength="1024" autocomplete="new-password" required></label>`;
}

export function editRole(user) {
  return state.strictFeishu && user.role === 'reader' && !user.explicitReadOnly ? 'directory' : user.role;
}

function roleInput(value, lastAdmin = false) {
  const managed = state.data?.manualSuperAdmins;
  const options = [...roles].filter(([id]) => !managed || id !== 'admin' || value === 'admin');
  if (state.strictFeishu) options.push(['directory', '按飞书通讯录确定']);
  const hint = managed ? '<a href="#super-admins">超级管理员</a>' : lastAdmin ? '至少保留一位管理员。' : '';
  return `<label class="field" for="edit-role">工作空间角色<select id="edit-role" name="role"${hint ? ' aria-describedby="role-hint"' : ''}${lastAdmin || (managed && value === 'admin') ? ' disabled' : ''}>
    ${options.map(([id, name]) => `<option value="${id}"${id === value ? ' selected' : ''}>${esc(managed && id === 'admin' ? '超级管理员' : name)}</option>`).join('')}</select></label>
    ${hint ? `<p class="input-hint" id="role-hint">${hint}</p>` : ''}`;
}

function nameInput(name = '') {
  return `<label class="field" for="display-name">显示名称 <span class="optional">（选填）</span><input id="display-name" name="name" type="text" maxlength="100" value="${esc(name)}" autocomplete="off"></label>`;
}

export function showCreateUser() {
  if (state.strictFeishu) return;
  openDialog(
    'create',
    null,
    '添加用户',
    `<label class="field" for="new-username">用户名<input id="new-username" name="username" required type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="48" pattern="[a-z0-9][a-z0-9_\\-]{0,47}"></label>
    ${nameInput()}${passwordInput('new-password', '初始密码')}${roleInput('writer')}`,
    '创建用户',
    { focus: '#new-username' },
  );
}

export function showUser(user) {
  if (!user) return;
  const activeAdmins = state.data.users.filter(
    (member) => member.access === 'admin' && (!state.strictFeishu || member.feishuVerified),
  );
  const lastAdmin = activeAdmins.length === 1 && activeAdmins[0].id === user.id;
  openDialog(
    'edit',
    user,
    `管理用户 ${user.username}`,
    `<p class="dialog-intro">创建于 ${time(user.createdAt)} · ${count(user.activeSessions)} 个有效会话 · ${count(user.tokens)} 个访问令牌</p>
    ${nameInput(user.name)}<label class="field" for="club-office">社团职务<select id="club-office" name="clubOffice">
    ${['', '社长', '副社长', '项管'].map((value) => `<option value="${value}"${value === user.clubOffice ? ' selected' : ''}>${value || '无'}</option>`).join('')}</select></label>${roleInput(editRole(user), lastAdmin)}
    <div class="credential-tools"><h3>账号凭据</h3><div>${state.strictFeishu ? '' : '<button type="button" class="button small" data-dialog="password">重置密码</button>'}
    <button type="button" class="button small quiet-danger" data-dialog="credentials">撤销全部凭据</button></div></div>`,
    '保存更改',
    { focus: '#display-name' },
  );
  updateEditButton();
}

export function updateEditButton() {
  if (state.dialog?.kind !== 'edit' || state.saving) return;
  const record = state.dialog.record;
  const submitEl = $('#dialog-submit');
  if (!submitEl) return;
  submitEl.disabled =
    $('#display-name').value.trim() === (record.name || '') &&
    $('#edit-role').value === editRole(record) &&
    $('#club-office').value === (record.clubOffice || '');
}

export function showPassword(user) {
  if (state.strictFeishu || !user) return;
  openDialog(
    'password',
    user,
    `重置 ${user.username} 的密码`,
    `${passwordInput('reset-password', '新密码')}`,
    '确认重置并撤销凭据',
    { danger: true, focus: '#reset-password' },
  );
}

export function showRevoke(user) {
  if (!user) return;
  openDialog(
    'credentials',
    user,
    `撤销 ${user.username} 的全部凭据？`,
    `
    ${detailRows([
      ['用户名', esc(user.username)],
      ['有效会话', count(user.activeSessions)],
      ['访问令牌', count(user.tokens)],
    ])}
    ${isSelf(user) ? notice('确认后本次登录也将结束。', true) : ''}`,
    '确认撤销凭据',
    { danger: true, focus: '#dialog-cancel' },
  );
}

export function showUnlock(lock) {
  if (!lock) return;
  openDialog(
    'unlock',
    lock,
    '强制解除文件锁？',
    `
    ${detailRows([
      ['仓库', esc(lock.repositoryName)],
      ['文件', `<code dir="auto">${esc(lock.path)}</code>`],
      ['持有人', esc(lock.ownerName)],
      ['锁定时间', time(lock.lockedAt)],
    ])}`,
    '确认强制解锁',
    { danger: true, focus: '#dialog-cancel' },
  );
}

// ---------------------------------------------------------------------------
// BIT Learners & Agency Accounts
// ---------------------------------------------------------------------------

export function generatedAgencyPassword() {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%^&*_-'];
  const chars = [
    ...sets.map((set) => set[Math.floor((crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * set.length)]),
  ];
  const all = sets.join('');
  while (chars.length < 16) {
    chars.push(all[Math.floor((crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * all.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = Math.floor((crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function bitLearnerRow(row) {
  const status = row.enabled ? label('启用', 'green') : label('已停用', 'red');
  const toggle = row.enabled
    ? rowAction('learner-toggle', row.userId, '停用', `停用学习队员 ${row.username}`, true)
    : rowAction('learner-toggle', row.userId, '启用', `启用学习队员 ${row.username}`);
  const teamBadges = row.teams?.length
    ? `<div class="mcp-badges">${row.teams.map((t) => label(t.name, 'blue')).join('')}</div>`
    : '<span class="metadata">未分配车组</span>';
  const meta = [row.name || '', row.studentNo ? `学号 ${row.studentNo}` : ''].filter(Boolean).join(' · ') || '—';
  return `<tr>${cell('账号', `<div class="item-name"><span class="avatar-letter" aria-hidden="true">${esc(row.username.slice(0, 1).toUpperCase())}</span><div><strong>${esc(row.username)}</strong><small class="metadata">${esc(meta)}</small></div></div>`, 'lead-cell')}
    ${cell('所属车组', teamBadges)}
    ${cell('备注', esc(row.note || '—'))}
    ${cell('状态', status)}
    ${cell('最近登录', time(row.lastLoginAt))}
    ${cell('操作', `${rowAction('learner-edit', row.userId, '编辑', `编辑学习队员 ${row.username}`)} ${rowAction('learner-password', row.userId, '重置密码', `重置学习队员 ${row.username} 的密码`)} ${toggle}`, 'action-cell')}</tr>`;
}

function filteredBitLearners(rows) {
  const q = state.learnerQuery.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) =>
    [r.username, r.name, r.studentNo, r.note, ...(r.teams || []).map((t) => t.name)].some((v) =>
      String(v || '').toLowerCase().includes(q),
    ),
  );
}

export function renderBitLearnerRows(rows) {
  const filtered = filteredBitLearners(rows);
  if (!rows.length) {
    return `<tr><td colspan="6"><div class="state-panel"><h2>暂无北理学习队员账号</h2><p>点击右上角「新建学习队员」或「批量配发」创建账号。</p></div></td></tr>`;
  }
  if (!filtered.length) {
    return `<tr><td colspan="6"><div class="state-panel"><h2>没有匹配结果</h2><p>请更换关键词搜索。</p></div></td></tr>`;
  }
  return filtered.map(bitLearnerRow).join('');
}

export function renderBitLearners(data) {
  const page = getPage();
  if (!page) return;
  const rows = data.accounts || [];
  page.innerHTML = `<section class="panel list-panel" aria-labelledby="learner-list-title"><div class="list-toolbar">
      <div>
        <h2 id="learner-list-title">${icon('person')}北理学习队员<span class="quantity" id="learner-count">${count(rows.length)}</span></h2>
        <p class="input-hint">北理学习队员使用账号密码从登录页「北理学习队员登录」进入，拥有与正式队员一致的代码仓库/LFS/任务/作业/考试/文档/采购权限（按所属车组自动匹配作业与考试），严格隔离管理后台。</p>
      </div>
      <label class="search-field">${icon('search')}<input id="learner-query" type="search" value="${esc(state.learnerQuery)}" placeholder="搜索账号、姓名、学号或车组" autocomplete="off"></label>
    </div><div class="table-wrap"><table class="records" aria-label="北理学习队员列表"><thead><tr><th>账号</th><th>所属车组</th><th>备注</th><th>状态</th><th>最近登录</th><th>操作</th></tr></thead><tbody id="learner-tbody">${renderBitLearnerRows(rows)}</tbody></table></div></section>`;
}

function bitLearnerTeamsCheckboxes(selectedTeams = [], heading = '所属车组 / 学习方向') {
  const chosen = new Set(selectedTeams);
  const teams = state.data?.teams || [];
  if (!teams.length) return '';
  return `<div class="field">${esc(heading)}<span class="optional">（可多选，用于自动匹配对应车组的作业、考试与采购）</span><div class="mcp-team-grid">${teams
    .map(
      (team) => `<label class="mcp-team-chip">
    <input type="checkbox" name="teamIds" value="${esc(team.id)}"${chosen.has(team.id) ? ' checked' : ''}>${esc(team.name)}
  </label>`,
    )
    .join('')}</div></div>`;
}

function bitLearnerPasswordInput(id = 'learner-password') {
  return `<label class="field" for="${id}">密码<input id="${id}" name="password" type="password" minlength="8" maxlength="1024" autocomplete="new-password" required></label>`;
}

export function showCreateBitLearner() {
  const password = generatedAgencyPassword().slice(0, 12);
  openDialog(
    'learner-create',
    null,
    '新建北理学习队员账号',
    `<label class="field" for="learner-username">账号名<input id="learner-username" name="username" required type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="48" pattern="[a-z0-9][a-z0-9_\\-]{2,47}" placeholder="例如 bit_2026001"></label>
    <label class="field" for="learner-name">姓名 / 显示名称<input id="learner-name" name="name" type="text" maxlength="100" autocomplete="off" placeholder="例如 张三"></label>
    <label class="field" for="learner-student-no">学号<span class="optional">（选填）</span><input id="learner-student-no" name="studentNo" type="text" maxlength="64" autocomplete="off"></label>
    ${bitLearnerTeamsCheckboxes([])}
    <label class="field" for="learner-note">备注<span class="optional">（选填）</span><input id="learner-note" name="note" type="text" maxlength="200" autocomplete="off" placeholder="例如 2026级秋招学习队员"></label>
    ${bitLearnerPasswordInput()}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`,
    '创建学习队员',
    { focus: '#learner-username' },
  );
  $('#learner-password').value = password;
}

export function showBatchBitLearners() {
  openDialog(
    'learner-batch',
    null,
    '批量配发北理学习队员账号',
    `<p class="dialog-intro">每行一条，用英文逗号、中文逗号或 Tab 分隔：<code>账号,姓名,学号,车组,密码</code>（密码留空将自动生成 12 位强密码；车组可填中文如<code>机械组</code>/<code>电控组</code>，多组用<code>/</code>或<code>、</code>分隔）。</p>
    ${bitLearnerTeamsCheckboxes([], '默认所属车组（当某行未填写车组时使用）')}
    <label class="field" for="learner-batch-text">名单内容<textarea id="learner-batch-text" class="batch-textarea" name="lines" required placeholder="bit_2026001,张三,1120260001,机械组&#10;bit_2026002,李四,1120260002,电控组/算法组,BitPass2026!"></textarea></label>`,
    '开始批量配发',
    { focus: '#learner-batch-text' },
  );
}

export function parseBatchBitLearnerLines(rawText, defaultTeams) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const entries = [];
  for (const line of lines) {
    if (/^(账号|username)[,，\t]/i.test(line)) continue;
    const parts = line.split(/[,，\t]/).map((p) => p.trim());
    const username = parts[0] || '';
    const name = parts[1] || '';
    const studentNo = parts[2] || '';
    const teamRaw = parts[3] || '';
    const password = parts[4] || '';
    const teamIds = teamRaw
      ? teamRaw
          .split(/[\/、|;；]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [...defaultTeams];
    entries.push({ username, name, studentNo, teamIds, ...(password ? { password } : {}) });
  }
  return entries;
}

export function showEditBitLearner(account) {
  openDialog(
    'learner-edit',
    account,
    `编辑学习队员 ${account.username}`,
    `<label class="field" for="learner-edit-name">姓名 / 显示名称<input id="learner-edit-name" name="name" type="text" maxlength="100" value="${esc(account.name || '')}"></label>
    <label class="field" for="learner-edit-student-no">学号<input id="learner-edit-student-no" name="studentNo" type="text" maxlength="64" value="${esc(account.studentNo || '')}"></label>
    ${bitLearnerTeamsCheckboxes(account.teamIds || [])}
    <label class="field" for="learner-edit-note">备注<input id="learner-edit-note" name="note" type="text" maxlength="200" value="${esc(account.note || '')}"></label>`,
    '保存修改',
    { focus: '#learner-edit-name' },
  );
}

export function showBitLearnerPassword(account) {
  openDialog(
    'learner-password',
    account,
    `重置 ${account.username} 的密码`,
    `${bitLearnerPasswordInput('learner-reset-password')}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`,
    '确认重置密码',
    { danger: true, focus: '#learner-reset-password' },
  );
  $('#learner-reset-password').value = generatedAgencyPassword().slice(0, 12);
}

export function showBitLearnerToggle(account) {
  const action = account.enabled ? '停用' : '启用';
  openDialog(
    'learner-toggle',
    account,
    `${action} ${account.username}？`,
    notice(
      account.enabled
        ? '停用后，该学习队员的浏览器会话与 Git 访问令牌将立即失效。'
        : '启用后，该学习队员可以重新使用账号密码登录。',
    ),
    `确认${action}`,
    { danger: account.enabled, focus: '#dialog-cancel' },
  );
}

export function showBitLearnerCreated(account, password) {
  const teamsText = account.teams?.length ? account.teams.map((t) => t.name).join('、') : '未分配';
  openDialog(
    'learner-created',
    account,
    '北理学习队员账号已创建',
    `${notice('请将下面的账号和初始密码安全地发给学习队员。关闭后页面不会再次显示初始密码。', true)}${detailRows([
      ['账号名', `<code>${esc(account.username)}</code>`],
      ['姓名', esc(account.name || '—')],
      ['学号', esc(account.studentNo || '—')],
      ['所属车组', esc(teamsText)],
    ])}<div class="clone-block"><h3>初始密码</h3><div class="code-line"><code>${esc(password)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制初始密码">${icon('copy')}</button></div></div>`,
  );
}

export function showBitLearnerBatchResult(result) {
  const created = result.created || [];
  const errors = result.errors || [];
  const tsv = [
    '账号\t姓名\t学号\t所属车组\t初始密码',
    ...created.map((c) =>
      [
        c.account.username,
        c.account.name || '',
        c.account.studentNo || '',
        (c.account.teams || []).map((t) => t.name).join('/'),
        c.plaintextPassword,
      ].join('\t'),
    ),
  ].join('\n');
  const errHtml = errors.length
    ? `<div class="clone-block"><h3>失败条目（${count(errors.length)}）</h3><ul class="batch-result-list">${errors.map((e) => `<li class="is-error">第 ${e.index + 1} 行 ${esc(e.username || '(空)')}：${esc(e.error)}</li>`).join('')}</ul></div>`
    : '';
  const okHtml = created.length
    ? `<div class="clone-block"><h3>已创建账号清单（可直接复制到表格，关闭后不再显示明文密码）</h3><div class="code-line"><code class="batch-result-code">${esc(tsv)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制全部账号与初始密码">${icon('copy')}</button></div></div>`
    : '';
  openDialog(
    'learner-batch-result',
    null,
    `批量配发完成：成功 ${created.length} 个，失败 ${errors.length} 个`,
    `${notice('请立即复制保存本次批量生成的初始密码清单，关闭后无法再次查看明文密码。', true)}${okHtml}${errHtml}`,
  );
}

function agencyAccountRow(row) {
  const status = row.enabled ? label('启用', 'green') : label('已停用', 'red');
  const toggle = row.enabled
    ? rowAction('agency-toggle', row.userId, '停用', `停用代理账号 ${row.username}`, true)
    : rowAction('agency-toggle', row.userId, '启用', `启用代理账号 ${row.username}`);
  return `<tr>${cell('账号', `<div class="item-name"><span class="avatar-letter" aria-hidden="true">${esc(row.username.slice(0, 1).toUpperCase())}</span><div><strong>${esc(row.username)}</strong><small class="metadata">${esc(row.name || '—')}</small></div></div>`, 'lead-cell')}
    ${cell('公司名称', esc(row.company || '—'))}${cell('状态', status)}${cell('最近登录', time(row.lastLoginAt))}
    ${cell('操作', `${rowAction('agency-password', row.userId, '重置密码', `重置代理账号 ${row.username} 的密码`)} ${toggle}`, 'action-cell')}</tr>`;
}

export function renderAgencyAccounts(data) {
  const page = getPage();
  if (!page) return;
  const rows = data.accounts || [];
  page.innerHTML = `<section class="panel list-panel" aria-labelledby="agency-list-title"><div class="list-toolbar">
      <h2 id="agency-list-title">${icon('people')}公司代理账号<span class="quantity">${count(rows.length)}</span></h2>
      <p class="input-hint">代理账号仅能进入采购工作区，停用或重置密码会立即撤销现有会话。</p>
    </div><div class="table-wrap"><table class="records" aria-label="公司代理账号列表"><thead><tr><th>账号</th><th>公司名称</th><th>状态</th><th>最近登录</th><th>操作</th></tr></thead><tbody>${rows.length ? rows.map(agencyAccountRow).join('') : `<tr><td colspan="5"><div class="state-panel"><h2>暂无公司代理账号</h2><p>可使用右上角按钮新建。</p></div></td></tr>`}</tbody></table></div></section>`;
}

function agencyPasswordInput(id = 'agency-password') {
  return `<label class="field" for="${id}">密码<input id="${id}" name="password" type="password" minlength="10" maxlength="1024" autocomplete="new-password" required></label>`;
}

export function showCreateAgency() {
  const password = generatedAgencyPassword();
  openDialog(
    'agency-create',
    null,
    '新建代理账号',
    `<label class="field" for="agency-username">账号名<input id="agency-username" name="username" required type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="48" pattern="[a-z0-9][a-z0-9_\\-]{2,47}"></label>
    <label class="field" for="agency-name">显示名称<input id="agency-name" name="name" type="text" maxlength="100" autocomplete="off"></label>
    <label class="field" for="agency-company">公司名称<input id="agency-company" name="company" type="text" maxlength="200" autocomplete="organization"></label>
    ${agencyPasswordInput()}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`,
    '创建代理账号',
    { focus: '#agency-username' },
  );
  $('#agency-password').value = password;
}

export function showAgencyPassword(account) {
  openDialog(
    'agency-password',
    account,
    `重置 ${account.username} 的密码`,
    `${agencyPasswordInput('agency-reset-password')}<button type="button" class="button small" data-dialog="generate-agency-password">生成强密码</button>`,
    '确认重置密码',
    { danger: true, focus: '#agency-reset-password' },
  );
  $('#agency-reset-password').value = generatedAgencyPassword();
}

export function showAgencyToggle(account) {
  const action = account.enabled ? '停用' : '启用';
  openDialog(
    'agency-toggle',
    account,
    `${action} ${account.username}？`,
    notice(
      account.enabled
        ? '停用后，该账号已有的浏览器会话会立即失效。'
        : '启用后，该账号可以重新使用已配发的密码登录采购工作区。',
    ),
    `确认${action}`,
    { danger: account.enabled, focus: '#dialog-cancel' },
  );
}

export function showAgencyCreated(account, password) {
  openDialog(
    'agency-created',
    account,
    '代理账号已创建',
    `${notice('请将下面的账号和初始密码安全地配发给代理方。关闭后页面不会再次显示初始密码。', true)}${detailRows([
      ['账号名', `<code>${esc(account.username)}</code>`],
      ['显示名称', esc(account.name || '—')],
      ['公司名称', esc(account.company || '—')],
    ])}<div class="clone-block"><h3>初始密码</h3><div class="code-line"><code>${esc(password)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制初始密码">${icon('copy')}</button></div></div>`,
  );
}

export function handleAccountPageInput(target) {
  if (target.id === 'list-query' && filters[state.section]) {
    filters[state.section].query = target.value;
    updateRows();
    return true;
  }
  if (target.id === 'learner-query' && state.section === 'bit-learners' && state.data) {
    state.learnerQuery = target.value;
    const tbody = $('#learner-tbody');
    if (tbody) tbody.innerHTML = renderBitLearnerRows(state.data.accounts || []);
    return true;
  }
  return false;
}

export function handleAccountPageAction(action, id) {
  const findAccount = () => (state.data?.accounts || []).find((row) => String(row.userId) === String(id));
  switch (action) {
    case 'repository':
      showRepository(byId(state.data?.repositories, id));
      return true;
    case 'user':
      showUser(byId(state.data?.users, id));
      return true;
    case 'add-super-admin':
      showAddSuperAdmin();
      return true;
    case 'remove-super-admin':
      showRemoveSuperAdmin(id);
      return true;
    case 'unlock':
      showUnlock(byId(state.data?.locks, id));
      return true;
    case 'agency-password': {
      const account = findAccount();
      if (account) showAgencyPassword(account);
      return true;
    }
    case 'agency-toggle': {
      const account = findAccount();
      if (account) showAgencyToggle(account);
      return true;
    }
    case 'learner-edit': {
      const account = findAccount();
      if (account) showEditBitLearner(account);
      return true;
    }
    case 'learner-password': {
      const account = findAccount();
      if (account) showBitLearnerPassword(account);
      return true;
    }
    case 'learner-toggle': {
      const account = findAccount();
      if (account) showBitLearnerToggle(account);
      return true;
    }
    case 'clear-filter':
      clearListFilter();
      return true;
    default:
      return false;
  }
}

export function handleAccountDialogResult(kind, result, createdPassword) {
  if (kind === 'agency-create' && result?.account) showAgencyCreated(result.account, createdPassword);
  else if (kind === 'learner-create' && result?.account) showBitLearnerCreated(result.account, createdPassword);
  else if (kind === 'learner-batch' && result) showBitLearnerBatchResult(result);
}

export function buildAccountDialogRequest(kind, record, values) {
  const id = record ? encodeURIComponent(record.id) : '';
  const target = `/api/admin/users/${id}`;
  switch (kind) {
    case 'add-super-admin': {
      const selected = (state.data?.members || []).find((m) => superCandidateLabel(m) === values.get('member'));
      if (!selected || (state.data?.superAdmins || []).some((a) => a.userId === selected.id)) {
        return { error: '请从搜索结果中选择一位成员。', focus: '#super-member' };
      }
      return {
        path: '/api/admin/super-admins',
        options: { method: 'PUT', body: { userId: selected.id } },
        success: '已添加超级管理员。',
      };
    }
    case 'remove-super-admin':
      return {
        path: '/api/admin/super-admins',
        options: { method: 'DELETE', body: { userId: record.id } },
        success: '已移除超级管理员权限。',
      };
    case 'create':
      return {
        path: '/api/admin/users',
        options: {
          method: 'POST',
          body: {
            username: values.get('username').trim(),
            name: values.get('name').trim(),
            password: values.get('password'),
            role: values.get('role'),
          },
        },
        success: '已创建用户。',
      };
    case 'edit': {
      const patch = {};
      const name = values.get('name').trim();
      const role = values.get('role') || editRole(record);
      if (name !== (record.name || '')) patch.name = name;
      if (role !== editRole(record)) {
        patch.role = role === 'directory' ? 'reader' : role;
        if (role === 'directory') patch.directoryContribution = true;
      }
      if (values.get('clubOffice') !== (record.clubOffice || '')) patch.clubOffice = values.get('clubOffice');
      if (!Object.keys(patch).length) return { abort: true };
      return { path: target, options: { method: 'PATCH', body: patch }, success: '已保存用户信息。' };
    }
    case 'password':
      return {
        path: `${target}/password`,
        options: { method: 'POST', body: { password: values.get('password') } },
        success: '已重置密码并撤销该用户的全部凭据。',
      };
    case 'credentials':
      return {
        path: `${target}/credentials`,
        options: { method: 'DELETE' },
        success: '已撤销该用户的全部会话和访问令牌。',
      };
    case 'unlock':
      return {
        path: `/api/admin/locks/${id}`,
        options: { method: 'DELETE' },
        success: '已解除文件锁。',
      };
    case 'agency-create':
      return {
        path: '/api/admin/agency-accounts',
        options: {
          method: 'POST',
          body: {
            username: values.get('username').trim(),
            name: values.get('name').trim(),
            company: values.get('company').trim(),
            password: values.get('password'),
          },
        },
        success: '已创建公司代理账号。',
      };
    case 'agency-password':
      return {
        path: `/api/admin/agency-accounts/${encodeURIComponent(record.userId)}/password`,
        options: { method: 'POST', body: { password: values.get('password') } },
        success: '已重置代理账号密码并撤销现有会话。',
      };
    case 'agency-toggle':
      return {
        path: `/api/admin/agency-accounts/${encodeURIComponent(record.userId)}`,
        options: { method: 'PATCH', body: { enabled: !record.enabled } },
        success: record.enabled ? '已停用公司代理账号。' : '已启用公司代理账号。',
      };
    case 'learner-create':
      return {
        path: '/api/admin/bit-learners',
        options: {
          method: 'POST',
          body: {
            username: String(values.get('username') || '').trim(),
            name: String(values.get('name') || '').trim(),
            studentNo: String(values.get('studentNo') || '').trim(),
            note: String(values.get('note') || '').trim(),
            teamIds: values.getAll('teamIds'),
            password: String(values.get('password') || ''),
          },
        },
        success: '已创建北理学习队员账号。',
      };
    case 'learner-batch': {
      const entries = parseBatchBitLearnerLines(values.get('lines'), values.getAll('teamIds'));
      if (!entries.length) {
        return { error: '请至少填写一行有效的学习队员名单。', focus: '#learner-batch-text' };
      }
      return {
        path: '/api/admin/bit-learners/batch',
        options: { method: 'POST', body: { entries } },
        success: '已完成批量配发。',
      };
    }
    case 'learner-edit':
      return {
        path: `/api/admin/bit-learners/${encodeURIComponent(record.userId)}`,
        options: {
          method: 'PATCH',
          body: {
            name: String(values.get('name') || '').trim(),
            studentNo: String(values.get('studentNo') || '').trim(),
            note: String(values.get('note') || '').trim(),
            teamIds: values.getAll('teamIds'),
          },
        },
        success: '已保存学习队员信息与车组归属。',
      };
    case 'learner-password':
      return {
        path: `/api/admin/bit-learners/${encodeURIComponent(record.userId)}/password`,
        options: { method: 'POST', body: { password: String(values.get('password') || '') } },
        success: '已重置学习队员密码并撤销现有凭据。',
      };
    case 'learner-toggle':
      return {
        path: `/api/admin/bit-learners/${encodeURIComponent(record.userId)}`,
        options: { method: 'PATCH', body: { enabled: !record.enabled } },
        success: record.enabled ? '已停用学习队员账号。' : '已启用学习队员账号。',
      };
    default:
      return null;
  }
}
