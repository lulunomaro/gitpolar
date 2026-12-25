/**
 * Shared constants and protocol definitions for the standrobot Web Serial workbench.
 * Pure ES Module with zero DOM dependencies.
 */

export const VERSION = '2.1';
export const MAX_DERIVED_LOG_LINES = 320;
export const SERIAL_BUFFER_SIZE = 65536;
export const PRESET_EXPECTATION_TIMEOUT_MS = 1800;
export const PLAYER_STEP_MS = 250;
export const PLAYER_FAST_STEP_MS = 1000;

export const HIGH_RES_TIME_EPOCH_MS = (
  typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin)
)
  ? performance.timeOrigin
  : (Date.now() - (typeof performance !== 'undefined' ? performance.now() : 0));

export const MAX_CHART_HISTORY_MS = 60000;
export const MAX_ROBOT_RX_HISTORY_BYTES = 4 * 1024 * 1024;
export const MAX_TIME_CHART_HISTORY_MS = 30000;
export const MAX_CHART_POINTS = 180000;
export const MAX_CHART_RENDER_POINTS = 6000;
export const MAX_LIVE_EVENT_TOTAL_CHARS = 8192;
export const MAX_RX_OPEN_EVENT_BYTES = 2048;
export const MAX_RX_OPEN_EVENT_TEXT_CHARS = 2048;

export const LOCAL_PREFS_KEY = 'serialweb:prefs';
export const LOCAL_PREFS_DEBOUNCE_MS = 500;
export const RECEIVE_CONTENT_SCHEMA_VERSION = 1;
export const SERIAL_RECONFIGURE_DEBOUNCE_MS = 420;

export const SEND_EXTENSION_DEFAULT_HEIGHT = 252;
export const SEND_EXTENSION_MIN_HEIGHT = 120;
export const SEND_MONITOR_MIN_HEIGHT = 150;
export const DOWNLOAD_HTML_FILENAME = 'standrobot串口离线版.html';

export const CHART_ZOOM_MIN = 0.02;
export const CHART_ZOOM_MAX = 240;
export const MODE_PULSE_MS = 500;

export const CHART_COLORS = ['#1d7af2', '#0e9f6e', '#d97706', '#c2410c', '#8b5cf6', '#ef4444', '#14b8a6', '#ec4899'];
export const CHART_COLOR_NAMES = ['蓝色', '绿色', '黄色', '橙色', '紫色', '红色', '青色', '粉色'];
export const TIMELINE_BIN_MAGIC = new Uint8Array([0x57, 0x53, 0x4c, 0x42, 0x49, 0x4e, 0x31, 0x00]);

export const BINARY_DATA_TYPES = [
  { value: 'uint8', label: 'UInt8', bytes: 1 },
  { value: 'int8', label: 'Int8', bytes: 1 },
  { value: 'uint16le', label: 'UInt16 LE', bytes: 2 },
  { value: 'uint16be', label: 'UInt16 BE', bytes: 2 },
  { value: 'int16le', label: 'Int16 LE', bytes: 2 },
  { value: 'int16be', label: 'Int16 BE', bytes: 2 },
  { value: 'ufloat16le', label: 'UFloat16 LE', bytes: 2 },
  { value: 'ufloat16be', label: 'UFloat16 BE', bytes: 2 },
  { value: 'float16le', label: 'Float16 LE', bytes: 2 },
  { value: 'float16be', label: 'Float16 BE', bytes: 2 },
  { value: 'uint32le', label: 'UInt32 LE', bytes: 4 },
  { value: 'uint32be', label: 'UInt32 BE', bytes: 4 },
  { value: 'int32le', label: 'Int32 LE', bytes: 4 },
  { value: 'int32be', label: 'Int32 BE', bytes: 4 },
  { value: 'float32le', label: 'Float32 LE', bytes: 4 },
  { value: 'float32be', label: 'Float32 BE', bytes: 4 },
  { value: 'bool8', label: 'Bool(8bit)', bytes: 1 },
];

// /intN 与 /floatN 共用同一数值模式：整数、小数、正负号都接受，类型变化不会失配
export const AUTO_RULE_NUMERIC_SOURCE = '[+-]?(?:\\d+\\.\\d+|\\d+\\.|\\.\\d+|\\d+)';

// 频域图要求等间隔采样：字段在最近 STABLE_TEXT_NAME_WINDOW 行都出现才算稳定
export const STABLE_TEXT_NAME_WINDOW = 5;

export const ROBOT_IMU_FIELDS = ['yaw', 'pitch', 'roll', 'yaw_vel', 'pitch_vel', 'roll_vel'];

export const ROBOT_IMU_LABELS = {
  yaw: 'Yaw 偏航角',
  pitch: 'Pitch 俯仰角',
  roll: 'Roll 横滚角',
  yaw_vel: 'Yaw 角速度',
  pitch_vel: 'Pitch 角速度',
  roll_vel: 'Roll 角速度',
};

export const ROBOT_CHART_GROUPS = [['debug', '自定义调试数据']];

export const ROBOT_INFO_GROUPS = [
  ['robot', '机器人信息'],
  ['game', '比赛状态'],
  ['event', '事件'],
  ['pid', 'PID 调参'],
  ['motion', '运动数据'],
  ['hp', '机器人 HP'],
  ['position', '机器人位置'],
  ['status', '机器人状态'],
  ['joint', '关节状态'],
];
