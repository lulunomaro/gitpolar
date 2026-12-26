/**
 * @file       schema.mjs
 * @brief      开发问题汇总（/dev-issues/）常量预设、权威 SQLite 表结构初始化、序号分配与账号认领迁移（Layer 0）。
 * @note       严格仅依赖 ../store.mjs，禁止导入 org-duties.mjs 或 notifications.mjs，确保零静态导入环。
 */

import { db } from '../store.mjs';

export const CROSS_GROUP_NAME = '跨组通用';
export const MAX_DEV_ISSUE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_PROBLEM_IMAGES = 12;
export const MAX_SOLUTION_IMAGES = 8;
export const MAX_COMMENT_IMAGES = 6;
export const MAX_REFERENCES = 20;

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

export const DEFAULT_FALLBACK_TYPES = [
  '功能异常 / Bug',
  '联调接口问题',
  '硬件 / 设备故障',
  '环境与工具配置',
  '性能与稳定性',
  '设计优化记录',
  '其他',
];

/**
 * @brief      幂等初始化开发问题汇总表结构、索引与单调递增序列。
 */
export function ensureDevIssuesSchema() {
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
}

ensureDevIssuesSchema();

/**
 * @brief      分配下一个单调递增问题编号（在写事务内调用）。
 */
export function nextDevIssueNumber() {
  db.prepare(`
    UPDATE dev_issue_sequence
    SET last_number = MAX(last_number, COALESCE((SELECT MAX(number) FROM dev_issues), 0)) + 1
    WHERE id = 1
  `).run();
  return db.prepare('SELECT last_number AS n FROM dev_issue_sequence WHERE id = 1').get().n;
}

/**
 * @brief      飞书预建成员认领正式账号时迁移名下记录的开发问题、解决人、评论与截图归属。
 */
export function transferDevIssuesOnClaim(reserved, target) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dev_issues'").get()) return;
  db.prepare('UPDATE dev_issues SET author_id = ? WHERE author_id = ?').run(target, reserved);
  db.prepare('UPDATE dev_issues SET resolved_by = ? WHERE resolved_by = ?').run(target, reserved);
  db.prepare('UPDATE dev_issue_comments SET user_id = ? WHERE user_id = ?').run(target, reserved);
  db.prepare('UPDATE dev_issue_files SET uploader_id = ? WHERE uploader_id = ?').run(target, reserved);
}
