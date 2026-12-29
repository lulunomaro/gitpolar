/**
 * Standalone Settings center: Appearance, Personal MCP, Developer PATs, Auto-Approval,
 * Notification Preferences, and Android App & Dock controls.
 * All Android bridge capability checks delegate to ../core/android-bridge.js;
 * all clipboard copy actions delegate to ../core/clipboard.js; zero inline style attributes.
 */

import {
  getAndroidBridgeInfo,
  openAndroidBatteryOrKeepAliveSettings,
  openAndroidNotificationSettings,
  sendAndroidTestNotification,
  setAndroidBgPushEnabled,
  setAndroidDockEnabled,
  triggerAndroidUpdateCheck,
} from '../core/android-bridge.js';
import { copyWithFeedback } from '../core/clipboard.js';
import { canTeam, empty, panel } from './cache.js';

function getEnvRefs(env = {}) {
  const win = env.window !== undefined ? env.window : globalThis.window;
  const doc = env.document !== undefined ? env.document : globalThis.document;
  const loc = env.location !== undefined ? env.location : globalThis.location;
  const nav = env.navigator !== undefined ? env.navigator : globalThis.navigator;
  const appearance = env.appearance !== undefined ? env.appearance : win?.GitpolarAppearance;
  const collab = env.collab !== undefined ? env.collab : win?.GitpolarCollab;
  return { win, doc, loc, nav, appearance, collab };
}

function copyTokenText(text, buttonEl, c, toastMessage, { win, doc, nav }) {
  return copyWithFeedback(text, {
    buttonEl,
    doneHtml: `${c.icon('check-circle')}已复制`,
    durationMs: 1600,
    onResult: (copied) =>
      c.notify(copied ? toastMessage : '当前环境限制了剪贴板自动写入，请选中文本后按 Ctrl+C 复制。'),
    win,
    doc,
    nav,
  });
}

function dockToggleRow(c, info) {
  if (!info) {
    return `<div class="gh-aa-rule" data-setting="android-dock"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>显示底部悬浮 Dock 栏（关闭可隐藏）</h3><span class="gh-aa-badge is-scope">Android 客户端专属</span></div><p class="gh-aa-rule-desc">控制 Android 客户端底部的液态玻璃悬浮导航栏，关闭即可彻底隐藏 Dock 栏并释放页面底部空间。当前处于网页浏览器环境，请在手机客户端打开「设置 → 外观设置」切换。</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="true" class="gh-switch" data-gh-action="app-toggle-dock" data-web-only="true"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">仅客户端</span></button></div></div>`;
  }
  const dockEnabled = info.dockEnabled !== false;
  const needsUpgrade = Boolean(info.legacyBridge) || !info.capabilities?.dockToggle;
  return `<div class="gh-aa-rule ${dockEnabled ? 'is-enabled' : ''}" data-setting="android-dock"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>显示底部悬浮 Dock 栏（关闭即可隐藏）</h3><span class="gh-aa-badge is-scope">Android 客户端</span></div><p class="gh-aa-rule-desc">控制屏幕底部的悬浮液态玻璃导航栏。关闭后将彻底隐藏底部 Dock 栏并释放网页底部空间，可随时从左侧导航栏最下方「设置 → 外观设置」重新开启。${needsUpgrade ? '（当前客户端版本较旧，请先点击右侧升级至最新版后即可隐藏 Dock 栏）' : ''}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${dockEnabled ? 'true' : 'false'}" class="gh-switch ${dockEnabled ? 'is-on' : ''}" data-gh-action="app-toggle-dock"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${dockEnabled ? '已显示' : '已隐藏'}</span></button>${needsUpgrade ? `<button type="button" class="button small" data-gh-action="app-check-update">${c.icon('sync')}升级客户端</button>` : ''}</div></div>`;
}

function appSettingsPanel(c, refs) {
  const info = getAndroidBridgeInfo(refs.win, refs.nav);
  if (!info) {
    return `<h1 class="gh-settings-title">应用与 Dock 栏</h1><p class="gh-aa-intro">底部悬浮 Dock 栏与后台实时通知设置仅在 Gitpolar Android 客户端内生效。</p><section class="gh-box gh-token-card"><p class="gh-aa-rule-desc">当前处于网页浏览器环境。你可下载并安装 Android 客户端，在客户端「设置」中自由开启或关闭底部悬浮 Dock 栏。</p><div><a class="button primary" href="/app/">${c.icon('download')}前往 Android 客户端下载页</a></div></section>`;
  }
  const version = c.escape(info.versionName || '—');
  const pushStatus = c.escape(info.pushStatus || '未启用');
  const bgEnabled = Boolean(info.bgPushEnabled);
  const notifOk = Boolean(info.notificationsEnabled);
  return `<h1 class="gh-settings-title">应用与 Dock 栏</h1><p class="gh-aa-intro">管理 Gitpolar Android 客户端（v${version}）的底部悬浮 Dock 栏、后台实时通知与线上更新。</p><section class="gh-box gh-aa-group"><div class="gh-aa-rule-list">${dockToggleRow(c, info)}<div class="gh-aa-rule ${bgEnabled ? 'is-enabled' : ''}"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>后台实时通知</h3><span class="gh-aa-badge ${info.pushConnected ? 'is-role' : 'is-pending'}">v${version}</span></div><p class="gh-aa-rule-desc">${pushStatus}${notifOk ? '' : '（请在系统设置中开启通知权限）'}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${bgEnabled ? 'true' : 'false'}" aria-pressed="${bgEnabled ? 'true' : 'false'}" class="gh-switch ${bgEnabled ? 'is-on' : ''}" data-gh-action="app-toggle-push"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${bgEnabled ? '已开启' : '已关闭'}</span></button></div></div></div></section><section class="gh-box gh-app-settings-actions"><button type="button" class="button" data-gh-action="app-check-update">${c.icon('sync')}检查线上更新</button><button type="button" class="button" data-gh-action="app-test-notify">${c.icon('inbox')}发送测试通知</button><button type="button" class="button" data-gh-action="app-open-notify-settings">${c.icon('gear')}通知权限与角标设置</button><button type="button" class="button" data-gh-action="app-open-keepalive">${c.icon('shield-check')}自启动与后台保活</button></section>`;
}

function appearanceSettings(c, refs) {
  const mode = refs.appearance?.current || { preset: 'github', colorMode: 'light' };
  const appInfo = getAndroidBridgeInfo(refs.win, refs.nav);
  return `<h1 class="gh-settings-title">外观设置</h1><h2 class="gh-setting-section">界面预设</h2><div class="gh-preset-options">${[
    ['workspace', '原版工作区'],
    ['github', 'GitHub'],
  ]
    .map(
      ([id, label]) =>
        `<button class="gh-preset-choice" data-gh-action="appearance" data-preset="${id}" aria-pressed="${mode.preset === id}"><span class="gh-preset-preview preview-${id}"><i></i><span><b></b><b></b><b></b></span><em></em></span><span class="gh-preset-caption"><strong>${c.icon(mode.preset === id ? 'check' : 'gear')} ${label}</strong></span></button>`,
    )
    .join('')}</div><h2 class="gh-setting-section">主题模式</h2><div class="gh-theme-options">${[
    ['light', '默认浅色'],
    ['dark', '默认深色'],
    ['system', '跟随系统'],
  ]
    .map(
      ([id, label]) =>
        `<button class="gh-color-choice color-${id}" data-gh-action="color" data-mode="${id}" aria-pressed="${mode.colorMode === id}"><span><i></i><b></b><b></b></span><strong>${label}</strong></button>`,
    )
    .join('')}</div><h2 class="gh-setting-section">底部悬浮 Dock 栏</h2><section class="gh-box gh-aa-group"><div class="gh-aa-rule-list">${dockToggleRow(c, appInfo)}</div></section><p id="gh-setting-feedback" class="gh-setting-feedback" role="status"></p>`;
}

function autoApprovalPanel(c, cache, { embeddedInProfile = false } = {}) {
  if (!c.onServer) {
    return panel(empty(c, '演示模式不支持自动审批', '请连接服务器并登录后在个人资料中管理自动审批。', 'shield-check'));
  }
  const cacheKey = String(c.session?.user?.id || 'me');
  const result = cache.load(c, 'autoApproval', cacheKey, 'me/auto-approvals');
  if (result.loading) return '<div class="gh-loading" role="status">正在加载自动审批设置…</div>';
  if (result.error) return panel(empty(c, '无法加载自动审批设置', result.error, 'shield-check'));
  const data = result.data || { hasPermissions: false, summary: {}, groups: [], rules: [] };
  const summary = data.summary || { totalCount: 0, enabledCount: 0, pendingCount: 0, enabledPendingCount: 0 };
  const heading = embeddedInProfile
    ? `<div class="gh-aa-head"><div><h1>${c.icon('shield-check', 20)}自动审批管理</h1><p>统一管理你名下所有审批环节的自动审批规则。开启后，新提交到你名下的申请将自动审批通过，并在审批记录中标明「自动审批」；职务变更时系统会实时校验权限。</p></div></div>`
    : `<h1 class="gh-settings-title">自动审批</h1><p class="gh-aa-intro">统一管理你名下所有审批环节的自动审批规则。开启后，新提交到你名下的申请将自动审批通过，并在审批记录中标明「自动审批」；职务变更时系统会实时校验权限。</p>`;

  if (!data.hasPermissions || !data.groups.length) {
    return `<section class="gh-aa-wrap">${heading}${panel(empty(c, '当前账号暂无审批权限', '自动审批仅对拥有审批权限的成员（如车组组长、采购负责人、CNC 负责人、相册/仓库负责人或管理员）开放。', 'shield-check'))}</section>`;
  }

  const allEnabled = summary.totalCount > 0 && summary.enabledCount === summary.totalCount;
  const noneEnabled = summary.enabledCount === 0;
  const toolbar = `<div class="gh-aa-summary-bar"><div class="gh-aa-stats"><div class="gh-aa-stat"><span>已开启规则</span><strong>${summary.enabledCount} / ${summary.totalCount}</strong></div><div class="gh-aa-stat"><span>当前全部待审批</span><strong class="${summary.pendingCount > 0 ? 'is-amber' : ''}">${summary.pendingCount}</strong></div><div class="gh-aa-stat"><span>已开启项待审批</span><strong class="${summary.enabledPendingCount > 0 ? 'is-green' : ''}">${summary.enabledPendingCount}</strong></div></div><div class="gh-aa-actions"><button type="button" class="button small" data-gh-action="aa-toggle-all" data-enabled="true" ${allEnabled ? 'disabled' : ''}>一键全开</button><button type="button" class="button small" data-gh-action="aa-toggle-all" data-enabled="false" ${noneEnabled ? 'disabled' : ''}>一键全关</button>${summary.enabledPendingCount > 0 ? `<button type="button" class="button primary small" data-gh-action="aa-apply-pending">${c.icon('check-circle')}立即自动审批现有待办 (${summary.enabledPendingCount})</button>` : ''}<button type="button" class="button small" data-gh-action="aa-refresh">刷新</button></div></div>`;

  const groupsHtml = data.groups
    .map((group) => {
      const gEnabled = group.rules.filter((r) => r.enabled).length;
      const gAllOn = gEnabled === group.rules.length;
      const gAllOff = gEnabled === 0;
      const rulesHtml = group.rules
        .map(
          (r) =>
            `<div class="gh-aa-rule ${r.enabled ? 'is-enabled' : ''}" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>${c.escape(r.title)}</h3><span class="gh-aa-badge is-scope">${c.escape(r.scopeLabel)}</span><span class="gh-aa-badge ${r.isAdminGlobal ? 'is-admin' : 'is-role'}">${c.escape(r.roleLabel)}</span>${r.pendingCount > 0 ? `<span class="gh-aa-badge is-pending">待审 ${r.pendingCount}</span>` : ''}</div><p class="gh-aa-rule-desc">${c.escape(r.description)} <a class="gh-aa-link" href="${c.escape(r.linkUrl)}">前往查看 →</a></p><form class="gh-aa-note-form" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}"><input class="form-input gh-aa-note-input" name="note" maxlength="200" value="${c.escape(r.note || '')}" placeholder="可选：自定义自动审批备注（默认附加「自动审批」标识）" aria-label="${c.escape(r.title)} 自动审批备注"><button type="submit" class="button small">保存备注</button></form></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${r.enabled ? 'true' : 'false'}" class="gh-switch ${r.enabled ? 'is-on' : ''}" data-gh-action="aa-toggle" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}" data-title="${c.escape(r.title + ' · ' + r.scopeLabel)}"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${r.enabled ? '已开启' : '已关闭'}</span></button>${r.enabled && r.pendingCount > 0 ? `<button type="button" class="button small gh-aa-apply-one" data-gh-action="aa-apply-rule" data-approval-type="${c.escape(r.approvalType)}" data-scope-id="${c.escape(r.scopeId)}">立即处理 (${r.pendingCount})</button>` : ''}</div></div>`,
        )
        .join('');
      return `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon(group.icon || 'shield-check')}${c.escape(group.label)}<span class="count">${gEnabled}/${group.rules.length}</span></h2><p>${c.escape(group.description)}</p></div>${group.rules.length > 1 ? `<div class="gh-aa-group-actions"><button type="button" class="button small" data-gh-action="aa-toggle-all" data-group-key="${c.escape(group.key)}" data-enabled="true" ${gAllOn ? 'disabled' : ''}>本组全开</button><button type="button" class="button small" data-gh-action="aa-toggle-all" data-group-key="${c.escape(group.key)}" data-enabled="false" ${gAllOff ? 'disabled' : ''}>本组全关</button></div>` : ''}</header><div class="gh-aa-rule-list">${rulesHtml}</div></section>`;
    })
    .join('');

  return `<section class="gh-aa-wrap">${heading}${toolbar}${groupsHtml}<p id="gh-aa-feedback" class="gh-setting-feedback" role="status"></p></section>`;
}

function developerSettings(c, cache) {
  const username = c.session?.user?.username || 'polar-lab';
  if (!c.onServer || !c.session?.user) {
    return `<h1 class="gh-settings-title">开发者设置</h1>${panel(empty(c, '演示模式不支持访问令牌', '请连接服务器并登录后在设置中管理个人访问令牌。', 'lock'))}`;
  }
  const cacheKey = String(c.session.user.id || 'me');
  const result = cache.load(c, 'token', cacheKey, 'tokens');
  const createdBanner = cache.lastCreatedToken
    ? `<section class="gh-box gh-token-card gh-token-minted"><div><strong>${c.icon('check-circle')}新访问令牌已生成</strong><p class="gh-aa-rule-desc">请立即复制并妥善保存此访问令牌，离开或刷新页面后将不再显示明文。</p></div><div class="gh-token-copy-row"><input class="form-input mono" id="gh-new-token-value" readonly value="${c.escape(cache.lastCreatedToken)}" aria-label="新访问令牌"><button type="button" class="button" data-gh-action="copy-token">${c.icon('copy')}复制令牌</button></div></section>`
    : '';
  const tokensList = result.loading
    ? '<div class="gh-loading" role="status">正在加载访问令牌…</div>'
    : result.error
      ? panel(empty(c, '无法加载访问令牌', result.error, 'lock'))
      : result.data?.tokens?.length
        ? `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon('lock')}已生成的个人访问令牌<span class="count">${result.data.tokens.length}</span></h2><p>用于 Git HTTPS 克隆推送与 API 认证，不再使用的令牌请及时撤销。</p></div></header><div class="gh-aa-rule-list">${result.data.tokens.map((t) => `<div class="gh-aa-rule"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>${c.escape(t.name)}</h3></div><p class="gh-aa-rule-desc">创建于 ${c.escape(c.relativeTime ? c.relativeTime(t.created_at) : t.created_at)}</p></div><div class="gh-aa-rule-ctrl"><button type="button" class="button small" data-gh-action="revoke-token" data-token-id="${c.escape(t.id)}">撤销</button></div></div>`).join('')}</div></section>`
        : panel(empty(c, '暂无已生成的个人访问令牌', '可在上方输入名称生成你的第一个 Git 个人访问令牌。', 'lock'));
  return `<h1 class="gh-settings-title">开发者设置</h1><p class="gh-aa-intro">生成并管理用于 Git HTTPS 克隆推送及 API 访问的个人访问令牌。你的 Git 用户名：<strong>${c.escape(username)}</strong>。如需让 Claude、Cursor、Codex、Antigravity 等 AI 助手安全操作你的网站业务，请前往 <a class="gh-aa-link" href="#/settings/mcp">AI / MCP 接入</a> 生成专用隔离令牌。</p>${createdBanner}<form id="gh-token-form" class="gh-box gh-token-card"><label class="field">新建个人访问令牌（名称）<input class="form-input" name="name" required maxlength="100" placeholder="例如：主力工作站 / CI 脚本"></label><div><button class="button primary" type="submit">${c.icon('lock')}生成访问令牌</button></div></form>${tokensList}`;
}

function buildMcpClientSnippet(tab, endpointUrl, tokenText) {
  if (tab === 'claude') {
    return `claude mcp add --transport http gitpolar "${endpointUrl}" --header "Authorization: Bearer ${tokenText}"`;
  }
  if (tab === 'codex') {
    return `[mcp_servers.gitpolar]\nurl = "${endpointUrl}"\nhttp_headers = { "Authorization" = "Bearer ${tokenText}" }`;
  }
  return JSON.stringify(
    {
      mcpServers: {
        gitpolar: {
          url: endpointUrl,
          headers: {
            Authorization: `Bearer ${tokenText}`,
          },
        },
      },
    },
    null,
    2,
  );
}

function mcpSettingsPanel(c, cache, refs) {
  if (!c.onServer || !c.session?.user) {
    return `<h1 class="gh-settings-title">AI / MCP 接入</h1>${panel(empty(c, '演示模式不支持个人 MCP', '请连接服务器并登录后在设置中生成个人 MCP 令牌。', 'copilot'))}`;
  }
  const cacheKey = String(c.session.user.id || 'me');
  const result = cache.load(c, 'mcpToken', cacheKey, 'me/mcp-tokens');
  const data = result.data || {};
  const origin = refs.loc?.origin || '';
  const endpointUrl = data.endpointUrl || `${origin}/mcp`;
  const scopes = Array.isArray(data.scopes) ? data.scopes : [];
  const tokens = Array.isArray(data.tokens) ? data.tokens : [];
  const audits = Array.isArray(data.recentAudit) ? data.recentAudit : [];
  const viewableTokens = tokens.filter((t) => Boolean(t.plaintextToken));
  const activeSnippetTokenRow =
    viewableTokens.find((t) => String(t.id) === String(cache.selectedMcpTokenId)) ||
    viewableTokens.find((t) => t.plaintextToken === cache.lastCreatedMcpToken) ||
    viewableTokens.find((t) => t.enabled && !t.expired) ||
    viewableTokens[0] ||
    null;
  const sampleToken =
    activeSnippetTokenRow?.plaintextToken ||
    cache.lastCreatedMcpToken ||
    'gpu_mcp_请先在下方生成个人令牌';
  const snippet = buildMcpClientSnippet(cache.mcpConfigTab, endpointUrl, sampleToken);
  const canSerialWrite = scopes.some((s) => s.id === 'serial:write');

  const groupedScopes = [];
  const groupMap = new Map();
  for (const sc of scopes) {
    const gName = sc.group || '通用权限';
    if (!groupMap.has(gName)) {
      const list = [];
      groupMap.set(gName, list);
      groupedScopes.push([gName, list]);
    }
    groupMap.get(gName).push(sc);
  }

  const mintedCard = cache.lastCreatedMcpToken
    ? `<section class="gh-box gh-token-card gh-token-minted"><div><strong>${c.icon('check-circle')}新个人 MCP 令牌已生成（可随时重复查看与复制）</strong><p class="gh-aa-rule-desc">已自动填入下方 AI 客户端接入配置；离开或刷新页面后，仍可在下方「我的个人 MCP 令牌」列表中随时查看明文、复制令牌或一键复制配置。</p></div><div class="gh-token-copy-row"><input class="form-input mono" id="gh-new-mcp-token-value" readonly value="${c.escape(cache.lastCreatedMcpToken)}" aria-label="新个人 MCP 令牌"><button type="button" class="button primary" data-gh-action="copy-mcp-token">${c.icon('copy')}复制令牌</button></div></section>`
    : '';

  const tokenPickerHtml =
    viewableTokens.length > 1
      ? `<label class="gh-mcp-token-picker" for="gh-mcp-snippet-token"><span>当前配置填入令牌：</span><select class="form-input gh-mcp-token-select" id="gh-mcp-snippet-token">${viewableTokens.map((t) => `<option value="${c.escape(t.id)}" ${activeSnippetTokenRow && String(t.id) === String(activeSnippetTokenRow.id) ? 'selected' : ''}>${c.escape(t.name)}${t.expired ? '（已过期）' : !t.enabled ? '（已暂停）' : ''}</option>`).join('')}</select></label>`
      : activeSnippetTokenRow
        ? `<p class="gh-aa-rule-desc">当前配置已自动填入令牌：<strong>${c.escape(activeSnippetTokenRow.name)}</strong></p>`
        : '';

  const configGuideCard = `<section class="gh-box gh-mcp-guide-card"><header class="gh-aa-group-head"><div><h2>${c.icon('copilot')}一键接入 AI 客户端</h2><p>MCP 端点地址：<code class="mono">${c.escape(endpointUrl)}</code>（仅接受 <code class="mono">gpu_mcp_</code> 个人隔离令牌）</p></div><div class="gh-aa-group-actions"><button type="button" class="button small" data-gh-action="copy-mcp-endpoint" data-endpoint="${c.escape(endpointUrl)}">${c.icon('copy')}复制端点 URL</button><button type="button" class="button small" data-gh-action="mcp-refresh">${c.icon('sync')}刷新</button></div></header><div class="gh-mcp-guide-body">${tokenPickerHtml}<div class="gh-mcp-tabs" role="tablist" aria-label="AI 客户端配置格式"><button type="button" class="gh-mcp-tab ${cache.mcpConfigTab === 'json' ? 'is-active' : ''}" data-gh-action="mcp-tab" data-tab="json">Cursor / Antigravity / Claude Desktop (JSON)</button><button type="button" class="gh-mcp-tab ${cache.mcpConfigTab === 'claude' ? 'is-active' : ''}" data-gh-action="mcp-tab" data-tab="claude">Claude Code CLI</button><button type="button" class="gh-mcp-tab ${cache.mcpConfigTab === 'codex' ? 'is-active' : ''}" data-gh-action="mcp-tab" data-tab="codex">OpenAI Codex (TOML)</button></div><pre class="gh-mcp-pre mono" id="gh-mcp-snippet">${c.escape(snippet)}</pre><div class="gh-mcp-snippet-actions"><button type="button" class="button" data-gh-action="copy-mcp-snippet">${c.icon('copy')}复制当前客户端配置</button>${!c.session?.user?.agency && !c.session?.user?.personalOnly ? `<a class="button" href="/serial/">${c.icon('graph')}打开 standrobot串口 桥接</a>` : ''}</div></div></section>`;

  const createFormCard =
    result.loading && !scopes.length
      ? '<div class="gh-loading" role="status">正在加载个人 MCP 权限配置…</div>'
      : result.error
        ? panel(empty(c, '无法加载个人 MCP 设置', result.error, 'copilot'))
        : `<form id="gh-mcp-token-form" class="gh-box gh-token-card"><div class="gh-mcp-form-head"><div><h2>${c.icon('plus')}签发新的个人 MCP 令牌</h2><p class="gh-aa-rule-desc">所有操作均严格限制在<strong>你本人账号的实时职务权限 ∩ 下方勾选的权限范围</strong>内；已物理隔离改 UI、改网站代码、管理后台与远程固件烧录。</p></div><div class="gh-aa-group-actions"><button type="button" class="button small" data-gh-action="mcp-preset-scopes" data-preset="recommended">推荐默认（串口只读）</button><button type="button" class="button small" data-gh-action="mcp-preset-scopes" data-preset="readonly">仅只读</button><button type="button" class="button small" data-gh-action="mcp-preset-scopes" data-preset="all">全选</button></div></div><div class="gh-mcp-form-grid"><label class="field">令牌名称<input class="form-input" name="name" required maxlength="100" placeholder="例如：我的 Cursor / Claude / Antigravity"></label><label class="field">令牌有效期<select class="form-input" name="expiresInDays"><option value="90" selected>90 天（推荐）</option><option value="30">30 天</option><option value="180">180 天</option><option value="365">365 天</option><option value="">长期有效（直至手动撤销）</option></select></label></div><div class="gh-mcp-scope-groups">${groupedScopes.map(([groupTitle, items]) => `<div class="gh-mcp-scope-group"><h3>${c.escape(groupTitle)}</h3><div class="gh-mcp-scope-list">${items.map((sc) => `<label class="gh-mcp-scope-item ${sc.optionalHighRisk ? 'is-high-risk' : ''}"><input type="checkbox" name="scopes" value="${c.escape(sc.id)}" data-default-on="${sc.defaultOn ? '1' : '0'}" data-readonly="${sc.id.endsWith(':read') ? '1' : '0'}" ${sc.defaultOn ? 'checked' : ''}><div><div class="gh-mcp-scope-title"><strong>${c.escape(sc.label)}</strong><code class="mono">${c.escape(sc.id)}</code>${sc.optionalHighRisk ? '<span class="gh-aa-badge is-pending">需单独勾选 · 默认关闭</span>' : ''}</div><p>${c.escape(sc.description)}</p></div></label>`).join('')}</div></div>`).join('')}</div><div><button class="button primary" type="submit">${c.icon('copilot')}生成个人 MCP 令牌</button></div></form>`;

  const tokensCard =
    result.loading && !tokens.length
      ? ''
      : tokens.length
        ? `<section class="gh-box gh-aa-group gh-mcp-tokens-box"><header class="gh-aa-group-head"><div><h2>${c.icon('lock')}我的个人 MCP 令牌<span class="count">${tokens.length}</span></h2><p>所有个人 MCP 令牌均支持随时查看明文、重复复制令牌或对应客户端接入配置；也可随时暂停、切换串口发送权限或立即撤销。</p></div></header><div class="gh-aa-rule-list">${tokens
            .map((t) => {
              const hasSerialTx = Array.isArray(t.scopes) && t.scopes.includes('serial:write');
              const isHidden = Boolean(cache.hiddenMcpTokenIds?.has?.(String(t.id)));
              const statusBadge = t.expired
                ? '<span class="gh-aa-badge is-pending">已过期</span>'
                : t.enabled
                  ? '<span class="gh-aa-badge is-role">生效中</span>'
                  : '<span class="gh-aa-badge is-scope">已暂停</span>';
              const serialBadge = hasSerialTx
                ? '<span class="gh-aa-badge is-pending">已允许串口发送</span>'
                : '<span class="gh-aa-badge is-scope">串口只读</span>';
              const tokenValueBar = t.plaintextToken
                ? `<div class="gh-token-copy-row gh-mcp-saved-token-row"><input class="form-input mono gh-mcp-saved-token-input" type="${isHidden ? 'password' : 'text'}" readonly value="${c.escape(t.plaintextToken)}" aria-label="个人 MCP 令牌 ${c.escape(t.name)}"><button type="button" class="button small" data-gh-action="mcp-copy-row-token" data-token-id="${c.escape(t.id)}">${c.icon('copy')}复制令牌</button><button type="button" class="button small" data-gh-action="mcp-copy-row-config" data-token-id="${c.escape(t.id)}">${c.icon('code')}复制配置</button><button type="button" class="button small" data-gh-action="mcp-toggle-reveal" data-token-id="${c.escape(t.id)}" aria-pressed="${isHidden ? 'false' : 'true'}">${c.icon('eye')}${isHidden ? '显示明文' : '隐藏明文'}</button></div>`
                : `<div class="gh-mcp-legacy-token-note"><span>旧版一次性令牌未保存完整明文；点击右侧即可重新生成可随时查看与重复复制的新明文令牌（保留当前名称与权限范围，旧密钥将失效）。</span><button type="button" class="button small" data-gh-action="mcp-regenerate-token" data-token-id="${c.escape(t.id)}">${c.icon('sync')}重新生成明文</button></div>`;
              return `<div class="gh-aa-rule ${t.enabled && !t.expired ? 'is-enabled' : ''}"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>${c.escape(t.name)}</h3><code class="mono">${c.escape(t.tokenPrefix)}</code>${statusBadge}${canSerialWrite ? serialBadge : ''}</div><p class="gh-aa-rule-desc">已授权 ${Array.isArray(t.scopes) ? t.scopes.length : 0} 项范围 · 创建于 ${c.escape(c.relativeTime ? c.relativeTime(t.createdAt) : t.createdAt)}${t.expiresAt ? ` · 到期 ${c.escape(t.expiresAt.slice(0, 10))}` : ' · 长期有效'}${t.lastUsedAt ? ` · 最近调用 ${c.escape(c.relativeTime ? c.relativeTime(t.lastUsedAt) : t.lastUsedAt)}` : ' · 尚未调用'}</p>${tokenValueBar}</div><div class="gh-aa-actions">${canSerialWrite && !t.expired ? `<button type="button" class="button small" data-gh-action="mcp-toggle-serial-tx" data-token-id="${c.escape(t.id)}" data-scopes='${c.escape(JSON.stringify(t.scopes || []))}' data-has-tx="${hasSerialTx ? '1' : '0'}">${hasSerialTx ? '关闭串口发送' : '开启串口发送'}</button>` : ''}${!t.expired ? `<button type="button" class="button small" data-gh-action="mcp-toggle-token" data-token-id="${c.escape(t.id)}" data-enabled="${t.enabled ? '1' : '0'}">${t.enabled ? '暂停' : '启用'}</button>` : ''}<button type="button" class="button small" data-gh-action="mcp-revoke-token" data-token-id="${c.escape(t.id)}">撤销</button></div></div>`;
            })
            .join('')}</div></section>`
        : panel(empty(c, '尚未生成个人 MCP 令牌', '在上方勾选所需权限并点击「生成个人 MCP 令牌」，即可连接你的 AI 编程或对话客户端。', 'copilot'));

  const auditCard = audits.length
    ? `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon('history')}近期 AI 调用审计记录<span class="count">${audits.length}</span></h2><p>透明记录你名下个人 MCP 令牌的最近操作，不含其他成员记录。</p></div></header><div class="gh-aa-rule-list">${audits.map((a) => `<div class="gh-aa-rule"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><strong>${c.escape(a.toolName || a.method)}</strong><span class="gh-aa-badge ${a.status === 'ok' ? 'is-role' : 'is-pending'}">${c.escape(a.status === 'ok' ? '成功' : a.status === 'denied' ? '权限拦截' : '失败')}</span><span class="gh-aa-badge is-scope">${c.escape(a.tokenName)}</span></div><p class="gh-aa-rule-desc">${c.escape(a.detail || '')} · ${c.escape(c.relativeTime ? c.relativeTime(a.createdAt) : a.createdAt)}</p></div></div>`).join('')}</div></section>`
    : '';

  return `<h1 class="gh-settings-title">AI / MCP 接入</h1><p class="gh-aa-intro">为已注册账号签发专属 Model Context Protocol（MCP）令牌，让 AI 助手在你的权限范围内代为发任务、发消息、提采购、发考试、查资料与读串口，同时物理隔离一切修改网站 UI/后端代码与管理后台的操作。</p>${mintedCard}${configGuideCard}${createFormCard}${tokensCard}${auditCard}`;
}

function notificationSettingsPanel(c, cache, refs) {
  const appInfo = getAndroidBridgeInfo(refs.win, refs.nav);
  const cacheKey = String(c.session?.user?.id || 'me');
  const prefResult =
    c.onServer && c.session?.user
      ? cache.load(c, 'notifSettings', cacheKey, 'notifications/settings')
      : {
          data: {
            feishuNotifyEnabled: true,
            feishuBound: true,
            feishuReason: '',
            feishuBotConfigured: true,
            androidAppOnline: Boolean(appInfo?.pushConnected),
          },
        };
  const pref = prefResult.data || {
    feishuNotifyEnabled: true,
    feishuBound: false,
    feishuReason: '',
    feishuBotConfigured: true,
    androidAppOnline: false,
  };

  const notifOn = Boolean(appInfo && appInfo.notificationsEnabled && appInfo.bgPushEnabled !== false);
  const batteryOn = Boolean(appInfo && appInfo.batteryUnrestricted);
  const feishuOn = pref.feishuNotifyEnabled !== false;
  const oemBrand = appInfo?.oemBrand || '';

  const notifStatusDesc = appInfo
    ? appInfo.legacyBridge
      ? '请先升级至最新 Android 客户端以读取系统通知状态，点击右侧可跳转系统通知设置页。'
      : notifOn
        ? `当前状态：系统通知与后台实时推送已开启（${c.escape(appInfo.pushStatus || '运行中')}）。点击可跳转系统应用通知设置。`
        : '当前状态：系统通知权限尚未开启或已被静音。点击开关立即跳转至手机系统「应用通知设置」开启横幅、响铃与角标。'
    : '开启手机端系统通知栏横幅提醒、声音与桌面未读角标（请在 Android 客户端中点击此开关以跳转手机系统通知设置）。';

  const batteryStatusDesc = appInfo
    ? appInfo.legacyBridge
      ? '请先升级至最新 Android 客户端以检测省电策略状态，点击右侧可跳转后台耗电设置页。'
      : batteryOn
        ? '当前状态：已允许后台无限制运行（已忽略电池优化）。点击可跳转系统耗电管理查看或调整自启动权限。'
        : '当前状态：受系统省电限制，息屏后后台通知长连接可能被冻结。点击开关立即跳转至「后台电源耗电管理 / 省电策略」设为允许一切后台行为（无限制）。'
    : '将手机端省电策略设为「无限制 / 允许完全后台行为」，防止息屏后系统切断通知长连接（请在 Android 客户端中点击跳转对应设置）。';

  const feishuStatusDesc = `开启后，其余站内通知（任务、Issue、仓库动态、采购进度、职务指派、@提及）及站内私信产生时，若检测到你的 Android 客户端处于后台离线状态，将自动通过飞书机器人补发通知卡片；App 后台在线时仅弹手机状态栏通知，不重复推送飞书。${
    prefResult.loading
      ? ''
      : !pref.feishuBound && pref.feishuReason
        ? `（提示：${c.escape(pref.feishuReason)}）`
        : ''
  }`;

  const switchesCard = `<section class="gh-box gh-aa-group"><header class="gh-aa-group-head"><div><h2>${c.icon('bell')}通知权限与飞书离线补发设置</h2><p>管理客户端系统通知权限、后台电源无限制运行策略，以及 App 后台离线时的飞书机器人自动补发。</p></div></header><div class="gh-aa-rule-list"><div class="gh-aa-rule ${notifOn ? 'is-enabled' : ''}" data-setting="notif-permission"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>通知开关</h3><span class="gh-aa-badge is-scope">点击跳转系统设置</span></div><p class="gh-aa-rule-desc">${notifStatusDesc}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${notifOn ? 'true' : 'false'}" class="gh-switch ${notifOn ? 'is-on' : ''}" data-gh-action="notif-jump-permission"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${appInfo ? (notifOn ? '已开启' : '去开启') : '客户端设置'}</span></button></div></div><div class="gh-aa-rule ${batteryOn ? 'is-enabled' : ''}" data-setting="battery-unrestricted"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>后台电源耗电管理（允许一切后台行为）</h3><span class="gh-aa-badge is-scope">点击跳转系统设置</span></div><p class="gh-aa-rule-desc">${batteryStatusDesc}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${batteryOn ? 'true' : 'false'}" class="gh-switch ${batteryOn ? 'is-on' : ''}" data-gh-action="notif-jump-battery"><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${appInfo ? (batteryOn ? '已开启' : '去开启') : '客户端设置'}</span></button></div></div><div class="gh-aa-rule ${feishuOn ? 'is-enabled' : ''}" data-setting="feishu-fallback"><div class="gh-aa-rule-main"><div class="gh-aa-rule-head"><h3>接收飞书通知</h3><span class="gh-aa-badge ${pref.feishuBound ? 'is-role' : 'is-pending'}">${prefResult.loading ? '同步中' : pref.feishuBound ? '已绑定飞书' : '未绑定飞书'}</span></div><p class="gh-aa-rule-desc">${feishuStatusDesc}</p></div><div class="gh-aa-rule-ctrl"><button type="button" role="switch" aria-checked="${feishuOn ? 'true' : 'false'}" class="gh-switch ${feishuOn ? 'is-on' : ''}" data-gh-action="notif-toggle-feishu" ${prefResult.loading ? 'disabled' : ''}><span class="gh-switch-track"><span class="gh-switch-thumb"></span></span><span class="gh-switch-label">${feishuOn ? '已开启' : '已关闭'}</span></button></div></div></div></section>`;

  const oemItems = [
    ['小米 / 澎湃OS', '小米 / 澎湃 OS（HyperOS / MIUI）：从屏幕底部上滑停顿进入「最近任务」→ 长按（或下拉）Gitpolar 卡片 → 点击「锁形图标」完成锁定。'],
    ['OPPO / 一加 / 真我', 'OPPO / 一加 / 真我（ColorOS）：进入「最近任务」多任务界面 → 点击 Gitpolar 卡片右上角「⋮」菜单 → 选择「锁定」。'],
    ['华为 / 鸿蒙', '华为 / 鸿蒙 & 荣耀（HarmonyOS / MagicOS）：进入「最近任务」界面 → 将 Gitpolar 卡片向下拉动松手，卡片顶部出现「小锁图标」即已锁定。'],
    ['vivo / iQOO', 'vivo / iQOO（OriginOS）：进入「最近任务」界面 → 点击 Gitpolar 卡片顶部应用名称右侧箭头 → 选择「锁定后台」。'],
  ];
  const lockTipCard = `<section class="gh-box gh-keepalive-tip" role="note" aria-label="后台锁定提示"><h2>${c.icon('pin')}后台锁定提示（防止一键清理误杀后台）</h2><p>即使已开启通知与无限制后台耗电，在手机多任务视图点击「一键清理 / 全部清除」仍可能直接杀掉应用进程（进程离线期间若已开启上方「接收飞书通知」，系统会自动改由飞书机器人为你补发提醒）。如需保持手机状态栏实时原生推送，建议将 Gitpolar 加入<strong>后台任务锁定</strong>：</p><ul>${oemItems.map(([brand, text]) => `<li class="${oemBrand && (oemBrand === brand || (brand === '华为 / 鸿蒙' && oemBrand === '荣耀')) ? 'is-current-oem' : ''}">${c.escape(text)}</li>`).join('')}</ul></section>`;

  const actionsBar = `<section class="gh-box gh-app-settings-actions"><a class="button primary" href="/notifications/">${c.icon('inbox')}打开通知中心</a>${appInfo ? `<button type="button" class="button" data-gh-action="app-test-notify">${c.icon('bell')}发送测试通知</button><button type="button" class="button" data-gh-action="app-open-keepalive">${c.icon('shield-check')}自启动管理设置</button>` : `<a class="button" href="/app/">${c.icon('download')}下载 Android 客户端</a>`}</section>`;
  const inboxPreview =
    c.onServer && canTeam(c) && refs.collab?.inbox
      ? `<div class="co-page">${refs.collab.inbox(c, true)}</div>`
      : '';

  return `<h1 class="gh-settings-title">通知设置</h1><p class="gh-aa-intro">配置手机端状态栏实时推送权限、后台耗电管理及离线飞书机器人补发规则。</p>${switchesCard}${lockTipCard}${actionsBar}${inboxPreview}`;
}

export function renderSettingsPage(c, cache, section = 'appearance', env = {}) {
  const refs = getEnvRefs(env);
  cache.current = c;
  if (section === 'profile') {
    refs.loc?.replace?.('#/profile/edit');
    return '';
  }
  const isAgency = Boolean(c.session?.user?.agency);
  const inAndroidApp = Boolean(getAndroidBridgeInfo(refs.win, refs.nav));
  const options = [
    ['appearance', 'gear', '外观设置'],
    ['mcp', 'copilot', 'AI / MCP 接入'],
    ...(!isAgency
      ? [
          ['tokens', 'lock', '开发者设置'],
          ['auto-approval', 'shield-check', '自动审批'],
          ['notifications', 'inbox', '通知设置'],
        ]
      : []),
    ...(inAndroidApp || section === 'app' ? [['app', 'sliders', '应用与 Dock 栏']] : []),
  ];
  const activeSection = options.some(([key]) => key === section) ? section : 'appearance';
  const content =
    activeSection === 'appearance'
      ? appearanceSettings(c, refs)
      : activeSection === 'mcp'
        ? mcpSettingsPanel(c, cache, refs)
        : activeSection === 'auto-approval'
          ? autoApprovalPanel(c, cache, { embeddedInProfile: false })
          : activeSection === 'tokens'
            ? developerSettings(c, cache)
            : activeSection === 'app'
              ? appSettingsPanel(c, refs)
              : notificationSettingsPanel(c, cache, refs);
  return `<div class="gh-settings-wrap"><header class="gh-settings-head">${c.icon('gear', 24)}<div><strong>设置</strong><span>统一管理外观设置、AI / MCP 接入、开发者设置、自动审批与通知设置</span></div></header><div class="gh-settings-layout"><aside><nav>${options.map(([key, sym, label]) => `<a href="#/settings/${key}" ${activeSection === key ? 'aria-current="page"' : ''}>${c.icon(sym)}${label}</a>`).join('')}</nav></aside><main>${content}</main></div></div>`;
}

export async function handleSettingsAction(action, b, c, cache, env = {}) {
  const refs = getEnvRefs(env);
  const { win, doc, loc, nav, appearance } = refs;

  if (action === 'appearance' || action === 'color') {
    const next =
      action === 'appearance'
        ? { preset: b.dataset.preset, colorMode: b.dataset.preset === 'github' ? 'light' : 'dark' }
        : { colorMode: b.dataset.mode };
    await appearance?.save(next);
    c.notify('界面设置已保存');
    return true;
  }
  if (action === 'follow') {
    const username = b.dataset.username;
    const old = cache.get('profile', username)?.data;
    await c.api('profiles/' + username + '/follow', { method: old?.isFollowing ? 'DELETE' : 'PUT' });
    cache.clear('profile');
    cache.clear('request');
    c.rerender();
    return true;
  }
  if (action === 'aa-toggle') {
    const approvalType = b.dataset.approvalType;
    const scopeId = b.dataset.scopeId ?? '';
    const nextEnabled = b.getAttribute('aria-checked') !== 'true';
    const title = b.dataset.title || '自动审批';
    const data = await c.api('me/auto-approvals', {
      method: 'PUT',
      body: { approvalType, scopeId, enabled: nextEnabled },
    });
    cache.set('autoApproval', String(c.session?.user?.id || 'me'), { data });
    cache.clear('profile');
    c.rerender();
    c.notify(`${nextEnabled ? '已开启' : '已关闭'}「${title}」自动审批。`);
    return true;
  }
  if (action === 'aa-toggle-all') {
    const setAllEnabled = b.dataset.enabled === 'true';
    const groupKey = b.dataset.groupKey || '';
    const data = await c.api('me/auto-approvals', {
      method: 'PUT',
      body: { setAllEnabled, ...(groupKey ? { groupKey } : {}) },
    });
    cache.set('autoApproval', String(c.session?.user?.id || 'me'), { data });
    cache.clear('profile');
    c.rerender();
    c.notify(setAllEnabled ? '已开启所选范围的自动审批。' : '已关闭所选范围的自动审批。');
    return true;
  }
  if (action === 'aa-apply-pending' || action === 'aa-apply-rule') {
    const body =
      action === 'aa-apply-rule'
        ? { approvalType: b.dataset.approvalType, scopeId: b.dataset.scopeId ?? '' }
        : {};
    const res = await c.api('me/auto-approvals/apply-pending', { method: 'POST', body });
    if (res.state) cache.set('autoApproval', String(c.session?.user?.id || 'me'), { data: res.state });
    else cache.clear('autoApproval');
    cache.clear('profile');
    c.rerender();
    const msg =
      res.approvedTotal > 0
        ? `已自动审批通过 ${res.approvedTotal} 项待办${res.skippedTotal > 0 ? `，另有 ${res.skippedTotal} 项暂不满足条件已跳过` : ''}。`
        : res.skippedTotal > 0
          ? `当前 ${res.skippedTotal} 项暂不满足自动审批前置条件，已跳过。`
          : '当前没有可自动审批的待办项。';
    c.notify(msg);
    return true;
  }
  if (action === 'aa-refresh') {
    cache.clear('autoApproval');
    cache.clear('profile');
    c.rerender();
    return true;
  }
  if (action === 'app-toggle-dock') {
    const info = getAndroidBridgeInfo(win, nav);
    if (b.dataset.webOnly === 'true' || !info) {
      c.notify('底部悬浮 Dock 栏仅存在于 Android 客户端中，请在手机客户端内打开「设置 → 外观设置」切换。');
    } else if (!info.capabilities?.dockToggle) {
      c.notify('当前客户端版本暂不支持隐藏 Dock 栏，请点击「升级客户端」更新至 v1.0.6 及以上版本。');
      triggerAndroidUpdateCheck(win);
    } else {
      const nextEnabled = b.getAttribute('aria-checked') !== 'true';
      setAndroidDockEnabled(nextEnabled, win);
      c.rerender();
      c.notify(nextEnabled ? '已显示底部 Dock 栏。' : '已隐藏底部 Dock 栏。');
    }
    return true;
  }
  if (action === 'notif-jump-permission') {
    const info = getAndroidBridgeInfo(win, nav);
    if (!info || !info.capabilities?.notifySettings) {
      c.notify('请在 Gitpolar Android 客户端中打开「设置 → 通知设置」，点击即可直达手机系统通知设置。');
    } else {
      setAndroidBgPushEnabled(true, win);
      openAndroidNotificationSettings(win);
    }
    return true;
  }
  if (action === 'notif-jump-battery') {
    const info = getAndroidBridgeInfo(win, nav);
    if (!info || (!info.capabilities?.batterySettings && !info.capabilities?.keepAliveSettings)) {
      c.notify('请在 Gitpolar Android 客户端中打开「设置 → 通知设置」，点击即可直达手机后台电源耗电管理。');
    } else {
      openAndroidBatteryOrKeepAliveSettings(win);
    }
    return true;
  }
  if (action === 'notif-toggle-feishu') {
    const nextEnabled = b.getAttribute('aria-checked') !== 'true';
    if (c.onServer && c.session?.user) {
      const data = await c.api('notifications/settings', {
        method: 'PUT',
        body: { feishuNotifyEnabled: nextEnabled },
      });
      cache.set('notifSettings', String(c.session.user.id || 'me'), { data });
    } else {
      cache.set('notifSettings', 'me', { data: { feishuNotifyEnabled: nextEnabled, feishuBound: true } });
    }
    c.rerender();
    c.notify(nextEnabled ? '已开启接收飞书通知（App 后台离线时自动补发）。' : '已关闭接收飞书通知。');
    return true;
  }
  if (action === 'app-check-update') {
    triggerAndroidUpdateCheck(win);
    return true;
  }
  if (action === 'app-toggle-push') {
    const cur = b.getAttribute('aria-checked') ?? b.getAttribute('aria-pressed');
    const nextEnabled = cur !== 'true';
    setAndroidBgPushEnabled(nextEnabled, win);
    c.rerender();
    c.notify(nextEnabled ? '已开启后台实时通知。' : '已关闭后台实时通知。');
    return true;
  }
  if (action === 'app-test-notify') {
    sendAndroidTestNotification(win);
    c.notify('将在 3 秒后发送测试通知，可先锁屏查看提醒效果。');
    return true;
  }
  if (action === 'app-open-notify-settings') {
    openAndroidNotificationSettings(win);
    return true;
  }
  if (action === 'app-open-keepalive') {
    const info = getAndroidBridgeInfo(win, nav);
    if (info?.capabilities?.keepAliveSettings) {
      try {
        win?.GitpolarAndroid?.openKeepAliveSettings?.();
      } catch {
        openAndroidBatteryOrKeepAliveSettings(win);
      }
    } else {
      openAndroidBatteryOrKeepAliveSettings(win);
    }
    return true;
  }
  if (action === 'copy-token') {
    const val = doc?.querySelector?.('#gh-new-token-value')?.value || cache.lastCreatedToken || '';
    if (val) await copyTokenText(val, b, c, '个人访问令牌已复制到剪贴板。', refs);
    return true;
  }
  if (action === 'revoke-token') {
    await c.api('tokens/' + encodeURIComponent(b.dataset.tokenId), { method: 'DELETE' });
    cache.clear('token');
    c.rerender();
    c.notify('访问令牌已撤销。');
    return true;
  }
  if (action === 'mcp-tab') {
    cache.mcpConfigTab = b.dataset.tab || 'json';
    c.rerender();
    return true;
  }
  if (action === 'mcp-refresh') {
    cache.clear('mcpToken');
    c.rerender();
    return true;
  }
  if (action === 'copy-mcp-token') {
    const val = doc?.querySelector?.('#gh-new-mcp-token-value')?.value || cache.lastCreatedMcpToken || '';
    if (val) await copyTokenText(val, b, c, '个人 MCP 令牌已复制到剪贴板。', refs);
    return true;
  }
  if (action === 'mcp-copy-row-token') {
    const tokenId = String(b.dataset.tokenId || '');
    const mcpData = cache.get('mcpToken', String(c.session?.user?.id || 'me'))?.data;
    const row = (mcpData?.tokens || []).find((t) => String(t.id) === tokenId);
    const val = row?.plaintextToken || b.closest?.('.gh-mcp-saved-token-row')?.querySelector?.('input')?.value || '';
    if (val) {
      cache.selectedMcpTokenId = tokenId;
      await copyTokenText(val, b, c, `个人 MCP 令牌「${row?.name || 'MCP'}」已复制到剪贴板。`, refs);
    }
    return true;
  }
  if (action === 'mcp-copy-row-config') {
    const tokenId = String(b.dataset.tokenId || '');
    const mcpData = cache.get('mcpToken', String(c.session?.user?.id || 'me'))?.data;
    const row = (mcpData?.tokens || []).find((t) => String(t.id) === tokenId);
    const val = row?.plaintextToken || b.closest?.('.gh-mcp-saved-token-row')?.querySelector?.('input')?.value || '';
    if (val) {
      cache.selectedMcpTokenId = tokenId;
      const endpointUrl = mcpData?.endpointUrl || `${loc?.origin || ''}/mcp`;
      const snippet = buildMcpClientSnippet(cache.mcpConfigTab, endpointUrl, val);
      const snippetEl = doc?.querySelector?.('#gh-mcp-snippet');
      if (snippetEl) snippetEl.textContent = snippet;
      const pickerEl = doc?.querySelector?.('#gh-mcp-snippet-token');
      if (pickerEl) pickerEl.value = tokenId;
      await copyTokenText(snippet, b, c, `已复制令牌「${row?.name || 'MCP'}」对应的客户端 MCP 配置。`, refs);
    }
    return true;
  }
  if (action === 'mcp-toggle-reveal') {
    const tokenId = String(b.dataset.tokenId || '');
    if (tokenId && cache.hiddenMcpTokenIds) {
      if (cache.hiddenMcpTokenIds.has(tokenId)) cache.hiddenMcpTokenIds.delete(tokenId);
      else cache.hiddenMcpTokenIds.add(tokenId);
      c.rerender();
    }
    return true;
  }
  if (action === 'mcp-regenerate-token') {
    const tokenId = String(b.dataset.tokenId || '');
    const data = await c.api('me/mcp-tokens/' + encodeURIComponent(tokenId), {
      method: 'PATCH',
      body: { regenerateToken: true },
    });
    cache.lastCreatedMcpToken = data.plaintextToken || data.tokenRecord?.plaintextToken || null;
    cache.selectedMcpTokenId = tokenId;
    cache.hiddenMcpTokenIds?.delete?.(tokenId);
    cache.clear('mcpToken');
    c.rerender();
    c.notify('已重新生成个人 MCP 令牌明文，现在可随时重复查看与复制。');
    return true;
  }
  if (action === 'copy-mcp-endpoint') {
    const val = b.dataset.endpoint || `${loc?.origin || ''}/mcp`;
    await copyTokenText(val, b, c, 'MCP 端点地址已复制到剪贴板。', refs);
    return true;
  }
  if (action === 'copy-mcp-snippet') {
    const val = doc?.querySelector?.('#gh-mcp-snippet')?.textContent || '';
    if (val) await copyTokenText(val, b, c, '客户端 MCP 配置已复制到剪贴板。', refs);
    return true;
  }
  if (action === 'mcp-preset-scopes') {
    const preset = b.dataset.preset || 'recommended';
    for (const box of doc?.querySelectorAll?.('#gh-mcp-token-form input[name="scopes"]') || []) {
      if (preset === 'all') box.checked = true;
      else if (preset === 'readonly') box.checked = box.dataset.readonly === '1';
      else box.checked = box.dataset.defaultOn === '1';
    }
    return true;
  }
  if (action === 'mcp-toggle-token') {
    const nextEnabled = b.dataset.enabled !== '1';
    await c.api('me/mcp-tokens/' + encodeURIComponent(b.dataset.tokenId), {
      method: 'PATCH',
      body: { enabled: nextEnabled },
    });
    cache.clear('mcpToken');
    c.rerender();
    c.notify(nextEnabled ? '个人 MCP 令牌已恢复启用。' : '个人 MCP 令牌已暂停。');
    return true;
  }
  if (action === 'mcp-toggle-serial-tx') {
    let curScopes = [];
    try {
      curScopes = JSON.parse(b.dataset.scopes || '[]');
    } catch {}
    const hasTx = b.dataset.hasTx === '1';
    const nextScopes = hasTx
      ? curScopes.filter((s) => s !== 'serial:write')
      : [...new Set([...curScopes, 'serial:read', 'serial:write'])];
    await c.api('me/mcp-tokens/' + encodeURIComponent(b.dataset.tokenId), {
      method: 'PATCH',
      body: { scopes: nextScopes },
    });
    cache.clear('mcpToken');
    c.rerender();
    c.notify(hasTx ? '已关闭该令牌的串口发送权限（仅保留只读）。' : '已为该令牌开启串口发送权限。');
    return true;
  }
  if (action === 'mcp-revoke-token') {
    await c.api('me/mcp-tokens/' + encodeURIComponent(b.dataset.tokenId), { method: 'DELETE' });
    cache.clear('mcpToken');
    c.rerender();
    c.notify('个人 MCP 令牌已撤销。');
    return true;
  }
  return false;
}

export async function handleSettingsSubmit(form, c, cache) {
  if (form.classList?.contains('gh-aa-note-form')) {
    const button = form.querySelector('[type=submit]');
    if (button) button.disabled = true;
    try {
      const note = String(new FormData(form).get('note') ?? '');
      const data = await c.api('me/auto-approvals', {
        method: 'PUT',
        body: {
          approvalType: form.dataset.approvalType,
          scopeId: form.dataset.scopeId ?? '',
          note,
        },
      });
      cache.set('autoApproval', String(c.session?.user?.id || 'me'), { data });
      c.rerender();
      c.notify('自动审批备注已保存。');
    } catch (err) {
      c.notify(err.message);
    } finally {
      if (button) button.disabled = false;
    }
    return true;
  }

  if (form.id === 'gh-mcp-token-form') {
    const button = form.querySelector('[type=submit]');
    const fd = new FormData(form);
    const name = String(fd.get('name') ?? '').trim();
    const expiresInDays = String(fd.get('expiresInDays') ?? '').trim();
    const scopes = fd.getAll('scopes').map((v) => String(v).trim()).filter(Boolean);
    if (!name) return true;
    if (!scopes.length) {
      c.notify('请至少勾选一项 MCP 权限范围。');
      return true;
    }
    if (button) button.disabled = true;
    try {
      const data = await c.api('me/mcp-tokens', {
        method: 'POST',
        body: {
          name,
          scopes,
          ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
        },
      });
      cache.lastCreatedMcpToken = data.plaintextToken || data.tokenRecord?.plaintextToken || null;
      cache.selectedMcpTokenId = String(data.tokenRecord?.id || '');
      cache.hiddenMcpTokenIds?.delete?.(cache.selectedMcpTokenId);
      cache.clear('mcpToken');
      c.rerender();
      c.notify('个人 MCP 令牌已生成，后续可随时在列表中查看与重复复制。');
    } catch (err) {
      c.notify(err.message);
    } finally {
      if (button) button.disabled = false;
    }
    return true;
  }

  if (form.id === 'gh-token-form') {
    const button = form.querySelector('[type=submit]');
    const name = String(new FormData(form).get('name') ?? '').trim();
    if (!name) return true;
    if (button) button.disabled = true;
    try {
      const data = await c.api('tokens', { method: 'POST', body: { name } });
      cache.lastCreatedToken = data.token || null;
      cache.clear('token');
      c.rerender();
      c.notify('个人访问令牌已生成，请立即复制保存。');
    } catch (err) {
      c.notify(err.message);
    } finally {
      if (button) button.disabled = false;
    }
    return true;
  }

  return false;
}
