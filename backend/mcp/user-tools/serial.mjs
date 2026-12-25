/**
 * @file       serial.mjs
 * @brief      个人工作区 MCP 领域工具 11：网页 standrobot串口桥接与配对工位串口读写（/serial/、/firmware/stations）。
 */

import { randomUUID } from 'node:crypto';
import { fail } from '../../auth.mjs';
import { assertMcpObjectArgs } from '../../core/mcp-engine.mjs';
import { enqueueUserSerialSend, listUserSerialBridges, readUserSerialBridge } from '../../serial-bridge.mjs';
import { mcpInternalCaller } from '../internal-caller.mjs';

export const serialTools = [
  {
    name: 'serial_list_sources',
    scope: 'serial:read',
    description: '列出当前账号下所有可用的串口数据源：包括浏览器已打开并开启共享的「standrobot串口」(/serial/) 实时连接会话（波特率、VID/PID、协议模式、收发字节数、是否允许发送），以及本人配对的「上位机」(/firmware/) Windows 工位串口状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(ctx, _rawArgs, runtime) {
      if (ctx.user.personalOnly) fail(403, 'standrobot串口需要团队成员账号后方可使用。');
      const webSessions = listUserSerialBridges(ctx.user.id);
      let stations = [];
      try {
        const res = await mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/firmware/stations' });
        stations = Array.isArray(res?.stations) ? res.stations : [];
      } catch (err) {
        if (err?.status !== 403) {
          console.warn('[user-mcp] list firmware stations failed:', err?.message || err);
        }
      }
      return {
        serialWriteGrantedOnToken: ctx.scopes.has('serial:write'),
        webSerialSessions: webSessions,
        firmwareStations: stations,
      };
    },
  },
  {
    name: 'serial_read',
    scope: 'serial:read',
    description: '读串口数据：支持读取本人在浏览器打开的「standrobot串口」(/serial/) 实时串口日志、原始 HEX 流、以及解码后的 StandardRobot++ 协议遥测（IMU 欧拉角/角速度、PID 目标与反馈、自定义 debug.* 变量、机器人在线模块、裁判系统血量热量），或读取本人配对工位（source="station"）的串口采样。支持传入 afterSeq 增量追踪新输出。',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['web', 'station'], description: '默认 web（浏览器 /serial/ 实时桥接）；传 station 则读取 /firmware/ 配对工位采样' },
        sessionId: { type: 'string', description: 'source="web" 时可选指定网页会话 ID，不传则自动选取当前已连接设备的会话' },
        stationId: { type: 'string', description: 'source="station" 时可选指定工位 UUID，不传则自动选取在线工位' },
        afterSeq: { type: 'integer', minimum: 0, description: '增量游标：仅返回 seq > afterSeq 的新串口行/采样（首次读取传 0 或不传）' },
        limit: { type: 'integer', minimum: 1, maximum: 300, description: '最大返回行数，默认 80' },
        direction: { type: 'string', enum: ['all', 'rx', 'tx', 'sys'], description: 'source="web" 时按收发方向过滤，默认 rx（仅看接收数据）或 all' },
        contains: { type: 'string', description: '按关键词过滤串口文本或 HEX' },
        includeHex: { type: 'boolean', description: '是否同时返回每行的十六进制原始字节（默认 false，调试二进制协议时建议设 true）' },
        includeTelemetry: { type: 'boolean', description: '是否返回解码后的 StandardRobot++ IMU/PID/Debug 遥测快照（默认 true）' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      if (ctx.user.personalOnly) fail(403, 'standrobot串口需要团队成员账号后方可使用。');
      const args = assertMcpObjectArgs(rawArgs);
      if (args.source === 'station') {
        let stationId = String(args.stationId || '').trim();
        if (!stationId) {
          const stRes = await mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/firmware/stations' });
          const list = Array.isArray(stRes?.stations) ? stRes.stations : [];
          const chosen = list.find(s => s.online && s.status?.port) || list.find(s => s.online) || list[0];
          if (!chosen) fail(404, '当前账号尚未配对任何 Windows 上位机工位，或请改用 source="web" 读取浏览器 /serial/ 串口。');
          stationId = chosen.id;
        }
        const [status, samples] = await Promise.all([
          mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: `/api/firmware/stations/${encodeURIComponent(stationId)}` }),
          mcpInternalCaller(ctx, runtime, {
            method: 'GET',
            pathname: `/api/firmware/stations/${encodeURIComponent(stationId)}/samples`,
            query: { after: Math.max(0, Math.trunc(Number(args.afterSeq) || 0)) },
          }),
        ]);
        const list = Array.isArray(samples?.samples) ? samples.samples : [];
        const nextSeq = list.length ? list[list.length - 1].seq : Math.max(0, Math.trunc(Number(args.afterSeq) || 0));
        return { source: 'station', station: status, samples: list, identity: samples?.identity || null, nextSeq };
      }

      return {
        source: 'web',
        ...readUserSerialBridge(ctx.user.id, {
          sessionId: args.sessionId,
          afterSeq: args.afterSeq,
          limit: args.limit || 80,
          direction: args.direction || 'rx',
          contains: args.contains || '',
          includeHex: Boolean(args.includeHex),
          includeTelemetry: args.includeTelemetry !== false,
        }),
      };
    },
  },
  {
    name: 'serial_send',
    scope: 'serial:write',
    description: '向本人已连接的串口发送指令（高危可选工具：需令牌显式勾选 serial:write 权限，且网页 /serial/ 开启「允许 MCP 发送」）。支持 ASCII 文本或 HEX 十六进制发送，并可设置 waitReceiveMs 在一次调用内直接等待并收回下位机的应答数据；也支持操作本人配对工位的串口（open/write/close，绝不允许固件烧录）。',
    inputSchema: {
      type: 'object',
      required: ['data'],
      properties: {
        source: { type: 'string', enum: ['web', 'station'], description: '默认 web（发送到浏览器 /serial/ 已连接串口）；传 station 则操作 /firmware/ 配对工位串口' },
        sessionId: { type: 'string', description: 'source="web" 时可选指定网页会话 ID' },
        data: { type: 'string', description: '要发送的内容（mode="ascii" 时为文本字符串；mode="hex" 时为十六进制字节如 "AA 55 01 02"；stationAction="open" 时传串口名如 "COM3"）' },
        mode: { type: 'string', enum: ['ascii', 'hex'], description: '发送编码模式，默认 ascii' },
        appendNewline: { type: 'boolean', description: 'mode="ascii" 时是否在末尾自动追加换行符（不传则沿用当前网页串口设置）' },
        newlineMode: { type: 'string', enum: ['rn', 'n', 'r'], description: '换行符类型：rn=\\r\\n，n=\\n，r=\\r' },
        waitReceiveMs: { type: 'integer', minimum: 0, maximum: 3000, description: 'source="web" 发送成功后额外等待接收下位机回复的毫秒数（例如 400），可在返回结果 receivedLines 中直接拿到应答' },
        stationId: { type: 'string', description: 'source="station" 时的工位 UUID' },
        stationAction: { type: 'string', enum: ['write', 'open', 'close'], description: 'source="station" 时的动作，默认 write' },
        baudRate: { type: 'integer', minimum: 300, maximum: 4000000, description: 'source="station" 且 stationAction="open" 时的波特率，默认 115200' },
      },
      additionalProperties: false,
    },
    async execute(ctx, rawArgs, runtime) {
      if (ctx.user.personalOnly) fail(403, 'standrobot串口需要团队成员账号后方可使用。');
      const args = assertMcpObjectArgs(rawArgs);
      if (args.source === 'station') {
        const stationId = String(args.stationId || '').trim();
        const stRes = await mcpInternalCaller(ctx, runtime, { method: 'GET', pathname: '/api/firmware/stations' });
        const list = Array.isArray(stRes?.stations) ? stRes.stations : [];
        const station = stationId ? list.find(s => s.id === stationId) : (list.find(s => s.online) || list[0]);
        if (!station) fail(404, '找不到在线的配对工位。');
        const act = args.stationAction || 'write';
        if (act === 'open') {
          return mcpInternalCaller(ctx, runtime, {
            method: 'POST',
            pathname: `/api/firmware/stations/${encodeURIComponent(station.id)}/jobs`,
            jsonBody: {
              id: randomUUID(),
              kind: 'serial-open',
              port: String(args.data || '').trim().toUpperCase(),
              baud: Math.trunc(Number(args.baudRate) || 115200),
            },
          });
        }
        if (act === 'close') {
          return mcpInternalCaller(ctx, runtime, {
            method: 'POST',
            pathname: `/api/firmware/stations/${encodeURIComponent(station.id)}/jobs`,
            jsonBody: {
              id: randomUUID(),
              kind: 'serial-close',
              ...(station.status?.connection ? { connection: station.status.connection } : {}),
            },
          });
        }
        if (!station.status?.connection) fail(409, '该工位当前尚未打开串口，请先执行 stationAction="open"。');
        let bytes;
        if (args.mode === 'hex') {
          const cleanHex = String(args.data || '').replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
          if (!cleanHex || cleanHex.length % 2 !== 0) fail(400, 'HEX 数据长度必须为偶数位十六进制字符。');
          bytes = Buffer.from(cleanHex, 'hex');
        } else {
          let text = String(args.data ?? '');
          if (args.appendNewline) {
            const nl = args.newlineMode === 'n' ? '\n' : args.newlineMode === 'r' ? '\r' : '\r\n';
            if (!text.endsWith('\n') && !text.endsWith('\r')) text += nl;
          }
          bytes = Buffer.from(text, 'utf8');
        }
        return mcpInternalCaller(ctx, runtime, {
          method: 'POST',
          pathname: `/api/firmware/stations/${encodeURIComponent(station.id)}/jobs`,
          jsonBody: {
            id: randomUUID(),
            kind: 'serial-write',
            connection: station.status.connection,
            data: bytes.toString('base64'),
          },
        });
      }

      return enqueueUserSerialSend(ctx.user.id, {
        sessionId: args.sessionId,
        data: args.data,
        mode: args.mode || 'ascii',
        appendNewline: args.appendNewline,
        newlineMode: args.newlineMode,
        waitReceiveMs: args.waitReceiveMs || 0,
      });
    },
  },
];
