/**
 * StandardRobot++ binary protocol CRC8/CRC16 frame decoder, packet card formatting,
 * IMU dashboard view, and 3D body attitude canvas renderer.
 */

import {
  MAX_CHART_POINTS,
  ROBOT_CHART_GROUPS,
  ROBOT_IMU_FIELDS,
  ROBOT_IMU_LABELS,
  ROBOT_INFO_GROUPS,
} from '../constants.js';
import { escapeHtml, formatReadableTimestamp, normalizeTimestampMs } from '../encoding.js';

export function robotCrc(bytes, width) {
  let crc = width === 8 ? 0xff : 0xffff;
  const polynomial = width === 8 ? 0x8c : 0x8408;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) ? (crc >>> 1) ^ polynomial : crc >>> 1;
    }
  }
  return crc;
}

export function createRobotRuntime() {
  return {
    buffer: [],
    valid: 0,
    crc8Errors: 0,
    crc16Errors: 0,
    payloadErrors: 0,
    unknown: 0,
    discarded: 0,
    imu: null,
    latestPackets: Object.create(null),
    lastId: null,
    lastTimestamp: null,
    deviceTimestamp: null,
  };
}

export function decodeRobotPayload(id, payload) {
  if (payload.length < 4) throw new Error('缺少设备时间戳');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const deviceTimestamp = view.getUint32(0, true);
  const values = {};
  const read = (name, type, offset) => {
    const sizes = { u8: 1, u16: 2, u32: 4, f32: 4 };
    if (offset + sizes[type] > payload.length) throw new Error('载荷长度不足');
    const value = type === 'u8'
      ? view.getUint8(offset)
      : type === 'u16'
        ? view.getUint16(offset, true)
        : type === 'u32'
          ? view.getUint32(offset, true)
          : view.getFloat32(offset, true);
    if (!Number.isFinite(value)) throw new Error('非有限数值');
    values[name] = value;
    return value;
  };
  const floats = (group, names) => names.forEach((name, index) => read(`${group}.${name}`, 'f32', 4 + index * 4));
  if (id === 1) {
    if ((payload.length - 4) % 15 !== 0) throw new Error('自定义数据项长度错误');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let offset = 4; offset < payload.length; offset += 15) {
      let end = offset + 10;
      while (end > offset && payload[end - 1] === 0) end -= 1;
      const name = decoder.decode(payload.slice(offset, end));
      const type = payload[offset + 10];
      if (type !== 0 && type !== 1) throw new Error('未知自定义数据类型');
      if (name) read(`debug.${name}`, type === 0 ? 'u32' : 'f32', offset + 11);
    }
  } else if (id === 2) {
    if (payload.length !== 28) throw new Error('IMU 载荷应为 28 字节');
    floats('imu', ROBOT_IMU_FIELDS);
  } else if (id === 3) {
    const types = read('robot.types', 'u16', 4);
    const flags = read('robot.state', 'u8', 6);
    ['chassis', 'gimbal', 'shoot', 'arm', 'custom_controller'].forEach((name, i) => {
      values[`robot.type.${name}`] = (types >>> (i * 3)) & 7;
      values[`robot.online.${name}`] = (flags >>> i) & 1;
    });
  } else if (id === 4) {
    const flags = read('game.status', 'u8', 4);
    values['game.game_type'] = flags & 15;
    values['game.game_progress'] = flags >>> 4;
    read('game.stage_remain_time', 'u16', 5);
  } else if (id === 0x1c || (id === 5 && payload.length >= 16)) {
    floats('pid', ['fdb', 'ref', 'pid_out']);
  } else if (id === 6 && payload.length >= 36) {
    ['red', 'blue'].forEach((team, teamIndex) =>
      ['1_robot', '2_robot', '3_robot', '4_robot', '5_robot', '7_robot', 'outpost', 'base'].forEach((name, i) =>
        read(`hp.${team}_${name}`, 'u16', 4 + teamIndex * 16 + i * 2)
      )
    );
  } else if (id === 7) {
    read('event.event_data', 'u32', 4);
  } else if (id === 0x1e || (id === 8 && payload.length >= 16)) {
    floats('motion', ['vx', 'vy', 'wz']);
  } else if (id === 9 && payload.length >= 44) {
    floats('position', ['hero_x', 'hero_y', 'engineer_x', 'engineer_y', 'standard_3_x', 'standard_3_y', 'standard_4_x', 'standard_4_y', 'standard_5_x', 'standard_5_y']);
  } else if (id === 10) {
    read('status.robot_id', 'u8', 4);
    read('status.robot_level', 'u8', 5);
    ['current_hp', 'maximum_hp', 'shooter_barrel_cooling_value', 'shooter_barrel_heat_limit', 'chassis_power_limit'].forEach((name, i) =>
      read(`status.${name}`, 'u16', 6 + i * 2)
    );
    ['robot_pos_x', 'robot_pos_y', 'robot_pos_angle'].forEach((name, i) =>
      read(`status.${name}`, 'f32', 16 + i * 4)
    );
    const flags = read('status.armor_and_reason', 'u8', 28);
    values['status.armor_id'] = flags & 15;
    values['status.hp_deduction_reason'] = flags >>> 4;
    ['projectile_allowance_17mm', 'projectile_allowance_42mm', 'remaining_gold_coin', 'projectile_allowance_fortress'].forEach((name, i) =>
      read(`status.${name}`, 'u16', 29 + i * 2)
    );
  } else if (id === 11 && payload.length >= 28) {
    ['robot_id', 'robot_level', 'current_up', 'current_down', 'maximum_hp', 'shooter_barrel_cooling_value', 'shooter_barrel_heat_limit', 'shooter_17mm_1_barrel_heat'].forEach((name, i) =>
      read(`status.${name}`, 'u8', 4 + i)
    );
    ['robot_pos_x', 'robot_pos_y', 'robot_pos_angle'].forEach((name, i) =>
      read(`status.${name}`, 'f32', 12 + i * 4)
    );
    ['armor_id', 'hp_deduction_reason', 'projectile_allowance_17mm_1', 'remaining_gold_coin'].forEach((name, i) =>
      read(`status.${name}`, 'u8', 24 + i)
    );
  } else if (id === 0x1d || (id === 12 && payload.length === 12)) {
    floats('joint', ['pitch1', 'yaw1']);
  } else {
    return { deviceTimestamp, values: null };
  }
  return { deviceTimestamp, values };
}

export function processDerivedRobotChunk(runtime, chunk, { updateDerivedChartFrameStats, pushDerivedChartValues }) {
  if (chunk.direction !== 'rx') return;
  const robot = runtime.robot || (runtime.robot = createRobotRuntime());
  // Never interpret binary data via the terminal's character decoder or line splitting.
  for (const byte of chunk.bytes || []) robot.buffer.push(byte);
  let offset = 0;
  while (offset < robot.buffer.length) {
    if (robot.buffer[offset] !== 0x5a) {
      robot.discarded += 1;
      offset += 1;
      continue;
    }
    if (robot.buffer.length - offset < 4) break;
    if (robotCrc(robot.buffer.slice(offset, offset + 3), 8) !== robot.buffer[offset + 3]) {
      robot.crc8Errors += 1;
      offset += 1;
      continue;
    }
    const length = robot.buffer[offset + 1];
    const size = length + 6;
    if (robot.buffer.length - offset < size) break;
    const frame = Uint8Array.from(robot.buffer.slice(offset, offset + size));
    if (robotCrc(frame.subarray(0, size - 2), 16) !== (frame[size - 2] | (frame[size - 1] << 8))) {
      robot.crc16Errors += 1;
      offset += 1;
      continue;
    }
    offset += size;
    const id = frame[2];
    let decoded;
    try {
      decoded = decodeRobotPayload(id, frame.subarray(4, size - 2));
    } catch {
      robot.payloadErrors += 1;
      continue;
    }
    robot.valid += 1;
    robot.lastId = id;
    robot.lastTimestamp = normalizeTimestampMs(chunk.timestamp);
    robot.deviceTimestamp = decoded.deviceTimestamp;
    if (!decoded.values) {
      robot.unknown += 1;
      continue;
    }
    const group = Object.keys(decoded.values)[0]?.split('.')[0];
    if (group && group !== 'debug' && group !== 'imu') {
      robot.latestPackets[group] = {
        id,
        deviceTimestamp: decoded.deviceTimestamp,
        timestamp: robot.lastTimestamp,
        values: decoded.values,
      };
    }
    if (!runtime.binaryBaseTimestamp) runtime.binaryBaseTimestamp = robot.lastTimestamp;
    runtime.textBaseTimestamp = runtime.binaryBaseTimestamp;
    updateDerivedChartFrameStats(runtime, robot.lastTimestamp);
    const hasNumeric = pushDerivedChartValues(runtime, decoded.values, robot.lastTimestamp, 'parsed');
    if (hasNumeric && runtime.successfulFrames.length) {
      runtime.successfulFrames[runtime.successfulFrames.length - 1].t = Math.max(0, robot.lastTimestamp - runtime.binaryBaseTimestamp);
    }
    if (runtime.successfulFrames.length > MAX_CHART_POINTS) {
      runtime.successfulFrames.splice(0, runtime.successfulFrames.length - MAX_CHART_POINTS);
    }
    if (!runtime.allCardsMap) runtime.allCardsMap = Object.create(null);
    Object.entries(decoded.values).forEach(([key, value]) => {
      runtime.allCardsMap[key] = value;
    });
    runtime.latestCards = Object.entries(runtime.allCardsMap).map(([key, value]) => ({ key, value }));
    if (id === 2) {
      robot.imu = {
        values: decoded.values,
        timestamp: robot.lastTimestamp,
        deviceTimestamp: decoded.deviceTimestamp,
      };
    }
  }
  robot.buffer = robot.buffer.slice(offset);
}

export function getRobotChartGroupHint(chart, state) {
  const count = chart.bindings.length;
  const hasData = chart.bindings.some((key) => state.derived.numericSeries[key]?.length);
  if (!count || !hasData) return '等待数据';
  return `已绑定 ${count} 个通道`;
}

export function renderRobotChartGroups(chart, state) {
  if (state.parserMode !== 'robot') return '';
  return `<select data-chart-robot-group aria-label="选择绘图数据类型">${ROBOT_CHART_GROUPS.map(([value, label]) => `<option value="${value}" selected>${label}</option>`).join('')}</select><span class="panel-subtitle" data-chart-robot-hint>${getRobotChartGroupHint(chart, state)}</span>`;
}

export function getRobotInfoFieldLabel(key) {
  const modules = {
    chassis: '底盘',
    gimbal: '云台',
    shoot: '发射机构',
    arm: '机械臂',
    custom_controller: '自定义控制器',
  };
  const parts = key.split('.');
  if (parts[0] === 'robot' && (parts[1] === 'type' || parts[1] === 'online')) {
    return (modules[parts[2]] || parts[2]) + (parts[1] === 'type' ? '类型' : '状态');
  }
  const field = parts.slice(1).join('.');
  if (parts[0] === 'hp') {
    const team = field.startsWith('red_') ? '红方' : '蓝方';
    const role = field.slice(field.indexOf('_') + 1);
    return team + ({
      '1_robot': '1 号机器人',
      '2_robot': '2 号机器人',
      '3_robot': '3 号机器人',
      '4_robot': '4 号机器人',
      '5_robot': '5 号机器人',
      '7_robot': '7 号机器人',
      outpost: '前哨站',
      base: '基地',
    }[role] || role);
  }
  if (parts[0] === 'position') {
    const split = field.lastIndexOf('_');
    const name = field.slice(0, split);
    return ({
      hero: '英雄',
      engineer: '工程',
      standard_3: '3 号步兵',
      standard_4: '4 号步兵',
      standard_5: '5 号步兵',
    }[name] || name) + ' ' + field.slice(split + 1).toUpperCase();
  }
  const labels = {
    types: '类型位域',
    state: '状态位域',
    status: '比赛状态位域',
    game_type: '比赛类型',
    game_progress: '比赛进度',
    stage_remain_time: '阶段剩余时间',
    event_data: '事件位域',
    fdb: '反馈值 fdb',
    ref: '目标值 ref',
    pid_out: '控制输出 pid_out',
    vx: 'X 方向速度 vx',
    vy: 'Y 方向速度 vy',
    wz: '角速度 wz',
    pitch1: 'Pitch 关节',
    yaw1: 'Yaw 关节',
    robot_id: '机器人 ID',
    robot_level: '机器人等级',
    current_hp: '当前血量',
    maximum_hp: '最大血量',
    current_up: '旧版 current_up',
    current_down: '旧版 current_down',
    shooter_barrel_cooling_value: '枪口冷却值',
    shooter_barrel_heat_limit: '枪口热量上限',
    chassis_power_limit: '底盘功率上限',
    shooter_17mm_1_barrel_heat: '17mm 枪口热量',
    robot_pos_x: '位置 X',
    robot_pos_y: '位置 Y',
    robot_pos_angle: '朝向角',
    armor_and_reason: '装甲/扣血位域',
    armor_id: '装甲 ID',
    hp_deduction_reason: '扣血原因',
    projectile_allowance_17mm: '17mm 弹丸余量',
    projectile_allowance_17mm_1: '17mm 弹丸余量',
    projectile_allowance_42mm: '42mm 弹丸余量',
    remaining_gold_coin: '剩余金币',
    projectile_allowance_fortress: '堡垒弹丸余量',
  };
  return labels[field] || field;
}

export function formatRobotInfoValue(key, value) {
  if (key.startsWith('robot.online.')) return value ? '在线' : '离线';
  const hexWidth = key === 'event.event_data' ? 8 : key === 'robot.types' ? 4 : key === 'robot.state' ? 2 : 0;
  if (hexWidth) return '0x' + value.toString(16).toUpperCase().padStart(hexWidth, '0');
  return Number.isInteger(value) ? String(value) : Number(value.toPrecision(7)).toString();
}

export function renderRobotInfoPackets(robot, refs) {
  refs.robotPacketGrid.innerHTML = ROBOT_INFO_GROUPS.map(([group, title]) => {
    const packet = robot.latestPackets[group];
    const meta = packet
      ? `ID 0x${packet.id.toString(16).toUpperCase().padStart(2, '0')} · 设备时间戳 ${packet.deviceTimestamp}`
      : '等待数据包';
    const fields = packet
      ? Object.entries(packet.values)
          .map(([key, value]) => `<div class="robot-packet-field"><dt title="${escapeHtml(key)}">${escapeHtml(getRobotInfoFieldLabel(key))}</dt><dd>${escapeHtml(formatRobotInfoValue(key, value))}</dd></div>`)
          .join('')
      : '';
    return `<section class="robot-packet-card" data-robot-packet="${group}" data-packet-state="${packet ? 'received' : 'waiting'}"><div class="robot-packet-head"><strong>${title}</strong><small>${meta}</small></div>${packet ? `<dl class="robot-packet-fields">${fields}</dl>` : ''}</section>`;
  }).join('');
}

export function drawRobotAttitude(canvas, appEl, values) {
  if (!canvas) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const yaw = values?.['imu.yaw'] || 0;
  const pitch = values?.['imu.pitch'] || 0;
  const roll = values?.['imu.roll'] || 0;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  // Right-handed body orientation: Rz(yaw) * Ry(pitch) * Rx(roll).
  const rotate = ([x, y, z]) => [
    cy * cp * x + (cy * sp * sr - sy * cr) * y + (cy * sp * cr + sy * sr) * z,
    sy * cp * x + (sy * sp * sr + cy * cr) * y + (sy * sp * cr - cy * sr) * z,
    -sp * x + cp * sr * y + cp * cr * z,
  ];
  const elevation = Math.PI / 7;
  const se = Math.sin(elevation), ce = Math.cos(elevation), diagonal = Math.SQRT1_2;
  const size = Math.min((width - 76) / 3.6, (height - 56) / 3.5);
  const project = ([x, y, z]) => [width / 2 + (x - y) * diagonal * size, height / 2 + ((x + y) * diagonal * se - z * ce) * size];
  const depth = ([x, y, z]) => (x + y) * diagonal * ce + z * se;
  const theme = getComputedStyle(appEl);
  // World coordinates share the body origin and camera, but never use rotate().
  const extent = 1.35, floor = -1.1, ceiling = 1.25;
  const referenceLine = (from, to) => {
    ctx.beginPath();
    ctx.moveTo(...project(from));
    ctx.lineTo(...project(to));
    ctx.stroke();
  };
  ctx.save();
  ctx.fillStyle = theme.getPropertyValue('--accent').trim();
  ctx.globalAlpha = 0.035;
  [
    [[-extent, -extent, floor], [extent, -extent, floor], [extent, extent, floor], [-extent, extent, floor]],
    [[-extent, -extent, floor], [-extent, extent, floor], [-extent, extent, ceiling], [-extent, -extent, ceiling]],
    [[-extent, -extent, floor], [extent, -extent, floor], [extent, -extent, ceiling], [-extent, -extent, ceiling]],
  ].forEach((plane) => {
    ctx.beginPath();
    plane.forEach((point, i) => (i ? ctx.lineTo(...project(point)) : ctx.moveTo(...project(point))));
    ctx.closePath();
    ctx.fill();
  });
  ctx.strokeStyle = theme.getPropertyValue('--text-soft').trim();
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = 0.8;
  for (let i = 0; i <= 6; i += 1) {
    const offset = -extent + 2 * extent * i / 6;
    const z = floor + (ceiling - floor) * i / 6;
    referenceLine([offset, -extent, floor], [offset, extent, floor]);
    referenceLine([-extent, offset, floor], [extent, offset, floor]);
    referenceLine([-extent, offset, floor], [-extent, offset, ceiling]);
    referenceLine([offset, -extent, floor], [offset, -extent, ceiling]);
    referenceLine([-extent, -extent, z], [-extent, extent, z]);
    referenceLine([-extent, -extent, z], [extent, -extent, z]);
  }
  ctx.globalAlpha = 0.6;
  ctx.lineWidth = 1.2;
  ctx.font = '600 11px "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';
  [
    { vector: [1, 0, 0], color: '#ef4444', label: 'X₀', offset: [10, -12], align: 'left' },
    { vector: [0, 1, 0], color: '#3b82f6', label: 'Y₀', offset: [-10, -12], align: 'right' },
    { vector: [0, 0, 1], color: '#22c55e', label: 'Z₀', offset: [-36, 8], align: 'right' },
  ].forEach((axis) => {
    const from = axis.vector.map((value) => value * -1.8);
    const to = axis.vector.map((value) => value * 2.05);
    ctx.strokeStyle = axis.color;
    ctx.fillStyle = axis.color;
    ctx.setLineDash([4, 4]);
    referenceLine(from, to);
    ctx.setLineDash([]);
    const origin = project([0, 0, 0]);
    const tip = project(to);
    const angle = Math.atan2(tip[1] - origin[1], tip[0] - origin[0]);
    ctx.beginPath();
    ctx.moveTo(...tip);
    ctx.lineTo(tip[0] - 7 * Math.cos(angle - 0.45), tip[1] - 7 * Math.sin(angle - 0.45));
    ctx.lineTo(tip[0] - 7 * Math.cos(angle + 0.45), tip[1] - 7 * Math.sin(angle + 0.45));
    ctx.closePath();
    ctx.fill();
    ctx.textAlign = axis.align;
    ctx.fillText(axis.label, tip[0] + axis.offset[0], tip[1] + axis.offset[1]);
  });
  ctx.restore();
  const corners = [
    [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
    [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
  ].map((point) => rotate(point.map((value) => value * 0.72)));
  const faces = [
    { vertices: [0, 3, 2, 1], normal: [0, 0, -1] },
    { vertices: [4, 5, 6, 7], normal: [0, 0, 1] },
    { vertices: [0, 1, 5, 4], normal: [0, -1, 0] },
    { vertices: [3, 7, 6, 2], normal: [0, 1, 0] },
    { vertices: [0, 4, 7, 3], normal: [-1, 0, 0] },
    { vertices: [1, 2, 6, 5], normal: [1, 0, 0] },
  ];
  const scene = [];
  ctx.lineJoin = 'round';
  faces.forEach((face) => {
    const normal = rotate(face.normal);
    if (depth(normal) <= 0) return;
    scene.push({
      depth: face.vertices.reduce((sum, i) => sum + depth(corners[i]), 0) / 4,
      draw: () => {
        const light = Math.max(0, normal[0] * -0.3 + normal[1] * -0.4 + normal[2] * 0.866);
        ctx.fillStyle = `rgb(${Math.round(10 + light * 35)}, ${Math.round(112 + light * 55)}, ${Math.round(222 + light * 33)})`;
        ctx.strokeStyle = 'rgba(15, 100, 210, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        face.vertices.forEach((i, n) => (n ? ctx.lineTo(...project(corners[i])) : ctx.moveTo(...project(corners[i]))));
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      },
    });
  });
  const axes = [
    { vector: [1, 0, 0], color: '#ef4444', label: 'X · Roll' },
    { vector: [0, 1, 0], color: '#3b82f6', label: 'Y · Pitch' },
    { vector: [0, 0, 1], color: '#22c55e', label: 'Z · Yaw' },
  ];
  axes.forEach((axis) => {
    const direction = rotate(axis.vector);
    [-1, 1].forEach((sign) => {
      const a = direction.map((value) => value * 0.72 * sign);
      const b = direction.map((value) => value * (sign > 0 ? 1.85 : 1.35) * sign);
      scene.push({
        depth: depth(a),
        draw: () => {
          const from = project(a);
          const to = project(b);
          ctx.strokeStyle = axis.color;
          ctx.fillStyle = axis.color;
          ctx.globalAlpha = sign > 0 ? 1 : 0.35;
          ctx.lineWidth = sign > 0 ? 2.5 : 1.5;
          ctx.beginPath();
          ctx.moveTo(...from);
          ctx.lineTo(...to);
          ctx.stroke();
          if (sign > 0) {
            const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
            ctx.beginPath();
            ctx.moveTo(...to);
            ctx.lineTo(to[0] - 11 * Math.cos(angle - 0.4), to[1] - 11 * Math.sin(angle - 0.4));
            ctx.lineTo(to[0] - 11 * Math.cos(angle + 0.4), to[1] - 11 * Math.sin(angle + 0.4));
            ctx.closePath();
            ctx.fill();
          }
          ctx.globalAlpha = 1;
        },
      });
    });
  });
  scene.sort((a, b) => a.depth - b.depth).forEach((item) => item.draw());
  const labelBackground = theme.getPropertyValue('--bg').trim();
  const labelText = theme.getPropertyValue('--text').trim();
  const placed = [];
  ctx.font = '600 12px "Segoe UI", sans-serif';
  axes.forEach((axis) => {
    const tip = project(rotate(axis.vector.map((value) => value * 1.85)));
    const dx = tip[0] - width / 2;
    const dy = tip[1] - height / 2;
    const length = Math.hypot(dx, dy) || 1;
    const boxWidth = ctx.measureText(axis.label).width + 18;
    const boxHeight = 25;
    const labelRadius = Math.max(length, size * 1.6);
    const ux = length > 1 ? dx / length : 1;
    const uy = length > 1 ? dy / length : 0;
    let x = Math.max(6, Math.min(width - boxWidth - 6, width / 2 + ux * (labelRadius + boxWidth / 2 + 10) - boxWidth / 2));
    let y = Math.max(6, Math.min(height - boxHeight - 6, height / 2 + uy * (labelRadius + boxHeight / 2 + 10) - boxHeight / 2));
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const overlap = placed.find((box) => x < box.x + box.width + 4 && x + boxWidth + 4 > box.x && y < box.y + boxHeight + 4 && y + boxHeight + 4 > box.y);
      if (!overlap) break;
      y = overlap.y + boxHeight + 5;
      if (y + boxHeight > height - 6) y = overlap.y - boxHeight - 5;
    }
    placed.push({ x, y, width: boxWidth });
    if (length < size * 1.6) {
      ctx.strokeStyle = axis.color;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(...tip);
      ctx.lineTo(x + boxWidth / 2, y + boxHeight / 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.fillStyle = labelBackground;
    ctx.strokeStyle = axis.color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, boxWidth, boxHeight, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = labelText;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(axis.label, x + boxWidth / 2, y + boxHeight / 2);
  });
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  if (!values) {
    ctx.fillStyle = theme.getPropertyValue('--text-soft').trim();
    ctx.font = '12px sans-serif';
    ctx.fillText('等待姿态数据', 12, height - 10);
  }
}

export function renderRobotDashboard(ctx) {
  const { state, refs, appEl } = ctx;
  if (state.parserMode !== 'robot') return;
  const robot = state.derivedRuntime.robot || createRobotRuntime();
  renderRobotInfoPackets(robot, refs);
  const imu = robot.imu;
  const degrees = state.parser.robotUnit === 'deg';
  const scale = degrees ? 180 / Math.PI : 1;
  refs.robotImuStatus.textContent = imu
    ? `设备时间戳 ${imu.deviceTimestamp} · 接收于 ${formatReadableTimestamp(imu.timestamp)}`
    : '等待 IMU 数据 · ID 0x02';
  refs.robotImuValues.innerHTML = ROBOT_IMU_FIELDS.map((name) => {
    const value = imu ? (imu.values[`imu.${name}`] * scale).toFixed(3) : '—';
    const unit = degrees ? (name.endsWith('_vel') ? '°/s' : '°') : (name.endsWith('_vel') ? 'rad/s' : 'rad');
    return `<div class="robot-imu-card" data-imu-axis="${name.split('_')[0]}"><strong>${ROBOT_IMU_LABELS[name]}</strong><b>${value}</b><small>${unit}</small></div>`;
  }).join('');
  const lastId = robot.lastId === null ? '—' : `0x${robot.lastId.toString(16).padStart(2, '0').toUpperCase()}`;
  refs.robotProtocolStatus.innerHTML = [
    `有效帧 ${robot.valid}`,
    `CRC8 错误 ${robot.crc8Errors}`,
    `CRC16 错误 ${robot.crc16Errors}`,
    `载荷错误 ${robot.payloadErrors}`,
    `未支持 ID ${robot.unknown}`,
    `待接收 ${robot.buffer.length} B`,
    `最近 ID ${lastId}`,
  ].map((text) => `<span>${text}</span>`).join('');
  drawRobotAttitude(refs.robotAttitudeCanvas, appEl, imu?.values || null);
}
