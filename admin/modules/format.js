import { esc } from '../../ui/core/escape.js';

export { esc };

export const roles = new Map([
  ['admin', '管理员'],
  ['writer', '全局可写'],
  ['reader', '指定团队只读'],
]);

export const accessLabels = new Map([
  ['admin', '管理员'],
  ['writer', '全局可写'],
  ['contributor', '可贡献'],
  ['pendingContributor', '登录后可贡献'],
  ['readOnly', '指定团队只读'],
  ['teamReader', '团队只读（待匹配通讯录）'],
  ['personal', '个人工作区'],
  ['unlinked', '未绑定账号'],
]);

export const statuses = new Map([
  ['ready', '就绪'],
  ['creating', '创建中'],
  ['error', '异常'],
]);

const integer = new Intl.NumberFormat('zh-CN');
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export const icon = (name, size = 16) =>
  `<svg class="icon" width="${size}" height="${size}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;

export const repoHref = (name) => `/#/repos/${encodeURIComponent(name)}`;

export const byId = (rows, id) => (rows || []).find((item) => String(item.id) === String(id));

export const count = (n) => (Number.isFinite(n) ? integer.format(n) : '—');

export function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
  const unit = n < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${decimal.format(n / 1024 ** unit)} ${units[unit]}`;
}

export function time(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '—';
  return `<time datetime="${date.toISOString()}">${dateFormat.format(date)}</time>`;
}

export function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const hours = Math.floor(seconds / 3600);
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  if (hours) return `${hours} 小时 ${Math.floor(seconds / 60) % 60} 分钟`;
  return seconds < 60 ? '不足 1 分钟' : `${Math.floor(seconds / 60)} 分钟`;
}

export function label(text, tone = '') {
  return `<span class="badge ${tone}">${esc(text)}</span>`;
}

export function accessBadge(access) {
  return label(
    accessLabels.get(access) || '未识别',
    { admin: 'purple', writer: 'blue', contributor: 'green', pendingContributor: 'amber' }[access] || '',
  );
}

export function statusBadge(status) {
  return label(
    statuses.get(status) || status || '未知',
    { ready: 'green', creating: 'amber', error: 'red' }[status] || '',
  );
}

export function accountName(value) {
  return typeof value === 'object' && value ? value.username || value.name : value;
}

export function statePanel(symbol, title, detail = '', action = '') {
  return `<div class="state-panel"><span class="state-icon">${icon(symbol)}</span><h2>${esc(title)}</h2>${detail ? `<p>${esc(detail)}</p>` : ''}${action}</div>`;
}

export function panelHeader(symbol, title, action = '') {
  return `<div class="panel-heading"><h2>${icon(symbol)}${title}</h2>${action}</div>`;
}

export function detailRows(items) {
  // Values passed here are already escaped text or locally constructed markup.
  return `<dl class="detail-list">${items.map(([name, value]) => `<div><dt>${esc(name)}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

export function metric(tile) {
  const { symbol, name, value, note, target } = tile;
  const contents = `<span class="metric-name">${icon(symbol)}${name}</span><strong>${count(value)}</strong><span class="metric-note">${esc(note)}</span>`;
  return target
    ? `<a class="metric" href="#${target}">${contents}<span class="metric-arrow">${icon('chevron-right')}</span></a>`
    : `<div class="metric">${contents}</div>`;
}

export function commandLine(command) {
  return `<div class="code-line"><code>${esc(command)}</code><button type="button" class="icon-button" data-action="copy" title="复制命令" aria-label="复制命令 ${esc(command)}">${icon('copy')}</button></div>`;
}

export function cell(labelText, contents, className = '') {
  return `<td data-label="${esc(labelText)}" class="${className}">${contents}</td>`;
}

export function rowAction(action, id, caption, accessibleName, danger = false) {
  return `<button class="button small${danger ? ' quiet-danger' : ''}" type="button" data-action="${action}" data-id="${esc(id)}" aria-label="${esc(accessibleName)}">${caption}</button>`;
}

export function notice(text, warning = false) {
  return `<div class="notice${warning ? ' warning' : ''}">${icon(warning ? 'warning' : 'info')}<p>${esc(text)}</p></div>`;
}
