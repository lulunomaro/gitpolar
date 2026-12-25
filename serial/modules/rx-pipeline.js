/**
 * RX byte-stream segmentation, live events, realtime freeze snapshot, timeline recording/playback,
 * derived data pipeline (StandardRobot++ / text / binary), and parser result views.
 */

import {
  MAX_CHART_HISTORY_MS,
  MAX_CHART_POINTS,
  MAX_CHART_RENDER_POINTS,
  MAX_DERIVED_LOG_LINES,
  MAX_LIVE_EVENT_TOTAL_CHARS,
  MAX_ROBOT_RX_HISTORY_BYTES,
  MAX_RX_OPEN_EVENT_BYTES,
  MAX_RX_OPEN_EVENT_TEXT_CHARS,
  MAX_TIME_CHART_HISTORY_MS,
  PLAYER_FAST_STEP_MS,
  PLAYER_STEP_MS,
  ROBOT_IMU_FIELDS,
} from './constants.js';
import {
  bytesToHex,
  clamp,
  concatRxBytes,
  decodeBytes,
  escapeHtml,
  forEachRxDisplayChunk,
  formatFileTimestamp,
  getIncompleteRxTailLength,
  normalizeRxSegmentText,
  normalizeTimestampMs,
  nowPreciseMs,
  segmentRxSource,
} from './encoding.js';
import {
  buildBinaryTypeOptions,
  extractBinarySchemaFramesFromBytes,
  getBinaryDefaultName,
  getConfiguredBinaryFields,
} from './parsers/binary-parser.js';
import {
  processDerivedRobotChunk,
  renderRobotDashboard,
} from './parsers/robot-protocol.js';
import {
  buildAutoDetectedRule,
  deriveTemplatePlaceholders,
  getConfiguredTextFields,
  mergeAvailableFields,
  normalizeTextRule,
  parseTextSample,
  renderTextRuleOverlayHtml,
  tokenizeTemplateRule,
  trackStableTextNames,
} from './parsers/text-parser.js';

export function createRxPipeline(ctx) {
  const { state, refs, appEl, win, scope } = ctx;
  let playerFrame = null;

  function cancelPlaybackFrame() {
    if (playerFrame) {
      win.cancelAnimationFrame(playerFrame);
      playerFrame = null;
    }
  }

  scope.add(() => {
    cancelPlaybackFrame();
    if (typeof state.ui.binarySchemaReparseCancel === 'function') {
      state.ui.binarySchemaReparseCancel();
      state.ui.binarySchemaReparseCancel = null;
    }
  });

  function getEventDisplayText(event) {
    return String(event?.rawText || event?.text || '');
  }

  function getRawChunkDisplayLength(chunk) {
    const bytes = Uint8Array.from(chunk?.bytes || []);
    if (!bytes.length) return 0;
    const text = decodeBytes(bytes, state.settings.textEncoding);
    return String(text || '').length || bytes.length;
  }

  function createRawChunk(direction, bytes, timestamp = nowPreciseMs(), metadata = {}) {
    const normalizedBytes = Array.from(bytes || []);
    return {
      id: ctx.uid('raw'),
      timestamp: normalizeTimestampMs(timestamp),
      direction,
      type: direction,
      bytes: normalizedBytes,
      metadata: { ...metadata },
    };
  }

  function trimRealtimeRawChunks() {
    const chunks = state.session.rawChunks;
    if (!chunks.length) return;
    if (state.parserMode === 'robot') {
      // Keep binary bursts until the scheduled parser refresh, independently of terminal text limits.
      const cutoff = normalizeTimestampMs(chunks[chunks.length - 1].timestamp) - MAX_CHART_HISTORY_MS;
      let totalBytes = 0;
      let keepFrom = chunks.length - 1;
      for (let index = chunks.length - 1; index >= 0; index -= 1) {
        totalBytes += chunks[index].bytes.length;
        if (index < chunks.length - 1 && (chunks[index].timestamp < cutoff || totalBytes > MAX_ROBOT_RX_HISTORY_BYTES)) break;
        keepFrom = index;
      }
      if (keepFrom > 0) chunks.splice(0, keepFrom);
      return;
    }
    let totalChars = 0;
    let keepFrom = chunks.length;
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      totalChars += getRawChunkDisplayLength(chunks[index]);
      keepFrom = index;
      if (totalChars > MAX_LIVE_EVENT_TOTAL_CHARS) {
        break;
      }
    }
    if (keepFrom > 0) {
      chunks.splice(0, keepFrom);
    }
  }

  function trimLiveEvents() {
    const events = state.session.liveEvents;
    if (!events.length) return;
    let totalChars = events.reduce((sum, event) => sum + getEventDisplayText(event).length, 0);
    while (events.length > 1 && totalChars > MAX_LIVE_EVENT_TOTAL_CHARS) {
      totalChars -= getEventDisplayText(events[0]).length;
      events.shift();
    }
  }

  function recordRawChunk(direction, bytes, timestamp = nowPreciseMs(), metadata = {}) {
    const chunk = createRawChunk(direction, bytes, timestamp, metadata);
    if (state.recording.active) {
      state.recording.rawChunks.push(chunk);
    }
    state.session.rawChunks.push(chunk);
    trimRealtimeRawChunks();
    return chunk;
  }

  function clearRealtimeHistoryData() {
    state.session.rawChunks = [];
    state.session.liveEvents = [];
    state.session.txBytes = 0;
    state.session.rxBytes = 0;
    state.serial.rxActiveEvent = null;
    ctx.invalidateDerivedCaches();
    if (state.activeTimelineId === 'realtime') ctx.scheduleRefresh();
    win.requestAnimationFrame(() => ctx.ui.forceTerminalToLatest());
    ctx.mcp?.notifyHistoryCleared();
  }

  function mergeRawChunkMetadata(rawChunkIds, metadataPatch) {
    const ids = new Set((rawChunkIds || []).filter(Boolean));
    if (!ids.size) return;
    const mergeChunk = (chunk) => {
      if (!chunk || !ids.has(chunk.id)) return;
      chunk.metadata = {
        ...(chunk.metadata || {}),
        ...metadataPatch,
      };
    };
    state.session.rawChunks.forEach(mergeChunk);
    state.recording.rawChunks.forEach(mergeChunk);
  }

  function hasTerminalTextSelection() {
    const selection = win.getSelection?.();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
    const anchor = selection.anchorNode;
    const focus = selection.focusNode;
    return Boolean(
      refs.terminal
      && ((anchor && refs.terminal.contains(anchor)) || (focus && refs.terminal.contains(focus))),
    );
  }

  function shouldPreserveTerminalSelectionDuringFreeze() {
    if (state.activeTimelineId !== 'realtime' || state.ui.liveFreezeMode === 'none') return false;
    return hasTerminalTextSelection();
  }

  function shouldPreserveTerminalSelectionForMonitor() {
    if (!hasTerminalTextSelection()) return false;
    if (state.activeTimelineId === 'realtime') return state.ui.liveFreezeMode !== 'none';
    return !state.playback.playing;
  }

  function shouldUseFrozenRealtimeView() {
    return state.activeTimelineId === 'realtime' && state.ui.liveFreezeMode !== 'none';
  }

  function isRealtimeFreezeAvailable() {
    return state.activeTimelineId === 'realtime'
      && state.serial.connected
      && !state.recording.active
      && !state.serial.blurReleaseActive
      && state.serial.reconnectPhase !== 'trying';
  }

  function snapshotRealtimeView() {
    const liveEvents = state.session.liveEvents || [];
    const rawChunks = state.session.rawChunks || [];
    const lastEvent = liveEvents[liveEvents.length - 1];
    const endTs = lastEvent ? lastEvent.timestamp : nowPreciseMs();
    state.ui.frozenRealtimeView = {
      signature: [
        'realtime-freeze',
        liveEvents.length,
        lastEvent?.id || '',
        rawChunks.length,
        rawChunks[rawChunks.length - 1]?.id || '',
        state.session.startMs,
        Number(endTs).toFixed(3),
      ].join('|'),
      timeline: null,
      events: liveEvents.map((event) => ({
        ...event,
        bytes: Array.isArray(event?.bytes) ? event.bytes.slice() : [],
        metadata: event?.metadata ? { ...event.metadata } : {},
      })),
      rawChunks: rawChunks.map((chunk) => ({
        ...chunk,
        bytes: Array.isArray(chunk?.bytes) ? chunk.bytes.slice() : [],
        metadata: chunk?.metadata ? { ...chunk.metadata } : {},
      })),
      range: {
        startTs: state.session.startMs,
        endTs,
        durationMs: Math.max(1, endTs - state.session.startMs),
      },
    };
  }

  function refreshRealtimeFreezeView() {
    ctx.invalidateDerivedDataCaches();
    ctx.scheduleRefresh({ stats: true, timelineBar: true, derived: true, monitor: true, charts: true });
  }

  function resetRealtimeFreezeState(rearm = true) {
    const changed = state.ui.liveFreezeMode !== 'none'
      || Boolean(state.ui.frozenRealtimeView)
      || state.ui.liveFreezeHoverSuppressed === rearm;
    state.ui.liveFreezeMode = 'none';
    state.ui.liveFreezeHoverSuppressed = !rearm;
    state.ui.frozenRealtimeView = null;
    return changed;
  }

  function clearRealtimeFreezeHover(rearm = true) {
    if (state.ui.liveFreezeMode === 'locked') return;
    if (shouldPreserveTerminalSelectionDuringFreeze()) return;
    const changed = state.ui.liveFreezeMode !== 'none'
      || Boolean(state.ui.frozenRealtimeView)
      || state.ui.liveFreezeHoverSuppressed === rearm;
    state.ui.liveFreezeMode = 'none';
    state.ui.liveFreezeHoverSuppressed = !rearm;
    state.ui.frozenRealtimeView = null;
    if (changed) {
      refreshRealtimeFreezeView();
    }
  }

  function syncRealtimeFreezeState() {
    if (!isRealtimeFreezeAvailable()) {
      if (resetRealtimeFreezeState(true)) {
        refreshRealtimeFreezeView();
      }
      return;
    }
    if (shouldUseFrozenRealtimeView()) {
      if (!state.ui.frozenRealtimeView) snapshotRealtimeView();
      return;
    }
    state.ui.frozenRealtimeView = null;
  }

  function setRealtimeFreezeHover(active) {
    if (!isRealtimeFreezeAvailable()) return;
    if (!active) {
      clearRealtimeFreezeHover(true);
      return;
    }
    if (state.ui.liveFreezeMode === 'locked') return;
    if (state.ui.liveFreezeHoverSuppressed) return;
    if (state.ui.liveFreezeMode === 'hover') return;
    state.ui.liveFreezeMode = 'hover';
    if (!state.ui.frozenRealtimeView) {
      snapshotRealtimeView();
    }
    refreshRealtimeFreezeView();
  }

  function toggleRealtimeFreezeLock() {
    if (!isRealtimeFreezeAvailable()) return;
    if (state.ui.liveFreezeMode === 'locked') {
      state.ui.liveFreezeMode = 'none';
      state.ui.liveFreezeHoverSuppressed = true;
      state.ui.frozenRealtimeView = null;
    } else {
      if (!state.ui.frozenRealtimeView) {
        snapshotRealtimeView();
      }
      state.ui.liveFreezeMode = 'locked';
      state.ui.liveFreezeHoverSuppressed = true;
    }
    refreshRealtimeFreezeView();
  }

  function buildEvent(direction, bytes, displayText, extra = {}) {
    const timestamp = normalizeTimestampMs(extra.timestamp);
    const text = displayText ?? decodeBytes(bytes, state.settings.textEncoding);
    return {
      id: ctx.uid('evt'),
      timestamp,
      direction,
      type: direction,
      bytes: Array.from(bytes || []),
      text,
      rawText: text,
      hex: bytesToHex(bytes),
      metadata: extra.metadata || {},
    };
  }

  function addSystemLog(message, level = 'sys') {
    console.info(`[${level}] ${message}`);
    const text = String(message || '');
    const timestamp = nowPreciseMs();
    const event = buildEvent(level, [], text, {
      timestamp,
      metadata: { level },
    });
    state.session.liveEvents.push(event);
    trimLiveEvents();
    if (state.activeTimelineId === 'realtime') {
      ctx.scheduleRefresh({
        stats: false,
        timelineBar: false,
        derived: false,
        monitor: true,
        charts: false,
        extensionButtons: false,
        extensionPanel: false,
      });
    }
  }

  function addInitialWebSerialStatusLog() {
    state.serial.supported = Boolean(
      win.navigator?.serial
      && typeof win.navigator.serial.requestPort === 'function'
      && typeof win.navigator.serial.getPorts === 'function',
    );
    if (state.serial.supported) {
      addSystemLog('Web Serial API 已就绪', 'meta');
    } else if (!win.isSecureContext && win.location.protocol === 'http:') {
      addSystemLog('当前为 HTTP 访问，浏览器已禁用串口权限；请先安装内网根证书并切换至 HTTPS 访问。', 'error');
    } else {
      addSystemLog('当前浏览器不支持 Web Serial API，请使用桌面版 Chrome 或 Edge 访问。', 'error');
    }
    ctx.serial.updateSerialStatus();
  }

  // 按当前编码重新解码 RX 事件（从原始字节重算 text/rawText）；TX 是用户输入，不处理
  function reapplyTextEncodingToEvents(events = []) {
    const encoding = state.settings.textEncoding;
    (events || []).forEach((event) => {
      if (event?.direction !== 'rx') return;
      if (!Array.isArray(event.bytes) || !event.bytes.length) return;
      const text = normalizeRxSegmentText(decodeBytes(Uint8Array.from(event.bytes), encoding));
      event.text = text;
      event.rawText = text;
    });
  }

  function reapplyLiveTextEncoding() {
    reapplyTextEncodingToEvents(state.session.liveEvents);
    if (state.ui.frozenRealtimeView) {
      reapplyTextEncodingToEvents(state.ui.frozenRealtimeView.events);
    }
    ctx.invalidateDerivedDataCaches();
    ctx.scheduleRefresh();
  }

  function getRxEventTextLength(event) {
    return String(event?.rawText || event?.text || '').length;
  }

  function getRxEventByteLength(event) {
    return Array.isArray(event?.bytes) ? event.bytes.length : 0;
  }

  function shouldRollRxLengths(textLength, byteLength) {
    return (Number(textLength) || 0) >= MAX_RX_OPEN_EVENT_TEXT_CHARS
      || (Number(byteLength) || 0) >= MAX_RX_OPEN_EVENT_BYTES;
  }

  function shouldRollRxActiveEvent(event) {
    return shouldRollRxLengths(getRxEventTextLength(event), getRxEventByteLength(event));
  }

  function createRxEventFromSegment(segmentBytes, timestamp, rawChunkId = '', metadataExtra = {}) {
    const bytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes);
    const text = normalizeRxSegmentText(decodeBytes(bytes, state.settings.textEncoding));
    return buildEvent('rx', bytes, text, {
      timestamp,
      metadata: {
        ...(metadataExtra || {}),
        rxOpen: true,
        rawChunkIds: rawChunkId ? [rawChunkId] : [],
      },
    });
  }

  function appendRxSegmentToEvent(event, segmentBytes, timestamp, rawChunkId = '', metadataExtra = {}) {
    const bytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes);
    const segmentText = normalizeRxSegmentText(decodeBytes(bytes, state.settings.textEncoding));
    const segmentHex = bytesToHex(bytes);
    event.bytes.push(...Array.from(bytes));
    const nextText = `${getEventDisplayText(event)}${segmentText}`;
    event.text = nextText;
    event.rawText = nextText;
    event.hex = event.hex ? `${event.hex} ${segmentHex}` : segmentHex;
    event.timestamp = normalizeTimestampMs(timestamp);
    event.metadata = {
      ...(event.metadata || {}),
      ...(metadataExtra || {}),
      rxOpen: true,
      rawChunkIds: [
        ...new Set([...(event.metadata?.rawChunkIds || []), ...(rawChunkId ? [rawChunkId] : [])]),
      ],
    };
    return event;
  }

  function finalizeRxActiveEvent(timestamp = nowPreciseMs(), options = {}) {
    const processRules = options.processRules !== false;
    const syntheticSplit = options.syntheticSplit === true;
    const event = state.serial.rxActiveEvent;
    if (!event) return;
    event.timestamp = normalizeTimestampMs(timestamp);
    event.metadata = {
      ...(event.metadata || {}),
      rxOpen: false,
      lineClosedAt: normalizeTimestampMs(timestamp),
      syntheticSplit,
    };
    state.serial.rxActiveEvent = null;
    if (processRules) {
      ctx.send.processPresetExpectations(event);
      ctx.send.processConditionRules(event);
    }
  }

  function queueRxBytes(bytes, timestamp = nowPreciseMs(), metadata = {}) {
    if (!bytes?.length) return;
    const rawChunk = recordRawChunk('rx', bytes, timestamp, metadata);
    const received = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    const receivedLength = received.length;
    const textEncoding = state.settings.textEncoding;
    // 合并上一 chunk 遗留的“未完成多字节序列”字节，避免读取边界把多字节字符切断
    const carriedRxBytes = state.serial.pendingRxBytes;
    state.serial.pendingRxBytes = null;
    let source = carriedRxBytes && carriedRxBytes.length ? concatRxBytes(carriedRxBytes, received) : received;
    // 若本 chunk 末尾仍是未完成的多字节序列，先暂存，待下一次读取补齐后再解码
    const holdTailLength = getIncompleteRxTailLength(source, textEncoding);
    if (holdTailLength > 0) {
      state.serial.pendingRxBytes = source.slice(source.length - holdTailLength);
      source = source.slice(0, source.length - holdTailLength);
    }
    const baseTimestamp = normalizeTimestampMs(timestamp);
    let frameIndex = 0;
    const finalizeLine = (lineTimestamp, syntheticSplit = false) => {
      finalizeRxActiveEvent(lineTimestamp, { processRules: true, syntheticSplit });
    };
    const upsertLine = (segmentBytes, lineTimestamp) => {
      if (!segmentBytes?.length) return;
      const chunkBytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes || []);
      let event = state.serial.rxActiveEvent;
      const nextByteLength = chunkBytes.length;
      const nextTextLength = normalizeRxSegmentText(decodeBytes(chunkBytes, state.settings.textEncoding)).length;
      if (event && shouldRollRxLengths(getRxEventTextLength(event) + nextTextLength, getRxEventByteLength(event) + nextByteLength)) {
        finalizeLine(lineTimestamp, true);
        event = null;
      }
      if (!event) {
        event = createRxEventFromSegment(chunkBytes, lineTimestamp, rawChunk.id || '');
        state.serial.rxActiveEvent = event;
        state.session.liveEvents.push(event);
      } else {
        appendRxSegmentToEvent(event, chunkBytes, lineTimestamp, rawChunk.id || '');
      }
      if (shouldRollRxActiveEvent(event)) {
        finalizeLine(lineTimestamp, true);
      }
    };
    // 按编码感知的方式切分行（UTF-16LE 按 2 字节码元识别 CR/LF）
    const carry = { pendingCR: state.serial.pendingCR };
    const { lines, tail } = segmentRxSource(source, textEncoding, carry);
    state.serial.pendingCR = carry.pendingCR;
    lines.forEach((lineBytes) => {
      forEachRxDisplayChunk(lineBytes, (displayChunk) => {
        upsertLine(displayChunk, baseTimestamp + frameIndex);
        frameIndex += 1;
      }, textEncoding);
      finalizeLine(baseTimestamp + frameIndex, false);
      frameIndex += 1;
    });
    if (tail) {
      forEachRxDisplayChunk(tail, (displayChunk) => {
        upsertLine(displayChunk, baseTimestamp + frameIndex);
        frameIndex += 1;
      }, textEncoding);
    }
    trimLiveEvents();
    state.session.rxBytes += receivedLength;
    ctx.scheduleRefresh({
      stats: true,
      timelineBar: true,
      derived: true,
      monitor: true,
      charts: true,
      extensionButtons: true,
      extensionPanel: true,
    });
    ctx.mcp?.scheduleSync(320);
  }

  function rebuildEventsFromRawChunks(rawChunks = []) {
    const events = [];
    let activeRxEvent = null;
    const rxCarry = { pendingCR: false };
    let pendingRxBytes = null;
    let lastRxTimestamp = 0;
    let lastRxChunkId = '';
    const closeActiveRxEvent = (timestamp, syntheticSplit = false) => {
      if (!activeRxEvent) return;
      activeRxEvent.timestamp = normalizeTimestampMs(timestamp, activeRxEvent.timestamp);
      activeRxEvent.metadata = {
        ...(activeRxEvent.metadata || {}),
        rxOpen: false,
        lineClosedAt: normalizeTimestampMs(timestamp, activeRxEvent.timestamp),
        syntheticSplit,
      };
      activeRxEvent = null;
    };
    const appendRxSegment = (segmentBytes, timestamp, rawChunkId = '', metadataExtra = {}) => {
      if (!segmentBytes?.length) return;
      const bytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes);
      const nextByteLength = bytes.length;
      const nextTextLength = normalizeRxSegmentText(decodeBytes(bytes, state.settings.textEncoding)).length;
      if (activeRxEvent && shouldRollRxLengths(getRxEventTextLength(activeRxEvent) + nextTextLength, getRxEventByteLength(activeRxEvent) + nextByteLength)) {
        closeActiveRxEvent(timestamp, true);
      }
      if (!activeRxEvent) {
        activeRxEvent = createRxEventFromSegment(bytes, timestamp, rawChunkId, metadataExtra);
        events.push(activeRxEvent);
      } else {
        appendRxSegmentToEvent(activeRxEvent, bytes, timestamp, rawChunkId, metadataExtra);
      }
      if (activeRxEvent && shouldRollRxActiveEvent(activeRxEvent)) {
        closeActiveRxEvent(timestamp, true);
      }
    };
    (rawChunks || []).forEach((chunk) => {
      if (chunk.direction !== 'rx' && chunk.direction !== 'tx') return;
      const bytes = Uint8Array.from(chunk.bytes || []);
      const timestamp = normalizeTimestampMs(chunk.timestamp);
      if (chunk.direction === 'tx') {
        if (activeRxEvent) closeActiveRxEvent(timestamp, true);
        events.push(buildEvent('tx', bytes, decodeBytes(bytes, state.settings.textEncoding), {
          timestamp,
          metadata: {
            ...(chunk.metadata || {}),
            rawChunkIds: chunk.id ? [chunk.id] : [],
          },
        }));
        return;
      }
      lastRxTimestamp = timestamp;
      lastRxChunkId = chunk.id || '';
      // 与实时路径一致：先合并上一 chunk 遗留字节，再暂存末尾未完成的多字节序列
      let source = pendingRxBytes && pendingRxBytes.length ? concatRxBytes(pendingRxBytes, bytes) : bytes;
      pendingRxBytes = null;
      const holdTailLength = getIncompleteRxTailLength(source, state.settings.textEncoding);
      if (holdTailLength > 0) {
        pendingRxBytes = source.slice(source.length - holdTailLength);
        source = source.slice(0, source.length - holdTailLength);
      }
      const encoding = state.settings.textEncoding;
      const { lines, tail } = segmentRxSource(source, encoding, rxCarry);
      lines.forEach((lineBytes) => {
        forEachRxDisplayChunk(lineBytes, (displayChunk) => {
          appendRxSegment(displayChunk, timestamp, chunk.id || '', chunk.metadata || {});
        }, encoding);
        closeActiveRxEvent(timestamp, false);
      });
      if (tail) {
        forEachRxDisplayChunk(tail, (displayChunk) => {
          appendRxSegment(displayChunk, timestamp, chunk.id || '', chunk.metadata || {});
        }, encoding);
      }
    });
    // 收尾：录制数据末尾若残留未完成的多字节序列，直接按现有字节呈现，避免整段丢失
    if (pendingRxBytes && pendingRxBytes.length) {
      appendRxSegment(pendingRxBytes, lastRxTimestamp || nowPreciseMs(), lastRxChunkId, {});
      pendingRxBytes = null;
    }
    if (activeRxEvent) {
      activeRxEvent.metadata = {
        ...(activeRxEvent.metadata || {}),
        rxOpen: true,
      };
    }
    return events;
  }

  // 未收到换行的半条（rxOpen 为 true）不参与解析；超长兜底切分出来的仍参与
  function isParsableTextSampleEvent(event) {
    if (!event) return false;
    if (event.direction !== 'rx' && event.direction !== 'tx') return false;
    return event.metadata?.rxOpen !== true;
  }

  function createTextSampleFromEvent(event) {
    const bytes = Array.isArray(event?.bytes) ? event.bytes : [];
    const text = getEventDisplayText(event);
    return {
      timestamp: normalizeTimestampMs(event?.timestamp),
      direction: event?.direction,
      byteLength: bytes.length,
      byteSum: bytes.reduce((acc, value) => acc + value, 0),
      firstByte: bytes[0] ?? 0,
      text,
      rawText: text,
    };
  }

  function expandTextSamplesFromRawChunks(rawChunks = []) {
    return rebuildEventsFromRawChunks(rawChunks)
      .filter(isParsableTextSampleEvent)
      .map((event) => createTextSampleFromEvent(event));
  }

  function expandTextSamplesFromEvents(events = []) {
    return (events || [])
      .filter(isParsableTextSampleEvent)
      .map((event) => createTextSampleFromEvent(event));
  }

  function captureEvent(direction, bytes, displayText, extra = {}) {
    const event = buildEvent(direction, bytes, displayText, extra);
    ctx.send.processPresetExpectations(event);
    state.session.liveEvents.push(event);
    trimLiveEvents();
    if (direction === 'tx') state.session.txBytes += event.bytes.length || 0;
    if (direction === 'rx') {
      state.session.rxBytes += event.bytes.length || 0;
      ctx.send.processConditionRules(event);
    }
    ctx.scheduleRefresh({
      stats: true,
      timelineBar: true,
      derived: true,
      monitor: true,
      charts: true,
      extensionButtons: true,
      extensionPanel: true,
    });
    ctx.mcp?.scheduleSync(260);
    return event;
  }

  function getRecordedRawChunkSlice() {
    return (state.recording.rawChunks || []).slice()
      .filter((chunk) => chunk.direction === 'rx' || chunk.direction === 'tx');
  }

  function prepareTimelineIndexes(timeline) {
    if (!timeline || timeline.indexesReady) return timeline;
    timeline.rawChunkRelativeMsIndex = (timeline.rawChunks || []).map(
      (chunk) => Number(chunk.relativeMs ?? (chunk.timestamp - timeline.startTs)) || 0,
    );
    timeline.indexesReady = true;
    return timeline;
  }

  function upperBoundTimelineIndex(indexes, limit) {
    const source = Array.isArray(indexes) ? indexes : [];
    let low = 0;
    let high = source.length;
    while (low < high) {
      const mid = low + ((high - low) >> 1);
      if ((Number(source[mid]) || 0) <= limit) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }

  function startRecording() {
    state.activeTimelineId = 'realtime';
    ctx.invalidateDerivedCaches();
    state.recording.active = true;
    state.recording.startedAt = nowPreciseMs();
    state.recording.rawChunks = [];
    state.ui.timelineExportOpenId = null;
    refs.timelineRibbonShell.classList.remove('picker-open');
    refs.stopRecordBtn.textContent = '';
    refs.stopRecordBtn.classList.add('is-recording');
    refs.stopRecordBtn.title = '结束录制';
    ctx.scheduleRefresh();
  }

  function archiveCurrentRecording() {
    if (!state.recording.active) return;
    const rawChunks = getRecordedRawChunkSlice();
    const now = nowPreciseMs();
    const clipIndex = state.timelines.length + 1;
    const timelineName = `REC-${String(clipIndex).padStart(2, '0')}-${formatFileTimestamp(now)}`;
    const startTs = rawChunks.length
      ? normalizeTimestampMs(rawChunks[0].timestamp, state.recording.startedAt || now)
      : (state.recording.startedAt || now);
    const endTs = rawChunks.length
      ? normalizeTimestampMs(rawChunks[rawChunks.length - 1].timestamp, now)
      : now;
    const timeline = {
      id: ctx.uid('timeline'),
      name: timelineName,
      createdAt: now,
      startTs,
      endTs,
      durationMs: Math.max(1, endTs - startTs),
      rawChunks: rawChunks.map((chunk) => ({
        ...chunk,
        relativeMs: chunk.timestamp - startTs,
      })),
      graphConfig: ctx.storage.snapshotTimelineGraphConfig(),
    };
    prepareTimelineIndexes(timeline);
    state.timelines.push(timeline);
    ctx.invalidateDerivedCaches();
    state.recording.active = false;
    state.recording.startedAt = 0;
    state.recording.rawChunks = [];
    state.ui.timelineExportOpenId = null;
    refs.stopRecordBtn.textContent = 'REC';
    refs.stopRecordBtn.classList.remove('is-recording', 'is-playback', 'is-playing');
    refs.stopRecordBtn.title = '开始录制';
    ctx.ui.renderTimelineSelect();
    ctx.toast('录制已保存', `${timeline.name} 已归档，共 ${(timeline.rawChunks || []).length} 段。`, 'success');
    addSystemLog(`录制已保存：${timeline.name}（${(timeline.rawChunks || []).length} 段）。`, 'meta');
    ctx.scheduleRefresh();
  }

  function getActiveTimeline() {
    if (state.activeTimelineId === 'realtime') return null;
    return state.timelines.find((item) => item.id === state.activeTimelineId) || null;
  }

  function getActiveViewData() {
    syncRealtimeFreezeState();
    const timeline = getActiveTimeline();
    const isRealtime = !timeline;
    if (isRealtime && shouldUseFrozenRealtimeView() && state.ui.frozenRealtimeView) {
      return state.ui.frozenRealtimeView;
    }
    const liveEvents = state.session.liveEvents;
    const rawChunks = state.session.rawChunks;
    const signature = isRealtime
      ? [
          'rt',
          liveEvents.length,
          liveEvents[liveEvents.length - 1]?.id || '',
          rawChunks.length,
          rawChunks[rawChunks.length - 1]?.id || '',
          state.session.startMs,
          state.settings.textEncoding,
        ].join('|')
      : [
          'tl',
          timeline.id,
          Number(state.playback.positionMs).toFixed(3),
          timeline.rawChunks?.length || 0,
          state.settings.textEncoding,
        ].join('|');

    if (state.ui.activeViewCache.signature === signature) {
      return state.ui.activeViewCache;
    }

    if (isRealtime) {
      const lastEvent = liveEvents[liveEvents.length - 1];
      state.ui.activeViewCache = {
        signature,
        timeline: null,
        events: liveEvents,
        rawChunks,
        range: {
          startTs: state.session.startMs,
          endTs: lastEvent ? lastEvent.timestamp : nowPreciseMs(),
          durationMs: Math.max(1, (lastEvent ? lastEvent.timestamp : nowPreciseMs()) - state.session.startMs),
        },
      };
      return state.ui.activeViewCache;
    }

    const limit = state.playback.positionMs;
    prepareTimelineIndexes(timeline);
    const rawChunkEnd = upperBoundTimelineIndex(timeline.rawChunkRelativeMsIndex, limit);
    const activeRawChunks = (timeline.rawChunks || []).slice(0, rawChunkEnd);
    const events = rebuildEventsFromRawChunks(activeRawChunks);
    state.ui.activeViewCache = {
      signature,
      timeline,
      events,
      rawChunks: activeRawChunks,
      range: {
        startTs: timeline.startTs,
        endTs: timeline.endTs,
        durationMs: timeline.durationMs,
      },
    };
    return state.ui.activeViewCache;
  }

  function getActiveEvents() {
    return getActiveViewData().events;
  }

  function getActiveRawChunks() {
    return getActiveViewData().rawChunks;
  }

  function getActiveRange() {
    return getActiveViewData().range;
  }

  function runPlaybackFrame() {
    if (!state.playback.playing) return;
    const timeline = getActiveTimeline();
    if (!timeline) return;
    const now = performance.now();
    const delta = now - state.playback.lastTick;
    state.playback.lastTick = now;
    state.playback.positionMs = clamp(state.playback.positionMs + delta, 0, timeline.durationMs);
    if (state.playback.positionMs >= timeline.durationMs) {
      state.playback.playing = false;
    }
    ctx.scheduleRefresh();
    if (state.playback.playing) {
      playerFrame = win.requestAnimationFrame(runPlaybackFrame);
    }
  }

  function handlePlayerAction(action) {
    const timeline = getActiveTimeline();
    if (!timeline) return;
    if (action === 'rewind') {
      state.playback.positionMs = 0;
      state.playback.playing = false;
    } else if (action === 'backward') {
      state.playback.positionMs = clamp(state.playback.positionMs - PLAYER_STEP_MS, 0, timeline.durationMs);
    } else if (action === 'forward') {
      state.playback.positionMs = clamp(state.playback.positionMs + PLAYER_STEP_MS, 0, timeline.durationMs);
    } else if (action === 'fastforward') {
      state.playback.positionMs = clamp(state.playback.positionMs + PLAYER_FAST_STEP_MS, 0, timeline.durationMs);
    } else if (action === 'playpause') {
      state.playback.playing = !state.playback.playing;
      if (state.playback.positionMs >= timeline.durationMs) {
        state.playback.positionMs = 0;
      }
      if (state.playback.playing) {
        state.playback.lastTick = performance.now();
        runPlaybackFrame();
      } else {
        cancelPlaybackFrame();
      }
    }
    ctx.scheduleRefresh();
  }

  function toggleRecording() {
    const timeline = getActiveTimeline();
    if (timeline) {
      handlePlayerAction('playpause');
      return;
    }
    if (!state.serial.connected || state.serial.blurReleaseActive || state.serial.reconnectPhase === 'trying') {
      return;
    }
    if (state.recording.active) {
      archiveCurrentRecording();
      return;
    }
    startRecording();
  }

  function setActiveTimeline(timelineId) {
    if (timelineId !== 'realtime' && state.recording.active) {
      archiveCurrentRecording();
    }
    resetRealtimeFreezeState(true);
    state.activeTimelineId = timelineId;
    ctx.invalidateDerivedCaches();
    state.ui.timelineExportOpenId = null;
    refs.timelineRibbonShell.classList.remove('picker-open');
    state.playback.playing = false;
    cancelPlaybackFrame();
    const timeline = getActiveTimeline();
    if (timeline) {
      state.playback.positionMs = timeline.durationMs;
      if (timeline.graphConfig) {
        ctx.storage.applyTimelineGraphConfig(timeline.graphConfig);
      }
    }
    ctx.ui.renderTimelineSelect();
    ctx.scheduleRefresh();
  }

  function createBinarySchemaRow(kind = 'data') {
    const row = {
      id: ctx.uid('schema'),
      kind,
      value: '',
      dataType: 'int8',
      name: '',
      nameAuto: kind === 'data',
    };
    if (kind === 'header') row.value = 'A5';
    if (kind === 'footer') row.value = '5A';
    if (kind === 'checksum') {
      row.name = 'checksum';
      row.nameAuto = true;
    }
    return row;
  }

  function ensureBinarySchemaRow() {
    if (!Array.isArray(state.parser.binarySchema)) {
      state.parser.binarySchema = [];
    }
    if (!state.parser.binarySchema.length) {
      state.parser.binarySchema.push(createBinarySchemaRow('header'));
      state.parser.binarySchema.push(createBinarySchemaRow('data'));
      state.parser.binarySchema.push(createBinarySchemaRow('checksum'));
      state.parser.binarySchema.push(createBinarySchemaRow('footer'));
    }
  }

  function renderBinarySchemaTable() {
    ensureBinarySchemaRow();
    ctx.ui.disposeCustomSelects(refs.binarySchemaList);
    let dataIndex = 0;
    refs.binarySchemaList.innerHTML = state.parser.binarySchema.map((row) => {
      const currentDataIndex = row.kind === 'data' ? dataIndex++ : -1;
      if (row.kind === 'data' && (row.nameAuto || !String(row.name || '').trim())) {
        row.name = getBinaryDefaultName(row.dataType, currentDataIndex);
        row.nameAuto = true;
      }
      const usesLiteral = row.kind === 'header' || row.kind === 'footer' || row.kind === 'gap';
      const usesChecksum = row.kind === 'checksum';
      const literalPlaceholder = row.kind === 'footer'
        ? '留空则不匹配帧尾'
        : row.kind === 'header'
          ? '16进制帧头'
          : row.kind === 'gap'
            ? '留空则仅占位，否则进行匹配'
            : '16进制数值';
      return `
        <div class="binary-schema-row" data-binary-row-id="${row.id}">
          <button class="reorder-drag-handle" type="button" title="拖动排序" aria-label="拖动排序" data-reorder-handle>↕</button>
          <select class="compact-select" data-binary-kind>
            <option value="header" ${row.kind === 'header' ? 'selected' : ''}>帧头</option>
            <option value="footer" ${row.kind === 'footer' ? 'selected' : ''}>帧尾</option>
            <option value="data" ${row.kind === 'data' ? 'selected' : ''}>数据</option>
            <option value="checksum" ${row.kind === 'checksum' ? 'selected' : ''}>校验和</option>
            <option value="gap" ${row.kind === 'gap' ? 'selected' : ''}>间隔符</option>
          </select>
          ${usesLiteral
            ? `<input class="compact-input" data-binary-value value="${escapeHtml(row.value || '')}" placeholder="${escapeHtml(literalPlaceholder)}">`
            : usesChecksum
              ? '<input class="compact-input" value="SUM8" readonly tabindex="-1">'
              : `<select class="compact-select" data-binary-type>${buildBinaryTypeOptions(row.dataType || 'int8')}</select>`}
          <input class="compact-input" data-binary-name value="${escapeHtml(row.name || '')}" placeholder="name 标签">
          <button class="mini-btn" type="button" aria-label="删除此行" title="删除此行" data-remove-binary-row ${state.parser.binarySchema.length > 1 ? '' : 'disabled'}>×</button>
        </div>
      `;
    }).join('');
    ctx.ui.syncCustomSelects(refs.binarySchemaList);
  }

  function updateBinaryRowAutoName(row, rowEl = null) {
    if (!row || row.kind !== 'data') return;
    const dataRows = state.parser.binarySchema.filter((entry) => entry.kind === 'data');
    const dataIndex = Math.max(0, dataRows.findIndex((entry) => entry.id === row.id));
    const nextName = getBinaryDefaultName(row.dataType, dataIndex);
    row.name = nextName;
    row.nameAuto = true;
    const targetRow = rowEl || refs.binarySchemaList.querySelector(`[data-binary-row-id="${row.id}"]`);
    const input = targetRow?.querySelector?.('[data-binary-name]');
    if (input) {
      input.value = nextName;
    }
  }

  function captureBinarySchemaInputsFromRefs() {
    refs.binarySchemaList?.querySelectorAll('[data-binary-row-id]').forEach((rowEl) => {
      const row = state.parser.binarySchema.find((entry) => entry.id === rowEl.dataset.binaryRowId);
      if (!row) return;
      const kindSelect = rowEl.querySelector('[data-binary-kind]');
      const valueInput = rowEl.querySelector('[data-binary-value]');
      const typeSelect = rowEl.querySelector('[data-binary-type]');
      const nameInput = rowEl.querySelector('[data-binary-name]');
      if (kindSelect) row.kind = kindSelect.value;
      if (valueInput) row.value = valueInput.value;
      if (typeSelect) row.dataType = typeSelect.value;
      if (nameInput) {
        row.name = nameInput.value;
        row.nameAuto = row.kind === 'checksum' ? true : !String(row.name || '').trim();
      }
    });
  }

  function scheduleBinarySchemaReparse(needsRerender = false) {
    if (typeof state.ui.binarySchemaReparseCancel === 'function') {
      state.ui.binarySchemaReparseCancel();
      state.ui.binarySchemaReparseCancel = null;
    }
    state.ui.binarySchemaReparseCancel = scope.setTimeout(() => {
      state.ui.binarySchemaReparseCancel = null;
      ctx.invalidateDerivedCaches();
      if (needsRerender) {
        renderBinarySchemaTable();
      }
      ctx.scheduleRefresh();
    }, 80);
  }

  function renderTextRuleOverlay() {
    if (!refs.textRuleOverlay || !refs.textParseRule) return;
    const liveText = String(state.parser.textRule || '');
    const ghostText = state.ui.textRuleGhostVisible && state.derived.recommendedRule ? state.derived.recommendedRule : '';
    const sourceText = ghostText || liveText;
    const ghost = Boolean(ghostText);
    const html = renderTextRuleOverlayHtml(sourceText);
    refs.textRuleOverlay.classList.toggle('is-ghost', ghost);
    refs.textRuleOverlay.innerHTML = `${html}<span aria-hidden="true">&#8203;</span>`;
    refs.textRuleOverlay.scrollTop = refs.textParseRule.scrollTop;
    refs.textRuleOverlay.scrollLeft = refs.textParseRule.scrollLeft;
  }

  function pushNumericSeries(bucket, key, t, value, extra = {}) {
    if (!Number.isFinite(value)) return;
    if (!bucket[key]) bucket[key] = [];
    const series = bucket[key];
    series.push({ t, v: value, i: (series[series.length - 1]?.i ?? -1) + 1, ...extra });
    while (series.length > MAX_CHART_POINTS) {
      series.shift();
    }
    const minTime = t - MAX_CHART_HISTORY_MS;
    while (series.length > 1 && series[0].t < minTime) {
      series.shift();
    }
  }

  function estimateDerivedChartIntervalMs(runtime) {
    const trackedInterval = Number(runtime?.chartFrameIntervalMs);
    return Math.max(0.001, Number.isFinite(trackedInterval) && trackedInterval > 0 ? trackedInterval : 1);
  }

  function updateDerivedChartFrameStats(runtime, timestamp) {
    const normalizedTimestamp = normalizeTimestampMs(timestamp);
    runtime.chartFrameCount = Math.max(0, Number(runtime.chartFrameCount) || 0) + 1;
    if (!runtime.chartBatchTimestamp) {
      runtime.chartBatchTimestamp = normalizedTimestamp;
      runtime.chartBatchFrameCount = 1;
      runtime.chartFrameFirstTimestamp = normalizedTimestamp;
      runtime.chartFrameLastTimestamp = normalizedTimestamp;
      return;
    }
    const batchGapMs = normalizedTimestamp - runtime.chartBatchTimestamp;
    if (batchGapMs > 0.01) {
      const batchFrames = Math.max(1, Number(runtime.chartBatchFrameCount) || 1);
      const transitionIntervalMs = batchGapMs / batchFrames;
      const previousIntervalMs = Number(runtime.chartFrameIntervalMs);
      if (!(Number.isFinite(previousIntervalMs) && previousIntervalMs > 0)) {
        runtime.chartFrameIntervalMs = Math.max(0.001, transitionIntervalMs);
        runtime.chartIntervalAccumMs = 0;
        runtime.chartIntervalAccumFrames = 0;
        runtime.chartFrameFirstTimestamp = normalizedTimestamp;
      } else {
        runtime.chartIntervalAccumMs += batchGapMs;
        runtime.chartIntervalAccumFrames += batchFrames;
        const rawIntervalMs = runtime.chartIntervalAccumMs / Math.max(1, runtime.chartIntervalAccumFrames);
        const drift = Math.abs(rawIntervalMs - previousIntervalMs) / previousIntervalMs;
        runtime.chartFrameIntervalMs = drift <= 0.002
          ? previousIntervalMs
          : ((previousIntervalMs * 0.25) + (rawIntervalMs * 0.75));
      }
      runtime.chartBatchTimestamp = normalizedTimestamp;
      runtime.chartBatchFrameCount = 1;
      runtime.chartFrameFirstTimestamp = runtime.chartFrameFirstTimestamp || normalizedTimestamp;
      runtime.chartFrameLastTimestamp = normalizedTimestamp;
      return;
    }
    runtime.chartBatchFrameCount = Math.max(1, Number(runtime.chartBatchFrameCount) || 0) + 1;
    runtime.chartFrameLastTimestamp = normalizedTimestamp;
  }

  function pushDerivedChartValues(runtime, values, timestamp, prefix = 'parsed') {
    const normalizedTimestamp = normalizeTimestampMs(timestamp);
    const baseTimestamp = prefix === 'parsed'
      ? (runtime.textBaseTimestamp || normalizedTimestamp)
      : (runtime.binaryBaseTimestamp || normalizedTimestamp);
    const relative = Math.max(0, normalizedTimestamp - baseTimestamp);
    let hasNumeric = false;
    Object.entries(values || {}).forEach(([key, value]) => {
      const fieldKey = `${prefix}.${key}`;
      if (typeof value === 'number' && Number.isFinite(value)) {
        pushNumericSeries(runtime.numericSeries, fieldKey, relative, value);
        runtime.fieldTypes.set(fieldKey, 'numeric');
        hasNumeric = true;
      } else if (value !== null && value !== undefined && value !== '') {
        runtime.fieldTypes.set(fieldKey, 'text');
      }
    });
    if (hasNumeric) {
      const chartIntervalMs = estimateDerivedChartIntervalMs(runtime);
      const frameIndex = Math.max(0, (Number(runtime.chartFrameCount) || 1) - 1);
      if (!Array.isArray(runtime.successfulFrames)) runtime.successfulFrames = [];
      runtime.successfulFrames.push({
        t: frameIndex * chartIntervalMs,
        values: { ...(values || {}) },
      });
    }
    return hasNumeric;
  }

  function processDerivedTextSample(runtime, sample, ruleText) {
    if (sample.direction !== 'rx') return;
    const timestamp = normalizeTimestampMs(sample.timestamp);
    if (!runtime.textBaseTimestamp) runtime.textBaseTimestamp = timestamp;
    const relative = Math.max(0, timestamp - runtime.textBaseTimestamp);
    const rawValues = {
      [`raw.${sample.direction}.length`]: sample.byteLength || 0,
      [`raw.${sample.direction}.sum`]: sample.byteSum || 0,
      [`raw.${sample.direction}.byte0`]: sample.firstByte ?? 0,
      'raw.any.length': sample.byteLength || 0,
      'raw.any.sum': sample.byteSum || 0,
    };
    Object.entries(rawValues).forEach(([key, value]) => {
      pushNumericSeries(runtime.numericSeries, key, relative, value);
      runtime.fieldTypes.set(key, 'numeric');
    });
    const parsed = parseTextSample(sample, ruleText);
    if (parsed && parsed.cards?.length) {
      if (!runtime.allCardsMap) runtime.allCardsMap = {};
      parsed.cards.forEach((c) => { runtime.allCardsMap[c.key] = c.value; });
      runtime.latestCards = Object.keys(runtime.allCardsMap).map((k) => ({ key: k, value: runtime.allCardsMap[k] }));
      if (ruleText && parsed.cards.length > 0) {
        const ruleSegments = tokenizeTemplateRule(ruleText);
        const rawTagNames = {};
        ruleSegments.forEach((s) => {
          if (s.type === 'tag') rawTagNames[s.kind + s.index] = true;
        });
        const presentNames = new Set();
        parsed.cards.forEach((c) => {
          if (!rawTagNames[c.key] && typeof c.value === 'number') {
            presentNames.add(c.key);
          }
        });
        trackStableTextNames(runtime, presentNames);
      }
      pushDerivedChartValues(runtime, parsed.values, timestamp, 'parsed');
    }
    updateDerivedChartFrameStats(runtime, timestamp);
  }

  function processDerivedBinaryChunk(runtime, chunk, schema) {
    if (chunk.direction !== 'rx') return;
    const timestamp = normalizeTimestampMs(chunk.timestamp);
    if (!runtime.binaryBaseTimestamp) runtime.binaryBaseTimestamp = timestamp;
    const relative = Math.max(0, timestamp - runtime.binaryBaseTimestamp);
    const chunkBytes = Array.from(chunk.bytes || []);
    const sum = chunkBytes.reduce((acc, value) => acc + value, 0);
    const rawValues = {
      [`raw.${chunk.direction}.length`]: chunkBytes.length,
      [`raw.${chunk.direction}.sum`]: sum,
      [`raw.${chunk.direction}.byte0`]: chunkBytes[0] ?? 0,
      'raw.any.length': chunkBytes.length,
      'raw.any.sum': sum,
    };
    Object.entries(rawValues).forEach(([key, value]) => {
      pushNumericSeries(runtime.numericSeries, key, relative, value);
      runtime.fieldTypes.set(key, 'numeric');
    });
    runtime.binaryRemainders[chunk.direction].push(...chunkBytes);
    const extracted = extractBinarySchemaFramesFromBytes(runtime.binaryRemainders[chunk.direction], schema);
    runtime.binaryRemainders[chunk.direction] = extracted.remainder;
    extracted.frames.forEach((frame) => {
      if (!runtime.allCardsMap) runtime.allCardsMap = {};
      frame.cards.forEach((c) => { runtime.allCardsMap[c.key] = c.value; });
      runtime.latestCards = Object.keys(runtime.allCardsMap).map((k) => ({ key: k, value: runtime.allCardsMap[k] }));
      pushDerivedChartValues(runtime, frame.values, timestamp, 'parsed');
      updateDerivedChartFrameStats(runtime, timestamp);
    });
  }

  function processRobotChunkForRuntime(runtime, chunk) {
    processDerivedRobotChunk(runtime, chunk, {
      updateDerivedChartFrameStats,
      pushDerivedChartValues,
    });
  }

  function buildDerivedChartTracks(runtime, intervalMs) {
    const interval = Math.max(0.001, Number(intervalMs) || 1);
    const series = {};
    const source = runtime?.numericSeries || {};
    Object.entries(source).forEach(([key, points]) => {
      if (!key.startsWith('parsed.')) return;
      if (!Array.isArray(points) || !points.length) return;
      const rawTrack = [];
      let t = 0;
      points.forEach((point) => {
        if (!Number.isFinite(point?.v)) return;
        rawTrack.push({ t, v: point.v });
        t += interval;
      });
      if (!rawTrack.length) return;
      const maxT = rawTrack[rawTrack.length - 1].t;
      const minT = maxT - MAX_TIME_CHART_HISTORY_MS;
      const track = rawTrack.filter((point) => point.t >= minT);
      if (track.length) {
        series[key] = track;
      }
    });
    return {
      series,
      intervalMs: interval,
    };
  }

  function deriveData() {
    const allEvents = getActiveEvents();
    const allRawChunks = getActiveRawChunks();
    const activeEvents = allEvents.slice(-MAX_DERIVED_LOG_LINES);
    const ruleSegments = tokenizeTemplateRule(state.parser.textRule);
    let runtime = state.derivedRuntime;
    const currentViewSignature = getActiveViewData().signature;
    const parserSignature = ctx.getParserSignature();
    const sourceKind = state.activeTimelineId === 'realtime' ? 'realtime' : 'timeline';
    const canIncremental = (state.parserMode === 'binary' || state.parserMode === 'robot')
      && runtime.viewSignature
      && runtime.parserSignature === parserSignature
      && runtime.mode === state.parserMode
      && runtime.sourceKind === 'realtime'
      && sourceKind === 'realtime';

    const robotAppendIndex = state.parserMode === 'robot' && runtime.robotLastChunkId
      ? allRawChunks.findIndex((chunk) => chunk.id === runtime.robotLastChunkId)
      : -1;
    const robotCanAppend = state.parserMode === 'robot' && canIncremental && robotAppendIndex >= 0;
    if (!canIncremental || (!robotCanAppend && runtime.viewSignature !== currentViewSignature)) {
      runtime = ctx.resetDerivedRuntime();
      runtime.viewSignature = currentViewSignature;
      runtime.parserSignature = parserSignature;
      runtime.mode = state.parserMode;
      runtime.sourceKind = sourceKind;
      if (state.parserMode === 'robot') {
        allRawChunks.forEach((chunk) => processRobotChunkForRuntime(runtime, chunk));
      } else if (state.parserMode === 'text') {
        const samples = sourceKind === 'realtime'
          ? expandTextSamplesFromEvents(activeEvents)
          : expandTextSamplesFromRawChunks(allRawChunks.slice(-Math.max(MAX_CHART_RENDER_POINTS * 2, MAX_DERIVED_LOG_LINES)));
        samples.forEach((sample) => {
          processDerivedTextSample(runtime, sample, state.parser.textRule);
        });
      } else {
        ensureBinarySchemaRow();
        const chartRawChunks = allRawChunks.slice(-Math.max(MAX_CHART_RENDER_POINTS * 4, MAX_DERIVED_LOG_LINES * 2));
        chartRawChunks.forEach((chunk) => {
          processDerivedBinaryChunk(runtime, chunk, state.parser.binarySchema);
        });
      }
    } else if (state.parserMode === 'robot') {
      allRawChunks.slice(robotAppendIndex + 1).forEach((chunk) => processRobotChunkForRuntime(runtime, chunk));
    } else if (state.parserMode === 'text') {
      const samples = sourceKind === 'realtime'
        ? expandTextSamplesFromEvents(activeEvents)
        : expandTextSamplesFromRawChunks(allRawChunks.slice(runtime.lastRealtimeRawChunkIndex));
      runtime.numericSeries = {};
      runtime.chartFrameCount = 0;
      runtime.chartFrameFirstTimestamp = 0;
      runtime.chartFrameLastTimestamp = 0;
      runtime.chartBatchTimestamp = 0;
      runtime.chartBatchFrameCount = 0;
      runtime.chartIntervalAccumMs = 0;
      runtime.chartIntervalAccumFrames = 0;
      runtime.chartFrameIntervalMs = 0;
      runtime.fieldTypes = new Map();
      runtime.latestCards = [];
      samples.forEach((sample) => {
        processDerivedTextSample(runtime, sample, state.parser.textRule);
      });
    } else {
      ensureBinarySchemaRow();
      const nextChunks = allRawChunks.slice(runtime.lastRealtimeRawChunkIndex);
      nextChunks.forEach((chunk) => {
        processDerivedBinaryChunk(runtime, chunk, state.parser.binarySchema);
      });
    }

    runtime.lastRealtimeRawChunkIndex = allRawChunks.length;
    runtime.robotLastChunkId = allRawChunks[allRawChunks.length - 1]?.id;
    runtime.viewSignature = currentViewSignature;

    Object.keys(runtime.numericSeries).forEach((key) => {
      if (!runtime.fieldTypes.has(key)) runtime.fieldTypes.set(key, 'numeric');
    });

    const configuredFields = state.parserMode === 'robot'
      ? [
          ...ROBOT_IMU_FIELDS.map((name) => ({ key: `parsed.imu.${name}`, type: 'numeric' })),
          ...Array.from(runtime.fieldTypes, ([key, type]) => ({ key, type })),
        ]
      : state.parserMode === 'text'
        ? getConfiguredTextFields(ruleSegments)
        : (() => {
            ensureBinarySchemaRow();
            return getConfiguredBinaryFields(state.parser.binarySchema);
          })();
    state.derived.numericSeries = runtime.numericSeries;
    state.derived.configuredFields = configuredFields;
    state.derived.availableFields = mergeAvailableFields(configuredFields, runtime.fieldTypes);
    const stableTextNames = runtime.stableTextNames instanceof Set ? runtime.stableTextNames : new Set();
    state.derived.stableNameFields = Array.from(stableTextNames).map((name) => `parsed.${name}`);
    const detected = buildAutoDetectedRule(activeEvents, getEventDisplayText);
    state.derived.autoDetectHint = detected.hint;
    state.derived.recommendedRule = detected.rule;
    const chartIntervalMs = estimateDerivedChartIntervalMs(runtime);
    const chartTracks = state.parserMode === 'robot'
      ? { intervalMs: chartIntervalMs, series: runtime.numericSeries }
      : buildDerivedChartTracks(runtime, chartIntervalMs);
    state.derived.chartIntervalMs = chartTracks.intervalMs;
    state.derived.chartSeries = chartTracks.series;
    state.derived.resultCards = runtime.latestCards.length
      ? runtime.latestCards
      : state.parserMode === 'robot'
        ? []
        : state.parserMode === 'text'
          ? deriveTemplatePlaceholders(ruleSegments)
          : (() => {
              const cards = [];
              let dataIndex = 0;
              state.parser.binarySchema.forEach((row) => {
                if (row.kind === 'data') {
                  const name = String(row.name || getBinaryDefaultName(row.dataType, dataIndex)).trim()
                    || getBinaryDefaultName(row.dataType, dataIndex);
                  cards.push(row.dataType === 'bool8'
                    ? { key: name, value: '--------' }
                    : { key: name, value: '-' });
                  dataIndex += 1;
                } else if (row.kind === 'checksum') {
                  const checksumName = String(row.name || 'checksum').trim() || 'checksum';
                  cards.push({ key: checksumName, value: '-' });
                }
              });
              return cards;
            })();
  }

  function syncParserResultsExpandedUI() {
    const canExpand = Boolean(state.ui.parserResultsCanExpand);
    const expanded = canExpand && Boolean(state.ui.parserResultsExpanded);
    appEl.classList.toggle('parser-results-expanded', expanded);
    if (refs.toggleParserResultsBtn) {
      refs.toggleParserResultsBtn.classList.toggle('hidden', !canExpand);
      refs.toggleParserResultsBtn.textContent = expanded ? '折叠' : '展开';
      refs.toggleParserResultsBtn.title = expanded ? '折叠实时解析结果' : '展开实时解析结果';
      refs.toggleParserResultsBtn.setAttribute('aria-expanded', String(expanded));
      refs.toggleParserResultsBtn.setAttribute('aria-hidden', canExpand ? 'false' : 'true');
    }
  }

  function measureParserResultsCanExpand() {
    const preview = refs.parserPreview;
    if (!preview || preview.querySelector('.panel-subtitle')) return false;
    const wasExpanded = appEl.classList.contains('parser-results-expanded');
    if (wasExpanded) appEl.classList.remove('parser-results-expanded');
    const canExpand = preview.scrollWidth > preview.clientWidth + 1;
    if (wasExpanded) appEl.classList.add('parser-results-expanded');
    return canExpand;
  }

  function refreshParserResultsExpansionAvailability() {
    state.ui.parserResultsCanExpand = measureParserResultsCanExpand();
    syncParserResultsExpandedUI();
  }

  function addRecognizedCharts() {
    const bindings = ctx.charts.getChartSelectableFields()
      .map((field) => field.key)
      .filter((key) => key.startsWith('parsed.'));
    if (!bindings.length) return;
    const hasTime = state.charts.some((chart) => chart.type === 'time' && bindings.every((key) => chart.bindings.includes(key)));
    if (!hasTime) {
      const timeChart = ctx.charts.createChart('time');
      timeChart.bindings = [...bindings];
      state.charts.push(timeChart);
    }
  }

  function applyRecommendedRule(options = {}) {
    const { addCharts = false, switchToParser = false } = options;
    if (!state.derived.recommendedRule) return;
    state.parserMode = 'text';
    state.parser.textRule = normalizeTextRule(state.derived.recommendedRule);
    state.ui.textRuleGhostVisible = false;
    state.ui.parserRecommendPromptRule = state.derived.recommendedRule;
    ctx.invalidateDerivedCaches();
    ctx.storage.syncParserInputs();
    if (addCharts) {
      deriveData();
      addRecognizedCharts();
    }
    if (switchToParser) {
      state.layoutExpanded = true;
      state.ui.compactConfigOpen = false;
      ctx.ui.applyLayout(false);
      win.requestAnimationFrame(() => {
        refs.rightColumn?.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
    ctx.storage.scheduleLocalPrefsSave();
    ctx.scheduleRefresh();
  }

  function renderDerivedViews() {
    if (state.parserMode === 'robot') {
      state.derived.resultCards = state.derived.resultCards
        .filter((item) => item.key.startsWith('debug.'))
        .map((item) => ({ ...item, label: item.key.slice(6) }));
    }
    refs.parserResultsLabel.textContent = state.parserMode === 'robot' ? '自定义调试数据' : '实时解析结果';
    renderRobotDashboard(ctx);
    const detectionReady = Boolean(state.derived.recommendedRule);
    refs.applyRecommendedRuleBtn.textContent = detectionReady ? '自动识别：可用' : '自动识别：不可用';
    refs.applyRecommendedRuleBtn.title = detectionReady
      ? '已识别出可用规则，点击应用到文本解析'
      : (state.derived.autoDetectHint || '暂无可用的自动识别结果，可手动编写规则');
    refs.applyRecommendedRuleBtn.classList.toggle('is-ready', detectionReady);
    refs.applyRecommendedRuleBtn.setAttribute('aria-disabled', detectionReady ? 'false' : 'true');
    if (!detectionReady) {
      state.ui.parserRecommendPromptRule = '';
    }
    renderTextRuleOverlay();
    ctx.charts.refreshChartChannelLists();
    refs.parserPreview.innerHTML = state.derived.resultCards.map((item) => {
      const isPlaceholder = item.value === '-' || item.value === undefined || item.value === null;
      const display = item.display ?? (isPlaceholder ? '-' : String(item.value));
      const color = ctx.charts.getResultCardColor(item.key);
      const statusClass = item.status === 'ok' ? ' status-ok' : item.status === 'error' ? ' status-error' : '';
      const statusColor = item.status === 'ok'
        ? 'var(--accent-strong)'
        : item.status === 'error'
          ? 'var(--danger)'
          : color;
      const displayLength = String(display).length;
      const valueClass = displayLength >= 14 ? 'is-xlong' : (displayLength >= 10 ? 'is-long' : '');
      return `
        <div class="parser-result-card${isPlaceholder ? ' is-placeholder' : ''}${statusClass}" style="--result-color:${escapeHtml(statusColor)}">
          <strong>${escapeHtml(item.label ?? item.key)}</strong>
          <span class="${valueClass}">${escapeHtml(display)}</span>
        </div>
      `;
    }).join('') || '<div class="panel-subtitle">暂无解析结果</div>';
    refreshParserResultsExpansionAvailability();
    if (
      detectionReady
      && state.activeTimelineId === 'realtime'
      && state.serial.connected
      && state.parserMode === 'text'
      && state.derived.recommendedRule !== state.parser.textRule
      && state.ui.parserRecommendPromptConnectionEpoch !== state.serial.connectionEpoch
    ) {
      state.ui.parserRecommendPromptRule = state.derived.recommendedRule;
      state.ui.parserRecommendPromptConnectionEpoch = state.serial.connectionEpoch;
      ctx.toast(
        '发现解析可用',
        '检测到稳定的文本解析模板，可直接应用，并自动添加时域图与频域图。',
        'success',
        [
          {
            label: '应用添加并转到',
            kind: 'primary',
            onClick: () => applyRecommendedRule({ addCharts: true, switchToParser: true }),
          },
          {
            label: '仅应用解析配置',
            onClick: () => applyRecommendedRule(),
          },
        ],
      );
    }
  }

  return {
    getEventDisplayText,
    getRawChunkDisplayLength,
    createRawChunk,
    trimRealtimeRawChunks,
    trimLiveEvents,
    recordRawChunk,
    clearRealtimeHistoryData,
    mergeRawChunkMetadata,
    hasTerminalTextSelection,
    shouldPreserveTerminalSelectionDuringFreeze,
    shouldPreserveTerminalSelectionForMonitor,
    shouldUseFrozenRealtimeView,
    isRealtimeFreezeAvailable,
    snapshotRealtimeView,
    refreshRealtimeFreezeView,
    resetRealtimeFreezeState,
    clearRealtimeFreezeHover,
    syncRealtimeFreezeState,
    setRealtimeFreezeHover,
    toggleRealtimeFreezeLock,
    buildEvent,
    addSystemLog,
    addInitialWebSerialStatusLog,
    reapplyTextEncodingToEvents,
    reapplyLiveTextEncoding,
    createRxEventFromSegment,
    appendRxSegmentToEvent,
    finalizeRxActiveEvent,
    queueRxBytes,
    rebuildEventsFromRawChunks,
    isParsableTextSampleEvent,
    createTextSampleFromEvent,
    expandTextSamplesFromRawChunks,
    expandTextSamplesFromEvents,
    captureEvent,
    getRecordedRawChunkSlice,
    prepareTimelineIndexes,
    upperBoundTimelineIndex,
    startRecording,
    archiveCurrentRecording,
    getActiveTimeline,
    getActiveViewData,
    getActiveEvents,
    getActiveRawChunks,
    getActiveRange,
    runPlaybackFrame,
    handlePlayerAction,
    toggleRecording,
    setActiveTimeline,
    cancelPlaybackFrame,
    createBinarySchemaRow,
    ensureBinarySchemaRow,
    renderBinarySchemaTable,
    updateBinaryRowAutoName,
    captureBinarySchemaInputsFromRefs,
    scheduleBinarySchemaReparse,
    renderTextRuleOverlay,
    pushNumericSeries,
    estimateDerivedChartIntervalMs,
    updateDerivedChartFrameStats,
    pushDerivedChartValues,
    processDerivedTextSample,
    processDerivedBinaryChunk,
    processRobotChunkForRuntime,
    buildDerivedChartTracks,
    deriveData,
    syncParserResultsExpandedUI,
    measureParserResultsCanExpand,
    refreshParserResultsExpansionAvailability,
    addRecognizedCharts,
    applyRecommendedRule,
    renderDerivedViews,
  };
}
