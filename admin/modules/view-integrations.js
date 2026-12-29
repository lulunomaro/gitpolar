import { esc, icon, count, time, label, detailRows, metric, cell, rowAction, notice } from './format.js';
import { $, state, getPage, getModalContent } from './state.js';
import { openDialog } from './dialog.js';

export function procurementMcpData() {
  return state.data?.procurementMcp || state.data || {};
}

export function workspaceMcpData() {
  return state.data?.workspaceMcp || {};
}

function mcpScopeLabel(id) {
  const found = (procurementMcpData().scopes || []).find((s) => s.id === id);
  return found ? found.label : id;
}

function mcpTeamLabel(id) {
  const found = (procurementMcpData().teams || []).find((t) => t.id === id);
  return found ? found.name : id;
}

function userMcpScopeSummary(scopes = [], allScopes = []) {
  const hasSerialTx = scopes.includes('serial:write');
  const scopeMap = new Map(allScopes.map((s) => [s.id, s]));
  const groups = [...new Set(scopes.map((id) => scopeMap.get(id)?.group || id.split(':')[0]))];
  const groupBadges =
    groups
      .slice(0, 5)
      .map((g) => label(g))
      .join('') + (groups.length > 5 ? label(`+${groups.length - 5}`) : '');
  const serialBadge = scopes.some((s) => s.startsWith('serial:'))
    ? hasSerialTx
      ? label('已允许串口发送', 'amber')
      : label('串口只读', 'blue')
    : '';
  return `<div class="mcp-badges">${label(`共 ${scopes.length} 项权限`, 'purple')}${serialBadge}${groupBadges}</div>`;
}

function userMcpAccountTone(kind) {
  if (kind === 'admin') return 'purple';
  if (kind === 'agency' || kind === 'bit-learner') return 'blue';
  if (kind === 'inactive') return 'red';
  return '';
}

function userMcpTokenRow(row, allScopes) {
  const status = !row.enabled
    ? label('已停用', 'red')
    : row.expired
      ? label('已过期', 'red')
      : !row.accountActive
        ? label('绑定账号不可用', 'red')
        : label('生效中', 'green');
  const boundTag = label(row.accountLabel || '团队成员', userMcpAccountTone(row.accountKind));
  const toggle = row.enabled
    ? rowAction('user-mcp-toggle', row.id, '停用', `停用全功能 MCP 令牌 ${row.name}`, true)
    : rowAction('user-mcp-toggle', row.id, '启用', `启用全功能 MCP 令牌 ${row.name}`);
  const tokenLine = row.plaintextToken
    ? `<div class="code-line mcp-inline-token"><code>${esc(row.plaintextToken)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制全功能 MCP 令牌 ${esc(row.name)}">${icon('copy')}</button></div>`
    : `<small class="metadata"><code>${esc(row.tokenPrefix)}</code> · 旧版未存明文</small>`;
  const viewOrRegen = row.plaintextToken
    ? rowAction('user-mcp-view', row.id, '查看配置', `查看全功能 MCP 令牌 ${row.name} 的明文与客户端配置`)
    : rowAction('user-mcp-regenerate', row.id, '重置明文', `重新生成全功能 MCP 令牌 ${row.name} 的可重复查看明文`);
  return `<tr>${cell('令牌', `<div class="item-name"><div><strong>${esc(row.name)}</strong><small class="metadata">${row.expiresAt ? `到期 ${time(row.expiresAt)}` : '长期有效'}</small>${tokenLine}</div></div>`, 'lead-cell')}
    ${cell('绑定成员', `<div><strong>${esc(row.userDisplayName)}</strong> <small class="metadata">@${esc(row.username)}</small><div>${boundTag}</div></div>`)}
    ${cell('授权业务范围', userMcpScopeSummary(row.scopes || [], allScopes))}
    ${cell('状态 / 最近调用', `${status}<small class="metadata">${row.lastUsedAt ? `${time(row.lastUsedAt)}${row.lastUsedIp ? ` · ${esc(row.lastUsedIp)}` : ''}` : '尚未调用'}</small>`)}
    ${cell('操作', `${viewOrRegen} ${rowAction('user-mcp-edit', row.id, '权限', `编辑全功能 MCP 令牌 ${row.name}`)} ${toggle} ${rowAction('user-mcp-delete', row.id, '吊销', `吊销全功能 MCP 令牌 ${row.name}`, true)}`, 'action-cell')}</tr>`;
}

function procurementMcpTokenRow(row) {
  const status = !row.enabled
    ? label('已停用', 'red')
    : row.expired
      ? label('已过期', 'red')
      : row.isAgency && !row.agencyEnabled
        ? label('绑定代理已停用', 'red')
        : label('有效', 'green');
  const boundTag = row.isAgency
    ? label(`公司代理${row.company ? ` · ${row.company}` : ''}`, 'blue')
    : label('团队成员');
  const scopeBadges = `<div class="mcp-badges">${(row.scopes || []).map((id) => label(mcpScopeLabel(id))).join('')}</div>`;
  const teamText = row.teamIds?.length ? row.teamIds.map(mcpTeamLabel).join('、') : '按账号原范围';
  const toggle = row.enabled
    ? rowAction('mcp-toggle', row.id, '停用', `停用专项采购令牌 ${row.name}`, true)
    : rowAction('mcp-toggle', row.id, '启用', `启用专项采购令牌 ${row.name}`);
  const tokenLine = row.plaintextToken
    ? `<div class="code-line mcp-inline-token"><code>${esc(row.plaintextToken)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制专项采购令牌 ${esc(row.name)}">${icon('copy')}</button></div>`
    : `<small class="metadata"><code>${esc(row.tokenPrefix)}</code> · 旧版未存明文</small>`;
  const viewOrRegen = row.plaintextToken
    ? rowAction('mcp-view', row.id, '查看配置', `查看专项采购令牌 ${row.name} 的明文与客户端配置`)
    : rowAction('mcp-regenerate', row.id, '重置明文', `重新生成专项采购令牌 ${row.name} 的可重复查看明文`);
  return `<tr>${cell('令牌', `<div class="item-name"><div><strong>${esc(row.name)}</strong><small class="metadata">${row.expiresAt ? `到期 ${time(row.expiresAt)}` : '长期有效'}</small>${tokenLine}</div></div>`, 'lead-cell')}
    ${cell('绑定账号', `<div><strong>${esc(row.userDisplayName)}</strong> <small class="metadata">@${esc(row.username)}</small><div>${boundTag}</div></div>`)}
    ${cell('授权范围', `${scopeBadges}<small class="metadata">车组：${esc(teamText)}</small>`)}
    ${cell('状态 / 最近使用', `${status}<small class="metadata">${row.lastUsedAt ? `${time(row.lastUsedAt)}${row.lastUsedIp ? ` · ${esc(row.lastUsedIp)}` : ''}` : '未使用'}</small>`)}
    ${cell('操作', `${viewOrRegen} ${rowAction('mcp-edit', row.id, '权限', `编辑专项采购令牌 ${row.name}`)} ${toggle} ${rowAction('mcp-delete', row.id, '吊销', `吊销专项采购令牌 ${row.name}`, true)}`, 'action-cell')}</tr>`;
}

export function renderMcpTokensPage(data) {
  const page = getPage();
  if (!page) return;
  const origin = globalThis.location?.origin || '';
  const ws = data.workspaceMcp || {};
  const wsRows = ws.tokens || [];
  const wsAudit = ws.recentAudit || [];
  const wsScopes = ws.scopes || [];
  const wsEndpoint = ws.endpointUrl || `${origin}/mcp`;

  const proc = data.procurementMcp || {};
  const procRows = proc.tokens || [];
  const procAudit = proc.recentAudit || [];
  const procEndpoint = proc.endpointUrl || `${origin}/mcp/procurement`;

  page.innerHTML = `<div class="stack">
    <div class="mcp-self-banner">
      <div>
        <strong>全员自助入口已开启：主站「设置 → AI / MCP 接入」（<code>/#/settings/mcp</code>）</strong>
        <p>所有已注册成员均可自己在个人设置中签发全功能 MCP 令牌并一键复制 Cursor / Claude / Antigravity / Codex 配置；超管也可在下方统一查看、代签发或紧急吊销全站令牌。</p>
      </div>
      <a class="button" href="/#/settings/mcp">打开个人 AI / MCP 接入设置${icon('arrow-right')}</a>
    </div>

    <section class="panel list-panel" aria-labelledby="ws-mcp-list-title">
      <div class="list-toolbar">
        <div>
          <h2 id="ws-mcp-list-title">${icon('server')}全站全功能工作区 MCP 令牌<span class="quantity">${count(wsRows.length)}</span></h2>
          <p class="input-hint">全功能个人隔离令牌（<code>gpu_mcp_</code>）：覆盖发任务、发消息/群聊/接龙、发采购、发考试、发作业、Issue、协作文档、业务仓库、个人文件区与读/发串口。严格受「绑定成员实时职务权限 ∩ 令牌勾选 Scopes」约束，<strong>物理隔离改网站 UI/源码、站点管理后台与远程烧录</strong>。</p>
          <div class="code-line"><code>${esc(wsEndpoint)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制全功能 MCP 端点地址">${icon('copy')}</button></div>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="全站全功能 MCP 令牌列表"><thead><tr><th>令牌</th><th>绑定成员</th><th>授权业务范围</th><th>状态 / 最近调用</th><th>操作</th></tr></thead><tbody>${wsRows.length ? wsRows.map((r) => userMcpTokenRow(r, wsScopes)).join('') : `<tr><td colspan="5"><div class="state-panel"><h2>暂无全功能工作区 MCP 令牌</h2><p>成员可在主站「设置 → AI / MCP 接入」自助生成，或点击右上角「签发全功能 MCP 令牌」代为签发。</p></div></td></tr>`}</tbody></table></div>
    </section>

    <section class="panel list-panel" aria-labelledby="ws-mcp-audit-title">
      <div class="list-toolbar"><h2 id="ws-mcp-audit-title">${icon('shield')}全功能 MCP 最近调用审计<span class="quantity">${count(wsAudit.length)}</span></h2></div>
      <div class="table-wrap"><table class="records" aria-label="全功能 MCP 调用审计"><thead><tr><th>时间</th><th>令牌</th><th>绑定成员</th><th>方法 / 工具</th><th>结果</th><th>来源 IP</th></tr></thead><tbody>${
        wsAudit.length
          ? wsAudit
              .map(
                (item) => `<tr>
        ${cell('时间', time(item.createdAt))}
        ${cell('令牌', `<strong>${esc(item.tokenName)}</strong> <small class="metadata"><code>${esc(item.tokenPrefix)}</code></small>`)}
        ${cell('绑定成员', `${esc(item.userDisplayName)}${item.username ? ` <small class="metadata">@${esc(item.username)}</small>` : ''}`)}
        ${cell('方法 / 工具', `<code>${esc(item.toolName || item.method)}</code><small class="metadata">${esc(item.detail || '')}</small>`)}
        ${cell('结果', item.status === 'ok' ? label('通过', 'green') : label(item.status === 'denied' ? '权限拦截' : '错误', 'red'))}
        ${cell('来源 IP', `<code>${esc(item.ip || '—')}</code>`)}
      </tr>`,
              )
              .join('')
          : `<tr><td colspan="6"><div class="state-panel"><p>尚无全功能 MCP 调用记录。</p></div></td></tr>`
      }</tbody></table></div>
    </section>

    <details class="panel list-panel mcp-legacy-details"${procRows.length ? ' open' : ''}>
      <summary><span>${icon('server')}历史兼容：专项采购 MCP 令牌（<code>gpp_mcp_</code> · 仅限限定车组白名单采购场景）<span class="quantity">${count(procRows.length)}</span></span><span class="subtle">展开 / 收起</span></summary>
      <div class="list-toolbar">
        <div>
          <p class="input-hint">旧版专项采购端点 <code>${esc(procEndpoint)}</code>：仅供需要额外叠加「车组白名单」限制的外部采购脚本兼容使用；日常全员（含公司代理）推荐直接使用上方全功能 MCP 令牌。</p>
          <div class="code-line"><code>${esc(procEndpoint)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制专项采购 MCP 端点地址">${icon('copy')}</button></div>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="专项采购 MCP 令牌列表"><thead><tr><th>令牌</th><th>绑定账号</th><th>授权范围</th><th>状态 / 最近使用</th><th>操作</th></tr></thead><tbody>${procRows.length ? procRows.map(procurementMcpTokenRow).join('') : `<tr><td colspan="5"><div class="state-panel"><p>当前无旧版专项采购 MCP 令牌。</p></div></td></tr>`}</tbody></table></div>
      ${
        procAudit.length
          ? `<div class="table-wrap"><table class="records" aria-label="专项采购 MCP 审计"><thead><tr><th>时间</th><th>令牌</th><th>绑定账号</th><th>方法 / 工具</th><th>结果</th><th>来源 IP</th></tr></thead><tbody>${procAudit
              .map(
                (item) => `<tr>
        ${cell('时间', time(item.createdAt))}
        ${cell('令牌', `<strong>${esc(item.tokenName)}</strong> <small class="metadata"><code>${esc(item.tokenPrefix)}</code></small>`)}
        ${cell('绑定账号', esc(item.userDisplayName || `账号 ${item.userId}`))}
        ${cell('方法 / 工具', `<code>${esc(item.toolName || item.method)}</code><small class="metadata">${esc(item.detail || '')}</small>`)}
        ${cell('结果', item.status === 'ok' ? label('通过', 'green') : label(item.status === 'denied' ? '已拒绝' : '错误', 'red'))}
        ${cell('来源 IP', `<code>${esc(item.ip || '—')}</code>`)}
      </tr>`,
              )
              .join('')}</tbody></table></div>`
          : ''
      }
    </details>
  </div>`;
}

function userMcpScopesCheckboxes(selectedScopes = null, allowedScopeIds = null) {
  const allScopes = workspaceMcpData().scopes || [];
  const allowedSet = allowedScopeIds ? new Set(allowedScopeIds) : null;
  const visibleScopes = allowedSet ? allScopes.filter((s) => allowedSet.has(s.id)) : allScopes;
  const chosen = selectedScopes
    ? new Set(selectedScopes)
    : new Set(visibleScopes.filter((s) => s.defaultOn).map((s) => s.id));
  const groups = [];
  const byGroup = new Map();
  for (const sc of visibleScopes) {
    const g = sc.group || '业务权限';
    if (!byGroup.has(g)) {
      const arr = [];
      byGroup.set(g, arr);
      groups.push([g, arr]);
    }
    byGroup.get(g).push(sc);
  }
  return `<div class="field" id="user-mcp-scopes-box"><div>授权业务范围（串口发送默认关闭）</div>
    <div class="mcp-preset-bar">
      <button type="button" class="button small" data-dialog="user-mcp-preset" data-preset="recommended">推荐默认（串口只读）</button>
      <button type="button" class="button small" data-dialog="user-mcp-preset" data-preset="readonly">仅只读</button>
      <button type="button" class="button small" data-dialog="user-mcp-preset" data-preset="all">全选</button>
    </div>
    ${groups
      .map(
        ([groupTitle, list]) =>
          `<div class="mcp-scope-group-title">${esc(groupTitle)}</div><div class="mcp-check-grid">${list
            .map(
              (scope) => `<label class="mcp-check-item">
      <input type="checkbox" name="scopes" value="${esc(scope.id)}" data-default-on="${scope.defaultOn ? '1' : '0'}" data-readonly="${scope.id.endsWith(':read') ? '1' : '0'}"${chosen.has(scope.id) ? ' checked' : ''}>
      <span><strong>${esc(scope.label)}</strong> <code>${esc(scope.id)}</code><small>${esc(scope.description)}</small></span>
    </label>`,
            )
            .join('')}</div>`,
      )
      .join('')}
  </div>`;
}

export function syncAdminUserMcpScopesForSelectedUser() {
  const modalContent = getModalContent();
  if (!modalContent) return;
  const selectEl = $('#user-mcp-bind-user', modalContent);
  const boxEl = $('#user-mcp-scopes-box', modalContent);
  if (!selectEl || !boxEl) return;
  const users = workspaceMcpData().users || [];
  const chosenUser = users.find((u) => String(u.id) === String(selectEl.value));
  const temp = document.createElement('div');
  temp.innerHTML = userMcpScopesCheckboxes(chosenUser?.defaultScopeIds || null, chosenUser?.allowedScopeIds || null);
  if (temp.firstElementChild) boxEl.replaceWith(temp.firstElementChild);
}

export function applyAdminUserMcpPreset(preset) {
  const modalContent = getModalContent();
  if (!modalContent) return;
  for (const input of modalContent.querySelectorAll('#user-mcp-scopes-box input[name="scopes"]')) {
    if (preset === 'all') input.checked = true;
    else if (preset === 'readonly') input.checked = input.dataset.readonly === '1';
    else input.checked = input.dataset.defaultOn === '1';
  }
}

export function showCreateUserMcpToken() {
  const users = workspaceMcpData().users || [];
  const firstUser = users[0] || null;
  const options = users
    .map((u) => `<option value="${u.id}">${esc(u.name)} (@${esc(u.username)}) [${esc(u.accountLabel)}]</option>`)
    .join('');
  openDialog(
    'user-mcp-create',
    null,
    '签发全功能工作区 MCP 令牌',
    `<label class="field" for="user-mcp-name">令牌名称<input id="user-mcp-name" name="name" type="text" required maxlength="100" placeholder="例如：Cursor / Claude / Antigravity 助手"></label>
    <label class="field" for="user-mcp-bind-user">绑定账号<select id="user-mcp-bind-user" name="userId" required>${options}</select><span class="input-hint">实际权限取「勾选 Scopes ∩ 绑定成员实时网页职务权限」交集；物理隔离改网站代码、管理后台与远程固件烧录。</span></label>
    ${userMcpScopesCheckboxes(firstUser?.defaultScopeIds || null, firstUser?.allowedScopeIds || null)}
    <label class="field" for="user-mcp-days">有效期天数<span class="optional">（选填，留空为长期有效，1–3650）</span><input id="user-mcp-days" name="expiresInDays" type="number" min="1" max="3650" value="90"></label>`,
    '签发全功能令牌',
    { focus: '#user-mcp-name' },
  );
}

export function showEditUserMcpToken(row) {
  const users = workspaceMcpData().users || [];
  const targetUser = users.find((u) => String(u.id) === String(row.userId));
  openDialog(
    'user-mcp-edit',
    row,
    `编辑全功能 MCP 令牌：${row.name}`,
    `<p class="dialog-intro">绑定成员：<strong>${esc(row.userDisplayName)}</strong> (@${esc(row.username)})</p>
    <label class="field" for="user-mcp-edit-name">令牌名称<input id="user-mcp-edit-name" name="name" type="text" required maxlength="100" value="${esc(row.name)}"></label>
    ${userMcpScopesCheckboxes(row.scopes || [], targetUser?.allowedScopeIds || null)}`,
    '保存权限',
    { focus: '#user-mcp-edit-name' },
  );
}

export function showToggleUserMcpToken(row) {
  const action = row.enabled ? '停用' : '启用';
  openDialog(
    'user-mcp-toggle',
    row,
    `${action}全功能 MCP 令牌「${row.name}」？`,
    notice(
      row.enabled
        ? '停用后使用该令牌的所有 AI 客户端调用 /mcp 将立即返回 401。'
        : '启用后该令牌将恢复在绑定成员权限交集内调用 /mcp。',
    ),
    `确认${action}`,
    { danger: row.enabled, focus: '#dialog-cancel' },
  );
}

export function showDeleteUserMcpToken(row) {
  openDialog(
    'user-mcp-delete',
    row,
    `吊销并删除全功能 MCP 令牌「${row.name}」？`,
    notice('吊销后不可恢复，对应成员的 AI 客户端将立即断开。', true),
    '确认吊销',
    { danger: true, focus: '#dialog-cancel' },
  );
}

export function showUserMcpTokenCreated(result, { isView = false } = {}) {
  const record = result.tokenRecord || result;
  const plaintextToken = result.plaintextToken || record.plaintextToken || '';
  const endpoint = result.mcpUrl || workspaceMcpData().endpointUrl || `${globalThis.location?.origin || ''}/mcp`;
  const configSnippet = JSON.stringify(
    {
      mcpServers: {
        gitpolar: {
          url: endpoint,
          headers: { Authorization: `Bearer ${plaintextToken}` },
        },
      },
    },
    null,
    2,
  );
  openDialog(
    'user-mcp-created',
    record,
    isView ? `全功能工作区 MCP 令牌：${record.name}` : '全功能工作区 MCP 令牌已签发',
    `${notice('该令牌支持随时重复查看与重复复制；关闭弹窗后仍可在列表中直接复制或点击「查看配置」再次打开。')}
    ${detailRows([
      ['令牌名称', esc(record.name)],
      ['绑定成员', `${esc(record.userDisplayName)} (@${esc(record.username)})`],
      ['已授权范围数', `${count((record.scopes || []).length)} 项`],
    ])}
    <div class="clone-block"><h3>Bearer 令牌</h3><div class="code-line"><code>${esc(plaintextToken)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制令牌">${icon('copy')}</button></div></div>
    <div class="clone-block"><div class="mcp-pre-head"><h3>MCP 客户端配置（Cursor / Antigravity / Claude Desktop 通用）</h3><button class="button small" type="button" data-dialog="copy-pre">${icon('copy')}复制配置</button></div><pre class="mcp-code-pre">${esc(configSnippet)}</pre></div>`,
  );
}

function mcpScopesCheckboxes(selectedScopes = ['procurement:read']) {
  const chosen = new Set(selectedScopes);
  return `<div class="field">授权范围（最小权限原则）<div class="mcp-check-grid">${(procurementMcpData().scopes || [])
    .map(
      (scope) => `<label class="mcp-check-item">
    <input type="checkbox" name="scopes" value="${esc(scope.id)}"${chosen.has(scope.id) ? ' checked' : ''}>
    <span><strong>${esc(scope.label)}</strong> <code>${esc(scope.id)}</code><small>${esc(scope.description)}</small></span>
  </label>`,
    )
    .join('')}</div></div>`;
}

function mcpTeamsCheckboxes(selectedTeams = []) {
  const chosen = new Set(selectedTeams);
  const teams = procurementMcpData().teams || [];
  if (!teams.length) return '';
  return `<div class="field">限定车组白名单<span class="optional">（留空表示按绑定账号原有范围）</span><div class="mcp-team-grid">${teams
    .map(
      (team) => `<label class="mcp-team-chip">
    <input type="checkbox" name="teamIds" value="${esc(team.id)}"${chosen.has(team.id) ? ' checked' : ''}>${esc(team.name)}
  </label>`,
    )
    .join('')}</div></div>`;
}

export function showCreateMcpToken() {
  const users = procurementMcpData().users || [];
  const options = users
    .map(
      (u) =>
        `<option value="${u.id}">${esc(u.name)} (@${esc(u.username)})${u.isAgency ? ` [公司代理${u.company ? `·${u.company}` : ''}${u.enabled ? '' : '·已停用'}]` : ' [团队成员]'}</option>`,
    )
    .join('');
  openDialog(
    'mcp-create',
    null,
    '新建专项采购 MCP 令牌（兼容）',
    `<label class="field" for="mcp-name">令牌名称<input id="mcp-name" name="name" type="text" required maxlength="100" placeholder="例如：外部限定车组采购脚本"></label>
    <label class="field" for="mcp-user">绑定账号<select id="mcp-user" name="userId" required>${options}</select><span class="input-hint">专项采购令牌（<code>gpp_mcp_</code>）仅用于需要强制限定「车组白名单」的采购场景；全功能助手请改用「签发全功能 MCP 令牌」。</span></label>
    ${mcpScopesCheckboxes(['procurement:read'])}
    ${mcpTeamsCheckboxes([])}
    <label class="field" for="mcp-days">有效期天数<span class="optional">（选填，留空为长期有效，1–3650）</span><input id="mcp-days" name="expiresInDays" type="number" min="1" max="3650" placeholder="例如 90"></label>`,
    '签发专项令牌',
    { focus: '#mcp-name' },
  );
}

export function showEditMcpToken(row) {
  openDialog(
    'mcp-edit',
    row,
    `编辑 MCP 令牌：${row.name}`,
    `<label class="field" for="mcp-edit-name">令牌名称<input id="mcp-edit-name" name="name" type="text" required maxlength="100" value="${esc(row.name)}"></label>
    ${mcpScopesCheckboxes(row.scopes || [])}
    ${mcpTeamsCheckboxes(row.teamIds || [])}`,
    '保存权限',
    { focus: '#mcp-edit-name' },
  );
}

export function showToggleMcpToken(row) {
  const action = row.enabled ? '停用' : '启用';
  openDialog(
    'mcp-toggle',
    row,
    `${action} MCP 令牌「${row.name}」？`,
    notice(
      row.enabled
        ? '停用后使用该令牌的所有 MCP 请求会立即返回 401。'
        : '启用后该令牌将恢复在授权范围内调用采购 MCP。',
    ),
    `确认${action}`,
    { danger: row.enabled, focus: '#dialog-cancel' },
  );
}

export function showDeleteMcpToken(row) {
  openDialog(
    'mcp-delete',
    row,
    `吊销并删除 MCP 令牌「${row.name}」？`,
    notice('吊销后不可恢复，现有客户端将立即失效。', true),
    '确认吊销',
    { danger: true, focus: '#dialog-cancel' },
  );
}

export function showMcpTokenCreated(result, { isView = false } = {}) {
  const record = result.tokenRecord || result;
  const plaintextToken = result.plaintextToken || record.plaintextToken || '';
  const endpoint = result.mcpUrl || procurementMcpData().endpointUrl || `${globalThis.location?.origin || ''}/mcp/procurement`;
  const configSnippet = JSON.stringify(
    {
      mcpServers: {
        'gitpolar-procurement': {
          url: endpoint,
          headers: { Authorization: `Bearer ${plaintextToken}` },
        },
      },
    },
    null,
    2,
  );
  openDialog(
    'mcp-created',
    record,
    isView ? `采购 MCP 令牌：${record.name}` : '采购 MCP 令牌已签发',
    `${notice('该令牌支持随时重复查看与重复复制；关闭弹窗后仍可在列表中直接复制或点击「查看配置」再次打开。')}
    ${detailRows([
      ['令牌名称', esc(record.name)],
      ['绑定账号', `${esc(record.userDisplayName)} (@${esc(record.username)})`],
      ['授权范围', esc((record.scopes || []).join(', '))],
    ])}
    <div class="clone-block"><h3>Bearer 令牌</h3><div class="code-line"><code>${esc(plaintextToken)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制令牌">${icon('copy')}</button></div></div>
    <div class="clone-block"><div class="mcp-pre-head"><h3>MCP 客户端配置示例</h3><button class="button small" type="button" data-dialog="copy-pre">${icon('copy')}复制配置</button></div><pre class="mcp-code-pre">${esc(configSnippet)}</pre></div>`,
  );
}

// ---------------------------------------------------------------------------
// Admin-Only App Unsynced Features & Cross-Developer AI MCP (/mcp/dev-sync)
// ---------------------------------------------------------------------------
const appSyncPriorityMeta = {
  high: ['高优先级', 'red'],
  medium: ['普通', 'blue'],
  low: ['低优先级', ''],
};

function appSyncStatusBadge(status) {
  if (status === 'pending_app') return label('未同步至 App', 'amber');
  if (status === 'in_progress') return label('App 同步开发中', 'blue');
  if (status === 'synced') return label('已同步至 App', 'green');
  return label(status || '未知');
}

function appSyncPriorityBadge(priority) {
  const [text, tone] = appSyncPriorityMeta[priority] || [priority || '普通', ''];
  return label(text, tone);
}

function appSyncScopeLabel(scopeId) {
  const found = (state.data?.mcp?.scopes || []).find((s) => s.id === scopeId);
  return found ? found.label : scopeId;
}

function buildAppSyncAiPrompt(feature) {
  const lines = [
    `请同步实现 Gitpolar 待同步 App 功能 #${feature.id}：「${feature.title}」（模块：${feature.moduleLabel}）`,
    `1. 背景说明：${feature.summary || '见契约说明'}`,
    feature.apiContract ? `2. 后端 API 契约：\n${feature.apiContract}` : '',
    feature.webFiles?.length ? `3. 参考前后端文件：${feature.webFiles.join('、')}` : '',
    feature.appSyncChecklist?.length
      ? `4. App 适配清单：\n${feature.appSyncChecklist.map((item, i) => `   ${i + 1}) ${item}`).join('\n')}`
      : '',
    '5. 开始修改前若已接入 gitpolar-dev-sync MCP 请先调用 dev_sync_claim_feature 认领，验证通过后调用 dev_sync_complete_feature 并同步更新 config/app-sync-backlog.json。',
  ].filter(Boolean);
  return lines.join('\n');
}

function appSyncFeatureRow(feature) {
  const sourceLabel = feature.inRepoBacklog
    ? label('Git 契约清单', 'purple')
    : feature.source === 'mcp'
      ? label('AI MCP 登记', 'blue')
      : label('后台登记');
  const progressMeta =
    feature.status === 'synced'
      ? `已同步${feature.syncedAppVersion ? ` v${esc(feature.syncedAppVersion)}` : ''}${feature.syncedBy ? ` · ${esc(feature.syncedBy)}` : ''}${feature.syncedAt ? ` · ${time(feature.syncedAt)}` : ''}`
      : feature.status === 'in_progress'
        ? `认领开发：<strong>${esc(feature.claimedBy || '进行中')}</strong>${feature.claimedAt ? ` · ${time(feature.claimedAt)}` : ''}`
        : `登记：${esc(feature.addedBy || 'repo')} · 更新于 ${time(feature.updatedAt)}`;
  const quickToggle =
    feature.status === 'synced'
      ? rowAction('app-sync-reopen', feature.id, '重开待同步', `将 ${feature.title} 重新标记为未同步`)
      : rowAction('app-sync-complete', feature.id, '标记已同步', `将 ${feature.title} 标记为已同步至 App`);
  const delBtn = !feature.inRepoBacklog
    ? ` ${rowAction('app-sync-delete', feature.id, '删除', `删除待同步记录 ${feature.title}`, true)}`
    : '';
  return `<tr>
    ${cell('未同步功能', `<div class="item-name"><div><strong>${esc(feature.title)}</strong> <small class="metadata"><code>${esc(feature.id)}</code></small><p class="appsync-summary">${esc(feature.summary || '')}</p>${feature.webFiles?.length ? `<small class="metadata">参考源码：${feature.webFiles.map((f) => `<code>${esc(f)}</code>`).join(' ')}</small>` : ''}</div></div>`, 'lead-cell')}
    ${cell('模块 / 来源', `<div class="mcp-badges">${label(feature.moduleLabel || feature.module, 'blue')} ${appSyncPriorityBadge(feature.priority)} ${sourceLabel}</div>${feature.targetAppVersion ? `<small class="metadata">目标 App：<code>v${esc(feature.targetAppVersion)}</code></small>` : ''}`)}
    ${cell('同步状态', `${appSyncStatusBadge(feature.status)}<small class="metadata">${progressMeta}</small>${feature.syncNote ? `<small class="metadata">备注：${esc(feature.syncNote)}</small>` : ''}`)}
    ${cell('操作', `${rowAction('app-sync-detail', feature.id, '契约与 AI 指令', `查看 ${feature.title} 的 API 契约与 AI 指令`)} ${rowAction('app-sync-edit', feature.id, '编辑', `编辑 ${feature.title}`)} ${quickToggle}${delBtn}`, 'action-cell')}
  </tr>`;
}

function appSyncTokenRow(row) {
  const status = !row.enabled ? label('已停用', 'red') : row.expired ? label('已过期', 'red') : label('有效', 'green');
  const scopeBadges = `<div class="mcp-badges">${(row.scopes || []).map((id) => label(appSyncScopeLabel(id))).join('')}</div>`;
  const toggle = row.enabled
    ? rowAction('app-sync-token-toggle', row.id, '停用', `停用研发同步令牌 ${row.name}`, true)
    : rowAction('app-sync-token-toggle', row.id, '启用', `启用研发同步令牌 ${row.name}`);
  const tokenLine = row.plaintextToken
    ? `<div class="code-line mcp-inline-token"><code>${esc(row.plaintextToken)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制研发同步令牌 ${esc(row.name)}">${icon('copy')}</button></div>`
    : `<small class="metadata"><code>${esc(row.tokenPrefix)}</code> · 旧版未存明文</small>`;
  const viewOrRegen = row.plaintextToken
    ? rowAction('app-sync-token-view', row.id, '查看配置', `查看研发同步令牌 ${row.name} 的明文与客户端配置`)
    : rowAction('app-sync-token-regenerate', row.id, '重置明文', `重新生成研发同步令牌 ${row.name} 的可重复查看明文`);
  return `<tr>
    ${cell('令牌', `<div class="item-name"><div><strong>${esc(row.name)}</strong><small class="metadata">${row.expiresAt ? `到期 ${time(row.expiresAt)}` : '长期有效'}</small>${tokenLine}</div></div>`, 'lead-cell')}
    ${cell('绑定开发者', `<div><strong>${esc(row.userDisplayName)}</strong> <small class="metadata">@${esc(row.username)}</small></div>`)}
    ${cell('授权范围', scopeBadges)}
    ${cell('状态 / 最近使用', `${status}<small class="metadata">${row.lastUsedAt ? `${time(row.lastUsedAt)}${row.lastUsedIp ? ` · ${esc(row.lastUsedIp)}` : ''}` : '未使用'}</small>`)}
    ${cell('操作', `${viewOrRegen} ${toggle} ${rowAction('app-sync-token-delete', row.id, '吊销', `吊销研发同步令牌 ${row.name}`, true)}`, 'action-cell')}
  </tr>`;
}

export function renderAppSync(data) {
  const page = getPage();
  if (!page) return;
  const summary = data.summary || {};
  const allFeatures = data.features || [];
  const filterMode = state.appSyncStatusFilter || 'unsynced';
  const filtered = allFeatures.filter((item) => {
    if (filterMode === 'unsynced') return item.status !== 'synced';
    if (filterMode === 'synced') return item.status === 'synced';
    return true;
  });
  const mcp = data.mcp || {};
  const tokens = mcp.tokens || [];
  const audit = mcp.recentAudit || [];
  const endpointUrl = mcp.endpointUrl || `${globalThis.location?.origin || ''}/mcp/dev-sync`;
  const metrics = [
    { symbol: 'warning', name: '未同步至 App', value: summary.pendingCount ?? 0, note: '等待开发者 AI 认领同步' },
    { symbol: 'terminal', name: 'App 同步开发中', value: summary.inProgressCount ?? 0, note: '已由开发者 AI 认领锁定' },
    {
      symbol: 'check-circle',
      name: '已同步至 App',
      value: summary.syncedCount ?? 0,
      note: summary.currentAndroidVersion ? `当前线上 APK：v${summary.currentAndroidVersion}` : '尚无 APK 版本信息',
    },
  ];

  page.innerHTML = `<div class="stack">
    <div class="metrics">${metrics.map(metric).join('')}</div>
    <section class="panel list-panel" aria-labelledby="appsync-list-title">
      <div class="list-toolbar">
        <div>
          <h2 id="appsync-list-title">${icon('terminal')}网页端已上线 · App 待同步功能清单<span class="quantity">${count(filtered.length)}</span></h2>
          <p class="input-hint">本页面<strong>仅对站点管理员可见</strong>。清单由仓库 <code>config/app-sync-backlog.json</code> 与线上研发同步 MCP（<code>/mcp/dev-sync</code>）自动汇聚，脱离任何个人电脑本机 <code>.md</code>。</p>
        </div>
        <div class="appsync-filter-tabs" role="tablist" aria-label="按同步状态筛选">
          <button type="button" class="duty-team-tab" data-action="app-sync-filter" data-filter="unsynced" aria-selected="${String(filterMode === 'unsynced')}">未同步 / 开发中 <span class="quantity">${count(summary.unsyncedCount ?? 0)}</span></button>
          <button type="button" class="duty-team-tab" data-action="app-sync-filter" data-filter="all" aria-selected="${String(filterMode === 'all')}">全部 <span class="quantity">${count(summary.totalCount ?? allFeatures.length)}</span></button>
          <button type="button" class="duty-team-tab" data-action="app-sync-filter" data-filter="synced" aria-selected="${String(filterMode === 'synced')}">已同步 <span class="quantity">${count(summary.syncedCount ?? 0)}</span></button>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="App 待同步功能列表"><thead><tr><th>未同步功能</th><th>模块 / 来源</th><th>同步状态</th><th>操作</th></tr></thead><tbody>${filtered.length ? filtered.map(appSyncFeatureRow).join('') : `<tr><td colspan="4"><div class="state-panel"><h2>${filterMode === 'unsynced' ? '当前没有未同步至 App 的功能' : '暂无记录'}</h2><p>${filterMode === 'unsynced' ? '所有网页端功能均已与 App 同步。' : '点击右上角「登记未同步功能」可手动补充待同步项。'}</p></div></td></tr>`}</tbody></table></div>
    </section>

    <section class="panel list-panel" aria-labelledby="appsync-mcp-title">
      <div class="list-toolbar">
        <div>
          <h2 id="appsync-mcp-title">${icon('server')}跨开发者 AI 远程协同端点（<code>/mcp/dev-sync</code>）<span class="quantity">${count(tokens.length)}</span></h2>
          <p class="input-hint">配合仓库根目录已提交的 <code>AGENTS.md</code> / <code>CLAUDE.md</code> / <code>.cursor/rules/app-sync.mdc</code>：为团队每位开发者的 AI 客户端（Codex / Claude Code / Cursor / Antigravity）签发一枚专用令牌（<code>gpd_mcp_</code>）后，任何开发者的 AI 都会自动查询未同步项、认领防撞车并按 API 契约主动补齐 App 功能。</p>
          <div class="code-line"><code>${esc(endpointUrl)}</code><button class="icon-button" type="button" data-action="copy" aria-label="复制研发同步 MCP 端点地址">${icon('copy')}</button></div>
        </div>
      </div>
      <div class="table-wrap"><table class="records" aria-label="研发同步 MCP 令牌列表"><thead><tr><th>令牌</th><th>绑定开发者</th><th>授权范围</th><th>状态 / 最近使用</th><th>操作</th></tr></thead><tbody>${tokens.length ? tokens.map(appSyncTokenRow).join('') : `<tr><td colspan="5"><div class="state-panel"><h2>尚未签发研发同步 MCP 令牌</h2><p>点击右上角「签发研发 MCP 令牌」即可为不同开发者的 AI 生成专属接入配置；未配置令牌的开发者 AI 也会通过仓库内 <code>AGENTS.md</code> 自动读取 <code>config/app-sync-backlog.json</code>。</p></div></td></tr>`}</tbody></table></div>
    </section>

    ${
      audit.length
        ? `<section class="panel list-panel" aria-labelledby="appsync-audit-title">
      <div class="list-toolbar"><h2 id="appsync-audit-title">${icon('shield')}最近 AI 协同调用记录<span class="quantity">${count(audit.length)}</span></h2></div>
      <div class="table-wrap"><table class="records" aria-label="研发同步 MCP 调用审计"><thead><tr><th>时间</th><th>令牌</th><th>开发者</th><th>方法 / 工具</th><th>结果</th><th>来源 IP</th></tr></thead><tbody>${audit
        .map(
          (item) => `<tr>
        ${cell('时间', time(item.createdAt))}
        ${cell('令牌', `<strong>${esc(item.tokenName)}</strong> <small class="metadata"><code>${esc(item.tokenPrefix)}</code></small>`)}
        ${cell('开发者', esc(item.userDisplayName || `账号 ${item.userId}`))}
        ${cell('方法 / 工具', `<code>${esc(item.toolName || item.method)}</code><small class="metadata">${esc(item.detail || '')}</small>`)}
        ${cell('结果', item.status === 'ok' ? label('通过', 'green') : label(item.status === 'denied' ? '已拒绝' : '错误', 'red'))}
        ${cell('来源 IP', `<code>${esc(item.ip || '—')}</code>`)}
      </tr>`,
        )
        .join('')}</tbody></table></div>
    </section>`
        : ''
    }
  </div>`;
}

export function showAppSyncFeatureDetail(feature) {
  const promptText = buildAppSyncAiPrompt(feature);
  const checklistHtml = feature.appSyncChecklist?.length
    ? `<ul class="appsync-checklist">${feature.appSyncChecklist.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>`
    : '<span class="subtle">未填写具体检查项</span>';
  const filesHtml = feature.webFiles?.length ? feature.webFiles.map((f) => `<code>${esc(f)}</code>`).join(' ') : '—';
  openDialog(
    'app-sync-view',
    feature,
    `${feature.title} (#${feature.id})`,
    `
    ${detailRows([
      ['同步状态', appSyncStatusBadge(feature.status)],
      ['模块 / 优先级', `${label(feature.moduleLabel || feature.module, 'blue')} ${appSyncPriorityBadge(feature.priority)}`],
      [
        '目标 / 已同步版本',
        `目标 <code>${esc(feature.targetAppVersion ? `v${feature.targetAppVersion}` : '待定')}</code> · 已同步 <code>${esc(feature.syncedAppVersion ? `v${feature.syncedAppVersion}` : '尚未同步')}</code>`,
      ],
      ['参考网页端与后端源码', filesHtml],
      ['App 端同步检查项', checklistHtml],
    ])}
    ${feature.apiContract ? `<div class="clone-block"><h3>后端 API 与字段契约</h3><pre class="mcp-code-pre">${esc(feature.apiContract)}</pre></div>` : ''}
    <div class="clone-block"><h3>一键复制给任意开发者 AI 的执行指令</h3><div class="code-line"><code class="appsync-prompt-code">${esc(promptText)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制 AI 同步指令">${icon('copy')}</button></div></div>
  `,
  );
}

function appSyncFeatureFormFields(feature = null) {
  const isEdit = Boolean(feature);
  return `
    ${isEdit ? '' : `<label class="field" for="as-id">功能标识 ID<span class="optional">（选填，小写字母/数字/连字符，如 exam-entry-window）</span><input id="as-id" name="id" type="text" maxlength="80" pattern="[a-z0-9][a-z0-9._\\-]{1,79}" placeholder="留空将自动生成"></label>`}
    <label class="field" for="as-title">功能名称<input id="as-title" name="title" type="text" required maxlength="160" value="${esc(feature?.title || '')}" placeholder="例如：发布考试准入时间段与硬截止强制收卷"></label>
    <div class="appsync-dialog-grid">
      <label class="field" for="as-module">模块标识<input id="as-module" name="module" type="text" maxlength="64" value="${esc(feature?.module || 'exams')}" placeholder="如 exams / procurement"></label>
      <label class="field" for="as-module-label">模块中文名称<input id="as-module-label" name="moduleLabel" type="text" maxlength="64" value="${esc(feature?.moduleLabel || '在线考试')}" placeholder="如 在线考试"></label>
    </div>
    <div class="appsync-dialog-grid">
      <label class="field" for="as-status">同步状态<select id="as-status" name="status">
        <option value="pending_app"${!feature || feature.status === 'pending_app' ? ' selected' : ''}>未同步至 App</option>
        <option value="in_progress"${feature?.status === 'in_progress' ? ' selected' : ''}>App 同步开发中</option>
        <option value="synced"${feature?.status === 'synced' ? ' selected' : ''}>已同步至 App</option>
      </select></label>
      <label class="field" for="as-priority">优先级<select id="as-priority" name="priority">
        <option value="high"${feature?.priority === 'high' ? ' selected' : ''}>高优先级</option>
        <option value="medium"${!feature || feature.priority === 'medium' ? ' selected' : ''}>普通</option>
        <option value="low"${feature?.priority === 'low' ? ' selected' : ''}>低优先级</option>
      </select></label>
    </div>
    <div class="appsync-dialog-grid">
      <label class="field" for="as-target-ver">计划同步 App 版本<span class="optional">（选填）</span><input id="as-target-ver" name="targetAppVersion" type="text" maxlength="40" value="${esc(feature?.targetAppVersion || '')}" placeholder="如 1.0.7"></label>
      ${isEdit ? `<label class="field" for="as-claimed-by">认领人 / 备注版本<span class="optional">（选填）</span><input id="as-claimed-by" name="claimedBy" type="text" maxlength="80" value="${esc(feature?.claimedBy || '')}" placeholder="认领开发者或 AI"></label>` : `<label class="field" for="as-web-note">网页端上线备注<span class="optional">（选填）</span><input id="as-web-note" name="webVersionNote" type="text" maxlength="240" value="" placeholder="如 Web 已上线"></label>`}
    </div>
    <label class="field" for="as-summary">未同步说明与当前隔离边界<textarea id="as-summary" name="summary" class="batch-textarea appsync-textarea-md" maxlength="4000" placeholder="说明网页端改了什么、当前对 App 做了什么临时屏蔽或哪些端尚未对接">${esc(feature?.summary || '')}</textarea></label>
    <label class="field" for="as-contract">后端 API 与字段契约<span class="optional">（供其他开发者的 AI 直接对照实现）</span><textarea id="as-contract" name="apiContract" class="batch-textarea appsync-textarea-lg" maxlength="12000" placeholder="列出接口路径、请求体参数、返回字段及状态码规则">${esc(feature?.apiContract || '')}</textarea></label>
    <label class="field" for="as-files">参考前后端文件路径<span class="optional">（每行一个相对路径）</span><textarea id="as-files" name="webFiles" class="batch-textarea appsync-textarea-sm" placeholder="backend/exams.mjs&#10;exams/app.js">${esc((feature?.webFiles || []).join('\n'))}</textarea></label>
    <label class="field" for="as-checklist">App 端适配检查清单<span class="optional">（每行一项）</span><textarea id="as-checklist" name="appSyncChecklist" class="batch-textarea appsync-textarea-md" placeholder="适配移动端布局&#10;移除 GitpolarAndroid UA 临时限制">${esc((feature?.appSyncChecklist || []).join('\n'))}</textarea></label>
  `;
}

export function showCreateAppSyncFeature() {
  openDialog(
    'app-sync-create',
    null,
    '登记网页端未同步至 App 的功能',
    appSyncFeatureFormFields(null),
    '保存登记',
    { focus: '#as-title' },
  );
}

export function showEditAppSyncFeature(feature) {
  openDialog(
    'app-sync-edit',
    feature,
    `编辑待同步功能 · ${feature.title}`,
    appSyncFeatureFormFields(feature),
    '保存更改',
    { focus: '#as-title' },
  );
}

export function showCompleteAppSyncFeature(feature) {
  openDialog(
    'app-sync-complete',
    feature,
    `标记「${feature.title}」已同步至 App`,
    `
    <label class="field" for="as-synced-ver">已包含该功能的 App 版本号<span class="optional">（选填）</span><input id="as-synced-ver" name="syncedAppVersion" type="text" maxlength="40" value="${esc(feature.syncedAppVersion || feature.targetAppVersion || state.data?.summary?.currentAndroidVersion || '')}" placeholder="如 1.0.7"></label>
    <label class="field" for="as-sync-note">同步说明<span class="optional">（选填）</span><input id="as-sync-note" name="syncNote" type="text" maxlength="1000" value="${esc(feature.syncNote || '')}" placeholder="如 已完成 Android WebView 适配并移除 UA 屏蔽"></label>
  `,
    '确认已同步',
    { focus: '#as-synced-ver' },
  );
}

export function showReopenAppSyncFeature(feature) {
  openDialog(
    'app-sync-reopen',
    feature,
    `重新将「${feature.title}」标记为未同步？`,
    notice('确认后该功能将重新回到待同步队列，管理后台与跨开发者 AI 均会收到待同步提示。'),
    '确认重开',
    { focus: '#dialog-cancel' },
  );
}

export function showDeleteAppSyncFeature(feature) {
  openDialog(
    'app-sync-delete',
    feature,
    `删除待同步记录「${feature.title}」？`,
    notice('删除后不可恢复。', true),
    '确认删除',
    { danger: true, focus: '#dialog-cancel' },
  );
}

export function showCreateAppSyncToken() {
  const users = state.data?.mcp?.users || [];
  const scopes = state.data?.mcp?.scopes || [];
  const options = users
    .map(
      (u) =>
        `<option value="${u.id}">${esc(u.name)} (@${esc(u.username)}) [${u.role === 'admin' ? '管理员' : '团队成员'}]</option>`,
    )
    .join('');
  const scopeChecks = `<div class="field">授权范围<div class="mcp-check-grid">${scopes
    .map(
      (scope) => `<label class="mcp-check-item">
    <input type="checkbox" name="scopes" value="${esc(scope.id)}" checked>
    <span><strong>${esc(scope.label)}</strong> <code>${esc(scope.id)}</code><small>${esc(scope.description)}</small></span>
  </label>`,
    )
    .join('')}</div></div>`;
  openDialog(
    'app-sync-token-create',
    null,
    '签发跨开发者 AI 研发同步令牌',
    `
    <label class="field" for="as-token-name">令牌名称<input id="as-token-name" name="name" type="text" required maxlength="100" placeholder="例如：队友小鹿 Claude Code / Codex"></label>
    <label class="field" for="as-token-user">绑定团队开发者账号<select id="as-token-user" name="userId" required>${options}</select><span class="input-hint">专用令牌前缀为 <code>gpd_mcp_</code>，物理隔离，仅可访问 <code>/mcp/dev-sync</code>，绝不可用于 Git 仓库读写或管理后台。</span></label>
    ${scopeChecks}
    <label class="field" for="as-token-days">有效期天数<span class="optional">（选填，留空为长期有效，1–3650）</span><input id="as-token-days" name="expiresInDays" type="number" min="1" max="3650" placeholder="例如 180"></label>
  `,
    '签发令牌',
    { focus: '#as-token-name' },
  );
}

export function showToggleAppSyncToken(row) {
  const action = row.enabled ? '停用' : '启用';
  openDialog(
    'app-sync-token-toggle',
    row,
    `${action}研发同步令牌「${row.name}」？`,
    notice(
      row.enabled
        ? '停用后使用该令牌的 AI 客户端调用 /mcp/dev-sync 将立即返回 401。'
        : '启用后该令牌可继续调用 /mcp/dev-sync。',
    ),
    `确认${action}`,
    { danger: row.enabled, focus: '#dialog-cancel' },
  );
}

export function showDeleteAppSyncToken(row) {
  openDialog(
    'app-sync-token-delete',
    row,
    `吊销研发同步令牌「${row.name}」？`,
    notice('吊销后不可恢复，对应开发者的 AI 客户端需重新配置新令牌。', true),
    '确认吊销',
    { danger: true, focus: '#dialog-cancel' },
  );
}

export function showAppSyncTokenCreated(result, { isView = false } = {}) {
  const record = result.tokenRecord || result;
  const plaintextToken = result.plaintextToken || record.plaintextToken || '';
  const endpoint = result.mcpUrl || state.data?.mcp?.endpointUrl || `${globalThis.location?.origin || ''}/mcp/dev-sync`;
  const configSnippet = JSON.stringify(
    {
      mcpServers: {
        'gitpolar-dev-sync': {
          url: endpoint,
          headers: { Authorization: `Bearer ${plaintextToken}` },
        },
      },
    },
    null,
    2,
  );
  openDialog(
    'app-sync-token-created',
    record,
    isView ? `研发同步 MCP 令牌：${record.name}` : '研发同步 MCP 令牌已签发',
    `${notice('该令牌支持随时重复查看与重复复制；可随时复制发给对应开发者填入其 AI 客户端（Codex / Claude Code / Cursor / Antigravity）的 MCP 配置中。')}
    ${detailRows([
      ['令牌名称', esc(record.name)],
      ['绑定开发者', `${esc(record.userDisplayName)} (@${esc(record.username)})`],
      ['授权范围', esc((record.scopes || []).join(', '))],
    ])}
    <div class="clone-block"><h3>Bearer 令牌</h3><div class="code-line"><code>${esc(plaintextToken)}</code><button class="icon-button" type="button" data-dialog="copy" aria-label="复制令牌">${icon('copy')}</button></div></div>
    <div class="clone-block"><div class="mcp-pre-head"><h3>AI 客户端 MCP 配置（Codex / Claude Code / Cursor / Antigravity 通用）</h3><button class="button small" type="button" data-dialog="copy-pre">${icon('copy')}复制配置</button></div><pre class="mcp-code-pre">${esc(configSnippet)}</pre></div>`,
  );
}

function showRegenerateMcpTokenDialog(kind, row, typeLabel) {
  openDialog(
    kind,
    row,
    `重新生成${typeLabel}「${row.name}」的明文密钥？`,
    notice('确认后将保留当前令牌的名称、绑定成员与授权范围，生成并保存可随时重复查看与复制的新明文令牌；旧令牌密钥将立即失效。', true),
    '确认重新生成',
    { danger: true, focus: '#dialog-cancel' },
  );
}

export function handleIntegrationPageAction(action, id, button) {
  const findRow = (rows) => (rows || []).find((row) => String(row.id) === String(id));
  switch (action) {
    case 'user-mcp-view': {
      const row = findRow(workspaceMcpData().tokens);
      if (row) showUserMcpTokenCreated({ tokenRecord: row, plaintextToken: row.plaintextToken }, { isView: true });
      return true;
    }
    case 'user-mcp-regenerate': {
      const row = findRow(workspaceMcpData().tokens);
      if (row) showRegenerateMcpTokenDialog('user-mcp-regenerate', row, '全功能 MCP 令牌');
      return true;
    }
    case 'user-mcp-edit': {
      const row = findRow(workspaceMcpData().tokens);
      if (row) showEditUserMcpToken(row);
      return true;
    }
    case 'user-mcp-toggle': {
      const row = findRow(workspaceMcpData().tokens);
      if (row) showToggleUserMcpToken(row);
      return true;
    }
    case 'user-mcp-delete': {
      const row = findRow(workspaceMcpData().tokens);
      if (row) showDeleteUserMcpToken(row);
      return true;
    }
    case 'mcp-view': {
      const row = findRow(procurementMcpData().tokens);
      if (row) showMcpTokenCreated({ tokenRecord: row, plaintextToken: row.plaintextToken }, { isView: true });
      return true;
    }
    case 'mcp-regenerate': {
      const row = findRow(procurementMcpData().tokens);
      if (row) showRegenerateMcpTokenDialog('mcp-regenerate', row, '采购 MCP 令牌');
      return true;
    }
    case 'mcp-edit': {
      const row = findRow(procurementMcpData().tokens);
      if (row) showEditMcpToken(row);
      return true;
    }
    case 'mcp-toggle': {
      const row = findRow(procurementMcpData().tokens);
      if (row) showToggleMcpToken(row);
      return true;
    }
    case 'mcp-delete': {
      const row = findRow(procurementMcpData().tokens);
      if (row) showDeleteMcpToken(row);
      return true;
    }
    case 'app-sync-filter':
      state.appSyncStatusFilter = button.dataset.filter || 'unsynced';
      if (state.section === 'app-sync' && state.data) renderAppSync(state.data);
      return true;
    case 'app-sync-detail': {
      const feat = findRow(state.data?.features);
      if (feat) showAppSyncFeatureDetail(feat);
      return true;
    }
    case 'app-sync-edit': {
      const feat = findRow(state.data?.features);
      if (feat) showEditAppSyncFeature(feat);
      return true;
    }
    case 'app-sync-complete': {
      const feat = findRow(state.data?.features);
      if (feat) showCompleteAppSyncFeature(feat);
      return true;
    }
    case 'app-sync-reopen': {
      const feat = findRow(state.data?.features);
      if (feat) showReopenAppSyncFeature(feat);
      return true;
    }
    case 'app-sync-delete': {
      const feat = findRow(state.data?.features);
      if (feat) showDeleteAppSyncFeature(feat);
      return true;
    }
    case 'app-sync-token-view': {
      const row = findRow(state.data?.mcp?.tokens);
      if (row) showAppSyncTokenCreated({ tokenRecord: row, plaintextToken: row.plaintextToken }, { isView: true });
      return true;
    }
    case 'app-sync-token-regenerate': {
      const row = findRow(state.data?.mcp?.tokens);
      if (row) showRegenerateMcpTokenDialog('app-sync-token-regenerate', row, '研发同步 MCP 令牌');
      return true;
    }
    case 'app-sync-token-toggle': {
      const row = findRow(state.data?.mcp?.tokens);
      if (row) showToggleAppSyncToken(row);
      return true;
    }
    case 'app-sync-token-delete': {
      const row = findRow(state.data?.mcp?.tokens);
      if (row) showDeleteAppSyncToken(row);
      return true;
    }
    default:
      return false;
  }
}

export function handleIntegrationDialogResult(kind, result) {
  const plaintext = result?.plaintextToken || result?.tokenRecord?.plaintextToken;
  if (!plaintext) return;
  if (kind === 'user-mcp-create' || kind === 'user-mcp-regenerate') showUserMcpTokenCreated(result);
  else if (kind === 'mcp-create' || kind === 'mcp-regenerate') showMcpTokenCreated(result);
  else if (kind === 'app-sync-token-create' || kind === 'app-sync-token-regenerate') showAppSyncTokenCreated(result);
}

export function buildIntegrationDialogRequest(kind, record, values) {
  switch (kind) {
    case 'user-mcp-create': {
      const scopes = values.getAll('scopes');
      const daysRaw = String(values.get('expiresInDays') || '').trim();
      const payload = {
        userId: Number(values.get('userId')),
        name: String(values.get('name') || '').trim(),
        scopes,
      };
      if (daysRaw) payload.expiresInDays = Number(daysRaw);
      return {
        path: '/api/admin/user-mcp-tokens',
        options: { method: 'POST', body: payload },
        success: '已签发全功能工作区 MCP 令牌。',
      };
    }
    case 'user-mcp-edit':
      return {
        path: `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: {
          method: 'PATCH',
          body: { name: String(values.get('name') || '').trim(), scopes: values.getAll('scopes') },
        },
        success: '已更新全功能 MCP 令牌权限。',
      };
    case 'user-mcp-regenerate':
      return {
        path: `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { regenerateToken: true } },
        success: '已重新生成可重复查看的全功能 MCP 令牌。',
      };
    case 'user-mcp-toggle':
      return {
        path: `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { enabled: !record.enabled } },
        success: record.enabled ? '已停用全功能 MCP 令牌。' : '已启用全功能 MCP 令牌。',
      };
    case 'user-mcp-delete':
      return {
        path: `/api/admin/user-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'DELETE' },
        success: '已吊销全功能 MCP 令牌。',
      };
    case 'mcp-create': {
      const scopes = values.getAll('scopes');
      const teamIds = values.getAll('teamIds');
      const daysRaw = String(values.get('expiresInDays') || '').trim();
      const payload = {
        userId: Number(values.get('userId')),
        name: String(values.get('name') || '').trim(),
        scopes,
        teamIds,
      };
      if (daysRaw) payload.expiresInDays = Number(daysRaw);
      return {
        path: '/api/admin/procurement-mcp-tokens',
        options: { method: 'POST', body: payload },
        success: '已签发采购 MCP 令牌。',
      };
    }
    case 'mcp-edit':
      return {
        path: `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: {
          method: 'PATCH',
          body: {
            name: String(values.get('name') || '').trim(),
            scopes: values.getAll('scopes'),
            teamIds: values.getAll('teamIds'),
          },
        },
        success: '已更新采购 MCP 令牌权限。',
      };
    case 'mcp-regenerate':
      return {
        path: `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { regenerateToken: true } },
        success: '已重新生成可重复查看的采购 MCP 令牌。',
      };
    case 'mcp-toggle':
      return {
        path: `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { enabled: !record.enabled } },
        success: record.enabled ? '已停用采购 MCP 令牌。' : '已启用采购 MCP 令牌。',
      };
    case 'mcp-delete':
      return {
        path: `/api/admin/procurement-mcp-tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'DELETE' },
        success: '已吊销采购 MCP 令牌。',
      };
    case 'app-sync-create': {
      const payload = {
        title: String(values.get('title') || '').trim(),
        module: String(values.get('module') || 'general').trim(),
        moduleLabel: String(values.get('moduleLabel') || '').trim(),
        status: String(values.get('status') || 'pending_app').trim(),
        priority: String(values.get('priority') || 'medium').trim(),
        targetAppVersion: String(values.get('targetAppVersion') || '').trim(),
        webVersionNote: String(values.get('webVersionNote') || '').trim(),
        summary: String(values.get('summary') || '').trim(),
        apiContract: String(values.get('apiContract') || '').trim(),
        webFiles: String(values.get('webFiles') || ''),
        appSyncChecklist: String(values.get('appSyncChecklist') || ''),
      };
      const rawId = String(values.get('id') || '').trim();
      if (rawId) payload.id = rawId;
      return {
        path: '/api/admin/app-sync/features',
        options: { method: 'POST', body: payload },
        success: '已登记 App 待同步功能。',
      };
    }
    case 'app-sync-edit':
      return {
        path: `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`,
        options: {
          method: 'PATCH',
          body: {
            title: String(values.get('title') || '').trim(),
            module: String(values.get('module') || 'general').trim(),
            moduleLabel: String(values.get('moduleLabel') || '').trim(),
            status: String(values.get('status') || record.status).trim(),
            priority: String(values.get('priority') || record.priority).trim(),
            targetAppVersion: String(values.get('targetAppVersion') || '').trim(),
            claimedBy: String(values.get('claimedBy') || '').trim(),
            summary: String(values.get('summary') || '').trim(),
            apiContract: String(values.get('apiContract') || '').trim(),
            webFiles: String(values.get('webFiles') || ''),
            appSyncChecklist: String(values.get('appSyncChecklist') || ''),
          },
        },
        success: '已保存待同步功能契约与状态。',
      };
    case 'app-sync-complete':
      return {
        path: `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`,
        options: {
          method: 'PATCH',
          body: {
            status: 'synced',
            syncedAppVersion: String(values.get('syncedAppVersion') || '').trim(),
            syncNote: String(values.get('syncNote') || '').trim(),
          },
        },
        success: '已标记为同步至 App。',
      };
    case 'app-sync-reopen':
      return {
        path: `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { status: 'pending_app' } },
        success: '已重新标记为未同步至 App。',
      };
    case 'app-sync-delete':
      return {
        path: `/api/admin/app-sync/features/${encodeURIComponent(record.id)}`,
        options: { method: 'DELETE' },
        success: '已删除待同步记录。',
      };
    case 'app-sync-token-create': {
      const scopes = values.getAll('scopes');
      const daysRaw = String(values.get('expiresInDays') || '').trim();
      const payload = {
        userId: Number(values.get('userId')),
        name: String(values.get('name') || '').trim(),
        scopes,
      };
      if (daysRaw) payload.expiresInDays = Number(daysRaw);
      return {
        path: '/api/admin/app-sync/tokens',
        options: { method: 'POST', body: payload },
        success: '已签发研发同步 MCP 令牌。',
      };
    }
    case 'app-sync-token-regenerate':
      return {
        path: `/api/admin/app-sync/tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { regenerateToken: true } },
        success: '已重新生成可重复查看的研发同步 MCP 令牌。',
      };
    case 'app-sync-token-toggle':
      return {
        path: `/api/admin/app-sync/tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'PATCH', body: { enabled: !record.enabled } },
        success: record.enabled ? '已停用研发同步 MCP 令牌。' : '已启用研发同步 MCP 令牌。',
      };
    case 'app-sync-token-delete':
      return {
        path: `/api/admin/app-sync/tokens/${encodeURIComponent(record.id)}`,
        options: { method: 'DELETE' },
        success: '已吊销研发同步 MCP 令牌。',
      };
    default:
      return null;
  }
}
