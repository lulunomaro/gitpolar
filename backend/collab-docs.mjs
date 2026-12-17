/**
 * @file       collab-docs.mjs
 * @brief      在线协作文档与机械/各组经验知识库后端（融合腾讯文档富文本协作与轻流结构化数据表）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, now } from './store.mjs';
import { authenticate, body, fail, json, requireOrigin } from './auth.mjs';
import { collabDocFilesRoot } from './config.mjs';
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

export const PUBLIC_SPACE_NAME = '跨组通用';
export const MAX_COLLAB_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_CONTENT_CHARS = 120000;
const MAX_REVISIONS_PER_DOC = 50;
const MAX_TABLE_COLS = 20;
const MAX_TABLE_ROWS = 500;
const PRESENCE_TTL_MS = 28000;

export const SPACE_CATEGORY_PRESETS = {
  机械组: [
    '结构与机构设计',
    'CNC / 3D打印 / 碳板工艺',
    '传动 / 轴承 / 配合公差',
    '气动与供弹拨弹经验',
    '材料选型与标准件规范',
    'SolidWorks 建模与出图规范',
    '整车装配与赛季复盘',
  ],
  硬件组: [
    '原理图与电源架构',
    'PCB 布局布线与 EMC',
    '元器件选型与立创封装库',
    '焊接贴片与板卡测试',
    '硬件排障与复盘',
  ],
  电控组: [
    'StandardRobot++ 框架规范',
    '电机控制与 PID / 前馈调参',
    'CAN / 串口 / 裁判系统协议',
    'IMU 姿态解算与滤波',
    '实车联调与排障手册',
  ],
  算法组: [
    '视觉自瞄与装甲板识别',
    '弹道解算与卡尔曼预测',
    '雷达定位与导航规划',
    '相机标定与部署环境',
  ],
  宣运组: [
    '赛事摄影摄像指南',
    '视觉设计与物料规范',
    '新媒体运营与活动策划',
  ],
  跨组通用: [
    '机电联调接口规范',
    '整车线束与供电布置',
    '赛场备赛与上场检查单',
    '新人入门与团队制度',
  ],
};

export const VEHICLE_TAG_PRESETS = [
  '全车通用',
  '英雄',
  '步兵',
  '工程 / 重装',
  '哨兵',
  '无人机 / 飞镖',
  '云台机构',
  '底盘传动',
  '发射与拨弹',
  '机械臂',
];

export const COLLAB_DOC_TEMPLATES = [
  {
    id: 'mech_experience',
    title: '机械结构设计与避坑经验',
    badge: '机械推荐',
    docType: 'doc',
    defaultSpace: '机械组',
    category: '结构与机构设计',
    vehicleTag: '全车通用',
    summary: '记录机构方案、受力工况、公差配合、轴承/标准件选型与实车踩坑总结（类腾讯文档章节排版）',
    defaultDocTitle: '【机械经验】机构设计与实车避坑总结',
    contentMd: `> [!TIP] 经验核心结论：用一句话概括本条经验能帮队友避开什么坑、推荐采用什么结构或参数。

## 1. 应用场景与工况说明
- **所属车型 / 机构**：步兵 / 云台俯仰轴 & 拨弹盘
- **受力与冲击工况**：高频正反转启停、赛场撞击载荷、连续发射振动

## 2. 推荐设计方案与配合参数
| 部位 / 零件 | 推荐材料 / 型号 | 关键公差 / 配合建议 | 备注说明 |
| --- | --- | --- | --- |
| 轴承座孔 | 7075-T6 CNC | H7（+0.015 / 0）过渡偏松 | 避免过盈过大导致薄壁轴承卡死 |
| 主轴定位 | 45号钢调质 / 304 | 轴肩 + 卡簧 / 锁紧螺母双向限位 | 严禁仅靠顶丝承受轴向冲击 |
| 紧固连接 | 12.9级杯头/沉头螺丝 | 必涂乐泰 243 中强度螺纹胶 | 振动部位做防松标记线 |

## 3. 历史踩坑现象与根因复盘
> [!WARNING] 避坑提醒：记录曾经出现过的干涉、断裂、松脱或加工返工问题，附带截图更有说服力（编辑器支持直接 Ctrl+V 粘贴截图）。

1. **踩坑现象**：实车对抗后出现异响与旷量增大。
2. **根因分析**：原方案采用单颗紧定螺钉顶平面传扭，冲击下平面压溃打滑。
3. **改进验证**：改为 D 型轴 / 键槽 / 胀紧套传扭后连续测试无松动。

## 4. 装配与维护核对项
- [ ] 已在 SolidWorks 中完成极限行程干涉检查
- [ ] 过线孔边缘已做 C0.5 / R1 倒角或加装护线环防割线
- [ ] 关键易损件已预留快速拆装扳手空间`,
    tableData: { columns: [], rows: [] },
  },
  {
    id: 'mech_sheet',
    title: '轻流式机械经验与参数多维台账',
    badge: '轻流智能表',
    docType: 'sheet',
    defaultSpace: '机械组',
    category: '材料选型与标准件规范',
    vehicleTag: '全车通用',
    summary: '像轻流 / 腾讯智能表一样按字段结构化沉淀加工公差、轴承选型、标准件经验与实车验证状态，支持在线增改与筛选',
    defaultDocTitle: '【机械经验表】常用结构配合、加工公差与标准件速查台账',
    contentMd: `> [!NOTE] 本台账采用结构化多维字段记录机械组通用参数与避坑准则。任何成员均可直接点击下方表格「+ 新增一行」补充实测经验，或按关键词快速检索。`,
    tableData: {
      columns: [
        { id: 'c_topic', name: '经验主题 / 零件部位', type: 'text' },
        { id: 'c_module', name: '适用机构', type: 'select', options: ['全车通用', '底盘传动', '云台机构', '发射与拨弹', '机械臂', '钣金/碳板护甲'] },
        { id: 'c_param', name: '推荐参数 / 配合公差', type: 'text' },
        { id: 'c_pitfall', name: '避坑要点与失效教训', type: 'text' },
        { id: 'c_verified', name: '实车已验证', type: 'checkbox' },
        { id: 'c_owner', name: '贡献人', type: 'text' },
      ],
      rows: [
        {
          id: 'r_seed_1',
          cells: {
            c_topic: '碳纤维板连接孔与沉头孔设计',
            c_module: '全车通用',
            c_param: '通孔留 +0.1~0.15mm 余量；尽量用平垫/法兰面螺钉代替深沉头',
            c_pitfall: '2mm 以下薄碳板打沉头极易分层撕裂，受拉部位边距不小于 2 倍孔径',
            c_verified: true,
            c_owner: '机械组',
          },
        },
        {
          id: 'r_seed_2',
          cells: {
            c_topic: 'CNC 内直角清根与立铣刀避空',
            c_module: '全车通用',
            c_param: '内腔转角统一倒圆角 R2~R3，方件装配角加狗骨头避空槽',
            c_pitfall: '直角内腔未留刀径圆角会导致铨洲/嘉立创 CNC 判 NG 退回或装不进去',
            c_verified: true,
            c_owner: '机械组',
          },
        },
        {
          id: 'r_seed_3',
          cells: {
            c_topic: '薄壁深沟球轴承（如 6704ZZ / 6806）轴承室配合',
            c_module: '云台机构',
            c_param: '铝件轴承孔控制正公差 +0.01~+0.02mm，轴向用挡圈压内圈/外圈分明',
            c_pitfall: '过盈压入会导致薄壁轴承滚道变形卡滞，内外圈同时被压紧会锁死云台',
            c_verified: true,
            c_owner: '机械组',
          },
        },
      ],
    },
  },
  {
    id: 'mech_machining',
    title: 'CNC / 3D打印 / 碳板加工出图规范',
    badge: '工艺规范',
    docType: 'doc',
    defaultSpace: '机械组',
    category: 'CNC / 3D打印 / 碳板工艺',
    vehicleTag: '全车通用',
    summary: '沉淀铨洲 CNC、嘉立创 3D打印、碳纤维切割与钣金折弯的设计红线、攻丝规范及发加工前自检要点',
    defaultDocTitle: '【工艺手册】CNC / 碳板 / 3D打印发加工设计规范',
    contentMd: `> [!IMPORTANT] 发加工前务必逐条对照本规范，减少报价 NG 打回率与到货后手搓返工。

## 1. CNC 机加工设计要点
- **最小壁厚**：铝合金（6061 / 7075）受力壁厚 ≥ 2.0 mm，非受力隔断 ≥ 1.5 mm。
- **螺纹孔有效深度**：铝件 M3 螺纹有效牙深建议 5~7 mm（约 2d），盲孔底部预留 2~3 mm 丝锥退刀余量；贯通板厚 ≥ 2.5 mm 方可攻 M3。
- **装夹与工序**：尽量控制在正反两面装夹完成，避免侧面深斜孔导致五轴高额加价。

## 2. 3D 打印（尼龙 PA12 / 光敏树脂 / FDM）经验
- **尼龙 PA12（SLS）**：韧性好适合护罩、导弹道与线夹；配合孔默认收缩约 0.1~0.2 mm，装铜螺母建议预留热熔孔径。
- **光敏树脂**：脆性较大，严禁用于直接承受冲击的主结构件。

## 3. 发加工前自检清单
- [ ] STEP 文件已包含单一零件实体（非多实体误导出）
- [ ] 需攻丝孔壁已在采购页 3D 视图逐孔核对螺纹规格
- [ ] 采购前已核对仓库现有库存与标准件余量`,
    tableData: { columns: [], rows: [] },
  },
  {
    id: 'mech_checklist',
    title: '整车装配与赛前机械联调检查单',
    badge: '可勾选清单',
    docType: 'doc',
    defaultSpace: '机械组',
    category: '整车装配与赛季复盘',
    vehicleTag: '全车通用',
    summary: '支持在阅读视图直接点击勾选进度的机械装配、紧固防松、气路与走线防护 Checklist',
    defaultDocTitle: '【装配检查单】整车机械总装与上场前逐项核验',
    contentMd: `> [!TIP] 在文档阅读页可直接点击每一项前的复选框打勾，团队成员可实时同步检查进度。

## 一、底盘与传动系统
- [ ] 麦轮 / 舵轮主轴锁紧螺母已涂乐泰 243 并画防松标记线
- [ ] 驱动电机减速箱输出轴无轴向窜动，联轴器/齿轮啮合间隙正常
- [ ] 电池仓限位可靠，急停剧烈碰撞下电池不滑移、不压线

## 二、云台与发射供弹系统
- [ ] Yaw / Pitch 轴全行程旋转顺畅无卡滞，滑环线束留有充足松弛余量
- [ ] 摩擦轮左右对称度与间距已用塞尺/弹丸实测核对，无偏磨
- [ ] 拨弹盘与导弹管衔接处顺滑无台阶，连续连发测试无卡弹

## 三、机电保护与规则合规
- [ ] 所有穿过碳板/铝板的线束孔均已倒角或缠绕防磨套管
- [ ] 整车长宽高、重量、装甲板安装高度与倾角符合当季规则手册`,
    tableData: { columns: [], rows: [] },
  },
  {
    id: 'blank_doc',
    title: '空白协作文档',
    badge: '富文本文档',
    docType: 'doc',
    defaultSpace: '',
    category: '',
    vehicleTag: '',
    summary: '自由编写章节、Markdown、代码块、提示框、检查清单并粘贴图片（类腾讯文档）',
    defaultDocTitle: '',
    contentMd: '',
    tableData: { columns: [], rows: [] },
  },
  {
    id: 'blank_sheet',
    title: '空白结构化数据表',
    badge: '轻流多维表',
    docType: 'sheet',
    defaultSpace: '',
    category: '',
    vehicleTag: '',
    summary: '自定义列字段（文本/单选标签/数字/复选框/链接），适合记录台账、参数库与经验清单（类轻流）',
    defaultDocTitle: '',
    contentMd: '',
    tableData: {
      columns: [
        { id: 'col_1', name: '条目名称', type: 'text' },
        { id: 'col_2', name: '分类', type: 'select', options: ['设计经验', '工艺参数', '避坑记录', '标准件选型'] },
        { id: 'col_3', name: '关键内容 / 参数', type: 'text' },
        { id: 'col_4', name: '备注说明', type: 'text' },
        { id: 'col_5', name: '已确认', type: 'checkbox' },
      ],
      rows: [
        { id: 'row_1', cells: { col_1: '', col_2: '设计经验', col_3: '', col_4: '', col_5: false } },
      ],
    },
  },
];

db.exec(`
  CREATE TABLE IF NOT EXISTS collab_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_name TEXT NOT NULL,
    parent_id INTEGER REFERENCES collab_docs(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    doc_type TEXT NOT NULL DEFAULT 'doc' CHECK(doc_type IN ('doc', 'sheet')),
    category TEXT NOT NULL DEFAULT '',
    vehicle_tag TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    content_md TEXT NOT NULL DEFAULT '',
    table_json TEXT NOT NULL DEFAULT '{"columns":[],"rows":[]}',
    edit_scope TEXT NOT NULL DEFAULT 'team_all' CHECK(edit_scope IN ('team_all', 'group_only', 'author_only')),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    author_id INTEGER NOT NULL REFERENCES users(id),
    last_editor_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS collab_docs_space_updated ON collab_docs(space_name, pinned DESC, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS collab_docs_parent ON collab_docs(parent_id);

  CREATE TABLE IF NOT EXISTS collab_doc_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL REFERENCES collab_docs(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    editor_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    content_md TEXT NOT NULL,
    table_json TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS collab_doc_revisions_doc ON collab_doc_revisions(doc_id, version DESC);

  CREATE TABLE IF NOT EXISTS collab_doc_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL REFERENCES collab_docs(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS collab_doc_comments_doc ON collab_doc_comments(doc_id, id ASC);

  CREATE TABLE IF NOT EXISTS collab_doc_files (
    id TEXT PRIMARY KEY,
    doc_id INTEGER REFERENCES collab_docs(id) ON DELETE SET NULL,
    uploader_id INTEGER NOT NULL REFERENCES users(id),
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    ext TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    storage_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS collab_doc_files_doc ON collab_doc_files(doc_id);
`);

export function transferCollabDocsOnClaim(reserved, target) {
  if (!reserved || !target || reserved === target) return;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='collab_docs'").get()) return;
  db.prepare('UPDATE collab_docs SET author_id=? WHERE author_id=?').run(target, reserved);
  db.prepare('UPDATE collab_docs SET last_editor_id=? WHERE last_editor_id=?').run(target, reserved);
  db.prepare('UPDATE collab_doc_revisions SET editor_id=? WHERE editor_id=?').run(target, reserved);
  db.prepare('UPDATE collab_doc_comments SET user_id=? WHERE user_id=?').run(target, reserved);
  db.prepare('UPDATE collab_doc_files SET uploader_id=? WHERE uploader_id=?').run(target, reserved);
}

// 实时协作在线状态（docId -> Map<peerKey, { userId, username, name, color, mode, seenAt }>）
const livePresence = new Map();
const PRESENCE_COLORS = ['#0969da', '#1a7f37', '#8250df', '#bf8700', '#cf222e', '#0e8a74'];

function prunePresence(docId) {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const peers = livePresence.get(docId);
  if (!peers) return [];
  for (const [k, entry] of peers) {
    if (entry.seenAt < cutoff) peers.delete(k);
  }
  if (!peers.size) {
    livePresence.delete(docId);
    return [];
  }
  // 同一用户多标签页合并展示（若任一标签页处于 editing 则显示 editing）
  const byUser = new Map();
  for (const entry of peers.values()) {
    const prev = byUser.get(entry.userId);
    if (!prev || (entry.mode === 'editing' && prev.mode !== 'editing') || entry.seenAt > prev.seenAt) {
      byUser.set(entry.userId, {
        userId: entry.userId,
        username: entry.username,
        name: entry.name,
        color: entry.color,
        mode: prev?.mode === 'editing' ? 'editing' : entry.mode,
      });
    }
  }
  return [...byUser.values()];
}

setInterval(() => {
  for (const docId of livePresence.keys()) prunePresence(docId);
}, 20000).unref();

function requireDocUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: true });
  if (!auth) fail(401, '请先登录后再访问协作文档。');
  if (mutate && !auth.token) requireOrigin(req);
  return auth.user;
}

function runTx(work) {
  if (db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = work();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    throw err;
  }
}

function listAvailableSpaces() {
  syncOrgTeamsFromDirectory();
  const seen = new Set();
  const ordered = [];
  const add = (raw) => {
    const name = String(raw || '').trim();
    if (!name || name === PUBLIC_SPACE_NAME || seen.has(name)) return;
    seen.add(name);
    ordered.push(name);
  };
  for (const g of CANONICAL_TEAM_ORDER) add(g);
  for (const row of db.prepare("SELECT name FROM pc_teams WHERE id <> '' ORDER BY name").all()) add(row.name);
  for (const g of selectableRepoGroups()) add(g);
  for (const row of db.prepare('SELECT DISTINCT space_name AS name FROM collab_docs ORDER BY space_name').all()) add(row.name);
  ordered.push(PUBLIC_SPACE_NAME);
  return ordered;
}

function resolveUserSpaceNames(user) {
  const set = new Set();
  for (const g of getOrgUserGroupNames(user.id)) {
    if (g) set.add(String(g).trim());
  }
  for (const g of userGroups(user.id)) {
    if (g) set.add(String(g).trim());
  }
  return [...set];
}

function isSiteAdmin(user) {
  return Boolean(user && (user.superAdmin || isFullSiteAdmin(user) || (user.role === 'admin' && !user.personalOnly)));
}

function leadsSpace(user, spaceName) {
  if (!user || user.personalOnly || !spaceName || spaceName === PUBLIC_SPACE_NAME) return false;
  const team = db.prepare("SELECT id FROM pc_teams WHERE name = ? AND id <> ''").get(spaceName);
  return Boolean(team && leadsOrgTeam(user, team.id));
}

function canManageDoc(user, row) {
  if (!user || !row) return false;
  if (isSiteAdmin(user)) return true;
  if (Number(row.author_id ?? row.authorId) === Number(user.id)) return true;
  return leadsSpace(user, row.space_name ?? row.spaceName);
}

function canEditDoc(user, row) {
  if (!user || !row) return false;
  if (canManageDoc(user, row)) return true;
  const scope = row.edit_scope ?? row.editScope ?? 'team_all';
  if (scope === 'team_all') return true;
  if (scope === 'group_only') {
    const space = row.space_name ?? row.spaceName;
    if (space === PUBLIC_SPACE_NAME) return true;
    const mySpaces = resolveUserSpaceNames(user);
    return mySpaces.includes(space);
  }
  return false;
}

function cleanSingleLine(raw, label, maxLen, required = false) {
  const val = String(raw ?? '').replace(/[\r\n\t\0]+/g, ' ').trim();
  if (required && !val) fail(400, `请填写${label}。`);
  if (val.length > maxLen) fail(400, `${label}最多 ${maxLen} 个字。`);
  return val;
}

function cleanMarkdown(raw) {
  const val = String(raw ?? '').replace(/\0/g, '').replace(/\r\n/g, '\n');
  if (val.length > MAX_CONTENT_CHARS) fail(400, `文档正文最多 ${MAX_CONTENT_CHARS} 个字符。`);
  return val;
}

function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，;；\s]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const t = String(item ?? '').replace(/[\r\n\0]+/g, '').trim().slice(0, 32);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeTableData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { columns: [], rows: [] };
  }
  const rawCols = Array.isArray(raw.columns) ? raw.columns : [];
  if (rawCols.length > MAX_TABLE_COLS) fail(400, `结构化数据表最多支持 ${MAX_TABLE_COLS} 列。`);
  const validColTypes = new Set(['text', 'select', 'number', 'checkbox', 'url']);
  const seenColIds = new Set();
  const columns = [];
  for (let i = 0; i < rawCols.length; i++) {
    const c = rawCols[i];
    if (!c || typeof c !== 'object') continue;
    const name = cleanSingleLine(c.name ?? `字段 ${i + 1}`, '表格列名', 60, true);
    let id = String(c.id || `col_${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || `col_${i + 1}`;
    while (seenColIds.has(id)) id = `${id}_${i + 1}`;
    seenColIds.add(id);
    const type = validColTypes.has(c.type) ? c.type : 'text';
    const options = type === 'select' && Array.isArray(c.options)
      ? [...new Set(c.options.map(o => cleanSingleLine(o, '选项', 40, false)).filter(Boolean))].slice(0, 30)
      : [];
    columns.push({ id, name, type, ...(type === 'select' ? { options } : {}) });
  }

  const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
  if (rawRows.length > MAX_TABLE_ROWS) fail(400, `单张结构化经验表最多 ${MAX_TABLE_ROWS} 行。`);
  const colMap = new Map(columns.map(c => [c.id, c]));
  const seenRowIds = new Set();
  const rows = [];
  for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
    const r = rawRows[rIdx];
    if (!r || typeof r !== 'object') continue;
    let rowId = String(r.id || `row_${rIdx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `row_${rIdx + 1}`;
    while (seenRowIds.has(rowId)) rowId = `${rowId}_${rIdx + 1}`;
    seenRowIds.add(rowId);
    const rawCells = r.cells && typeof r.cells === 'object' ? r.cells : {};
    const cells = {};
    for (const [cid, colDef] of colMap) {
      const v = rawCells[cid];
      if (colDef.type === 'checkbox') {
        cells[cid] = Boolean(v);
      } else {
        cells[cid] = String(v ?? '').replace(/\0/g, '').slice(0, 1000);
      }
    }
    rows.push({ id: rowId, cells });
  }
  return { columns, rows };
}

function parseJsonSafe(raw, fallback) {
  try {
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function authorNameSql(alias) {
  return `COALESCE(NULLIF(${alias}.display_name, ''), ${alias}.username)`;
}

function summarizeBody(contentMd, tableData, docType) {
  const plain = String(contentMd || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, '[图片]')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^>\s*\[![A-Z]+\]\s*/gm, '')
    .replace(/[#>*`~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (docType === 'sheet' && tableData?.columns?.length) {
    const colNames = tableData.columns.slice(0, 4).map(c => c.name).join(' / ');
    const rowCount = tableData.rows?.length || 0;
    const prefix = `结构化表（${rowCount} 条记录 · ${colNames}）`;
    return plain ? `${prefix} · ${plain.slice(0, 110)}` : prefix;
  }
  return plain.slice(0, 140);
}

function validateParentId(parentId, spaceName, selfId = null) {
  if (parentId == null || parentId === '' || parentId === 0) return null;
  const pid = Number(parentId);
  if (!Number.isInteger(pid) || pid < 1) fail(400, '上级文档标识无效。');
  if (selfId != null && pid === selfId) fail(400, '文档不能将自己设为上级目录。');
  const parent = db.prepare('SELECT id, space_name, parent_id FROM collab_docs WHERE id = ?').get(pid);
  if (!parent) fail(404, '找不到所选的上级文档。');
  if (parent.space_name !== spaceName) fail(400, '上级文档必须位于同一空间内。');
  // 防止环形层级并限制最大深度 3 层
  let cur = parent;
  let depth = 1;
  while (cur?.parent_id) {
    if (selfId != null && cur.parent_id === selfId) fail(400, '不能将子文档设为当前文档的上级。');
    depth++;
    if (depth >= 3) fail(400, '文档目录层级最多支持 3 层。');
    cur = db.prepare('SELECT id, parent_id FROM collab_docs WHERE id = ?').get(cur.parent_id);
  }
  return pid;
}

function formatDocDetail(user, id) {
  const row = db.prepare(`
    SELECT d.*,
      au.username AS authorUsername, ${authorNameSql('au')} AS authorName,
      eu.username AS editorUsername, ${authorNameSql('eu')} AS lastEditorName
    FROM collab_docs d
    JOIN users au ON au.id = d.author_id
    JOIN users eu ON eu.id = d.last_editor_id
    WHERE d.id = ?
  `).get(id);
  if (!row) fail(404, '找不到该协作文档。');

  const tableData = parseJsonSafe(row.table_json, { columns: [], rows: [] });
  const tags = parseJsonSafe(row.tags_json, []);
  const revisions = db.prepare(`
    SELECT r.id, r.version, r.title, r.summary, r.created_at AS createdAt,
      u.username AS editorUsername, ${authorNameSql('u')} AS editorName
    FROM collab_doc_revisions r
    JOIN users u ON u.id = r.editor_id
    WHERE r.doc_id = ?
    ORDER BY r.version DESC
    LIMIT 50
  `).all(id);

  const comments = db.prepare(`
    SELECT c.id, c.user_id AS userId, u.username AS authorUsername, ${authorNameSql('u')} AS authorName,
      c.body, c.created_at AS createdAt
    FROM collab_doc_comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.doc_id = ?
    ORDER BY c.id ASC
  `).all(id);

  const children = db.prepare(`
    SELECT id, title, doc_type AS docType, updated_at AS updatedAt
    FROM collab_docs
    WHERE parent_id = ?
    ORDER BY pinned DESC, updated_at DESC, id DESC
  `).all(id);

  const canManage = canManageDoc(user, row);
  const canEdit = canEditDoc(user, row);

  return {
    id: row.id,
    spaceName: row.space_name,
    parentId: row.parent_id || null,
    title: row.title,
    docType: row.doc_type,
    category: row.category,
    vehicleTag: row.vehicle_tag,
    tags: Array.isArray(tags) ? tags : [],
    contentMd: row.content_md,
    tableData,
    editScope: row.edit_scope,
    pinned: Boolean(row.pinned),
    version: row.version,
    authorId: row.author_id,
    authorUsername: row.authorUsername,
    authorName: row.authorName,
    lastEditorId: row.last_editor_id,
    lastEditorUsername: row.editorUsername,
    lastEditorName: row.lastEditorName,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    canEdit,
    canManage,
    canDelete: canManage,
    revisions,
    comments,
    children,
    collaborators: prunePresence(row.id),
  };
}

function listDocsWorkspace(user, params) {
  const spaces = listAvailableSpaces();
  const mySpaces = resolveUserSpaceNames(user);
  const defaultSpace = mySpaces.find(s => spaces.includes(s)) || '机械组';

  const spaceFilter = (params.get('space') || '').trim();
  const categoryFilter = (params.get('category') || '').trim();
  const docTypeFilter = (params.get('docType') || '').trim();
  if (docTypeFilter && !['doc', 'sheet'].includes(docTypeFilter)) fail(400, '文档类型筛选无效。');
  const vehicleFilter = (params.get('vehicleTag') || '').trim();
  const query = (params.get('q') || '').trim().slice(0, 200).toLowerCase();

  const statsRows = db.prepare(`
    SELECT space_name AS spaceName,
      COUNT(*) AS total,
      SUM(CASE WHEN doc_type = 'doc' THEN 1 ELSE 0 END) AS docCount,
      SUM(CASE WHEN doc_type = 'sheet' THEN 1 ELSE 0 END) AS sheetCount
    FROM collab_docs
    GROUP BY space_name
  `).all();
  const statsMap = new Map(statsRows.map(r => [r.spaceName, r]));
  const spaceStats = spaces.map(name => {
    const s = statsMap.get(name);
    return {
      spaceName: name,
      total: Number(s?.total || 0),
      docCount: Number(s?.docCount || 0),
      sheetCount: Number(s?.sheetCount || 0),
    };
  });

  const where = [];
  const args = [];
  if (spaceFilter) {
    where.push('d.space_name = ?');
    args.push(spaceFilter);
  }
  if (categoryFilter) {
    where.push('d.category = ?');
    args.push(categoryFilter);
  }
  if (docTypeFilter) {
    where.push('d.doc_type = ?');
    args.push(docTypeFilter);
  }
  if (vehicleFilter) {
    where.push('d.vehicle_tag = ?');
    args.push(vehicleFilter);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rawDocs = db.prepare(`
    SELECT d.id, d.space_name AS spaceName, d.parent_id AS parentId, d.title, d.doc_type AS docType,
      d.category, d.vehicle_tag AS vehicleTag, d.tags_json AS tagsJson,
      d.content_md AS contentMd, d.table_json AS tableJson,
      d.edit_scope AS editScope, d.pinned, d.version,
      d.author_id AS authorId, au.username AS authorUsername, ${authorNameSql('au')} AS authorName,
      d.last_editor_id AS lastEditorId, ${authorNameSql('eu')} AS lastEditorName,
      d.created_at AS createdAt, d.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM collab_doc_comments c WHERE c.doc_id = d.id) AS commentCount
    FROM collab_docs d
    JOIN users au ON au.id = d.author_id
    JOIN users eu ON eu.id = d.last_editor_id
    ${whereSql}
    ORDER BY d.pinned DESC, d.updated_at DESC, d.id DESC
  `).all(...args);

  let docs = rawDocs.map(r => {
    const tags = parseJsonSafe(r.tagsJson, []);
    const tableData = parseJsonSafe(r.tableJson, { columns: [], rows: [] });
    return {
      id: r.id,
      spaceName: r.spaceName,
      parentId: r.parentId || null,
      title: r.title,
      docType: r.docType,
      category: r.category,
      vehicleTag: r.vehicleTag,
      tags: Array.isArray(tags) ? tags : [],
      excerpt: summarizeBody(r.contentMd, tableData, r.docType),
      rowCount: Array.isArray(tableData?.rows) ? tableData.rows.length : 0,
      editScope: r.editScope,
      pinned: Boolean(r.pinned),
      version: r.version,
      authorId: r.authorId,
      authorUsername: r.authorUsername,
      authorName: r.authorName,
      lastEditorName: r.lastEditorName,
      commentCount: Number(r.commentCount || 0),
      onlineCount: prunePresence(r.id).length,
      canEdit: canEditDoc(user, r),
      canManage: canManageDoc(user, r),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      _searchBody: `${r.contentMd || ''} ${r.tableJson || ''}`,
    };
  });

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    docs = docs.filter(item => {
      const hay = [
        item.title,
        item.spaceName,
        item.category,
        item.vehicleTag,
        item.authorName,
        item.lastEditorName,
        ...item.tags,
        item._searchBody,
      ].join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  for (const item of docs) delete item._searchBody;

  const categoriesBySpace = {};
  for (const sp of spaces) {
    categoriesBySpace[sp] = SPACE_CATEGORY_PRESETS[sp] || [
      '经验总结',
      '技术规范',
      '踩坑复盘',
      '参数台账',
      '其他资料',
    ];
  }

  return {
    user: {
      id: user.id,
      username: user.username,
      name: user.name || user.username,
      isAdmin: isSiteAdmin(user),
      personalOnly: Boolean(user.personalOnly),
    },
    spaces,
    mySpaces,
    defaultSpace,
    categoriesBySpace,
    vehiclePresets: VEHICLE_TAG_PRESETS,
    templates: COLLAB_DOC_TEMPLATES.map(({ id, title, badge, docType, defaultSpace: ds, category, vehicleTag, summary, defaultDocTitle }) => ({
      id, title, badge, docType, defaultSpace: ds, category, vehicleTag, summary, defaultDocTitle,
    })),
    spaceStats,
    docs,
  };
}

function recordRevisionTx(docId, version, editorId, title, contentMd, tableJson, summary, at) {
  db.prepare(`
    INSERT INTO collab_doc_revisions(doc_id, version, editor_id, title, content_md, table_json, summary, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
  `).run(docId, version, editorId, title, contentMd, tableJson, summary, at);

  db.prepare(`
    DELETE FROM collab_doc_revisions
    WHERE doc_id = ?
      AND id NOT IN (
        SELECT id FROM collab_doc_revisions WHERE doc_id = ? ORDER BY version DESC LIMIT ?
      )
  `).run(docId, docId, MAX_REVISIONS_PER_DOC);
}

function linkUploadedImagesTx(docId, contentMd) {
  const matches = String(contentMd || '').match(/\/api\/collab-docs\/images\/([a-f0-9-]{36})/gi) || [];
  if (!matches.length) return;
  const stmt = db.prepare('UPDATE collab_doc_files SET doc_id = COALESCE(doc_id, ?) WHERE id = ?');
  for (const m of matches) {
    const fileId = m.split('/').pop();
    if (fileId) stmt.run(docId, fileId);
  }
}

function createCollabDoc(user, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求数据格式无效。');
  const spaces = listAvailableSpaces();
  const tpl = input.templateId ? COLLAB_DOC_TEMPLATES.find(t => t.id === input.templateId) : null;

  const rawSpace = cleanSingleLine(input.spaceName || tpl?.defaultSpace || '', '所属空间', 60, false);
  const spaceName = spaces.includes(rawSpace)
    ? rawSpace
    : (resolveUserSpaceNames(user).find(s => spaces.includes(s)) || '机械组');

  const docType = ['doc', 'sheet'].includes(input.docType)
    ? input.docType
    : (tpl?.docType || 'doc');

  const title = cleanSingleLine(
    input.title || tpl?.defaultDocTitle || '',
    '文档标题',
    160,
    true
  );
  const category = cleanSingleLine(input.category ?? tpl?.category ?? '', '经验分类', 60, false);
  const vehicleTag = cleanSingleLine(input.vehicleTag ?? tpl?.vehicleTag ?? '', '适用车型/机构', 60, false);
  const tags = normalizeTags(input.tags);
  const editScope = ['team_all', 'group_only', 'author_only'].includes(input.editScope)
    ? input.editScope
    : 'team_all';
  const contentMd = input.contentMd !== undefined
    ? cleanMarkdown(input.contentMd)
    : (tpl?.contentMd || '');
  const tableData = input.tableData !== undefined
    ? normalizeTableData(input.tableData)
    : normalizeTableData(tpl?.tableData || { columns: [], rows: [] });
  const wantPin = Boolean(input.pinned) && (isSiteAdmin(user) || leadsSpace(user, spaceName));

  const createdId = runTx(() => {
    const parentId = validateParentId(input.parentId, spaceName, null);
    const at = now();
    const tableJson = JSON.stringify(tableData);
    const res = db.prepare(`
      INSERT INTO collab_docs(
        space_name, parent_id, title, doc_type, category, vehicle_tag, tags_json,
        content_md, table_json, edit_scope, pinned, version, author_id, last_editor_id, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      spaceName,
      parentId,
      title,
      docType,
      category,
      vehicleTag,
      JSON.stringify(tags),
      contentMd,
      tableJson,
      editScope,
      wantPin ? 1 : 0,
      user.id,
      user.id,
      at,
      at
    );
    const docId = Number(res.lastInsertRowid);
    recordRevisionTx(docId, 1, user.id, title, contentMd, tableJson, tpl ? `基于模板「${tpl.title}」创建` : '创建文档', at);
    linkUploadedImagesTx(docId, contentMd);

    const mentionedIds = parseTextMentions(contentMd).map(u => u.id).filter(uid => uid !== user.id);
    if (mentionedIds.length) {
      createNotification({
        recipients: mentionedIds,
        category: 'mention',
        eventType: 'collab_doc_mention',
        title: `${getUserDisplayName(user)} 在协作文档「${title}」中提及了你`,
        body: summarizeBody(contentMd, tableData, docType) || title,
        linkUrl: `/collab-docs/#doc/${docId}`,
        actor: user,
        meta: { docId, spaceName },
        at,
      });
    }
    return docId;
  });

  return { doc: formatDocDetail(user, createdId) };
}

function updateCollabDoc(user, docId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求数据格式无效。');

  return runTx(() => {
    const existing = db.prepare('SELECT * FROM collab_docs WHERE id = ?').get(docId);
    if (!existing) fail(404, '找不到该协作文档。');
    if (!canEditDoc(user, existing)) {
      fail(403, '你没有该协作文档的编辑权限。');
    }

    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== null &&
      Number(input.expectedVersion) !== existing.version
    ) {
      fail(409, `文档已被其他协作成员更新至 v${existing.version}，请先刷新同步最新版本后再保存。`);
    }

    const canManage = canManageDoc(user, existing);
    const spaces = listAvailableSpaces();
    const nextSpace = input.spaceName !== undefined && canManage
      ? (spaces.includes(String(input.spaceName).trim()) ? String(input.spaceName).trim() : existing.space_name)
      : existing.space_name;

    const nextParentId = input.parentId !== undefined
      ? validateParentId(input.parentId, nextSpace, docId)
      : (nextSpace === existing.space_name ? existing.parent_id : null);

    const nextTitle = input.title !== undefined
      ? cleanSingleLine(input.title, '文档标题', 160, true)
      : existing.title;
    const nextCategory = input.category !== undefined
      ? cleanSingleLine(input.category, '经验分类', 60, false)
      : existing.category;
    const nextVehicle = input.vehicleTag !== undefined
      ? cleanSingleLine(input.vehicleTag, '适用车型/机构', 60, false)
      : existing.vehicle_tag;
    const nextTags = input.tags !== undefined
      ? normalizeTags(input.tags)
      : parseJsonSafe(existing.tags_json, []);
    const nextEditScope = input.editScope !== undefined && canManage && ['team_all', 'group_only', 'author_only'].includes(input.editScope)
      ? input.editScope
      : existing.edit_scope;
    const nextPinned = input.pinned !== undefined && (isSiteAdmin(user) || leadsSpace(user, nextSpace))
      ? (input.pinned ? 1 : 0)
      : existing.pinned;
    const nextContent = input.contentMd !== undefined
      ? cleanMarkdown(input.contentMd)
      : existing.content_md;
    const nextTableJson = input.tableData !== undefined
      ? JSON.stringify(normalizeTableData(input.tableData))
      : existing.table_json;

    const bodyChanged =
      nextTitle !== existing.title ||
      nextContent !== existing.content_md ||
      nextTableJson !== existing.table_json;

    const nextVersion = bodyChanged ? existing.version + 1 : existing.version;
    const at = now();
    const summary = cleanSingleLine(input.summary || '', '修订说明', 140, false) || '协同编辑更新';

    db.prepare(`
      UPDATE collab_docs
      SET space_name = ?,
          parent_id = ?,
          title = ?,
          category = ?,
          vehicle_tag = ?,
          tags_json = ?,
          content_md = ?,
          table_json = ?,
          edit_scope = ?,
          pinned = ?,
          version = ?,
          last_editor_id = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextSpace,
      nextParentId,
      nextTitle,
      nextCategory,
      nextVehicle,
      JSON.stringify(nextTags),
      nextContent,
      nextTableJson,
      nextEditScope,
      nextPinned,
      nextVersion,
      user.id,
      at,
      docId
    );

    if (bodyChanged) {
      recordRevisionTx(docId, nextVersion, user.id, nextTitle, nextContent, nextTableJson, summary, at);
      linkUploadedImagesTx(docId, nextContent);
      if (existing.author_id !== user.id) {
        createNotification({
          recipients: [existing.author_id],
          category: 'issue',
          eventType: 'collab_doc_edited',
          title: `${getUserDisplayName(user)} 协同更新了文档「${nextTitle}」（v${nextVersion}）`,
          body: summary,
          linkUrl: `/collab-docs/#doc/${docId}`,
          actor: user,
          meta: { docId, version: nextVersion },
          at,
        });
      }
    }

    return { doc: formatDocDetail(user, docId) };
  });
}

function toggleMarkdownCheckbox(markdown, checkboxIndex, checked) {
  let idx = 0;
  let found = false;
  const lines = String(markdown || '').split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+.*)$/.exec(line);
    if (!m) continue;
    if (idx === checkboxIndex) {
      lines[i] = `${m[1]}${checked ? 'x' : ' '}${m[3]}`;
      found = true;
      break;
    }
    idx++;
  }
  return { found, nextMarkdown: lines.join('\n') };
}

function actOnCollabDoc(user, docId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求数据格式无效。');
  const action = String(input.action || '').trim();

  return runTx(() => {
    const row = db.prepare('SELECT * FROM collab_docs WHERE id = ?').get(docId);
    if (!row) fail(404, '找不到该协作文档。');
    const at = now();
    const actorName = getUserDisplayName(user);
    const linkUrl = `/collab-docs/#doc/${docId}`;

    if (action === 'comment') {
      const commentBody = cleanSingleLine(input.body, '评论内容', 3000, true);
      db.prepare('INSERT INTO collab_doc_comments(doc_id, user_id, body, created_at) VALUES(?, ?, ?, ?)')
        .run(docId, user.id, commentBody, at);

      const mentionedIds = parseTextMentions(commentBody).map(u => u.id).filter(uid => uid !== user.id);
      if (mentionedIds.length) {
        createNotification({
          recipients: mentionedIds,
          category: 'mention',
          eventType: 'collab_doc_comment_mention',
          title: `${actorName} 在协作文档「${row.title}」评论中提及了你`,
          body: commentBody,
          linkUrl,
          actor: user,
          meta: { docId },
          at,
        });
      }
      const commenters = db.prepare('SELECT DISTINCT user_id FROM collab_doc_comments WHERE doc_id = ?').all(docId).map(r => r.user_id);
      const watchers = [...new Set([row.author_id, ...commenters])].filter(uid => uid !== user.id && !mentionedIds.includes(uid));
      if (watchers.length) {
        createNotification({
          recipients: watchers,
          category: 'issue',
          eventType: 'collab_doc_comment',
          title: `协作文档「${row.title}」有新评论`,
          body: `${actorName}：${commentBody}`,
          linkUrl,
          actor: user,
          meta: { docId },
          at,
        });
      }
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'delete_comment') {
      const cid = Number(input.commentId);
      if (!Number.isInteger(cid) || cid < 1) fail(400, '评论标识无效。');
      const c = db.prepare('SELECT * FROM collab_doc_comments WHERE id = ? AND doc_id = ?').get(cid, docId);
      if (!c) fail(404, '找不到该评论。');
      if (c.user_id !== user.id && !canManageDoc(user, row)) {
        fail(403, '只有评论作者、文档创建人、组长或管理员可删除该评论。');
      }
      db.prepare('DELETE FROM collab_doc_comments WHERE id = ?').run(cid);
      return { doc: formatDocDetail(user, docId) };
    }

    if (!canEditDoc(user, row)) {
      fail(403, '你没有该协作文档的编辑权限。');
    }

    if (action === 'toggle_checkbox') {
      const idx = Number(input.checkboxIndex);
      if (!Number.isInteger(idx) || idx < 0) fail(400, '检查项序号无效。');
      const { found, nextMarkdown } = toggleMarkdownCheckbox(row.content_md, idx, Boolean(input.checked));
      if (!found) fail(404, '找不到对应的检查清单项，请刷新页面重试。');
      if (nextMarkdown !== row.content_md) {
        const nextVer = row.version + 1;
        db.prepare('UPDATE collab_docs SET content_md = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
          .run(nextMarkdown, nextVer, user.id, at, docId);
        recordRevisionTx(docId, nextVer, user.id, row.title, nextMarkdown, row.table_json, Boolean(input.checked) ? '勾选清单项' : '取消勾选清单项', at);
      }
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'sheet_add_row') {
      const table = normalizeTableData(parseJsonSafe(row.table_json, { columns: [], rows: [] }));
      if (!table.columns.length) fail(400, '该文档尚未配置结构化表列。');
      if (table.rows.length >= MAX_TABLE_ROWS) fail(400, `最多支持 ${MAX_TABLE_ROWS} 行数据。`);
      const cells = {};
      const inputCells = input.cells && typeof input.cells === 'object' ? input.cells : {};
      for (const col of table.columns) {
        cells[col.id] = col.type === 'checkbox'
          ? Boolean(inputCells[col.id])
          : String(inputCells[col.id] ?? (col.type === 'select' ? (col.options?.[0] || '') : '')).slice(0, 1000);
      }
      table.rows.push({ id: `r_${randomUUID().slice(0, 8)}`, cells });
      const nextTableJson = JSON.stringify(table);
      const nextVer = row.version + 1;
      db.prepare('UPDATE collab_docs SET table_json = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
        .run(nextTableJson, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, row.title, row.content_md, nextTableJson, '新增数据表记录', at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'sheet_update_cell') {
      const table = normalizeTableData(parseJsonSafe(row.table_json, { columns: [], rows: [] }));
      const rowId = String(input.rowId || '');
      const colId = String(input.colId || '');
      const col = table.columns.find(c => c.id === colId);
      const targetRow = table.rows.find(r => r.id === rowId);
      if (!col || !targetRow) fail(404, '找不到目标表格行或列。');
      const nextVal = col.type === 'checkbox'
        ? Boolean(input.value)
        : String(input.value ?? '').replace(/\0/g, '').slice(0, 1000);
      if (targetRow.cells[colId] === nextVal) return { doc: formatDocDetail(user, docId) };
      targetRow.cells[colId] = nextVal;
      const nextTableJson = JSON.stringify(table);
      const nextVer = row.version + 1;
      db.prepare('UPDATE collab_docs SET table_json = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
        .run(nextTableJson, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, row.title, row.content_md, nextTableJson, `更新字段「${col.name}」`, at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'sheet_delete_row') {
      const table = normalizeTableData(parseJsonSafe(row.table_json, { columns: [], rows: [] }));
      const rowId = String(input.rowId || '');
      const before = table.rows.length;
      table.rows = table.rows.filter(r => r.id !== rowId);
      if (table.rows.length === before) fail(404, '找不到要删除的数据行。');
      const nextTableJson = JSON.stringify(table);
      const nextVer = row.version + 1;
      db.prepare('UPDATE collab_docs SET table_json = ?, version = ?, last_editor_id = ?, updated_at = ? WHERE id = ?')
        .run(nextTableJson, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, row.title, row.content_md, nextTableJson, '删除数据表记录', at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'restore_revision') {
      const revId = Number(input.revisionId);
      const rev = db.prepare('SELECT * FROM collab_doc_revisions WHERE id = ? AND doc_id = ?').get(revId, docId);
      if (!rev) fail(404, '找不到该历史版本。');
      const nextVer = row.version + 1;
      db.prepare(`
        UPDATE collab_docs
        SET title = ?, content_md = ?, table_json = ?, version = ?, last_editor_id = ?, updated_at = ?
        WHERE id = ?
      `).run(rev.title, rev.content_md, rev.table_json, nextVer, user.id, at, docId);
      recordRevisionTx(docId, nextVer, user.id, rev.title, rev.content_md, rev.table_json, `回滚恢复至 v${rev.version}`, at);
      return { doc: formatDocDetail(user, docId) };
    }

    if (action === 'get_revision') {
      const revId = Number(input.revisionId);
      const rev = db.prepare(`
        SELECT r.id, r.version, r.title, r.content_md AS contentMd, r.table_json AS tableJson, r.summary, r.created_at AS createdAt,
          ${authorNameSql('u')} AS editorName
        FROM collab_doc_revisions r
        JOIN users u ON u.id = r.editor_id
        WHERE r.id = ? AND r.doc_id = ?
      `).get(revId, docId);
      if (!rev) fail(404, '找不到该历史版本。');
      return {
        revision: {
          id: rev.id,
          version: rev.version,
          title: rev.title,
          contentMd: rev.contentMd,
          tableData: parseJsonSafe(rev.tableJson, { columns: [], rows: [] }),
          summary: rev.summary,
          createdAt: rev.createdAt,
          editorName: rev.editorName,
        },
      };
    }

    fail(400, '不支持的协作文档操作。');
  });
}

async function deleteCollabDoc(user, docId) {
  let storageNames = [];
  runTx(() => {
    const row = db.prepare('SELECT * FROM collab_docs WHERE id = ?').get(docId);
    if (!row) fail(404, '找不到该协作文档。');
    if (!canManageDoc(user, row)) {
      fail(403, '只有文档创建人、空间所属组组长或网站管理员可以删除文档。');
    }
    storageNames = db.prepare('SELECT storage_name AS storageName FROM collab_doc_files WHERE doc_id = ?')
      .all(docId)
      .map(r => r.storageName);
    db.prepare('DELETE FROM collab_doc_files WHERE doc_id = ?').run(docId);
    db.prepare('DELETE FROM collab_docs WHERE id = ?').run(docId);
  });
  livePresence.delete(docId);
  for (const name of storageNames) {
    if (name) await rm(join(collabDocFilesRoot, name), { force: true }).catch(() => {});
  }
  return { ok: true, deletedId: docId };
}

function updateDocPresence(user, docId, input) {
  const row = db.prepare(`
    SELECT d.id, d.version, d.updated_at AS updatedAt, ${authorNameSql('u')} AS lastEditorName
    FROM collab_docs d
    JOIN users u ON u.id = d.last_editor_id
    WHERE d.id = ?
  `).get(docId);
  if (!row) fail(404, '找不到该协作文档。');

  const peerId = String(input?.peerId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'default';
  const mode = input?.mode === 'editing' ? 'editing' : 'viewing';
  const key = `${user.id}:${peerId}`;
  let peers = livePresence.get(docId);
  if (!peers) {
    peers = new Map();
    livePresence.set(docId, peers);
  }
  if (input?.leave === true) {
    peers.delete(key);
  } else {
    peers.set(key, {
      userId: user.id,
      username: user.username,
      name: user.name || user.username,
      color: PRESENCE_COLORS[Number(user.id) % PRESENCE_COLORS.length],
      mode,
      seenAt: Date.now(),
    });
  }
  return {
    collaborators: prunePresence(docId),
    currentVersion: row.version,
    updatedAt: row.updatedAt,
    lastEditorName: row.lastEditorName,
  };
}

function detectImageFormat(bytes) {
  if (bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  if (bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mimeType: 'image/webp', ext: '.webp' };
  }
  if (bytes.length >= 6 &&
      (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return { mimeType: 'image/gif', ext: '.gif' };
  }
  return null;
}

async function uploadCollabImage(req, user, params) {
  if (Number(req.headers['content-length']) > MAX_COLLAB_IMAGE_BYTES) {
    fail(413, '单张文档图片大小不能超过 16 MiB。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_COLLAB_IMAGE_BYTES) fail(413, '单张文档图片大小不能超过 16 MiB。');
    chunks.push(chunk);
  }
  if (!size) fail(400, '上传的图片内容为空。');
  const bytes = Buffer.concat(chunks, size);
  const fmt = detectImageFormat(bytes);
  if (!fmt) fail(422, '仅支持上传 PNG、JPEG、WebP 或 GIF 图片。');

  const id = randomUUID();
  const storageName = `${id}${fmt.ext}`;
  const rawName = cleanSingleLine(params.get('name') || `配图${fmt.ext}`, '图片文件名', 120, false) || `配图${fmt.ext}`;
  const docIdParam = params.get('docId');
  const docId = docIdParam && /^[1-9]\d*$/.test(docIdParam)
    ? (db.prepare('SELECT id FROM collab_docs WHERE id = ?').get(Number(docIdParam))?.id || null)
    : null;
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  await mkdir(collabDocFilesRoot, { recursive: true });
  const filePath = join(collabDocFilesRoot, storageName);
  const handle = await open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    db.prepare(`
      INSERT INTO collab_doc_files(id, doc_id, uploader_id, original_name, mime_type, ext, size_bytes, sha256, storage_name, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, docId, user.id, rawName, fmt.mimeType, fmt.ext, size, sha256, storageName, now());
  } catch (err) {
    await rm(filePath, { force: true }).catch(() => {});
    throw err;
  }

  return {
    file: {
      id,
      name: rawName,
      mimeType: fmt.mimeType,
      size,
      url: `/api/collab-docs/images/${id}`,
    },
  };
}

async function serveCollabImage(res, fileId) {
  const row = db.prepare('SELECT * FROM collab_doc_files WHERE id = ?').get(fileId);
  if (!row) fail(404, '找不到该文档图片。');
  const fullPath = join(collabDocFilesRoot, row.storage_name);
  let handle;
  try {
    handle = await open(fullPath, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') fail(404, '该文档图片文件不存在。');
    throw err;
  }
  try {
    const info = await handle.stat();
    res.writeHead(200, {
      'Content-Type': row.mime_type,
      'Content-Length': info.size,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

export async function collabDocsApi(req, res, pathname, params) {
  const mutate = !['GET', 'HEAD'].includes(req.method);
  const user = requireDocUser(req, mutate);
  const sub = pathname.slice('/api/collab-docs'.length);

  if (sub === '' || sub === '/') {
    if (req.method === 'GET') return json(res, listDocsWorkspace(user, params));
    if (req.method === 'POST') return json(res, createCollabDoc(user, await body(req, 2 * 1024 * 1024)), 201);
    fail(405, '不支持此请求方法。');
  }

  if (sub === '/images' && req.method === 'POST') {
    return json(res, await uploadCollabImage(req, user, params), 201);
  }

  const imgMatch = /^\/images\/([a-f0-9-]{36})$/i.exec(sub);
  if (imgMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveCollabImage(res, imgMatch[1].toLowerCase());
  }

  const docMatch = /^\/([1-9]\d*)(?:\/(actions|presence))?$/.exec(sub);
  if (docMatch) {
    const docId = Number(docMatch[1]);
    const actionSub = docMatch[2] || '';
    if (!actionSub) {
      if (req.method === 'GET') return json(res, { doc: formatDocDetail(user, docId) });
      if (req.method === 'PATCH') return json(res, updateCollabDoc(user, docId, await body(req, 2 * 1024 * 1024)));
      if (req.method === 'DELETE') return json(res, await deleteCollabDoc(user, docId));
      fail(405, '不支持此请求方法。');
    }
    if (actionSub === 'actions' && req.method === 'POST') {
      return json(res, actOnCollabDoc(user, docId, await body(req, 1024 * 1024)));
    }
    if (actionSub === 'presence' && req.method === 'POST') {
      return json(res, updateDocPresence(user, docId, await body(req, 16 * 1024)));
    }
    fail(405, '不支持此请求方法。');
  }

  fail(404, '找不到该协作文档接口。');
}
