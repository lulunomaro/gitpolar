import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
export const root = fileURLToPath(new URL('../', import.meta.url));
export const dataRoot = resolve(process.env.DATA_DIR || resolve(root, 'data'));
export const namespace = process.env.WORKSPACE_NAME || 'polar-lab';
export const host = process.env.HOST || '0.0.0.0';
export const port = Number(process.env.PORT || 4317);
export const origin = new URL(process.env.APP_ORIGIN || `http://127.0.0.1:${port}`);
if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(namespace)) throw new Error('WORKSPACE_NAME 无效。');
if (!['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) throw new Error('APP_ORIGIN 必须是 HTTP 或 HTTPS 来源地址。');
export const originAliases = (process.env.APP_ORIGIN_ALIASES || '').split(',').map(value => value.trim()).filter(Boolean).map(value => {
  const alias = new URL(value);
  if (!['http:', 'https:'].includes(alias.protocol) || alias.pathname !== '/' || alias.search || alias.hash || alias.username || alias.password) throw new Error('APP_ORIGIN_ALIASES 必须包含 HTTP 或 HTTPS 来源地址。');
  return alias;
});
const configuredByHost = [origin, ...originAliases];
export const feishuLoginOrigins = (process.env.FEISHU_LOGIN_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean).map(value => {
  const candidate = new URL(value);
  if (!['http:', 'https:'].includes(candidate.protocol) || candidate.pathname !== '/' || candidate.search || candidate.hash || candidate.username || candidate.password) throw new Error('FEISHU_LOGIN_ORIGINS 必须包含 HTTP 或 HTTPS 来源地址。');
  if (!configuredByHost.some(entry => entry.origin === candidate.origin)) throw new Error('FEISHU_LOGIN_ORIGINS 必须是 APP_ORIGIN 或 APP_ORIGIN_ALIASES 中可匹配 Host 的来源地址。');
  return candidate;
});
export const dbPath = resolve(dataRoot, 'gitpolar.sqlite');
// 随机读写（SQLite 数据库、WAL/SHM、Git 临时索引、飞书鉴权状态）留在 SSD（DATA_DIR）；
// 顺序读写的大文件与成品附件统一归入机械硬盘目录（BULK_DATA_DIR，或通过 bind mount 挂入 DATA_DIR）。
export const randomTmpRoot = resolve(dataRoot, 'tmp');
export const bulkRoot = resolve(process.env.BULK_DATA_DIR || dataRoot);
export const repoRoot = resolve(bulkRoot, 'repositories');
export const lfsRoot = resolve(bulkRoot, 'lfs');
export const procurementRoot = resolve(bulkRoot, 'procurement');
export const albumPreviewRoot = resolve(bulkRoot, 'album-previews');
export const officePreviewRoot = resolve(bulkRoot, 'office-preview');
export const firmwareCacheRoot = resolve(bulkRoot, 'firmware');
export const avatarRoot = resolve(bulkRoot, 'avatars');
export const messageFilesRoot = resolve(bulkRoot, 'messages');
export const examFilesRoot = resolve(bulkRoot, 'exams');
export const homeworkFilesRoot = resolve(bulkRoot, 'homework');
export const devIssueFilesRoot = resolve(bulkRoot, 'dev-issues');
export const collabDocFilesRoot = resolve(bulkRoot, 'collab-docs');
export const maxLfsBytes = Number(process.env.LFS_MAX_BYTES || 20 * 1024 ** 3);
export const sessionSeconds = 365 * 24 * 60 * 60;
export const cookieName = 'gitpolar_session';
export const personalWorkspacesEnabled = process.env.FEISHU_PERSONAL_WORKSPACES === 'true';
export const workspaceFilesRoot = process.env.WORKSPACE_FILES_DIR && resolve(process.env.WORKSPACE_FILES_DIR);
if (personalWorkspacesEnabled && !workspaceFilesRoot) throw new Error('使用个人工作区时必须配置 WORKSPACE_FILES_DIR。');
export const clientId = process.env.GITHUB_CLIENT_ID?.trim();
export const clientSecret = process.env.GITHUB_CLIENT_SECRET?.trim();
export const githubConfigured = Boolean(clientId && clientSecret);
export const callbackUrl = new URL('/auth/github/callback', origin).href;

export const maxPreviewBytes = Number(process.env.PREVIEW_MAX_BYTES || 128 * 1024 ** 2);

// 可选额外可信反代 IP 白名单（逗号分隔）；默认始终信任本机回环（127.0.0.1 / ::1）。
export const trustedProxyIps = (process.env.TRUSTED_PROXY_IPS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

// 飞书采购人员表 / 车组来源配置（集中于配置层，消除 org-duties -> procurement-roster 循环依赖）。
export const procurementRosterBase = process.env.FEISHU_PROCUREMENT_ROSTER_BASE_TOKEN?.trim() || '';
export const procurementRosterTable = process.env.FEISHU_PROCUREMENT_ROSTER_TABLE_ID?.trim() || '';
export const procurementPersonField = process.env.FEISHU_PROCUREMENT_PERSON_FIELD?.trim() || '人员';
export const procurementTeamField = process.env.FEISHU_PROCUREMENT_TEAM_FIELD?.trim() || '车组';
export const procurementGroupSource = process.env.FEISHU_PROCUREMENT_GROUP_SOURCE?.trim() || 'table';
export const rosterEnabled = Boolean(
  procurementRosterBase || procurementRosterTable || process.env.FEISHU_PROCUREMENT_GROUP_SOURCE,
);

// Password authentication is available only to isolated regression test fixtures. Normal runs use Feishu exclusively.
export const authProvider = process.env.NODE_ENV === 'test' && process.env.AUTH_PROVIDER === 'local' ? 'local' : 'feishu';
