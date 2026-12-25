/**
 * Online-only personal AI / MCP serial bridge (/api/serial/bridge/*).
 * Zero top-level side effects so esbuild completely tree-shakes this module in offline builds.
 */

import { createScope } from '../../ui/core/lifecycle.js';
import { buildPayloadFrame, formatBytesToHex } from './encoding.js';

export function createMcpBridge(ctx) {
  const { state, refs, doc, scope } = ctx;
  const mcpScope = createScope({ doc });
  scope.add(() => mcpScope.dispose());

  const bridgeState = {
    ready: false,
    sessionId: `srw-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`,
    syncedEventIds: new Set(),
    completedCommands: [],
    pendingClear: false,
    inFlight: false,
    queuedImmediate: false,
    debounceCancel: null,
    heartbeatStop: null,
    lastConnState: null,
  };

  function buildTelemetrySnapshot() {
    const out = {};
    const robot = state.derivedRuntime?.robot;
    if (robot && (robot.valid > 0 || robot.crc8Errors > 0 || robot.crc16Errors > 0)) {
      const packets = {};
      for (const [group, pkt] of Object.entries(robot.latestPackets || {})) {
        if (pkt && pkt.values) {
          packets[group] = {
            id: pkt.id,
            deviceTimestamp: pkt.deviceTimestamp,
            values: { ...pkt.values },
          };
        }
      }
      out.robot = {
        validFrames: robot.valid,
        crc8Errors: robot.crc8Errors,
        crc16Errors: robot.crc16Errors,
        payloadErrors: robot.payloadErrors,
        unknownIds: robot.unknown,
        lastFrameId: robot.lastId,
        deviceTimestamp: robot.deviceTimestamp,
        imu: robot.imu
          ? {
              deviceTimestamp: robot.imu.deviceTimestamp,
              values: { ...(robot.imu.values || {}) },
            }
          : null,
        latestPackets: packets,
      };
    }
    if (Array.isArray(state.derived?.resultCards) && state.derived.resultCards.length) {
      out.parsedCards = state.derived.resultCards.slice(0, 48).map((c) => ({
        key: String(c?.label || c?.key || ''),
        value: c?.value,
      }));
    }
    const chunks = state.session.rawChunks || [];
    let tailBytes = [];
    for (let i = chunks.length - 1; i >= 0 && tailBytes.length < 64; i -= 1) {
      if (chunks[i]?.direction === 'rx' && Array.isArray(chunks[i].bytes) && chunks[i].bytes.length) {
        const need = 64 - tailBytes.length;
        const take = chunks[i].bytes.slice(-need);
        tailBytes = take.concat(tailBytes);
      }
    }
    if (tailBytes.length) {
      out.rawRxTailHex = formatBytesToHex(tailBytes, 64);
    }
    return Object.keys(out).length ? out : null;
  }

  function collectUnsyncedLines() {
    const live = state.session.liveEvents || [];
    const activeEvt = state.serial.rxActiveEvent;
    const activeIdSet = new Set(live.map((e) => e.id));
    for (const id of [...bridgeState.syncedEventIds]) {
      if (!activeIdSet.has(id)) bridgeState.syncedEventIds.delete(id);
    }
    const batch = [];
    for (let i = 0; i < live.length; i += 1) {
      const evt = live[i];
      if (!evt || evt === activeEvt || bridgeState.syncedEventIds.has(evt.id)) continue;
      const dir = evt.direction === 'tx' ? 'tx' : (evt.direction === 'rx' ? 'rx' : 'sys');
      bridgeState.syncedEventIds.add(evt.id);
      batch.push({
        direction: dir,
        timestamp: Math.round(Number(evt.timestamp) || Date.now()),
        text: String(evt.rawText ?? evt.text ?? '').slice(0, 2048),
        hex: formatBytesToHex(evt.bytes, 512),
        byteLength: Array.isArray(evt.bytes) ? evt.bytes.length : 0,
      });
    }
    const partialRx = activeEvt
      ? {
          timestamp: Math.round(Number(activeEvt.timestamp) || Date.now()),
          text: String(activeEvt.rawText ?? activeEvt.text ?? '').slice(0, 2048),
          hex: formatBytesToHex(activeEvt.bytes, 512),
          byteLength: Array.isArray(activeEvt.bytes) ? activeEvt.bytes.length : 0,
        }
      : null;
    return { lines: batch.slice(-160), partialRx };
  }

  function scheduleSync(delayMs = 280) {
    if (!bridgeState.ready || mcpScope.disposed) return;
    if (typeof bridgeState.debounceCancel === 'function') {
      bridgeState.debounceCancel();
      bridgeState.debounceCancel = null;
    }
    bridgeState.debounceCancel = mcpScope.setTimeout(() => {
      bridgeState.debounceCancel = null;
      flushSync();
    }, Math.max(20, delayMs));
  }

  function notifyHistoryCleared() {
    bridgeState.syncedEventIds.clear();
    bridgeState.pendingClear = true;
    scheduleSync(80);
  }

  async function executeSerialCommands(commands) {
    if (!Array.isArray(commands) || !commands.length) return;
    for (const cmd of commands) {
      if (!cmd || !cmd.id) continue;
      if (!state.settings.mcpShare || !state.settings.mcpAllowTx) {
        bridgeState.completedCommands.push({ id: cmd.id, ok: false, error: '网页端已关闭「允许 MCP 发送」。' });
        continue;
      }
      if (!state.serial.connected || !state.serial.writer) {
        bridgeState.completedCommands.push({ id: cmd.id, ok: false, error: '网页串口当前未连接设备。' });
        continue;
      }
      const sendOpts = {
        ...state.settings,
        sendMode: cmd.mode === 'hex' ? 'hex' : 'ascii',
        appendNewline: typeof cmd.appendNewline === 'boolean' ? cmd.appendNewline : state.settings.appendNewline,
        newlineMode: ['r', 'n', 'rn'].includes(cmd.newlineMode) ? cmd.newlineMode : state.settings.newlineMode,
      };
      let sentBytes = 0;
      try {
        const built = buildPayloadFrame(String(cmd.data ?? ''), sendOpts, state.settings);
        sentBytes = built.bytes?.length || 0;
        const ok = await ctx.serial.sendPayload(String(cmd.data ?? ''), 'mcp', sendOpts, { mcpCommandId: cmd.id });
        if (ok) {
          ctx.rx.addSystemLog(`[MCP] AI 已向串口发送 ${sentBytes} B（${sendOpts.sendMode.toUpperCase()}）`, 'meta');
          bridgeState.completedCommands.push({ id: cmd.id, ok: true, sentBytes });
        } else {
          bridgeState.completedCommands.push({ id: cmd.id, ok: false, error: '串口写入未完成。' });
        }
      } catch (err) {
        bridgeState.completedCommands.push({ id: cmd.id, ok: false, error: err?.message || '串口发送格式错误。' });
      }
    }
    scheduleSync(40);
  }

  async function flushSync() {
    if (!bridgeState.ready || mcpScope.disposed) return;
    if (bridgeState.inFlight) {
      bridgeState.queuedImmediate = true;
      return;
    }
    bridgeState.inFlight = true;
    try {
      if (state.settings.mcpShare === false) {
        bridgeState.completedCommands = [];
        await fetch('/api/serial/bridge/sync', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: bridgeState.sessionId, enabled: false }),
        }).catch(() => {});
        return;
      }
      const { lines, partialRx } = collectUnsyncedLines();
      const completed = bridgeState.completedCommands.splice(0, bridgeState.completedCommands.length);
      const clearLines = bridgeState.pendingClear;
      bridgeState.pendingClear = false;
      const payload = {
        sessionId: bridgeState.sessionId,
        enabled: true,
        label: 'standrobot串口网页端',
        connected: Boolean(state.serial.connected),
        allowTx: state.settings.mcpAllowTx !== false,
        parserMode: state.parserMode,
        deviceInfo: {
          vid: state.serial.deviceInfo?.vid || '-',
          pid: state.serial.deviceInfo?.pid || '-',
          description: state.serial.deviceInfo?.description || '',
        },
        settings: {
          baudRate: Number(state.settings.baudRate) || 115200,
          dataBits: state.settings.dataBits,
          stopBits: state.settings.stopBits,
          parity: state.settings.parity,
          flowControl: state.settings.flowControl,
          rxDisplayMode: state.settings.rxDisplayMode,
          textEncoding: state.settings.textEncoding,
          sendMode: state.settings.sendMode,
          newlineMode: state.settings.newlineMode,
          appendNewline: state.settings.appendNewline,
        },
        stats: {
          rxBytes: state.session.rxBytes || 0,
          txBytes: state.session.txBytes || 0,
        },
        clearLines,
        lines,
        partialRx,
        telemetry: buildTelemetrySnapshot(),
        completedCommands: completed,
      };
      const res = await fetch('/api/serial/bridge/sync', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (Array.isArray(data?.pendingCommands) && data.pendingCommands.length) {
          mcpScope.setTimeout(() => executeSerialCommands(data.pendingCommands), 0);
        }
      }
    } catch {}
    finally {
      bridgeState.inFlight = false;
      if (bridgeState.queuedImmediate) {
        bridgeState.queuedImmediate = false;
        scheduleSync(60);
      }
    }
  }

  function stopHeartbeat() {
    if (typeof bridgeState.heartbeatStop === 'function') {
      bridgeState.heartbeatStop();
      bridgeState.heartbeatStop = null;
    }
  }

  function refreshTimer() {
    stopHeartbeat();
    if (!bridgeState.ready || mcpScope.disposed || state.settings.mcpShare === false) return;
    const intervalMs = state.serial.connected ? 1000 : 12000;
    bridgeState.lastConnState = Boolean(state.serial.connected);
    bridgeState.heartbeatStop = mcpScope.setInterval(() => {
      if (Boolean(state.serial.connected) !== bridgeState.lastConnState) {
        refreshTimer();
      }
      if (!state.serial.connected && doc.visibilityState === 'hidden') return;
      flushSync();
    }, intervalMs);
  }

  function initForAuthenticatedUser() {
    if (bridgeState.ready || mcpScope.disposed) return;
    bridgeState.ready = true;
    if (refs.mcpBridgeShare) {
      mcpScope.on(refs.mcpBridgeShare, 'change', () => {
        state.settings.mcpShare = Boolean(refs.mcpBridgeShare.checked);
        if (refs.mcpBridgeAllowTx) refs.mcpBridgeAllowTx.disabled = !state.settings.mcpShare;
        ctx.storage.scheduleLocalPrefsSave();
        refreshTimer();
        flushSync();
      });
    }
    if (refs.mcpBridgeAllowTx) {
      mcpScope.on(refs.mcpBridgeAllowTx, 'change', () => {
        state.settings.mcpAllowTx = Boolean(refs.mcpBridgeAllowTx.checked);
        ctx.storage.scheduleLocalPrefsSave();
        flushSync();
      });
    }
    refreshTimer();
    flushSync();
  }

  function closeOnUnload() {
    if (!bridgeState.ready) return;
    bridgeState.ready = false;
    stopHeartbeat();
    try {
      fetch('/api/serial/bridge/close', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: bridgeState.sessionId }),
      }).catch(() => {});
    } catch {}
    mcpScope.dispose();
  }

  return {
    initForAuthenticatedUser,
    scheduleSync,
    notifyHistoryCleared,
    flushSync,
    refreshTimer,
    closeOnUnload,
    dispose: () => mcpScope.dispose(),
  };
}
