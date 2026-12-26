/**
 * @file       schema.mjs
 * @brief      在线协作文档与各组经验知识库常量预设、内置模板、权威表结构 DDL 与账号认领迁移（Layer 1，零上层业务依赖）。
 */

import { db } from '../store.mjs';

export const PUBLIC_SPACE_NAME = '跨组通用';
export const MAX_COLLAB_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_CONTENT_CHARS = 120000;
export const MAX_REVISIONS_PER_DOC = 50;
export const MAX_TABLE_COLS = 20;
export const MAX_TABLE_ROWS = 500;
export const PRESENCE_TTL_MS = 28000;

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

export function ensureCollabDocsSchema() {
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
}

ensureCollabDocsSchema();

export function transferCollabDocsOnClaim(reserved, target) {
  if (!reserved || !target || reserved === target) return;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='collab_docs'").get()) return;
  db.prepare('UPDATE collab_docs SET author_id=? WHERE author_id=?').run(target, reserved);
  db.prepare('UPDATE collab_docs SET last_editor_id=? WHERE last_editor_id=?').run(target, reserved);
  db.prepare('UPDATE collab_doc_revisions SET editor_id=? WHERE editor_id=?').run(target, reserved);
  db.prepare('UPDATE collab_doc_comments SET user_id=? WHERE user_id=?').run(target, reserved);
  db.prepare('UPDATE collab_doc_files SET uploader_id=? WHERE uploader_id=?').run(target, reserved);
}
