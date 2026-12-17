import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, now } from './store.mjs';
import { authenticate, body, fail, json, requireOrigin } from './auth.mjs';
import { devIssueFilesRoot } from './config.mjs';
import {
  CANONICAL_TEAM_ORDER,
  ensureOrgDutiesInitialized,
  getOrgUserGroupNames,
  isFullSiteAdmin,
  leadsOrgTeam,
  syncOrgTeamsFromDirectory,
} from './org-duties.mjs';
import { selectableRepoGroups, userGroups } from './repo-groups.mjs';
import { createNotification, getUserDisplayName, parseTextMentions } from './notifications.mjs';

ensureOrgDutiesInitialized();

export const CROSS_GROUP_NAME = '跨组通用';
export const MAX_DEV_ISSUE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_PROBLEM_IMAGES = 12;
export const MAX_SOLUTION_IMAGES = 8;
export const MAX_COMMENT_IMAGES = 6;
export const MAX_REFERENCES = 20;

const MAX_CONCURRENT_UPLOADS = 4;
const DRAFT_FILE_TTL_MS = 24 * 60 * 60 * 1000;
let activeUploads = 0;
let lastOrphanSweepAt = 0;

export const GROUP_TYPE_PRESETS = {
  机械组: [
    '结构干涉 / 装配公差',
    '加工件 / CNC / 3D打印缺陷',
    '传动 / 轴承 / 同步带故障',
    '强度断裂 / 疲劳磨损',
    '气动 / 供弹拨弹卡滞',
    'SolidWorks 建模 / 工程图',
    '其他机械问题',
  ],
  硬件组: [
    '原理图 / 封装设计错误',
    'PCB 布局布线 / DRC',
    '电源跌落 / DCDC / 烧毁',
    '焊接虚焊 / SMT 贴片',
    'CAN / 串口 / 信号完整性(EMC)',
    '元器件选型 / 参数异常',
    '其他硬件问题',
  ],
  电控组: [
    'CAN / 串口 / 裁判系统通信',
    '电机控制 / PID 振荡失控',
    'STM32 外设 / DMA / 中断异常',
    'FreeRTOS 任务栈 / 时序死锁',
    '陀螺仪 IMU / 姿态解算',
    'Keil 编译烧录 / 调试器',
    '其他电控问题',
  ],
  算法组: [
    '相机驱动 / 图像采集掉帧',
    '自瞄识别 / 模型推理异常',
    '卡尔曼滤波 / 弹道解算',
    '雷达点云 / SLAM 导航定位',
    'ROS2 / 环境依赖与编译',
    '标定误差 / 坐标变换异常',
    '其他算法问题',
  ],
  宣运组: [
    '摄影摄像 / 灯光收音异常',
    '剪辑渲染 / 调色导出故障',
    '平面设计 / 印刷色差尺寸',
    '赛事物料 / 流程衔接问题',
    '新媒体排版 / 账号运营',
    '其他宣运问题',
  ],
  跨组通用: [
    '机电联调 / 结构电控接口',
    '上下位机通信协议不一致',
    '整车供电 / 线束接插件故障',
    '赛场 / 实车联调突发故障',
    '开发环境 / Git 工具链配置',
    '其他跨组问题',
  ],
};

const DEFAULT_FALLBACK_TYPES = [
  '功能异常 / Bug',
  '联调接口问题',
  '硬件 / 设备故障',
  '环境与工具配置',
  '性能与稳定性',
  '设计优化记录',
  '其他',
];

db.exec(`
  CREATE TABLE IF NOT EXISTS dev_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number INTEGER NOT NULL UNIQUE,
    group_name TEXT NOT NULL,
    author_id INTEGER NOT NULL REFERENCES users(id),
    occurred_at TEXT NOT NULL,
    problem_type TEXT NOT NULL,
    title TEXT NOT NULL,
    problem_detail TEXT NOT NULL DEFAULT '',
    resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0, 1)),
    solution TEXT NOT NULL DEFAULT '',
    references_json TEXT NOT NULL DEFAULT '[]',
    reference_note TEXT NOT NULL DEFAULT '',
    resolved_at TEXT,
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dev_issues_group_resolved_occurred
    ON dev_issues(group_name, resolved, occurred_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS dev_issues_resolved_updated
    ON dev_issues(resolved, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS dev_issues_author
    ON dev_issues(author_id, occurred_at DESC);

  CREATE TABLE IF NOT EXISTS dev_issue_sequence (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    last_number INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO dev_issue_sequence(id, last_number)
    VALUES(1, COALESCE((SELECT MAX(number) FROM dev_issues), 0));

  CREATE TABLE IF NOT EXISTS dev_issue_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id INTEGER NOT NULL REFERENCES dev_issues(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    event TEXT NOT NULL DEFAULT 'comment'
      CHECK(event IN ('comment', 'resolved', 'reopened', 'edited', 'adopted')),
    body TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dev_issue_comments_issue
    ON dev_issue_comments(issue_id, id ASC);

  CREATE TABLE IF NOT EXISTS dev_issue_files (
    id TEXT PRIMARY KEY,
    issue_id INTEGER REFERENCES dev_issues(id) ON DELETE CASCADE,
    comment_id INTEGER REFERENCES dev_issue_comments(id) ON DELETE CASCADE,
    slot TEXT NOT NULL DEFAULT 'problem'
      CHECK(slot IN ('problem', 'solution', 'comment')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    uploader_id INTEGER NOT NULL REFERENCES users(id),
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    storage_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dev_issue_files_issue
    ON dev_issue_files(issue_id, slot, sort_order ASC);
  CREATE INDEX IF NOT EXISTS dev_issue_files_comment
    ON dev_issue_files(comment_id, sort_order ASC);
  CREATE INDEX IF NOT EXISTS dev_issue_files_draft
    ON dev_issue_files(uploader_id, created_at)
    WHERE issue_id IS NULL AND comment_id IS NULL;
`);

function runTx(work) {
  if (db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function nextDevIssueNumber() {
  db.prepare(`
    UPDATE dev_issue_sequence
    SET last_number = MAX(last_number, COALESCE((SELECT MAX(number) FROM dev_issues), 0)) + 1
    WHERE id = 1
  `).run();
  return db.prepare('SELECT last_number AS n FROM dev_issue_sequence WHERE id = 1').get().n;
}

function requireDevIssueUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问或记录开发问题。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function authorDisplaySql(alias = 'u') {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.username)`;
}

function shanghaiNowMinute(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

function isValidYmd(year, month, day) {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function normalizeOccurredAt(rawValue, fallbackNow = true) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    if (fallbackNow) return shanghaiNowMinute();
    fail(400, '请填写遇到问题的时间。');
  }
  if (typeof rawValue !== 'string') fail(400, '遇到时间格式无效。');
  const trimmed = rawValue.trim();

  const localMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = localMatch[4] !== undefined ? Number(localMatch[4]) : 0;
    const minute = localMatch[5] !== undefined ? Number(localMatch[5]) : 0;
    const second = localMatch[6] !== undefined ? Number(localMatch[6]) : 0;
    if (!isValidYmd(year, month, day) || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      fail(400, '遇到时间不是有效的日期与时间。');
    }
    return `${localMatch[1]}-${localMatch[2]}-${localMatch[3]} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }

  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) fail(400, '遇到时间不是有效的日期与时间。');
    const dt = new Date(parsed);
    const year = dt.getUTCFullYear();
    if (year < 2000 || year > 2100) fail(400, '遇到时间年份超出有效范围。');
    return shanghaiNowMinute(dt);
  }

  fail(400, '遇到时间格式无效，请使用 YYYY-MM-DD HH:mm 格式。');
}

function parseSingleLine(value, label, maxLen, required = false) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') fail(400, `${label}格式无效。`);
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (cleaned.includes('\0') || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(cleaned)) {
    fail(400, `${label}包含无效控制字符。`);
  }
  if (required && !cleaned) fail(400, `请填写${label}。`);
  if (cleaned.length > maxLen) fail(400, `${label}不能超过 ${maxLen} 个字符。`);
  return cleaned;
}

function parseMultiLine(value, label, maxLen, required = false) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') fail(400, `${label}格式无效。`);
  const cleaned = value.replace(/\r\n?/g, '\n').trim();
  if (cleaned.includes('\0') || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(cleaned)) {
    fail(400, `${label}包含无效控制字符。`);
  }
  if (required && !cleaned) fail(400, `请填写${label}。`);
  if (cleaned.length > maxLen) fail(400, `${label}不能超过 ${maxLen} 个字符。`);
  return cleaned;
}

function sanitizeReferenceUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null) return '';
  if (typeof rawUrl !== 'string') fail(400, '参考资料链接格式无效。');
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048 || /[\s\x00-\x1f]/.test(trimmed)) {
    fail(400, '参考资料链接格式无效或过长。');
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      fail(400, '参考资料站内相对链接必须以单个 / 开头。');
    }
    return trimmed;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    fail(400, `参考资料链接「${trimmed.slice(0, 64)}」不是有效的 http:// 或 https:// 网址。`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    fail(400, '参考资料链接仅支持 http://、https:// 或站内 / 路径。');
  }
  return parsed.href;
}

function defaultLabelFromUrl(url) {
  if (url.startsWith('/')) return url.slice(0, 120);
  try {
    const u = new URL(url);
    const tail = (u.pathname && u.pathname !== '/' ? u.pathname : '').replace(/\/+$/, '');
    const text = `${u.hostname}${tail}`;
    return text.length > 100 ? text.slice(0, 97) + '…' : text;
  } catch {
    return url.slice(0, 100);
  }
}

export function normalizeReferences(rawRefs) {
  if (rawRefs === undefined || rawRefs === null || rawRefs === '') return [];
  if (!Array.isArray(rawRefs)) fail(400, '参考资料列表格式无效。');
  const normalized = [];
  const seen = new Set();
  for (const entry of rawRefs) {
    if (entry === null || entry === undefined) continue;
    if (typeof entry === 'string') {
      const line = entry.trim();
      if (!line) continue;
      if (/^https?:\/\/\S+$/i.test(line) || (line.startsWith('/') && !line.startsWith('//') && !/\s/.test(line))) {
        const url = sanitizeReferenceUrl(line);
        const title = defaultLabelFromUrl(url);
        const dedupeKey = `${title}\0${url}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          normalized.push({ title, url });
        }
      } else {
        const title = parseSingleLine(line, '参考资料标题', 240, true);
        const dedupeKey = `${title}\0`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          normalized.push({ title, url: '' });
        }
      }
      continue;
    }
    if (typeof entry !== 'object' || Array.isArray(entry)) {
      fail(400, '参考资料条目格式无效。');
    }
    const rawTitle = entry.title ?? entry.label ?? '';
    const rawUrl = entry.url ?? entry.href ?? '';
    const url = sanitizeReferenceUrl(rawUrl);
    let title = parseSingleLine(rawTitle, '参考资料名称', 240, false);
    if (!title && !url) continue;
    if (!title && url) title = defaultLabelFromUrl(url);
    const dedupeKey = `${title}\0${url}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      normalized.push({ title, url });
    }
  }
  if (normalized.length > MAX_REFERENCES) {
    fail(400, `单条开发问题最多可添加 ${MAX_REFERENCES} 条参考资料。`);
  }
  return normalized;
}

function parseReferencesJson(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === 'object' && typeof item.title === 'string')
      .map((item) => ({
        title: item.title,
        url: typeof item.url === 'string' ? item.url : '',
      }));
  } catch {
    return [];
  }
}

export function listAvailableDevGroups() {
  syncOrgTeamsFromDirectory();
  const ordered = [];
  const seen = new Set();
  const push = (name) => {
    const cleaned = String(name || '').trim();
    if (!cleaned || cleaned === CROSS_GROUP_NAME || seen.has(cleaned)) return;
    seen.add(cleaned);
    ordered.push(cleaned);
  };
  for (const name of CANONICAL_TEAM_ORDER) push(name);
  for (const name of selectableRepoGroups()) push(name);
  for (const row of db.prepare("SELECT DISTINCT group_name FROM dev_issues WHERE group_name <> ''").all()) {
    push(row.group_name);
  }
  ordered.push(CROSS_GROUP_NAME);
  return ordered;
}

function getUserOwnGroups(userId) {
  const names = new Set([
    ...getOrgUserGroupNames(userId),
    ...userGroups(userId),
  ]);
  const rank = (name) => {
    const idx = CANONICAL_TEAM_ORDER.indexOf(name);
    return idx === -1 ? CANONICAL_TEAM_ORDER.length : idx;
  };
  return [...names]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh-CN'));
}

function getGroupLeaderIdsByName(groupName) {
  if (!groupName || groupName === CROSS_GROUP_NAME) return [];
  const team = db.prepare("SELECT id FROM pc_teams WHERE name=? AND id<>'' LIMIT 1").get(groupName);
  if (!team) return [];
  return db.prepare(`
    SELECT l.user_id AS userId
    FROM org_team_leaders l
    WHERE l.team_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM feishu_directory_members d WHERE d.user_id = l.user_id AND d.listed = 0
      )
  `).all(team.id).map((r) => r.userId);
}

function isGroupLeaderForName(user, groupName) {
  if (!user || user.personalOnly || !groupName || groupName === CROSS_GROUP_NAME) return false;
  const team = db.prepare("SELECT id FROM pc_teams WHERE name=? AND id<>'' LIMIT 1").get(groupName);
  if (!team) return false;
  return leadsOrgTeam(user.id, team.id);
}

function canManageDevIssue(user, issueRow) {
  if (!user || !issueRow) return false;
  if (issueRow.author_id === user.id || issueRow.authorId === user.id) return true;
  if (isFullSiteAdmin(user)) return true;
  const groupName = issueRow.group_name ?? issueRow.groupName ?? '';
  return isGroupLeaderForName(user, groupName);
}

function resolveValidGroupName(rawGroup) {
  const groupName = parseSingleLine(rawGroup, '所属组别', 60, true);
  const available = listAvailableDevGroups();
  if (!available.includes(groupName)) {
    fail(400, `无效的所属组别「${groupName}」，请从现有组别中选择。`);
  }
  return groupName;
}

function buildGroupTypeMap(availableGroups) {
  const map = {};
  for (const g of availableGroups) {
    map[g] = GROUP_TYPE_PRESETS[g] ? [...GROUP_TYPE_PRESETS[g]] : [...DEFAULT_FALLBACK_TYPES];
  }
  const customRows = db.prepare(`
    SELECT group_name AS groupName, problem_type AS problemType, COUNT(*) AS cnt
    FROM dev_issues
    GROUP BY group_name, problem_type
    ORDER BY cnt DESC, problem_type ASC
  `).all();
  for (const row of customRows) {
    if (!map[row.groupName]) map[row.groupName] = [...DEFAULT_FALLBACK_TYPES];
    if (row.problemType && !map[row.groupName].includes(row.problemType)) {
      map[row.groupName].push(row.problemType);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Image magic-byte verification & streaming multipart upload
// ---------------------------------------------------------------------------
function detectImageSignature(head) {
  if (!Buffer.isBuffer(head) || head.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }
  // JPEG: FF D8 FF
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  // GIF87a / GIF89a
  if (
    head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: '.gif' };
  }
  // WebP: RIFF....WEBP
  if (
    head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
    head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  // BMP: 42 4D ("BM") with header >= 26 bytes
  if (head.length >= 26 && head[0] === 0x42 && head[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp' };
  }
  return null;
}

function sanitizeImageFileName(rawName, fallbackExt) {
  const base = String(rawName || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*]+/g, '_')
    .trim();
  if (!base) return `screenshot${fallbackExt}`;
  const withoutExt = base.replace(/\.[a-z0-9]{1,8}$/i, '').slice(0, 120) || 'screenshot';
  return `${withoutExt}${fallbackExt}`;
}

function parseMultipartBoundary(contentType) {
  const ct = String(contentType || '');
  if (!ct.toLowerCase().startsWith('multipart/form-data')) return null;
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(ct);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  return boundary && boundary.length <= 200 ? boundary : null;
}

function parsePartDisposition(headerText) {
  let name = '';
  let filename = null;
  for (const rawLine of headerText.split('\r\n')) {
    const colon = rawLine.indexOf(':');
    if (colon < 0) continue;
    const key = rawLine.slice(0, colon).trim().toLowerCase();
    const val = rawLine.slice(colon + 1).trim();
    if (key === 'content-disposition') {
      const nm = /\bname="([^"]*)"/i.exec(val);
      if (nm) name = nm[1];
      const fnStar = /\bfilename\*=UTF-8''([^;\r\n]+)/i.exec(val);
      const fnPlain = /\bfilename="([^"]*)"/i.exec(val);
      if (fnStar) {
        try { filename = decodeURIComponent(fnStar[1].trim()); } catch { filename = fnStar[1].trim(); }
      } else if (fnPlain) {
        filename = fnPlain[1];
      }
    }
  }
  return { name, filename };
}

async function writeAllToHandle(handle, chunk) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    if (bytesWritten <= 0) throw new Error('写入截图文件失败。');
    offset += bytesWritten;
  }
}

async function sweepStaleDraftFiles() {
  const nowMs = Date.now();
  if (nowMs - lastOrphanSweepAt < 10 * 60 * 1000) return;
  lastOrphanSweepAt = nowMs;
  const cutoffIso = new Date(nowMs - DRAFT_FILE_TTL_MS).toISOString();
  const stale = db.prepare(`
    SELECT id, storage_name AS storageName
    FROM dev_issue_files
    WHERE issue_id IS NULL AND comment_id IS NULL AND created_at < ?
    LIMIT 64
  `).all(cutoffIso);
  if (!stale.length) return;
  const del = db.prepare('DELETE FROM dev_issue_files WHERE id=? AND issue_id IS NULL AND comment_id IS NULL');
  for (const row of stale) {
    const info = del.run(row.id);
    if (info.changes > 0 && row.storageName) {
      await rm(join(devIssueFilesRoot, row.storageName), { force: true }).catch(() => {});
    }
  }
}

async function uploadDevIssueImage(req, user) {
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    fail(429, '当前并发上传截图较多，请稍候重试。');
  }
  const boundary = parseMultipartBoundary(req.headers['content-type']);
  if (!boundary) fail(400, '请使用 multipart/form-data 格式上传截图。');
  const declaredLen = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_DEV_ISSUE_IMAGE_BYTES + 256 * 1024) {
    fail(413, '单张问题截图不能超过 20 MiB。');
  }

  activeUploads++;
  const tmpDir = join(devIssueFilesRoot, '.tmp');
  await mkdir(tmpDir, { recursive: true });
  const fileId = randomUUID().replace(/-/g, '');
  const tmpPath = join(tmpDir, `${fileId}.part`);

  const dashBoundary = Buffer.from(`--${boundary}`, 'utf8');
  const crlfDashBoundary = Buffer.from(`\r\n--${boundary}`, 'utf8');
  const headerSep = Buffer.from('\r\n\r\n', 'utf8');
  const keepTail = crlfDashBoundary.length + 4;
  const MAX_HEADER_BYTES = 16 * 1024;

  let buf = Buffer.alloc(0);
  let state = 'preamble';
  let partCount = 0;
  let fileHandle = null;
  let hasFile = false;
  let rawOriginalName = '';
  let fileSize = 0;
  const headChunks = [];
  let headLen = 0;
  const sha = createHash('sha256');

  const appendSlice = async (slice) => {
    if (!slice.length) return;
    fileSize += slice.length;
    if (fileSize > MAX_DEV_ISSUE_IMAGE_BYTES) {
      fail(413, '单张问题截图不能超过 20 MiB。');
    }
    if (headLen < 32) {
      const take = slice.subarray(0, 32 - headLen);
      headChunks.push(Buffer.from(take));
      headLen += take.length;
    }
    sha.update(slice);
    await writeAllToHandle(fileHandle, slice);
  };

  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (state === 'done') continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let progress = true;
      while (progress && state !== 'done') {
        progress = false;
        if (state === 'preamble') {
          const idx = buf.indexOf(dashBoundary);
          if (idx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单头不完整。');
            break;
          }
          buf = buf.subarray(idx + dashBoundary.length);
          state = 'after-boundary';
          progress = true;
        } else if (state === 'after-boundary') {
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) {
            state = 'done';
            buf = Buffer.alloc(0);
            break;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) {
            buf = buf.subarray(2);
            state = 'headers';
            progress = true;
          } else {
            fail(400, '上传表单边界无效。');
          }
        } else if (state === 'headers') {
          const sepIdx = buf.indexOf(headerSep);
          if (sepIdx === -1) {
            if (buf.length > MAX_HEADER_BYTES) fail(400, '上传表单头过长。');
            break;
          }
          const headerText = buf.subarray(0, sepIdx).toString('utf8');
          buf = buf.subarray(sepIdx + 4);
          partCount++;
          if (partCount > 12) fail(400, '上传表单字段过多。');
          const { name, filename } = parsePartDisposition(headerText);
          if (filename !== null && (name === 'file' || name === 'image')) {
            if (hasFile) fail(400, '单次请求只能上传一张截图。');
            hasFile = true;
            rawOriginalName = filename;
            fileHandle = await open(tmpPath, 'w');
            state = 'file';
          } else {
            state = 'skip-field';
          }
          progress = true;
        } else if (state === 'file') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            await appendSlice(buf.subarray(0, idx));
            await fileHandle.close();
            fileHandle = null;
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail) {
            const safeEnd = buf.length - keepTail;
            await appendSlice(buf.subarray(0, safeEnd));
            buf = buf.subarray(safeEnd);
          }
        } else if (state === 'skip-field') {
          const idx = buf.indexOf(crlfDashBoundary);
          if (idx !== -1) {
            buf = buf.subarray(idx + crlfDashBoundary.length);
            state = 'after-boundary';
            progress = true;
          } else if (buf.length > keepTail + 4096) {
            fail(400, '附加字段过长。');
          }
        }
      }
    }

    if (state !== 'done' || !hasFile) fail(400, '未检测到有效的图片文件。');
    if (fileSize === 0) fail(400, '不能上传空的截图文件。');

    const sig = detectImageSignature(Buffer.concat(headChunks));
    if (!sig) {
      fail(400, '仅支持真实的 PNG、JPG、WebP、GIF 或 BMP 格式截图。');
    }

    const storageName = `${fileId}${sig.ext}`;
    const finalPath = join(devIssueFilesRoot, storageName);
    const cleanName = sanitizeImageFileName(rawOriginalName, sig.ext);
    const sha256 = sha.digest('hex');
    const at = now();

    await rename(tmpPath, finalPath);
    db.prepare(`
      INSERT INTO dev_issue_files(
        id, issue_id, comment_id, slot, sort_order,
        uploader_id, original_name, mime_type, size_bytes, sha256, storage_name, created_at
      ) VALUES(?, NULL, NULL, 'problem', 0, ?, ?, ?, ?, ?, ?, ?)
    `).run(fileId, user.id, cleanName, sig.mime, fileSize, sha256, storageName, at);

    void sweepStaleDraftFiles();

    return {
      image: formatFileRecord({
        id: fileId,
        slot: 'problem',
        originalName: cleanName,
        mimeType: sig.mime,
        sizeBytes: fileSize,
        createdAt: at,
      }),
    };
  } catch (error) {
    if (fileHandle) await fileHandle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    activeUploads = Math.max(0, activeUploads - 1);
  }
}

async function serveDevIssueImage(req, res, fileId) {
  if (!/^[a-f0-9]{32}$/.test(fileId)) fail(404, '找不到该问题截图。');
  const row = db.prepare(`
    SELECT id, original_name AS originalName, mime_type AS mimeType,
           size_bytes AS sizeBytes, sha256, storage_name AS storageName
    FROM dev_issue_files
    WHERE id = ?
  `).get(fileId);
  if (!row) fail(404, '找不到该问题截图。');

  const etag = `"${row.sha256 || row.id}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': 'private, max-age=86400, immutable',
    }).end();
    return;
  }

  const diskPath = join(devIssueFilesRoot, row.storageName);
  let info;
  try {
    info = await stat(diskPath);
  } catch {
    fail(404, '该截图文件在存储卷中不存在。');
  }

  const encodedName = encodeURIComponent(row.originalName || 'screenshot.png');
  res.writeHead(200, {
    'Content-Type': row.mimeType || 'image/png',
    'Content-Length': info.size,
    ETag: etag,
    'Cache-Control': 'private, max-age=86400, immutable',
    'Content-Security-Policy': "default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename="screenshot"; filename*=UTF-8''${encodedName}`,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await pipeline(createReadStream(diskPath), res).catch(() => {
    if (!res.writableEnded) res.destroy();
  });
}

function formatFileRecord(row) {
  return {
    id: row.id,
    slot: row.slot || 'problem',
    name: row.originalName,
    mimeType: row.mimeType,
    sizeBytes: Number(row.sizeBytes || 0),
    url: `/api/dev-issues/images/${encodeURIComponent(row.id)}`,
    createdAt: row.createdAt,
  };
}

function normalizeImageIdList(rawIds, maxCount, label) {
  if (rawIds === undefined || rawIds === null) return [];
  if (!Array.isArray(rawIds)) fail(400, `${label}列表格式无效。`);
  const unique = [];
  const seen = new Set();
  for (const raw of rawIds) {
    if (typeof raw !== 'string') fail(400, `${label}标识无效。`);
    const id = raw.trim();
    if (!id) continue;
    if (!/^[a-f0-9]{32}$/.test(id)) fail(400, `${label}标识格式无效。`);
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unique.length > maxCount) {
    fail(400, `${label}最多上传 ${maxCount} 张。`);
  }
  return unique;
}

function syncIssueImagesTx(issueId, userId, problemIds, solutionIds) {
  const overlap = problemIds.find((id) => solutionIds.includes(id));
  if (overlap) fail(400, '同一张图片不能重复绑定到问题截图和解决截图。');

  const existingRows = db.prepare(`
    SELECT id, storage_name AS storageName
    FROM dev_issue_files
    WHERE issue_id = ? AND comment_id IS NULL
  `).all(issueId);
  const existingMap = new Map(existingRows.map((r) => [r.id, r]));

  const desiredEntries = [
    ...problemIds.map((id, index) => ({ id, slot: 'problem', sortOrder: index })),
    ...solutionIds.map((id, index) => ({ id, slot: 'solution', sortOrder: index })),
  ];
  const desiredSet = new Set(desiredEntries.map((e) => e.id));

  const fetchFile = db.prepare(`
    SELECT id, issue_id AS issueId, comment_id AS commentId, uploader_id AS uploaderId
    FROM dev_issue_files
    WHERE id = ?
  `);
  const bindStmt = db.prepare(`
    UPDATE dev_issue_files
    SET issue_id = ?, comment_id = NULL, slot = ?, sort_order = ?
    WHERE id = ?
  `);

  for (const entry of desiredEntries) {
    const f = fetchFile.get(entry.id);
    if (!f) fail(400, '所选截图不存在或已过期，请重新上传。');
    if (f.commentId !== null) fail(400, '该图片已关联至评论，请重新上传。');
    if (f.issueId !== null && f.issueId !== issueId) {
      fail(403, '该图片已归属其他问题记录。');
    }
    if (f.issueId === null && f.uploaderId !== userId) {
      fail(403, '只能绑定本人上传的截图文件。');
    }
    bindStmt.run(issueId, entry.slot, entry.sortOrder, entry.id);
  }

  const removedStorageNames = [];
  const delStmt = db.prepare('DELETE FROM dev_issue_files WHERE id = ?');
  for (const [oldId, oldRow] of existingMap.entries()) {
    if (!desiredSet.has(oldId)) {
      delStmt.run(oldId);
      if (oldRow.storageName) removedStorageNames.push(oldRow.storageName);
    }
  }
  return removedStorageNames;
}

function attachCommentImagesTx(issueId, commentId, userId, imageIds) {
  if (!imageIds.length) return;
  const fetchFile = db.prepare(`
    SELECT id, issue_id AS issueId, comment_id AS commentId, uploader_id AS uploaderId
    FROM dev_issue_files
    WHERE id = ?
  `);
  const bindStmt = db.prepare(`
    UPDATE dev_issue_files
    SET issue_id = ?, comment_id = ?, slot = 'comment', sort_order = ?
    WHERE id = ?
  `);
  imageIds.forEach((id, idx) => {
    const f = fetchFile.get(id);
    if (!f) fail(400, '评论附图不存在或已过期，请重新上传。');
    if (f.issueId !== null || f.commentId !== null) {
      fail(400, '该评论附图已被使用，请重新上传。');
    }
    if (f.uploaderId !== userId) {
      fail(403, '只能附加本人上传的评论截图。');
    }
    bindStmt.run(issueId, commentId, idx, id);
  });
}

async function unlinkFilesQuietly(storageNames) {
  for (const name of storageNames) {
    if (name) {
      await rm(join(devIssueFilesRoot, name), { force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Query & serialization helpers
// ---------------------------------------------------------------------------
function loadAvatarVersions(usernames) {
  const names = [...new Set([...(usernames || [])].map((s) => String(s || '').trim()).filter(Boolean))];
  if (!names.length) return {};
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='profile_avatars'").get()) {
    return {};
  }
  const placeholders = names.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT u.username, a.version
    FROM profile_avatars a
    JOIN users u ON u.id = a.user_id
    WHERE u.username IN (${placeholders})
  `).all(...names);
  return Object.fromEntries(rows.map((r) => [r.username, r.version]));
}

function loadFilesByIssueIds(issueIds) {
  const byIssue = new Map();
  if (!issueIds.length) return byIssue;
  const placeholders = issueIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, issue_id AS issueId, comment_id AS commentId, slot, sort_order AS sortOrder,
           original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes, created_at AS createdAt
    FROM dev_issue_files
    WHERE issue_id IN (${placeholders}) AND comment_id IS NULL
    ORDER BY slot ASC, sort_order ASC, created_at ASC
  `).all(...issueIds);
  for (const row of rows) {
    let bucket = byIssue.get(row.issueId);
    if (!bucket) {
      bucket = { problem: [], solution: [] };
      byIssue.set(row.issueId, bucket);
    }
    const formatted = formatFileRecord(row);
    if (row.slot === 'solution') bucket.solution.push(formatted);
    else bucket.problem.push(formatted);
  }
  return byIssue;
}

function getDevIssueDetail(user, number) {
  if (!Number.isInteger(number) || number < 1) fail(404, '找不到该开发问题记录。');
  const row = db.prepare(`
    SELECT d.id, d.number, d.group_name AS groupName,
           d.author_id AS authorId, u.username AS author, ${authorDisplaySql('u')} AS authorName,
           d.occurred_at AS occurredAt, d.problem_type AS problemType,
           d.title, d.problem_detail AS problemDetail,
           d.resolved, d.solution, d.references_json AS referencesJson, d.reference_note AS referenceNote,
           d.resolved_at AS resolvedAt, d.resolved_by AS resolvedById,
           ru.username AS resolvedBy, ${authorDisplaySql('ru')} AS resolvedByName,
           d.created_at AS createdAt, d.updated_at AS updatedAt
    FROM dev_issues d
    JOIN users u ON u.id = d.author_id
    LEFT JOIN users ru ON ru.id = d.resolved_by
    WHERE d.number = ?
  `).get(number);
  if (!row) fail(404, '找不到该开发问题记录。');

  const filesMap = loadFilesByIssueIds([row.id]);
  const issueFiles = filesMap.get(row.id) || { problem: [], solution: [] };

  const commentRows = db.prepare(`
    SELECT c.id, c.user_id AS userId, u.username AS author, ${authorDisplaySql('u')} AS authorName,
           c.event, c.body, c.created_at AS createdAt
    FROM dev_issue_comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.issue_id = ?
    ORDER BY c.id ASC
  `).all(row.id);

  const commentImagesByComment = new Map();
  if (commentRows.length) {
    const cRows = db.prepare(`
      SELECT id, comment_id AS commentId, slot, original_name AS originalName,
             mime_type AS mimeType, size_bytes AS sizeBytes, created_at AS createdAt
      FROM dev_issue_files
      WHERE issue_id = ? AND comment_id IS NOT NULL
      ORDER BY sort_order ASC, created_at ASC
    `).all(row.id);
    for (const cr of cRows) {
      let arr = commentImagesByComment.get(cr.commentId);
      if (!arr) {
        arr = [];
        commentImagesByComment.set(cr.commentId, arr);
      }
      arr.push(formatFileRecord(cr));
    }
  }

  const canManage = canManageDevIssue(user, row);
  const comments = commentRows.map((c) => ({
    id: c.id,
    userId: c.userId,
    author: c.author,
    authorName: c.authorName,
    event: c.event,
    body: c.body,
    images: commentImagesByComment.get(c.id) || [],
    createdAt: c.createdAt,
    canDelete: c.event === 'comment' && (c.userId === user.id || canManage),
    canAdopt: c.event === 'comment' && Boolean(c.body.trim()) && canManage,
  }));

  const references = parseReferencesJson(row.referencesJson);
  const avatarNames = new Set([row.author, row.resolvedBy, ...comments.map((c) => c.author)].filter(Boolean));

  return {
    number: row.number,
    groupName: row.groupName,
    authorId: row.authorId,
    author: row.author,
    authorName: row.authorName,
    authorGroups: getUserOwnGroups(row.authorId),
    occurredAt: row.occurredAt,
    problemType: row.problemType,
    title: row.title,
    problemDetail: row.problemDetail,
    problemImages: issueFiles.problem,
    resolved: Boolean(row.resolved),
    solution: row.solution,
    solutionImages: issueFiles.solution,
    references,
    referenceNote: row.referenceNote || '',
    resolvedAt: row.resolvedAt || null,
    resolvedBy: row.resolvedBy || '',
    resolvedByName: row.resolvedByName || '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    comments,
    commentCount: comments.filter((c) => c.event === 'comment').length,
    avatars: loadAvatarVersions(avatarNames),
    canEdit: canManage,
    canResolve: canManage,
    canDelete: canManage,
  };
}

function queryFilteredDevIssues(user, params) {
  const availableGroups = listAvailableDevGroups();
  const groupFilter = (params.get('group') || 'all').trim();
  if (groupFilter !== 'all' && !availableGroups.includes(groupFilter)) {
    fail(400, '无效的组别筛选参数。');
  }
  const statusFilter = (params.get('status') || 'all').trim();
  if (!['all', 'unresolved', 'resolved'].includes(statusFilter)) {
    fail(400, '无效的解决状态筛选参数。');
  }
  const typeFilter = (params.get('type') || '').trim();
  const mineOnly = params.get('mine') === '1';
  const authorFilter = (params.get('author') || '').trim();
  const dateFrom = (params.get('from') || '').trim();
  const dateTo = (params.get('to') || '').trim();
  if (dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) fail(400, '起始日期格式应为 YYYY-MM-DD。');
  if (dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) fail(400, '截止日期格式应为 YYYY-MM-DD。');
  const query = (params.get('q') || '').trim().slice(0, 200).toLowerCase();
  const sort = (params.get('sort') || 'occurred_desc').trim();
  if (!['occurred_desc', 'occurred_asc', 'updated_desc', 'unresolved_first'].includes(sort)) {
    fail(400, '无效的排序方式。');
  }

  // Global per-group stats (unaffected by group/status filters so group tabs stay accurate)
  const groupAggRows = db.prepare(`
    SELECT group_name AS groupName,
           COUNT(*) AS total,
           SUM(CASE WHEN resolved = 1 THEN 1 ELSE 0 END) AS resolvedCount,
           SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS unresolvedCount
    FROM dev_issues
    GROUP BY group_name
  `).all();
  const groupAggMap = new Map(groupAggRows.map((r) => [r.groupName, r]));
  let globalTotal = 0;
  let globalResolved = 0;
  let globalUnresolved = 0;
  const groupStats = availableGroups.map((name) => {
    const r = groupAggMap.get(name);
    const total = Number(r?.total || 0);
    const resolvedCount = Number(r?.resolvedCount || 0);
    const unresolvedCount = Number(r?.unresolvedCount || 0);
    globalTotal += total;
    globalResolved += resolvedCount;
    globalUnresolved += unresolvedCount;
    return {
      name,
      total,
      resolved: resolvedCount,
      unresolved: unresolvedCount,
    };
  });

  const mineAgg = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN resolved = 1 THEN 1 ELSE 0 END) AS resolvedCount,
           SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS unresolvedCount
    FROM dev_issues
    WHERE author_id = ?
  `).get(user.id);

  // Pull candidate rows (apply SQL-level filters except status/type so we can compute facet counts cleanly)
  const where = [];
  const args = [];
  if (groupFilter !== 'all') {
    where.push('d.group_name = ?');
    args.push(groupFilter);
  }
  if (mineOnly) {
    where.push('d.author_id = ?');
    args.push(user.id);
  }
  if (authorFilter) {
    where.push('u.username = ?');
    args.push(authorFilter);
  }
  if (dateFrom) {
    where.push('substr(d.occurred_at, 1, 10) >= ?');
    args.push(dateFrom);
  }
  if (dateTo) {
    where.push('substr(d.occurred_at, 1, 10) <= ?');
    args.push(dateTo);
  }

  const rawRows = db.prepare(`
    SELECT d.id, d.number, d.group_name AS groupName,
           d.author_id AS authorId, u.username AS author, ${authorDisplaySql('u')} AS authorName,
           d.occurred_at AS occurredAt, d.problem_type AS problemType,
           d.title, d.problem_detail AS problemDetail,
           d.resolved, d.solution, d.references_json AS referencesJson, d.reference_note AS referenceNote,
           d.resolved_at AS resolvedAt,
           ru.username AS resolvedBy, ${authorDisplaySql('ru')} AS resolvedByName,
           d.created_at AS createdAt, d.updated_at AS updatedAt,
           (SELECT COUNT(*) FROM dev_issue_comments c WHERE c.issue_id = d.id AND c.event = 'comment') AS commentCount
    FROM dev_issues d
    JOIN users u ON u.id = d.author_id
    LEFT JOIN users ru ON ru.id = d.resolved_by
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
  `).all(...args);

  // Text query filtering across all fields
  let searched = rawRows;
  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    searched = rawRows.filter((row) => {
      const refs = parseReferencesJson(row.referencesJson);
      const hay = [
        `#${row.number}`,
        row.groupName,
        row.problemType,
        row.title,
        row.problemDetail,
        row.solution,
        row.referenceNote,
        row.author,
        row.authorName,
        row.occurredAt,
        ...refs.flatMap((r) => [r.title, r.url]),
      ].join(' ').toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  // Facet counts for problem types within current group + query
  const typeCountMap = new Map();
  for (const row of searched) {
    if (statusFilter === 'resolved' && !row.resolved) continue;
    if (statusFilter === 'unresolved' && row.resolved) continue;
    typeCountMap.set(row.problemType, (typeCountMap.get(row.problemType) || 0) + 1);
  }
  const typeStats = [...typeCountMap.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type, 'zh-CN'));

  if (typeFilter) {
    searched = searched.filter((row) => row.problemType === typeFilter);
  }

  let scopedResolved = 0;
  let scopedUnresolved = 0;
  for (const row of searched) {
    if (row.resolved) scopedResolved++;
    else scopedUnresolved++;
  }

  let finalRows = searched;
  if (statusFilter === 'resolved') {
    finalRows = searched.filter((row) => row.resolved === 1);
  } else if (statusFilter === 'unresolved') {
    finalRows = searched.filter((row) => row.resolved === 0);
  }

  finalRows.sort((a, b) => {
    if (sort === 'unresolved_first') {
      if (a.resolved !== b.resolved) return a.resolved - b.resolved;
      return b.occurredAt.localeCompare(a.occurredAt) || b.number - a.number;
    }
    if (sort === 'occurred_asc') {
      return a.occurredAt.localeCompare(b.occurredAt) || a.number - b.number;
    }
    if (sort === 'updated_desc') {
      return b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
    }
    return b.occurredAt.localeCompare(a.occurredAt) || b.number - a.number;
  });

  const authors = db.prepare(`
    SELECT DISTINCT u.username, ${authorDisplaySql('u')} AS name
    FROM dev_issues d
    JOIN users u ON u.id = d.author_id
    ORDER BY name COLLATE NOCASE ASC
  `).all();

  return {
    availableGroups,
    groupStats,
    globalCounts: {
      total: globalTotal,
      resolved: globalResolved,
      unresolved: globalUnresolved,
      mineTotal: Number(mineAgg?.total || 0),
      mineResolved: Number(mineAgg?.resolvedCount || 0),
      mineUnresolved: Number(mineAgg?.unresolvedCount || 0),
    },
    scopedCounts: {
      total: scopedResolved + scopedUnresolved,
      resolved: scopedResolved,
      unresolved: scopedUnresolved,
    },
    typeStats,
    authors,
    rows: finalRows,
  };
}

function listDevIssues(user, params) {
  const rawLimit = params.get('limit');
  const rawOffset = params.get('offset');
  const limit = rawLimit !== null ? Math.min(500, Math.max(1, Number.parseInt(rawLimit, 10) || 100)) : 100;
  const offset = rawOffset !== null ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0;

  const result = queryFilteredDevIssues(user, params);
  const total = result.rows.length;
  const pageRows = result.rows.slice(offset, offset + limit);
  const filesMap = loadFilesByIssueIds(pageRows.map((r) => r.id));

  const items = pageRows.map((row) => {
    const files = filesMap.get(row.id) || { problem: [], solution: [] };
    const references = parseReferencesJson(row.referencesJson);
    const canManage = canManageDevIssue(user, row);
    return {
      number: row.number,
      groupName: row.groupName,
      authorId: row.authorId,
      author: row.author,
      authorName: row.authorName,
      occurredAt: row.occurredAt,
      problemType: row.problemType,
      title: row.title,
      problemDetail: row.problemDetail,
      problemImages: files.problem,
      problemImageCount: files.problem.length,
      resolved: Boolean(row.resolved),
      solution: row.solution,
      solutionImages: files.solution,
      solutionImageCount: files.solution.length,
      references,
      referenceNote: row.referenceNote || '',
      referenceCount: references.length + (row.referenceNote?.trim() ? 1 : 0),
      resolvedAt: row.resolvedAt || null,
      resolvedBy: row.resolvedBy || '',
      resolvedByName: row.resolvedByName || '',
      commentCount: Number(row.commentCount || 0),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      canEdit: canManage,
      canResolve: canManage,
      canDelete: canManage,
    };
  });

  const ownGroups = getUserOwnGroups(user.id);
  const avatarNames = new Set([
    user.username,
    ...items.flatMap((it) => [it.author, it.resolvedBy]),
  ].filter(Boolean));
  return {
    user: {
      id: user.id,
      username: user.username,
      name: user.name || user.username,
      role: user.role,
      personalOnly: Boolean(user.personalOnly),
      isAdmin: isFullSiteAdmin(user),
      groups: ownGroups,
      defaultGroup: ownGroups.find((g) => result.availableGroups.includes(g)) || result.availableGroups[0],
    },
    avatars: loadAvatarVersions(avatarNames),
    groups: result.availableGroups,
    groupStats: result.groupStats,
    typePresets: buildGroupTypeMap(result.availableGroups),
    globalCounts: result.globalCounts,
    scopedCounts: result.scopedCounts,
    typeStats: result.typeStats,
    authors: result.authors,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total,
    items,
  };
}

function csvCell(value) {
  let str = String(value ?? '').replace(/\r\n?/g, '\n');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function exportDevIssuesCsv(req, res, user, params) {
  const result = queryFilteredDevIssues(user, params);
  const filesMap = loadFilesByIssueIds(result.rows.map((r) => r.id));

  const header = [
    '编号',
    '组别',
    '遇到时间',
    '问题类型',
    '什么问题（标题）',
    '问题现象详情',
    '问题截图数',
    '问题截图路径',
    '是否已解决',
    '怎么解决的',
    '参考资料',
    '记录人',
    '解决时间',
    '最后更新时间',
  ];

  const lines = [header.map(csvCell).join(',')];
  for (const row of result.rows) {
    const files = filesMap.get(row.id) || { problem: [], solution: [] };
    const refs = parseReferencesJson(row.referencesJson);
    const refTextParts = refs.map((r) => (r.url ? `${r.title} (${r.url})` : r.title));
    if (row.referenceNote?.trim()) refTextParts.push(row.referenceNote.trim());
    lines.push([
      `#${row.number}`,
      row.groupName,
      row.occurredAt,
      row.problemType,
      row.title,
      row.problemDetail,
      String(files.problem.length),
      files.problem.map((f) => f.url).join(' ; '),
      row.resolved ? '已解决' : '未解决',
      row.solution,
      refTextParts.join('\n'),
      `${row.authorName} (@${row.author})`,
      row.resolvedAt || '',
      row.updatedAt,
    ].map(csvCell).join(','));
  }

  const groupTag = (params.get('group') || 'all') === 'all' ? '全部组别' : params.get('group');
  const dateTag = shanghaiNowMinute().slice(0, 10);
  const fileName = `开发问题汇总_${groupTag}_${dateTag}.csv`;
  const csvBuffer = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');

  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Length': csvBuffer.byteLength,
    'Content-Disposition': `attachment; filename="dev-issues.csv"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  });
  res.end(req.method === 'HEAD' ? undefined : csvBuffer);
}

// ---------------------------------------------------------------------------
// Mutations: create / update / delete / comment / resolve / adopt
// ---------------------------------------------------------------------------
function createDevIssue(user, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(400, '请求数据格式无效。');
  }
  const groupName = resolveValidGroupName(input.groupName);
  const occurredAt = normalizeOccurredAt(input.occurredAt, true);
  const problemType = parseSingleLine(input.problemType, '问题类型', 60, true);
  const title = parseSingleLine(input.title, '什么问题（标题）', 180, true);
  const problemDetail = parseMultiLine(input.problemDetail ?? '', '问题现象详情', 12000, false);
  const resolved = Boolean(input.resolved);
  const solution = parseMultiLine(input.solution ?? '', '怎么解决的', 12000, false);
  const problemImageIds = normalizeImageIdList(input.problemImageIds, MAX_PROBLEM_IMAGES, '问题截图');
  const solutionImageIds = normalizeImageIdList(input.solutionImageIds, MAX_SOLUTION_IMAGES, '解决截图');
  if (resolved && !solution && !solutionImageIds.length) {
    fail(400, '标记为已解决时，请填写「怎么解决的」（排查根因或解决方法）。');
  }
  const references = normalizeReferences(input.references);
  const referenceNote = parseMultiLine(input.referenceNote ?? '', '参考资料补充说明', 4000, false);

  const createdNumber = runTx(() => {
    const num = nextDevIssueNumber();
    const at = now();
    const resolvedAt = resolved ? at : null;
    const resolvedBy = resolved ? user.id : null;

    const insertRes = db.prepare(`
      INSERT INTO dev_issues(
        number, group_name, author_id, occurred_at, problem_type,
        title, problem_detail, resolved, solution, references_json, reference_note,
        resolved_at, resolved_by, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      num,
      groupName,
      user.id,
      occurredAt,
      problemType,
      title,
      problemDetail,
      resolved ? 1 : 0,
      solution,
      JSON.stringify(references),
      referenceNote,
      resolvedAt,
      resolvedBy,
      at,
      at,
    );
    const issueId = Number(insertRes.lastInsertRowid);
    syncIssueImagesTx(issueId, user.id, problemImageIds, solutionImageIds);

    const mentionText = [title, problemDetail, solution, referenceNote].filter(Boolean).join('\n');
    const mentionedIds = parseTextMentions(mentionText).map((u) => u.id);
    const linkUrl = `/dev-issues/#issue/${num}`;
    const actorName = getUserDisplayName(user);

    if (mentionedIds.length) {
      createNotification({
        recipients: mentionedIds,
        category: 'mention',
        eventType: 'dev_issue_mention',
        title: `${actorName} 在开发问题 #${num} 中提及了你：${title}`,
        body: `[${groupName} · ${problemType}] ${problemDetail || title}`,
        linkUrl,
        actor: user,
        meta: { number: num, groupName },
        at,
      });
    }

    if (!resolved) {
      const leaderIds = getGroupLeaderIdsByName(groupName).filter((id) => !mentionedIds.includes(id));
      if (leaderIds.length) {
        createNotification({
          recipients: leaderIds,
          category: 'issue',
          eventType: 'dev_issue_opened_unresolved',
          title: `${groupName}新增待解决开发问题 #${num}：${title}`,
          body: `${actorName} 记录了「${problemType}」问题（尚未解决）`,
          linkUrl,
          actor: user,
          meta: { number: num, groupName, problemType },
          at,
        });
      }
    }

    return num;
  });

  return { issue: getDevIssueDetail(user, createdNumber) };
}

async function updateDevIssue(user, number, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(400, '请求数据格式无效。');
  }

  let removedStorageNames = [];
  runTx(() => {
    const existing = db.prepare('SELECT * FROM dev_issues WHERE number = ?').get(number);
    if (!existing) fail(404, '找不到该开发问题记录。');
    if (!canManageDevIssue(user, existing)) {
      fail(403, '只有问题记录人、所属组组长或网站管理员可以编辑此记录。');
    }
    if (
      typeof input.expectedUpdatedAt === 'string' &&
      input.expectedUpdatedAt &&
      input.expectedUpdatedAt !== existing.updated_at
    ) {
      fail(409, '该开发问题已被其他人更新，请刷新后再保存修改。');
    }

    const nextGroup = input.groupName !== undefined
      ? resolveValidGroupName(input.groupName)
      : existing.group_name;
    if (nextGroup !== existing.group_name && existing.author_id !== user.id && !isFullSiteAdmin(user)) {
      if (!isGroupLeaderForName(user, nextGroup)) {
        fail(403, '组长只能将问题调整至本人负责的组别。');
      }
    }

    const nextOccurredAt = input.occurredAt !== undefined
      ? normalizeOccurredAt(input.occurredAt, false)
      : existing.occurred_at;
    const nextType = input.problemType !== undefined
      ? parseSingleLine(input.problemType, '问题类型', 60, true)
      : existing.problem_type;
    const nextTitle = input.title !== undefined
      ? parseSingleLine(input.title, '什么问题（标题）', 180, true)
      : existing.title;
    const nextDetail = input.problemDetail !== undefined
      ? parseMultiLine(input.problemDetail, '问题现象详情', 12000, false)
      : existing.problem_detail;
    const nextResolved = input.resolved !== undefined
      ? Boolean(input.resolved)
      : Boolean(existing.resolved);
    const nextSolution = input.solution !== undefined
      ? parseMultiLine(input.solution, '怎么解决的', 12000, false)
      : existing.solution;
    const nextRefs = input.references !== undefined
      ? normalizeReferences(input.references)
      : parseReferencesJson(existing.references_json);
    const nextRefNote = input.referenceNote !== undefined
      ? parseMultiLine(input.referenceNote, '参考资料补充说明', 4000, false)
      : existing.reference_note;

    const currentFiles = loadFilesByIssueIds([existing.id]).get(existing.id) || { problem: [], solution: [] };
    const problemImageIds = input.problemImageIds !== undefined
      ? normalizeImageIdList(input.problemImageIds, MAX_PROBLEM_IMAGES, '问题截图')
      : currentFiles.problem.map((f) => f.id);
    const solutionImageIds = input.solutionImageIds !== undefined
      ? normalizeImageIdList(input.solutionImageIds, MAX_SOLUTION_IMAGES, '解决截图')
      : currentFiles.solution.map((f) => f.id);

    if (nextResolved && !nextSolution && !solutionImageIds.length) {
      fail(400, '标记为已解决时，请填写「怎么解决的」（排查根因或解决方法）。');
    }

    const at = now();
    const wasResolved = Boolean(existing.resolved);
    let resolvedAt = existing.resolved_at;
    let resolvedBy = existing.resolved_by;
    if (nextResolved && !wasResolved) {
      resolvedAt = at;
      resolvedBy = user.id;
    } else if (!nextResolved) {
      resolvedAt = null;
      resolvedBy = null;
    }

    db.prepare(`
      UPDATE dev_issues
      SET group_name = ?, occurred_at = ?, problem_type = ?,
          title = ?, problem_detail = ?, resolved = ?, solution = ?,
          references_json = ?, reference_note = ?,
          resolved_at = ?, resolved_by = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextGroup,
      nextOccurredAt,
      nextType,
      nextTitle,
      nextDetail,
      nextResolved ? 1 : 0,
      nextSolution,
      JSON.stringify(nextRefs),
      nextRefNote,
      resolvedAt,
      resolvedBy,
      at,
      existing.id,
    );

    removedStorageNames = syncIssueImagesTx(existing.id, user.id, problemImageIds, solutionImageIds);

    let eventKind = 'edited';
    if (!wasResolved && nextResolved) eventKind = 'resolved';
    else if (wasResolved && !nextResolved) eventKind = 'reopened';

    db.prepare(`
      INSERT INTO dev_issue_comments(issue_id, user_id, event, body, created_at)
      VALUES(?, ?, ?, '', ?)
    `).run(existing.id, user.id, eventKind, at);

    if (!wasResolved && nextResolved) {
      const commenters = db.prepare('SELECT DISTINCT user_id FROM dev_issue_comments WHERE issue_id = ?').all(existing.id).map((r) => r.user_id);
      createNotification({
        recipients: [existing.author_id, ...commenters],
        category: 'issue',
        eventType: 'dev_issue_resolved',
        title: `开发问题 #${number} 已解决：${nextTitle}`,
        body: `${getUserDisplayName(user)} 更新了解决方案：${nextSolution.slice(0, 160)}`,
        linkUrl: `/dev-issues/#issue/${number}`,
        actor: user,
        meta: { number, groupName: nextGroup },
        at,
      });
    }
  });

  if (removedStorageNames.length) {
    await unlinkFilesQuietly(removedStorageNames);
  }
  return { issue: getDevIssueDetail(user, number) };
}

async function deleteDevIssue(user, number) {
  let storageNames = [];
  runTx(() => {
    const existing = db.prepare('SELECT * FROM dev_issues WHERE number = ?').get(number);
    if (!existing) fail(404, '找不到该开发问题记录。');
    if (!canManageDevIssue(user, existing)) {
      fail(403, '只有问题记录人、所属组组长或网站管理员可以删除此记录。');
    }
    storageNames = db.prepare('SELECT storage_name AS storageName FROM dev_issue_files WHERE issue_id = ?')
      .all(existing.id)
      .map((r) => r.storageName);
    db.prepare('DELETE FROM dev_issues WHERE id = ?').run(existing.id);
  });
  await unlinkFilesQuietly(storageNames);
  return { ok: true, deletedNumber: number };
}

async function actOnDevIssue(user, number, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(400, '请求数据格式无效。');
  }
  const action = String(input.action || '').trim();
  let removedFiles = [];

  runTx(() => {
    const row = db.prepare('SELECT * FROM dev_issues WHERE number = ?').get(number);
    if (!row) fail(404, '找不到该开发问题记录。');
    const canManage = canManageDevIssue(user, row);
    const at = now();
    const linkUrl = `/dev-issues/#issue/${number}`;
    const actorName = getUserDisplayName(user);
    const commenters = db.prepare('SELECT DISTINCT user_id FROM dev_issue_comments WHERE issue_id = ?').all(row.id).map((r) => r.user_id);

    if (action === 'comment') {
      const commentBody = parseMultiLine(input.body ?? '', '评论内容', 6000, false);
      const imageIds = normalizeImageIdList(input.imageIds, MAX_COMMENT_IMAGES, '评论截图');
      if (!commentBody && !imageIds.length) {
        fail(400, '请填写评论内容或上传附图。');
      }
      const res = db.prepare(`
        INSERT INTO dev_issue_comments(issue_id, user_id, event, body, created_at)
        VALUES(?, ?, 'comment', ?, ?)
      `).run(row.id, user.id, commentBody, at);
      const commentId = Number(res.lastInsertRowid);
      attachCommentImagesTx(row.id, commentId, user.id, imageIds);
      db.prepare('UPDATE dev_issues SET updated_at = ? WHERE id = ?').run(at, row.id);

      const mentionedIds = parseTextMentions(commentBody).map((u) => u.id);
      if (mentionedIds.length) {
        createNotification({
          recipients: mentionedIds,
          category: 'mention',
          eventType: 'dev_issue_comment_mention',
          title: `${actorName} 在开发问题 #${number} 评论中提及了你`,
          body: commentBody || '上传了排查截图',
          linkUrl,
          actor: user,
          meta: { number, groupName: row.group_name },
          at,
        });
      }
      const watchTargets = [row.author_id, ...commenters].filter((id) => !mentionedIds.includes(id));
      if (watchTargets.length) {
        createNotification({
          recipients: watchTargets,
          category: 'issue',
          eventType: 'dev_issue_comment',
          title: `开发问题 #${number} 有新的排查评论：${row.title}`,
          body: `${actorName}：${commentBody || '[附加了截图]'}`,
          linkUrl,
          actor: user,
          meta: { number, groupName: row.group_name },
          at,
        });
      }
      return;
    }

    if (action === 'delete_comment') {
      const commentId = Number(input.commentId);
      if (!Number.isInteger(commentId) || commentId < 1) fail(400, '评论标识无效。');
      const comment = db.prepare("SELECT * FROM dev_issue_comments WHERE id = ? AND issue_id = ? AND event = 'comment'").get(commentId, row.id);
      if (!comment) fail(404, '找不到该评论。');
      if (comment.user_id !== user.id && !canManage) {
        fail(403, '只有评论作者本人、问题记录人、组长或管理员可以删除评论。');
      }
      removedFiles = db.prepare('SELECT storage_name AS storageName FROM dev_issue_files WHERE comment_id = ?')
        .all(commentId)
        .map((r) => r.storageName);
      db.prepare('DELETE FROM dev_issue_comments WHERE id = ?').run(commentId);
      return;
    }

    if (action === 'toggle_resolved') {
      if (!canManage) {
        fail(403, '只有问题记录人、所属组组长或网站管理员可以变更解决状态。');
      }
      const targetResolved = Boolean(input.resolved);
      const nextSolution = input.solution !== undefined
        ? parseMultiLine(input.solution, '怎么解决的', 12000, false)
        : row.solution;
      const currentFiles = loadFilesByIssueIds([row.id]).get(row.id) || { problem: [], solution: [] };
      const nextSolutionImageIds = input.solutionImageIds !== undefined
        ? normalizeImageIdList(input.solutionImageIds, MAX_SOLUTION_IMAGES, '解决截图')
        : currentFiles.solution.map((f) => f.id);

      if (targetResolved && !nextSolution && !nextSolutionImageIds.length) {
        fail(400, '标记为已解决时，请填写「怎么解决的」（排查根因或解决方法）。');
      }

      const nextRefs = input.references !== undefined
        ? normalizeReferences(input.references)
        : parseReferencesJson(row.references_json);
      const nextRefNote = input.referenceNote !== undefined
        ? parseMultiLine(input.referenceNote, '参考资料补充说明', 4000, false)
        : row.reference_note;

      removedFiles = syncIssueImagesTx(
        row.id,
        user.id,
        currentFiles.problem.map((f) => f.id),
        nextSolutionImageIds,
      );

      db.prepare(`
        UPDATE dev_issues
        SET resolved = ?,
            solution = ?,
            references_json = ?,
            reference_note = ?,
            resolved_at = ?,
            resolved_by = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        targetResolved ? 1 : 0,
        nextSolution,
        JSON.stringify(nextRefs),
        nextRefNote,
        targetResolved ? at : null,
        targetResolved ? user.id : null,
        at,
        row.id,
      );

      if (Boolean(row.resolved) !== targetResolved) {
        db.prepare(`
          INSERT INTO dev_issue_comments(issue_id, user_id, event, body, created_at)
          VALUES(?, ?, ?, '', ?)
        `).run(row.id, user.id, targetResolved ? 'resolved' : 'reopened', at);

        createNotification({
          recipients: [row.author_id, ...commenters],
          category: 'issue',
          eventType: targetResolved ? 'dev_issue_resolved' : 'dev_issue_reopened',
          title: `开发问题 #${number} ${targetResolved ? '已标记解决' : '重新标记为未解决'}：${row.title}`,
          body: targetResolved
            ? `${actorName}：${nextSolution.slice(0, 160)}`
            : `${actorName} 将问题重新标记为未解决`,
          linkUrl,
          actor: user,
          meta: { number, groupName: row.group_name },
          at,
        });
      }
      return;
    }

    if (action === 'adopt_comment') {
      if (!canManage) {
        fail(403, '只有问题记录人、所属组组长或网站管理员可以采纳解决方案。');
      }
      const commentId = Number(input.commentId);
      if (!Number.isInteger(commentId) || commentId < 1) fail(400, '评论标识无效。');
      const comment = db.prepare(`
        SELECT c.*, ${authorDisplaySql('u')} AS authorName
        FROM dev_issue_comments c
        JOIN users u ON u.id = c.user_id
        WHERE c.id = ? AND c.issue_id = ? AND c.event = 'comment'
      `).get(commentId, row.id);
      if (!comment || !comment.body.trim()) fail(400, '该评论没有可采纳的文字方案。');

      const appendMode = input.mode === 'append' && Boolean(row.solution.trim());
      const adoptedHeader = `（采纳自 ${comment.authorName} 的排查方案）`;
      const mergedSolution = appendMode
        ? `${row.solution.trim()}\n\n${adoptedHeader}\n${comment.body.trim()}`
        : `${adoptedHeader}\n${comment.body.trim()}`;
      if (mergedSolution.length > 12000) fail(400, '合并后的解决方案超出长度限制，请手动编辑精简。');

      db.prepare(`
        UPDATE dev_issues
        SET resolved = 1,
            solution = ?,
            resolved_at = COALESCE(resolved_at, ?),
            resolved_by = ?,
            updated_at = ?
        WHERE id = ?
      `).run(mergedSolution, at, user.id, at, row.id);

      db.prepare(`
        INSERT INTO dev_issue_comments(issue_id, user_id, event, body, created_at)
        VALUES(?, ?, 'adopted', ?, ?)
      `).run(row.id, user.id, comment.authorName, at);

      createNotification({
        recipients: [comment.user_id, row.author_id, ...commenters],
        category: 'issue',
        eventType: 'dev_issue_solution_adopted',
        title: `开发问题 #${number} 已采纳解决方案：${row.title}`,
        body: `${actorName} 采纳了 ${comment.authorName} 的方案并标记为已解决`,
        linkUrl,
        actor: user,
        meta: { number, groupName: row.group_name },
        at,
      });
      return;
    }

    fail(400, '不支持的操作类型。');
  });

  if (removedFiles.length) {
    await unlinkFilesQuietly(removedFiles);
  }
  return { issue: getDevIssueDetail(user, number) };
}

export function transferDevIssuesOnClaim(reserved, target) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dev_issues'").get()) return;
  db.prepare('UPDATE dev_issues SET author_id = ? WHERE author_id = ?').run(target, reserved);
  db.prepare('UPDATE dev_issues SET resolved_by = ? WHERE resolved_by = ?').run(target, reserved);
  db.prepare('UPDATE dev_issue_comments SET user_id = ? WHERE user_id = ?').run(target, reserved);
  db.prepare('UPDATE dev_issue_files SET uploader_id = ? WHERE uploader_id = ?').run(target, reserved);
}

// ---------------------------------------------------------------------------
// HTTP Router: /api/dev-issues
// ---------------------------------------------------------------------------
export async function devIssuesApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const user = requireDevIssueUser(req, mutate);
  const sub = pathname.slice('/api/dev-issues'.length);

  if (sub === '' || sub === '/') {
    if (req.method === 'GET') return json(res, listDevIssues(user, params));
    if (req.method === 'POST') return json(res, createDevIssue(user, await body(req)), 201);
    fail(405, '不支持此请求方法。');
  }

  if (sub === '/export.csv') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return exportDevIssuesCsv(req, res, user, params);
    }
    fail(405, '不支持此请求方法。');
  }

  if (sub === '/images') {
    if (req.method === 'POST') return json(res, await uploadDevIssueImage(req, user), 201);
    fail(405, '不支持此请求方法。');
  }

  const imageMatch = /^\/images\/([a-f0-9]{32})$/.exec(sub);
  if (imageMatch) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveDevIssueImage(req, res, imageMatch[1]);
    }
    fail(405, '不支持此请求方法。');
  }

  const issueMatch = /^\/([1-9]\d*)$/.exec(sub);
  if (issueMatch) {
    const number = Number(issueMatch[1]);
    if (req.method === 'GET') return json(res, { issue: getDevIssueDetail(user, number) });
    if (req.method === 'PATCH') return json(res, await updateDevIssue(user, number, await body(req)));
    if (req.method === 'DELETE') return json(res, await deleteDevIssue(user, number));
    fail(405, '不支持此请求方法。');
  }

  const actionMatch = /^\/([1-9]\d*)\/actions$/.exec(sub);
  if (actionMatch) {
    const number = Number(actionMatch[1]);
    if (req.method === 'POST') return json(res, await actOnDevIssue(user, number, await body(req)));
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到该开发问题汇总接口。');
}
