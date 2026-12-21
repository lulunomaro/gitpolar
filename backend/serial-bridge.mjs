/**
 * @file       serial-bridge.mjs
 * @brief      网页端 standrobot串口 (/serial/) 与个人 MCP 之间的实时内存桥接服务。
 * @note       严格按 userId 物理隔离会话缓冲与待发指令队列；未开启「允许 MCP 发送」或令牌无 serial:write 权限时禁止下发。
 */

import { randomUUID } from 'node:crypto';
import { authenticate, body, fail, json, requireOrigin } from './auth.mjs';
import { now } from './store.mjs';

const SESSION_TTL_MS = 45_000;
const MAX_SESSIONS_PER_USER = 6;
const MAX_LINES_PER_SESSION = 600;
const MAX_SYNC_LINES_BATCH = 200;
const MAX_LINE_TEXT_CHARS = 2048;
const MAX_LINE_HEX_CHARS = 4096;
const MAX_PENDING_COMMANDS = 16;
const MAX_SEND_BYTES = 4096;
const COMMAND_TIMEOUT_MS = 10_000;

// userId -> Map<sessionId, BridgeSession>
const sessionsByUser = new Map();

function cleanStr(value, maxLen = 256) {
  if (value == null) return '';
  return String(value).replace(/\0/g, '').slice(0, maxLen);
}

function pruneUserSessions(userId, nowMs = Date.now()) {
  const map = sessionsByUser.get(userId);
  if (!map) return null;
  for (const [sid, sess] of map) {
    if (nowMs - sess.updatedAtMs > SESSION_TTL_MS) {
      failAllPendingCommands(sess, '网页 standrobot串口 会话已超时离线。');
      map.delete(sid);
    }
  }
  if (!map.size) {
    sessionsByUser.delete(userId);
    return null;
  }
  return map;
}

function failAllPendingCommands(session, reason) {
  if (!session?.commandWaiters) return;
  for (const [, waiter] of session.commandWaiters) {
    clearTimeout(waiter.timer);
    waiter.resolve({ ok: false, error: reason });
  }
  session.commandWaiters.clear();
  session.pendingCommands = [];
}

function notifyRxWaiters(session) {
  if (!session?.rxWaiters?.size) return;
  for (const waiter of [...session.rxWaiters]) {
    if (session.lastSeq > waiter.afterSeq) {
      clearTimeout(waiter.timer);
      session.rxWaiters.delete(waiter);
      waiter.resolve();
    }
  }
}

function formatSessionSummary(session, nowMs = Date.now()) {
  const online = nowMs - session.updatedAtMs <= SESSION_TTL_MS;
  return {
    sessionId: session.sessionId,
    label: session.label,
    online,
    connected: Boolean(online && session.connected),
    allowTx: Boolean(session.allowTx),
    parserMode: session.parserMode,
    deviceInfo: session.deviceInfo,
    settings: session.settings,
    stats: session.stats,
    bufferedLines: session.lines.length,
    lastSeq: session.lastSeq,
    hasPartialRx: Boolean(session.partialRx?.text || session.partialRx?.hex),
    hasTelemetry: Boolean(session.telemetry),
    lastSyncAt: session.updatedAtIso,
  };
}

function sanitizeTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (raw.robot && typeof raw.robot === 'object' && !Array.isArray(raw.robot)) {
    const r = raw.robot;
    const packets = {};
    if (r.latestPackets && typeof r.latestPackets === 'object' && !Array.isArray(r.latestPackets)) {
      for (const [group, pkt] of Object.entries(r.latestPackets).slice(0, 16)) {
        if (!pkt || typeof pkt !== 'object') continue;
        const values = {};
        if (pkt.values && typeof pkt.values === 'object') {
          for (const [k, v] of Object.entries(pkt.values).slice(0, 64)) {
            if (typeof v === 'number' && Number.isFinite(v)) values[cleanStr(k, 80)] = v;
            else if (typeof v === 'string' || typeof v === 'boolean') values[cleanStr(k, 80)] = cleanStr(v, 120);
          }
        }
        packets[cleanStr(group, 40)] = {
          id: Number.isInteger(pkt.id) ? pkt.id : null,
          deviceTimestamp: Number.isFinite(pkt.deviceTimestamp) ? pkt.deviceTimestamp : null,
          values,
        };
      }
    }
    let imu = null;
    if (r.imu && typeof r.imu === 'object') {
      const degScale = 180 / Math.PI;
      const vals = r.imu.values && typeof r.imu.values === 'object' ? r.imu.values : {};
      const num = key => (typeof vals[key] === 'number' && Number.isFinite(vals[key]) ? vals[key] : null);
      const yaw = num('imu.yaw');
      const pitch = num('imu.pitch');
      const roll = num('imu.roll');
      const yawVel = num('imu.yaw_vel');
      const pitchVel = num('imu.pitch_vel');
      const rollVel = num('imu.roll_vel');
      imu = {
        deviceTimestamp: Number.isFinite(r.imu.deviceTimestamp) ? r.imu.deviceTimestamp : null,
        rad: { yaw, pitch, roll, yawVel, pitchVel, rollVel },
        deg: {
          yaw: yaw !== null ? Number((yaw * degScale).toFixed(4)) : null,
          pitch: pitch !== null ? Number((pitch * degScale).toFixed(4)) : null,
          roll: roll !== null ? Number((roll * degScale).toFixed(4)) : null,
          yawVel: yawVel !== null ? Number((yawVel * degScale).toFixed(4)) : null,
          pitchVel: pitchVel !== null ? Number((pitchVel * degScale).toFixed(4)) : null,
          rollVel: rollVel !== null ? Number((rollVel * degScale).toFixed(4)) : null,
        },
      };
    }
    out.robot = {
      validFrames: Number(r.validFrames || 0),
      crc8Errors: Number(r.crc8Errors || 0),
      crc16Errors: Number(r.crc16Errors || 0),
      payloadErrors: Number(r.payloadErrors || 0),
      unknownIds: Number(r.unknownIds || 0),
      lastFrameId: Number.isInteger(r.lastFrameId) ? r.lastFrameId : null,
      deviceTimestamp: Number.isFinite(r.deviceTimestamp) ? r.deviceTimestamp : null,
      imu,
      latestPackets: packets,
    };
  }
  if (Array.isArray(raw.parsedCards) && raw.parsedCards.length) {
    out.parsedFields = raw.parsedCards.slice(0, 64).map(card => ({
      key: cleanStr(card?.key ?? card?.label, 80),
      value: typeof card?.value === 'number' && Number.isFinite(card.value) ? card.value : cleanStr(card?.value, 200),
    })).filter(item => item.key);
  }
  if (typeof raw.rawRxTailHex === 'string' && raw.rawRxTailHex.trim()) {
    out.rawRxTailHex = cleanStr(raw.rawRxTailHex.trim(), 2048);
  }
  return Object.keys(out).length ? out : null;
}

function getOrCreateSession(userId, sessionId) {
  const nowMs = Date.now();
  let map = pruneUserSessions(userId, nowMs);
  if (!map) {
    map = new Map();
    sessionsByUser.set(userId, map);
  }
  let session = map.get(sessionId);
  if (!session) {
    if (map.size >= MAX_SESSIONS_PER_USER) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, v] of map) {
        const score = v.connected ? v.updatedAtMs + 60_000 : v.updatedAtMs;
        if (score < oldestTs) {
          oldestTs = score;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        failAllPendingCommands(map.get(oldestKey), '会话已被更新的串口页面替换。');
        map.delete(oldestKey);
      }
    }
    session = {
      sessionId,
      userId,
      label: 'standrobot串口网页端',
      connected: false,
      allowTx: false,
      parserMode: 'robot',
      deviceInfo: { vid: '-', pid: '-', description: '' },
      settings: {
        baudRate: 115200,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        flowControl: 'none',
        rxDisplayMode: 'text',
        textEncoding: 'utf-8',
        sendMode: 'ascii',
        newlineMode: 'rn',
        appendNewline: true,
      },
      stats: { rxBytes: 0, txBytes: 0 },
      lines: [],
      lastSeq: 0,
      partialRx: null,
      telemetry: null,
      pendingCommands: [],
      commandWaiters: new Map(),
      rxWaiters: new Set(),
      updatedAtMs: nowMs,
      updatedAtIso: now(),
    };
    map.set(sessionId, session);
  }
  return session;
}

function pickBestSession(userId, requestedSessionId = '') {
  const nowMs = Date.now();
  const map = pruneUserSessions(userId, nowMs);
  if (!map || !map.size) return null;
  const cleanId = String(requestedSessionId || '').trim();
  if (cleanId) return map.get(cleanId) || null;
  const all = [...map.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || b.updatedAtMs - a.updatedAtMs);
  return all[0] || null;
}

export function listUserSerialBridges(userId) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) return [];
  const nowMs = Date.now();
  const map = pruneUserSessions(uid, nowMs);
  if (!map) return [];
  return [...map.values()]
    .sort((a, b) => Number(b.connected) - Number(a.connected) || b.updatedAtMs - a.updatedAtMs)
    .map(s => formatSessionSummary(s, nowMs));
}

export function readUserSerialBridge(userId, options = {}) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) fail(400, '无效的用户标识。');
  const session = pickBestSession(uid, options.sessionId);
  if (!session) {
    return {
      active: false,
      message: '当前未检测到在线的网页 standrobot串口 会话。请在浏览器打开 /serial/ 连接串口并保持「共享给本人 MCP」开启。',
      session: null,
      lines: [],
      nextSeq: 0,
      partialRx: null,
      telemetry: null,
    };
  }
  const afterSeq = Math.max(0, Math.trunc(Number(options.afterSeq) || 0));
  const limit = Math.max(1, Math.min(300, Math.trunc(Number(options.limit) || 80)));
  const direction = ['rx', 'tx', 'sys', 'all'].includes(options.direction) ? options.direction : 'all';
  const contains = typeof options.contains === 'string' ? options.contains.trim() : '';
  const includeHex = Boolean(options.includeHex);
  const includeTelemetry = options.includeTelemetry !== false;

  let filtered = session.lines.filter(line => line.seq > afterSeq);
  if (direction !== 'all') filtered = filtered.filter(line => line.direction === direction);
  if (contains) {
    const needle = contains.toLowerCase();
    filtered = filtered.filter(line => line.text.toLowerCase().includes(needle) || line.hex.toLowerCase().includes(needle));
  }
  const hasMore = filtered.length > limit;
  const sliced = afterSeq > 0 ? filtered.slice(0, limit) : filtered.slice(-limit);
  const nextSeq = sliced.length ? sliced[sliced.length - 1].seq : session.lastSeq;

  return {
    active: true,
    session: formatSessionSummary(session),
    lines: sliced.map(line => ({
      seq: line.seq,
      direction: line.direction,
      timestamp: line.timestamp,
      isoTime: new Date(line.timestamp).toISOString(),
      byteLength: line.byteLength,
      text: line.text,
      ...(includeHex ? { hex: line.hex } : {}),
    })),
    hasMore,
    nextSeq,
    partialRx: session.partialRx
      ? {
          timestamp: session.partialRx.timestamp,
          byteLength: session.partialRx.byteLength,
          text: session.partialRx.text,
          ...(includeHex ? { hex: session.partialRx.hex } : {}),
        }
      : null,
    telemetry: includeTelemetry ? session.telemetry : undefined,
  };
}

function normalizeHexPayload(raw) {
  const cleaned = String(raw || '').replace(/0x/gi, ' ').replace(/[^0-9a-fA-F]/g, '');
  if (!cleaned) fail(400, 'HEX 发送内容不能为空。');
  if (cleaned.length % 2 !== 0) fail(400, 'HEX 发送内容字节长度必须为偶数位十六进制字符。');
  const byteLen = cleaned.length / 2;
  if (byteLen > MAX_SEND_BYTES) fail(400, `单次串口发送不能超过 ${MAX_SEND_BYTES} 字节。`);
  const pairs = [];
  for (let i = 0; i < cleaned.length; i += 2) {
    pairs.push(cleaned.slice(i, i + 2).toUpperCase());
  }
  return { formatted: pairs.join(' '), byteLength: byteLen };
}

export async function enqueueUserSerialSend(userId, options = {}) {
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid < 1) fail(400, '无效的用户标识。');
  const mode = options.mode === 'hex' ? 'hex' : 'ascii';
  const rawData = options.data == null ? '' : String(options.data);
  if (!rawData.length) fail(400, '发送内容 data 不能为空。');

  let normalizedData = rawData;
  if (mode === 'hex') {
    normalizedData = normalizeHexPayload(rawData).formatted;
  } else {
    const byteLen = Buffer.byteLength(rawData, 'utf8');
    if (byteLen > MAX_SEND_BYTES) fail(400, `单次串口发送不能超过 ${MAX_SEND_BYTES} 字节。`);
  }

  const session = pickBestSession(uid, options.sessionId);
  if (!session || !session.connected) {
    fail(409, '当前没有已连接设备的网页 standrobot串口 会话，请先在浏览器打开 /serial/ 连接串口设备并保持「共享给本人 MCP」开启。');
  }
  if (!session.allowTx) {
    fail(403, '当前网页 standrobot串口 未开启「允许 MCP 发送」，请在 /serial/ 页面左侧打开该开关后再试。');
  }
  if (session.pendingCommands.length >= MAX_PENDING_COMMANDS) {
    fail(429, '当前网页串口待发送队列已满，请稍后再试。');
  }

  const appendNewline = typeof options.appendNewline === 'boolean' ? options.appendNewline : Boolean(session.settings.appendNewline);
  const newlineMode = ['rn', 'n', 'r'].includes(options.newlineMode) ? options.newlineMode : (session.settings.newlineMode || 'rn');
  const waitAckMs = Math.max(500, Math.min(COMMAND_TIMEOUT_MS, Math.trunc(Number(options.waitAckMs) || 3800)));
  const waitReceiveMs = Math.max(0, Math.min(3000, Math.trunc(Number(options.waitReceiveMs) || 0)));

  const cmdId = randomUUID();
  const cmd = {
    id: cmdId,
    data: normalizedData,
    mode,
    appendNewline,
    newlineMode,
    createdAt: Date.now(),
  };

  const seqBeforeSend = session.lastSeq;
  const ackPromise = new Promise(resolve => {
    const timer = setTimeout(() => {
      session.commandWaiters.delete(cmdId);
      session.pendingCommands = session.pendingCommands.filter(item => item.id !== cmdId);
      resolve({ ok: false, timeout: true, error: '等待网页 standrobot串口 写入确认超时，请确认浏览器标签页未休眠且串口保持连接。' });
    }, waitAckMs);
    timer.unref?.();
    session.commandWaiters.set(cmdId, { resolve, timer });
  });

  session.pendingCommands.push(cmd);
  const ack = await ackPromise;
  if (!ack.ok) {
    fail(ack.timeout ? 504 : 409, ack.error || '网页串口写入失败。');
  }

  if (waitReceiveMs > 0) {
    const targetSeq = Math.max(seqBeforeSend, ack.seqAtAck || seqBeforeSend);
    await new Promise(resolve => {
      if (session.lastSeq > targetSeq && session.lines.some(l => l.seq > targetSeq && l.direction === 'rx')) {
        setTimeout(resolve, Math.min(120, waitReceiveMs)).unref?.();
        return;
      }
      const waiter = {
        afterSeq: targetSeq,
        resolve: () => setTimeout(resolve, Math.min(100, waitReceiveMs)).unref?.(),
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        session.rxWaiters.delete(waiter);
        resolve();
      }, waitReceiveMs);
      waiter.timer.unref?.();
      session.rxWaiters.add(waiter);
    });
  }

  const recentRx = session.lines
    .filter(line => line.seq > seqBeforeSend && line.direction === 'rx')
    .slice(-50)
    .map(line => ({
      seq: line.seq,
      timestamp: line.timestamp,
      byteLength: line.byteLength,
      text: line.text,
      hex: line.hex,
    }));

  return {
    ok: true,
    commandId: cmdId,
    sessionId: session.sessionId,
    mode,
    appendNewline,
    newlineMode,
    sentBytes: ack.sentBytes ?? null,
    receivedLines: recentRx,
    partialRx: session.partialRx,
    nextSeq: session.lastSeq,
  };
}

function requireBrowserSerialUser(req, mutate = false) {
  const auth = authenticate(req, { includePersonal: false });
  if (!auth?.user || auth.user.personalOnly || auth.user.agency) {
    fail(401, '请使用团队成员账号登录后使用 standrobot串口 桥接。');
  }
  if (auth.mcp || auth.token) {
    fail(403, '此接口仅供浏览器 standrobot串口 页面登录会话实时同步使用，MCP 客户端请调用 serial_* 工具。');
  }
  if (mutate) requireOrigin(req);
  return auth.user;
}

export async function serialBridgeApi(req, res, pathname) {
  if (pathname === '/api/serial/bridge/status' && req.method === 'GET') {
    const user = requireBrowserSerialUser(req, false);
    return json(res, { ok: true, sessions: listUserSerialBridges(user.id) });
  }

  if (pathname === '/api/serial/bridge/close' && req.method === 'POST') {
    const user = requireBrowserSerialUser(req, true);
    const input = await body(req, 32 * 1024);
    const sessionId = cleanStr(input?.sessionId, 80).trim();
    if (sessionId) {
      const map = sessionsByUser.get(user.id);
      const existing = map?.get(sessionId);
      if (existing) {
        failAllPendingCommands(existing, '网页 standrobot串口 已关闭或停止共享。');
        map.delete(sessionId);
        if (!map.size) sessionsByUser.delete(user.id);
      }
    }
    return json(res, { ok: true });
  }

  if (pathname === '/api/serial/bridge/sync' && req.method === 'POST') {
    const user = requireBrowserSerialUser(req, true);
    const input = await body(req, 512 * 1024);
    const sessionId = cleanStr(input?.sessionId, 80).trim();
    if (!/^[a-zA-Z0-9._:-]{6,80}$/.test(sessionId)) {
      fail(400, '无效的串口桥接会话标识。');
    }

    if (input?.enabled === false) {
      const map = sessionsByUser.get(user.id);
      const existing = map?.get(sessionId);
      if (existing) {
        failAllPendingCommands(existing, '用户已在网页端关闭 MCP 串口共享。');
        map.delete(sessionId);
        if (!map.size) sessionsByUser.delete(user.id);
      }
      return json(res, { ok: true, active: false, pendingCommands: [] });
    }

    const session = getOrCreateSession(user.id, sessionId);
    session.updatedAtMs = Date.now();
    session.updatedAtIso = now();
    if (typeof input.label === 'string' && input.label.trim()) {
      session.label = cleanStr(input.label.trim(), 80);
    }
    session.connected = Boolean(input.connected);
    session.allowTx = Boolean(input.allowTx);
    if (['robot', 'text', 'binary'].includes(input.parserMode)) {
      session.parserMode = input.parserMode;
    }
    if (input.deviceInfo && typeof input.deviceInfo === 'object') {
      session.deviceInfo = {
        vid: cleanStr(input.deviceInfo.vid || '-', 32),
        pid: cleanStr(input.deviceInfo.pid || '-', 32),
        description: cleanStr(input.deviceInfo.description || '', 120),
      };
    }
    if (input.settings && typeof input.settings === 'object') {
      const s = input.settings;
      session.settings = {
        baudRate: Math.max(1, Math.trunc(Number(s.baudRate) || 115200)),
        dataBits: [7, 8].includes(Number(s.dataBits)) ? Number(s.dataBits) : 8,
        stopBits: [1, 2].includes(Number(s.stopBits)) ? Number(s.stopBits) : 1,
        parity: ['none', 'even', 'odd'].includes(s.parity) ? s.parity : 'none',
        flowControl: s.flowControl === 'hardware' ? 'hardware' : 'none',
        rxDisplayMode: s.rxDisplayMode === 'hex' ? 'hex' : 'text',
        textEncoding: ['utf-8', 'ascii', 'latin1', 'utf-16le'].includes(s.textEncoding) ? s.textEncoding : 'utf-8',
        sendMode: s.sendMode === 'hex' ? 'hex' : 'ascii',
        newlineMode: ['r', 'n', 'rn'].includes(s.newlineMode) ? s.newlineMode : 'rn',
        appendNewline: s.appendNewline !== false,
      };
    }
    if (input.stats && typeof input.stats === 'object') {
      session.stats = {
        rxBytes: Math.max(0, Math.trunc(Number(input.stats.rxBytes) || 0)),
        txBytes: Math.max(0, Math.trunc(Number(input.stats.txBytes) || 0)),
      };
    }
    if (input.clearLines === true) {
      session.lines = [];
      session.partialRx = null;
    }

    if (Array.isArray(input.lines) && input.lines.length) {
      let addedRx = false;
      for (const rawLine of input.lines.slice(-MAX_SYNC_LINES_BATCH)) {
        if (!rawLine || typeof rawLine !== 'object') continue;
        const dir = ['rx', 'tx', 'sys'].includes(rawLine.direction) ? rawLine.direction : 'rx';
        const ts = Number.isFinite(Number(rawLine.timestamp)) ? Math.round(Number(rawLine.timestamp)) : Date.now();
        const text = cleanStr(rawLine.text ?? '', MAX_LINE_TEXT_CHARS);
        const hex = cleanStr(rawLine.hex ?? '', MAX_LINE_HEX_CHARS);
        const byteLength = Math.max(0, Math.trunc(Number(rawLine.byteLength) || 0));
        const seq = ++session.lastSeq;
        session.lines.push({ seq, direction: dir, timestamp: ts, text, hex, byteLength });
        if (dir === 'rx') addedRx = true;
      }
      if (session.lines.length > MAX_LINES_PER_SESSION) {
        session.lines.splice(0, session.lines.length - MAX_LINES_PER_SESSION);
      }
      if (addedRx) notifyRxWaiters(session);
    }

    if (input.partialRx && typeof input.partialRx === 'object' && (input.partialRx.text || input.partialRx.hex)) {
      session.partialRx = {
        timestamp: Number.isFinite(Number(input.partialRx.timestamp)) ? Math.round(Number(input.partialRx.timestamp)) : Date.now(),
        byteLength: Math.max(0, Math.trunc(Number(input.partialRx.byteLength) || 0)),
        text: cleanStr(input.partialRx.text ?? '', MAX_LINE_TEXT_CHARS),
        hex: cleanStr(input.partialRx.hex ?? '', MAX_LINE_HEX_CHARS),
      };
    } else if (input.partialRx === null) {
      session.partialRx = null;
    }

    if (input.telemetry !== undefined) {
      session.telemetry = sanitizeTelemetry(input.telemetry);
    }

    if (Array.isArray(input.completedCommands)) {
      for (const done of input.completedCommands) {
        const cid = cleanStr(done?.id, 80);
        const waiter = cid && session.commandWaiters.get(cid);
        if (waiter) {
          clearTimeout(waiter.timer);
          session.commandWaiters.delete(cid);
          waiter.resolve({
            ok: Boolean(done.ok),
            sentBytes: Number.isFinite(Number(done.sentBytes)) ? Math.trunc(Number(done.sentBytes)) : null,
            error: done.ok ? '' : cleanStr(done.error || '串口发送失败。', 240),
            seqAtAck: session.lastSeq,
          });
        }
      }
    }

    if (!session.connected || !session.allowTx) {
      if (session.pendingCommands.length) {
        const reason = !session.connected ? '网页串口已断开连接。' : '网页端已关闭「允许 MCP 发送」。';
        for (const cmd of session.pendingCommands) {
          const waiter = session.commandWaiters.get(cmd.id);
          if (waiter) {
            clearTimeout(waiter.timer);
            session.commandWaiters.delete(cmd.id);
            waiter.resolve({ ok: false, error: reason });
          }
        }
        session.pendingCommands = [];
      }
      return json(res, { ok: true, active: true, lastSeq: session.lastSeq, pendingCommands: [] });
    }

    const toDeliver = session.pendingCommands.splice(0, session.pendingCommands.length);
    return json(res, {
      ok: true,
      active: true,
      lastSeq: session.lastSeq,
      pendingCommands: toDeliver,
    });
  }

  fail(404, '找不到该串口桥接接口。');
}
