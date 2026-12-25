/**
 * Local preference persistence, user config JSON import/export/reset (via shared clipboard),
 * BIN/CSV/TXT timeline serialization & import/export, analysis export, and offline bundle download.
 */

import { writeClipboardText } from '../../ui/core/clipboard.js';
import {
  CHART_COLORS,
  DOWNLOAD_HTML_FILENAME,
  LOCAL_PREFS_DEBOUNCE_MS,
  LOCAL_PREFS_KEY,
  RECEIVE_CONTENT_SCHEMA_VERSION,
  ROBOT_CHART_GROUPS,
  TIMELINE_BIN_MAGIC,
  VERSION,
} from './constants.js';
import {
  bytesToCompactHex,
  clamp,
  decodeBase64Utf8,
  encodeBase64Utf8,
  formatReadableTimestamp,
  normalizeTimestampMs,
  nowPreciseMs,
  safeHexBytes,
  sanitizeFileStem,
  sanitizeHexInputValue,
} from './encoding.js';
import { normalizeTextRule } from './parsers/text-parser.js';
import { normalizeFftSize } from './charts.js';

export function encodeTimelineBin(payload, fallbackEncoding = 'utf-8') {
  const metadata = {
    type: payload.type,
    version: payload.version,
    name: payload.name,
    createdAt: payload.createdAt,
    createdAtText: formatReadableTimestamp(payload.createdAt),
    textEncoding: payload.textEncoding || fallbackEncoding,
    startUnixUs: payload.startUnixUs,
    durationUs: payload.durationUs,
    graphConfig: payload.graphConfig,
  };
  const metaBytes = new TextEncoder().encode(JSON.stringify(metadata));
  const dataSize = payload.chunks.reduce((sum, chunk) => sum + 8 + 1 + 4 + chunk.bytes.length, 0);
  const totalSize = TIMELINE_BIN_MAGIC.length + 4 + metaBytes.length + 4 + dataSize;
  const buffer = new ArrayBuffer(totalSize);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let offset = 0;
  bytes.set(TIMELINE_BIN_MAGIC, offset);
  offset += TIMELINE_BIN_MAGIC.length;
  view.setUint32(offset, metaBytes.length, true);
  offset += 4;
  bytes.set(metaBytes, offset);
  offset += metaBytes.length;
  view.setUint32(offset, payload.chunks.length, true);
  offset += 4;
  payload.chunks.forEach((chunk) => {
    view.setBigUint64(offset, BigInt(Math.max(0, Number(chunk.relativeUs) || 0)), true);
    offset += 8;
    view.setUint8(offset, chunk.direction === 'tx' ? 1 : 0);
    offset += 1;
    view.setUint32(offset, chunk.bytes.length, true);
    offset += 4;
    bytes.set(Uint8Array.from(chunk.bytes), offset);
    offset += chunk.bytes.length;
  });
  return new Blob([buffer], { type: 'application/octet-stream' });
}

export function parseTimelineBin(buffer) {
  const bytes = new Uint8Array(buffer);
  const magic = Array.from(bytes.slice(0, TIMELINE_BIN_MAGIC.length));
  if (magic.join(',') !== Array.from(TIMELINE_BIN_MAGIC).join(',')) {
    throw new Error('BIN 文件头不匹配。');
  }
  const view = new DataView(buffer);
  let offset = TIMELINE_BIN_MAGIC.length;
  const metaLength = view.getUint32(offset, true);
  offset += 4;
  const metadata = JSON.parse(new TextDecoder().decode(bytes.slice(offset, offset + metaLength)));
  offset += metaLength;
  const chunkCount = view.getUint32(offset, true);
  offset += 4;
  const chunks = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const relativeUs = Number(view.getBigUint64(offset, true));
    offset += 8;
    const direction = view.getUint8(offset) === 1 ? 'tx' : 'rx';
    offset += 1;
    const byteLength = view.getUint32(offset, true);
    offset += 4;
    const chunkBytes = Array.from(bytes.slice(offset, offset + byteLength));
    offset += byteLength;
    chunks.push({ relativeUs, direction, bytes: chunkBytes });
  }
  return {
    ...metadata,
    chunks,
  };
}

export function parseTimelineCsv(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== '#WSL-TIMELINE,CSV1') {
    throw new Error('仅支持 CSV1 时间线格式。');
  }
  const headers = new Map();
  let dataIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === 'relative_us,direction,hex') {
      dataIndex = i;
      break;
    }
    if (!line.startsWith('#')) continue;
    const commaIndex = line.indexOf(',');
    if (commaIndex < 0) continue;
    headers.set(line.slice(1, commaIndex), line.slice(commaIndex + 1));
  }
  if (dataIndex < 0) throw new Error('CSV 时间线缺少数据区。');
  return {
    type: 'WSLTimelineRaw',
    version: 1,
    name: decodeBase64Utf8(headers.get('NAME') || ''),
    createdAt: Number(headers.get('CREATED_AT')) || nowPreciseMs(),
    createdAtText: decodeBase64Utf8(headers.get('CREATED_AT_TEXT') || ''),
    textEncoding: decodeBase64Utf8(headers.get('TEXT_ENCODING') || ''),
    startUnixUs: Number(headers.get('START_UNIX_US')) || Math.round(nowPreciseMs() * 1000),
    durationUs: Number(headers.get('DURATION_US')) || 0,
    graphConfig: headers.get('GRAPH') ? JSON.parse(decodeBase64Utf8(headers.get('GRAPH'))) : null,
    chunks: lines.slice(dataIndex + 1).map((line) => {
      const [relativeUs, direction, hex = ''] = line.split(',');
      return {
        relativeUs: Math.max(0, Number(relativeUs) || 0),
        direction: direction === 'tx' ? 'tx' : 'rx',
        bytes: safeHexBytes(hex),
      };
    }),
  };
}

export function parseTimelineTxt(text) {
  const lines = text.split(/\r?\n/);
  if ((lines[0] || '').trim() !== '#WSL-TIMELINE TXT1') {
    throw new Error('仅支持 TXT1 时间线格式。');
  }
  const headers = new Map();
  let dataIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const line = String(lines[i] || '').trim();
    if (!line) continue;
    if (line === '#DATA') {
      dataIndex = i;
      break;
    }
    if (!line.startsWith('#')) continue;
    const spaceIndex = line.indexOf(' ');
    if (spaceIndex < 0) continue;
    headers.set(line.slice(1, spaceIndex), line.slice(spaceIndex + 1));
  }
  if (dataIndex < 0) throw new Error('TXT 时间线缺少数据区。');
  return {
    type: 'WSLTimelineRaw',
    version: 1,
    name: decodeBase64Utf8(headers.get('NAME') || ''),
    createdAt: Number(headers.get('CREATED_AT')) || nowPreciseMs(),
    createdAtText: decodeBase64Utf8(headers.get('CREATED_AT_TEXT') || ''),
    textEncoding: decodeBase64Utf8(headers.get('TEXT_ENCODING') || ''),
    startUnixUs: Number(headers.get('START_UNIX_US')) || Math.round(nowPreciseMs() * 1000),
    durationUs: Number(headers.get('DURATION_US')) || 0,
    graphConfig: headers.get('GRAPH') ? JSON.parse(decodeBase64Utf8(headers.get('GRAPH'))) : null,
    chunks: lines.slice(dataIndex + 1).map((row) => String(row || '').trim()).filter(Boolean).map((line) => {
      const [relativeUs, direction, hex = ''] = line.split(/\s+/);
      return {
        relativeUs: Math.max(0, Number(relativeUs) || 0),
        direction: direction === 'tx' ? 'tx' : 'rx',
        bytes: safeHexBytes(hex),
      };
    }),
  };
}

export function createStorageIoController(ctx) {
  const { state, refs, appEl, doc, win, scope, browserThemeQuery } = ctx;
  let localPrefsCancel = null;

  scope.add(() => {
    if (typeof localPrefsCancel === 'function') {
      localPrefsCancel();
      localPrefsCancel = null;
    }
  });

  function downloadFile(name, blob) {
    const url = URL.createObjectURL(blob);
    const anchor = doc.createElement('a');
    anchor.href = url;
    anchor.download = name;
    doc.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    scope.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function getIndexDownloadUrl() {
    if (win.location.protocol === 'file:' || win.__STANDROBOT_OFFLINE_STANDALONE) return '';
    return new URL('/serial/offline.html', win.location.origin).href;
  }

  function handleVersionHeroAction(event = null) {
    if (ctx.ui.isLocalOfflineRuntime()) {
      return;
    }
    downloadLocalIndexHtml(event);
  }

  async function downloadLocalIndexHtml(event = null) {
    event?.preventDefault();
    refs.systemMenu?.classList.remove('open');
    ctx.ui.syncOverlayBackdropState();
    ctx.toast('开始准备下载', '请在浏览器弹出的另存为窗口中保存离线版。', 'warn', [], { key: 'download-local-index' });
    const url = getIndexDownloadUrl();
    if (!url) {
      ctx.toast('下载失败', '离线页面无法重新获取 index.html。', 'error', [], { key: 'download-local-index' });
      return;
    }
    try {
      const response = await fetch(url, { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const html = await response.text();
      if (!html.trim()) {
        throw new Error('empty index.html');
      }
      downloadFile(DOWNLOAD_HTML_FILENAME, new Blob([html], { type: 'text/html;charset=UTF-8' }));
      ctx.toast('下载已触发', '请在另存为窗口中确认保存。', 'success', [], { key: 'download-local-index' });
    } catch (error) {
      console.warn('download index failed', url, error);
      ctx.toast('下载失败', '当前站点没有返回 index.html，请稍后重试。', 'error', [], { key: 'download-local-index' });
    }
  }

  function normalizeBinarySchemaRowFromConfig(row) {
    return {
      id: ctx.uid('schema'),
      kind: row?.kind || 'data',
      value: row?.value || '',
      dataType: row?.dataType || 'int8',
      name: row?.name || (row?.kind === 'checksum' ? 'checksum' : ''),
      nameAuto: row?.kind === 'checksum' ? true : Boolean(row?.nameAuto),
    };
  }

  function snapshotParserGraphState() {
    return {
      mode: state.parserMode,
      robot: { angleUnit: state.parser.robotUnit },
      text: {
        rule: normalizeTextRule(state.parser.textRule || ''),
      },
      binary: {
        rows: (state.parser.binarySchema || []).map((row) => ({
          kind: row.kind,
          value: row.value,
          dataType: row.dataType,
          name: row.name,
          nameAuto: Boolean(row.nameAuto),
        })),
      },
    };
  }

  function snapshotChartConfig(chart) {
    return {
      chartType: chart.type,
      title: chart.name,
      panel: {
        configOpen: Boolean(chart.open),
        heightPx: Math.max(140, Number(chart.heightPx) || 220),
      },
      channels: {
        bindings: [...(chart.bindings || [])],
        colors: { ...(chart.bindingColors || {}) },
        robotGroup: chart.robotGroup || '',
        hiddenBindings: [...(chart.hiddenBindings || [])],
        unifyScale: Boolean(chart.alignScale),
        selectedYAxisBinding: String(chart.yAxisBindingKey || ''),
      },
      fft: {
        windowSize: chart.fftWindow,
        frameIntervalMs: chart.fftFrameIntervalMs,
        windowFunction: chart.fftWindowFunction,
        removeDc: chart.fftRemoveDc !== false,
      },
      waveform: { timeWindowMs: chart.timeWindowMs },
      view: {
        mode: chart.viewMode,
        zoomX: chart.viewZoomX,
        zoomY: chart.viewZoomY,
        offsetX: chart.viewOffsetX,
        offsetY: chart.viewOffsetY,
        followLatestX: chart.viewFollowLatestX,
        baseXMin: chart.viewBaseXMin,
        baseXMax: chart.viewBaseXMax,
        baseYMin: chart.viewBaseYMin,
        baseYMax: chart.viewBaseYMax,
        perChannelY: JSON.parse(JSON.stringify(chart.bindingViewY || {})),
      },
    };
  }

  function hydrateChartFromConfig(rawChart) {
    const nextType = rawChart?.chartType === 'fft' ? 'fft' : rawChart?.chartType === 'bar' ? 'bar' : 'time';
    const base = ctx.charts.createChart(nextType);
    base.id = ctx.uid('chart');
    base.type = nextType;
    base.name = String(rawChart?.title || base.name);
    base.open = Boolean(rawChart?.panel?.configOpen);
    base.heightPx = Math.max(140, Number(rawChart?.panel?.heightPx) || base.heightPx || 220);
    base.bindings = Array.isArray(rawChart?.channels?.bindings) ? [...rawChart.channels.bindings] : [];
    base.bindingColors = Object.fromEntries(
      Object.entries(rawChart?.channels?.colors || {}).filter(([, color]) => CHART_COLORS.includes(color)),
    );
    base.robotGroup = ROBOT_CHART_GROUPS.some(([value]) => value === rawChart?.channels?.robotGroup)
      ? rawChart.channels.robotGroup
      : '';
    base.alignScale = Boolean(rawChart?.channels?.unifyScale ?? true);
    base.yAxisBindingKey = String(rawChart?.channels?.selectedYAxisBinding || '');
    base.fftWindow = normalizeFftSize(rawChart?.fft?.windowSize ?? base.fftWindow);
    base.fftWindowFunction = rawChart?.fft?.windowFunction === 'rect' ? 'rect' : 'hann';
    base.fftRemoveDc = rawChart?.fft?.removeDc !== false;
    base.timeWindowMs = clamp(Number(rawChart?.waveform?.timeWindowMs) || 10000, 10, 60000);
    base.hiddenBindings = Array.isArray(rawChart?.channels?.hiddenBindings)
      ? rawChart.channels.hiddenBindings.filter((key) => base.bindings.includes(key))
      : [];
    base.fftFrameIntervalMs = rawChart?.fft?.frameIntervalMs ?? base.fftFrameIntervalMs;
    base.viewMode = rawChart?.view?.mode ?? base.viewMode;
    base.viewZoomX = rawChart?.view?.zoomX ?? base.viewZoomX;
    base.viewZoomY = rawChart?.view?.zoomY ?? base.viewZoomY;
    base.viewOffsetX = rawChart?.view?.offsetX ?? base.viewOffsetX;
    base.viewOffsetY = rawChart?.view?.offsetY ?? base.viewOffsetY;
    base.viewFollowLatestX = Boolean(rawChart?.view?.followLatestX ?? base.viewFollowLatestX);
    base.viewBaseXMin = rawChart?.view?.baseXMin ?? base.viewBaseXMin;
    base.viewBaseXMax = rawChart?.view?.baseXMax ?? base.viewBaseXMax;
    base.viewBaseYMin = rawChart?.view?.baseYMin ?? base.viewBaseYMin;
    base.viewBaseYMax = rawChart?.view?.baseYMax ?? base.viewBaseYMax;
    base.bindingViewY = JSON.parse(JSON.stringify(rawChart?.view?.perChannelY || {}));
    return base;
  }

  function syncParserInputs() {
    refs.textParseRule.value = state.parser.textRule;
    ctx.rx.ensureBinarySchemaRow();
    ctx.rx.renderBinarySchemaTable();
    ctx.ui.updateParserModeUI();
    ctx.rx.renderTextRuleOverlay();
  }

  function applyParserGraphStateSnapshot(snapshot) {
    if (!snapshot) return;
    state.parserMode = ['robot', 'binary', 'text'].includes(snapshot.mode) ? snapshot.mode : 'robot';
    state.parser.robotUnit = snapshot.robot?.angleUnit === 'rad' ? 'rad' : 'deg';
    state.parser.textRule = normalizeTextRule(snapshot.text?.rule || snapshot.textRule || '');
    state.parser.binarySchema = Array.isArray(snapshot.binary?.rows)
      ? snapshot.binary.rows.map((row) => normalizeBinarySchemaRowFromConfig(row))
      : Array.isArray(snapshot.binarySchema)
        ? snapshot.binarySchema.map((row) => normalizeBinarySchemaRowFromConfig(row))
        : [];
    ctx.rx.ensureBinarySchemaRow();
    state.charts = Array.isArray(snapshot.charts)
      ? snapshot.charts.map((chart) => hydrateChartFromConfig(chart))
      : Array.isArray(snapshot.items)
        ? snapshot.items.map((chart) => hydrateChartFromConfig(chart))
        : [];
    state.ui.chartPickerOpenId = '';
    ctx.invalidateDerivedCaches();
    syncParserInputs();
  }

  function buildLocalPrefsSnapshot() {
    ctx.send.captureSettingsInputsFromRefs();
    ctx.send.captureSendContentInputsFromRefs();
    ctx.send.captureReceiveContentInputsFromRefs();
    return {
      appVersion: VERSION,
      receiveContentSchemaVersion: RECEIVE_CONTENT_SCHEMA_VERSION,
      savedAt: Date.now(),
      robotWorkspaceVersion: 1,
      theme: state.theme,
      layout: {
        expanded: Boolean(state.layoutExpanded),
        sidebarCollapsed: Boolean(state.ui.sidebarCollapsed),
        parserResultsExpanded: Boolean(state.ui.parserResultsExpanded),
        sendExtensionHeight: Math.max(0, Math.round(Number(state.ui.sendExtensionHeightOverride) || 0)),
      },
      settings: { ...state.settings },
      parser: snapshotParserGraphState(),
      charts: (state.charts || []).map((chart) => snapshotChartConfig(chart)),
      modules: {
        autoSendOpen: Boolean(state.modules.autoSendOpen),
        conditionSendOpen: Boolean(state.modules.conditionSendOpen),
        presetSendOpen: Boolean(state.modules.presetSendOpen),
      },
      autoSend: {
        enabled: Boolean(state.autoSend.enabled),
        intervalMs: Math.max(100, Number(state.autoSend.intervalMs) || 1000),
        queue: (state.autoSend.queue || []).map((item) => ({
          enabled: item.enabled !== false,
          payload: String(item.payload || ''),
          payloadRawHex: sanitizeHexInputValue(item.payloadRawHex || ''),
        })),
      },
      conditionSend: {
        enabled: Boolean(state.conditionSend.enabled),
        rules: (state.conditionSend.rules || []).map((rule) => ({
          enabled: rule.enabled !== false,
          pattern: String(rule.pattern || ''),
          patternRawHex: sanitizeHexInputValue(rule.patternRawHex || ''),
          response: String(rule.response || ''),
          responseRawHex: sanitizeHexInputValue(rule.responseRawHex || ''),
        })),
      },
      presetSend: {
        enabled: Boolean(state.presetSend.enabled),
        items: (state.presetSend.items || []).map((item) => ({
          enabled: item.enabled !== false,
          payload: String(item.payload || ''),
          payloadRawHex: sanitizeHexInputValue(item.payloadRawHex || ''),
          expected: String(item.expected || ''),
          expectedRawHex: sanitizeHexInputValue(item.expectedRawHex || ''),
          description: String(item.description || ''),
          shortcut: String(item.shortcut || ''),
        })),
      },
      sendDraft: {
        text: String(state.sendDraft.text || ''),
        hex: sanitizeHexInputValue(state.sendDraft.hex || ''),
      },
    };
  }

  function snapshotTimelineGraphConfig() {
    return {
      version: 2,
      userConfig: buildLocalPrefsSnapshot(),
    };
  }

  function applyTimelineGraphConfig(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const userConfig = snapshot.userConfig && typeof snapshot.userConfig === 'object'
      ? { ...snapshot.userConfig }
      : snapshot.userConfig;
    if (userConfig && win.GitpolarAppearance?.current?.colorMode) {
      userConfig.theme = win.GitpolarAppearance.current.colorMode;
    }
    applyUserConfigSnapshot(userConfig, { persist: false });
  }

  function buildTimelineExportPayload(timeline) {
    const sourceChunks = Array.isArray(timeline?.rawChunks) ? timeline.rawChunks : [];
    const startTs = Number(timeline?.startTs) || Number(sourceChunks[0]?.timestamp) || nowPreciseMs();
    const graphConfig = timeline?.graphConfig || snapshotTimelineGraphConfig();
    return {
      type: 'WSLTimelineRaw',
      version: 1,
      name: String(timeline?.name || 'Timeline'),
      createdAt: Number(timeline?.createdAt) || nowPreciseMs(),
      startUnixUs: Math.max(0, Math.round(startTs * 1000)),
      durationUs: Math.max(0, Math.round((Number(timeline?.durationMs) || 0) * 1000)),
      textEncoding: String(graphConfig.userConfig?.settings?.textEncoding || state.settings.textEncoding || 'utf-8'),
      graphConfig,
      chunks: sourceChunks.map((chunk) => {
        const timestamp = normalizeTimestampMs(chunk.timestamp, startTs);
        return {
          relativeUs: Math.max(0, Math.round((timestamp - startTs) * 1000)),
          direction: chunk.direction === 'tx' ? 'tx' : 'rx',
          bytes: Array.from(chunk.bytes || []),
        };
      }),
    };
  }

  function buildUserConfigExportPayload() {
    const timestamp = nowPreciseMs();
    return {
      type: 'SerialWebUserConfig',
      version: 1,
      exportedAt: timestamp,
      exportedAtText: formatReadableTimestamp(timestamp),
      userConfig: buildLocalPrefsSnapshot(),
    };
  }

  function buildTimelineFromImportedPayload(payload) {
    if (payload?.type !== 'WSLTimelineRaw' || Number(payload?.version) !== 1) {
      throw new Error('仅支持 version 1 原始时间线格式。');
    }
    if (!payload.graphConfig?.userConfig) {
      throw new Error('时间线缺少配置快照。');
    }
    const startTs = (Number(payload.startUnixUs) || Math.round(nowPreciseMs() * 1000)) / 1000;
    const payloadDurationMs = Math.max(0, (Number(payload.durationUs) || 0) / 1000);
    const rawChunks = (payload.chunks || []).map((chunk) => {
      const relativeMs = Math.max(0, (Number(chunk.relativeUs) || 0) / 1000);
      const bytes = Array.from(chunk.bytes || []);
      return {
        id: ctx.uid('raw'),
        timestamp: normalizeTimestampMs(startTs + relativeMs),
        relativeMs,
        direction: chunk.direction === 'tx' ? 'tx' : 'rx',
        type: chunk.direction === 'tx' ? 'tx' : 'rx',
        bytes,
        metadata: {},
      };
    });
    const lastChunkRelativeMs = rawChunks.length ? (rawChunks[rawChunks.length - 1].relativeMs || 0) : 0;
    const durationMs = Math.max(1, payloadDurationMs, lastChunkRelativeMs);
    const endTs = startTs + durationMs;
    const timeline = {
      id: ctx.uid('timeline'),
      name: String(payload.name || `Imported Timeline ${state.timelines.length + 1}`),
      createdAt: Number(payload.createdAt) || nowPreciseMs(),
      startTs,
      endTs,
      durationMs,
      rawChunks,
      graphConfig: payload.graphConfig,
    };
    ctx.rx.prepareTimelineIndexes(timeline);
    return timeline;
  }

  function exportTimeline(format, timelineOverride = null) {
    const timeline = timelineOverride || ctx.rx.getActiveTimeline();
    if (!timeline) {
      ctx.toast('无法导出', '请先选择一条已归档的时间线。', 'warn');
      return;
    }
    const payload = buildTimelineExportPayload(timeline);
    const safeName = sanitizeFileStem(payload.name, 'timeline');
    if (format === 'bin') {
      downloadFile(`${safeName}.bin`, encodeTimelineBin(payload, state.settings.textEncoding));
    } else if (format === 'csv') {
      const rows = [
        '#WSL-TIMELINE,CSV1',
        `#NAME,${encodeBase64Utf8(payload.name)}`,
        `#CREATED_AT,${payload.createdAt}`,
        `#CREATED_AT_TEXT,${encodeBase64Utf8(formatReadableTimestamp(payload.createdAt))}`,
        `#TEXT_ENCODING,${encodeBase64Utf8(payload.textEncoding || 'utf-8')}`,
        `#START_UNIX_US,${payload.startUnixUs}`,
        `#DURATION_US,${payload.durationUs}`,
        `#GRAPH,${encodeBase64Utf8(JSON.stringify(payload.graphConfig || snapshotTimelineGraphConfig()))}`,
        'relative_us,direction,hex',
      ];
      payload.chunks.forEach((chunk) => rows.push(`${chunk.relativeUs},${chunk.direction},${bytesToCompactHex(chunk.bytes)}`));
      downloadFile(`${safeName}.csv`, new Blob([rows.join('\n')], { type: 'text/csv' }));
    } else if (format === 'txt') {
      const lines = [
        '#WSL-TIMELINE TXT1',
        `#NAME ${encodeBase64Utf8(payload.name)}`,
        `#CREATED_AT ${payload.createdAt}`,
        `#CREATED_AT_TEXT ${encodeBase64Utf8(formatReadableTimestamp(payload.createdAt))}`,
        `#TEXT_ENCODING ${encodeBase64Utf8(payload.textEncoding || 'utf-8')}`,
        `#START_UNIX_US ${payload.startUnixUs}`,
        `#DURATION_US ${payload.durationUs}`,
        `#GRAPH ${encodeBase64Utf8(JSON.stringify(payload.graphConfig || snapshotTimelineGraphConfig()))}`,
        '#DATA',
      ];
      payload.chunks.forEach((chunk) => lines.push(`${chunk.relativeUs} ${chunk.direction} ${bytesToCompactHex(chunk.bytes)}`));
      downloadFile(`${safeName}.txt`, new Blob([lines.join('\n')], { type: 'text/plain' }));
    } else {
      ctx.toast('无法导出', '时间线仅支持 BIN / TXT / CSV。', 'warn');
      return;
    }
    ctx.toast('导出完成', `${timeline.name} 已导出为 ${format.toUpperCase()}。`, 'success');
  }

  function buildDerivedExportRuntimeForTimeline(timeline) {
    const userConfig = timeline?.graphConfig?.userConfig || {};
    const parserConfig = userConfig.parser || {};
    const parserMode = ['robot', 'binary', 'text'].includes(parserConfig.mode) ? parserConfig.mode : 'text';
    const runtime = ctx.createDerivedRuntimeSeed(parserMode, 'timeline');
    if (parserMode === 'robot') {
      (timeline.rawChunks || []).forEach((chunk) => ctx.rx.processRobotChunkForRuntime(runtime, chunk));
    } else if (parserMode === 'text') {
      const textRule = normalizeTextRule(parserConfig.text?.rule || '');
      ctx.rx.expandTextSamplesFromRawChunks(timeline.rawChunks || []).forEach((sample) => {
        ctx.rx.processDerivedTextSample(runtime, sample, textRule);
      });
    } else {
      const binarySchema = Array.isArray(parserConfig.binary?.rows)
        ? parserConfig.binary.rows.map((row) => normalizeBinarySchemaRowFromConfig(row))
        : [];
      (timeline.rawChunks || []).forEach((chunk) => {
        ctx.rx.processDerivedBinaryChunk(runtime, chunk, binarySchema);
      });
    }
    return runtime;
  }

  function buildAnalysisExportTable(timeline) {
    const runtime = buildDerivedExportRuntimeForTimeline(timeline);
    const fieldKeys = Array.from(runtime.fieldTypes.entries())
      .filter(([key, type]) => type === 'numeric' && !key.startsWith('raw.'))
      .map(([key]) => key);
    const fieldLabels = fieldKeys.map((key) => ctx.charts.getFieldDisplayLabel(key));
    const rows = (runtime.successfulFrames || [])
      .map((frame, index) => ({
        seq: index + 1,
        timeMs: Number(frame.t) || 0,
        values: fieldKeys.map((key) => {
          const rawKey = key.startsWith('parsed.') ? key.slice(7) : key;
          const value = frame.values?.[rawKey];
          return Number.isFinite(Number(value)) ? Number(value) : '';
        }),
      }))
      .map((row, index) => ({
        seq: row.seq || (index + 1),
        timeMs: row.timeMs,
        values: row.values,
      }));
    return { fieldLabels, rows };
  }

  function exportAnalysisResults(format, timelineOverride = null) {
    const timeline = timelineOverride || ctx.rx.getActiveTimeline();
    if (!timeline) {
      ctx.toast('无法导出', '请先选择一条已归档的时间线。', 'warn');
      return;
    }
    const table = buildAnalysisExportTable(timeline);
    if (!table.rows.length) {
      ctx.toast('无法导出', '当前规则没有生成可导出的数值结果。', 'warn');
      return;
    }
    const safeName = sanitizeFileStem(timeline.name, 'analysis');
    if (format === 'csv') {
      const lines = [
        ['Seq', 'Time(ms)', ...table.fieldLabels].join(','),
        ...table.rows.map((row) => [row.seq, row.timeMs.toFixed(1), ...row.values].join(',')),
      ];
      // 加 UTF-8 BOM + charset，避免 Excel 按 GBK 打开导致中文表头/字段名乱码
      downloadFile(`${safeName}.csv`, new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
    } else if (format === 'txt') {
      const lines = [
        ['Seq', 'Time(ms)', ...table.fieldLabels].join('\t'),
        ...table.rows.map((row) => [row.seq, row.timeMs.toFixed(1), ...row.values].join('\t')),
      ];
      downloadFile(`${safeName}.txt`, new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/plain;charset=utf-8' }));
    } else {
      ctx.toast('无法导出', '解析结果仅支持 TXT / CSV。', 'warn');
      return;
    }
    ctx.toast('导出完成', `${timeline.name} 的解析结果已导出为 ${format.toUpperCase()}。`, 'success');
  }

  async function importTimelineFromFile(file) {
    if (!file) return;
    try {
      let payload;
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const magic = Array.from(bytes.slice(0, TIMELINE_BIN_MAGIC.length)).join(',');
      if (magic === Array.from(TIMELINE_BIN_MAGIC).join(',')) {
        payload = parseTimelineBin(buffer);
      } else {
        const text = new TextDecoder().decode(bytes);
        if (text.startsWith('#WSL-TIMELINE,CSV1')) {
          payload = parseTimelineCsv(text);
        } else if (text.startsWith('#WSL-TIMELINE TXT1')) {
          payload = parseTimelineTxt(text);
        } else {
          throw new Error('仅支持 BIN / TXT / CSV version 1 时间线文件。');
        }
      }
      const timeline = buildTimelineFromImportedPayload(payload);
      state.timelines.push(timeline);
      ctx.rx.setActiveTimeline(timeline.id);
      ctx.toast('导入完成', `${timeline.name} 已添加到时间线列表。`, 'success');
    } catch (error) {
      console.error(error);
      ctx.toast('导入失败', error.message || '无法解析时间线数据。', 'error');
    } finally {
      refs.timelineFileInput.value = '';
    }
  }

  function readLocalPrefs() {
    try {
      const raw = win.localStorage.getItem(LOCAL_PREFS_KEY);
      if (!raw) return null;
      const payload = JSON.parse(raw);
      return payload && typeof payload === 'object' ? payload : null;
    } catch (error) {
      console.warn('load local prefs failed', error);
      return null;
    }
  }

  function normalizePersistedSettings(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    return {
      baudRate: String(source.baudRate || state.settings.baudRate),
      dataBits: [7, 8].includes(Number(source.dataBits)) ? Number(source.dataBits) : state.settings.dataBits,
      stopBits: [1, 2].includes(Number(source.stopBits)) ? Number(source.stopBits) : state.settings.stopBits,
      parity: ['none', 'even', 'odd'].includes(source.parity) ? source.parity : state.settings.parity,
      onlyUsbCom: typeof source.onlyUsbCom === 'boolean' ? source.onlyUsbCom : state.settings.onlyUsbCom !== false,
      releaseSignalsOnBlur: Boolean(source.releaseSignalsOnBlur),
      flowControl: source.flowControl === 'hardware' ? 'hardware' : 'none',
      signalDtr: Boolean(source.signalDtr),
      signalRts: Boolean(source.signalRts),
      signalBreak: Boolean(source.signalBreak),
      autoReconnect: typeof source.autoReconnect === 'boolean' ? source.autoReconnect : state.settings.autoReconnect,
      rxDisplayMode: source.rxDisplayMode === 'hex' ? 'hex' : 'text',
      textEncoding: ['utf-8', 'ascii', 'latin1', 'utf-16le'].includes(source.textEncoding) ? source.textEncoding : state.settings.textEncoding,
      appendTimestamp: typeof source.appendTimestamp === 'boolean' ? source.appendTimestamp : state.settings.appendTimestamp,
      sendMode: source.sendMode === 'hex' ? 'hex' : 'ascii',
      newlineMode: ['r', 'n', 'rn'].includes(source.newlineMode) ? source.newlineMode : state.settings.newlineMode,
      appendNewline: typeof source.appendNewline === 'boolean' ? source.appendNewline : state.settings.appendNewline,
      mcpShare: typeof source.mcpShare === 'boolean' ? source.mcpShare : state.settings.mcpShare !== false,
      mcpAllowTx: typeof source.mcpAllowTx === 'boolean' ? source.mcpAllowTx : state.settings.mcpAllowTx !== false,
    };
  }

  function applyLocalPrefsSnapshot(snapshot) {
    if (!snapshot) return;
    ctx.restoringLocalPrefs = true;
    try {
      state.theme = (snapshot.theme === 'system' || snapshot.theme === 'dark' || snapshot.theme === 'light') ? snapshot.theme : state.theme;
      state.layoutExpanded = Boolean(snapshot.layout?.expanded);
      state.ui.sidebarCollapsed = Boolean(snapshot.layout?.sidebarCollapsed);
      state.ui.parserResultsExpanded = Boolean(snapshot.layout?.parserResultsExpanded);
      const savedSendExtensionHeight = Number(snapshot.layout?.sendExtensionHeight);
      state.ui.sendExtensionHeightOverride = Number.isFinite(savedSendExtensionHeight) && savedSendExtensionHeight > 0
        ? savedSendExtensionHeight
        : 0;
      state.settings = normalizePersistedSettings(snapshot.settings);

      if (snapshot.parser || Array.isArray(snapshot.charts)) {
        applyParserGraphStateSnapshot({
          mode: snapshot.parser?.mode,
          robot: snapshot.parser?.robot,
          text: snapshot.parser?.text,
          binary: snapshot.parser?.binary,
          charts: Array.isArray(snapshot.charts) ? snapshot.charts : [],
        });
      }

      state.modules.autoSendOpen = Boolean(snapshot.modules?.autoSendOpen);
      state.modules.conditionSendOpen = Boolean(snapshot.modules?.conditionSendOpen);
      state.modules.presetSendOpen = Boolean(snapshot.modules?.presetSendOpen);
      const receiveContentSchemaVersion = Number(snapshot.receiveContentSchemaVersion) || 0;

      const autoItems = Array.isArray(snapshot.autoSend?.queue) ? snapshot.autoSend.queue : [];
      state.autoSend.enabled = Boolean(snapshot.autoSend?.enabled);
      state.autoSend.intervalMs = Math.max(100, Number(snapshot.autoSend?.intervalMs) || state.autoSend.intervalMs);
      state.autoSend.queue = autoItems.map((item) => ({
        id: ctx.uid('queue'),
        enabled: item?.enabled !== false,
        payload: ctx.send.normalizePersistedSendContent(item?.payload || '', state.settings.sendMode),
      })).map((item, index) => ({
        ...item,
        payloadRawHex: sanitizeHexInputValue(autoItems[index]?.payloadRawHex || '')
          || (state.settings.sendMode === 'hex' ? sanitizeHexInputValue(item.payload) : ctx.send.textToRawHex(item.payload)),
      }));

      const rules = Array.isArray(snapshot.conditionSend?.rules) ? snapshot.conditionSend.rules : [];
      state.conditionSend.enabled = Boolean(snapshot.conditionSend?.enabled);
      state.conditionSend.rules = rules.map((rule) => ({
        id: ctx.uid('rule'),
        enabled: rule?.enabled !== false,
        pattern: ctx.send.normalizeSnapshotReceiveContent(rule?.pattern || '', state.settings.rxDisplayMode, receiveContentSchemaVersion),
        response: ctx.send.normalizePersistedSendContent(rule?.response || '', state.settings.sendMode),
      })).map((rule, index) => ({
        ...rule,
        patternRawHex: sanitizeHexInputValue(rules[index]?.patternRawHex || '')
          || (state.settings.rxDisplayMode === 'hex' ? sanitizeHexInputValue(rule.pattern) : ctx.send.textToRawHex(rule.pattern)),
        responseRawHex: sanitizeHexInputValue(rules[index]?.responseRawHex || '')
          || (state.settings.sendMode === 'hex' ? sanitizeHexInputValue(rule.response) : ctx.send.textToRawHex(rule.response)),
      }));

      const presets = Array.isArray(snapshot.presetSend?.items) ? snapshot.presetSend.items : [];
      state.presetSend.enabled = Boolean(snapshot.presetSend?.enabled);
      state.presetSend.items = presets.map((item) => ({
        id: ctx.uid('queue'),
        enabled: item?.enabled !== false,
        payload: ctx.send.normalizePersistedSendContent(item?.payload || '', state.settings.sendMode),
        expected: ctx.send.normalizeSnapshotReceiveContent(item?.expected || '', state.settings.rxDisplayMode, receiveContentSchemaVersion),
        description: String(item?.description || ''),
        shortcut: String(item?.shortcut || ''),
      })).map((item, index) => ({
        ...item,
        payloadRawHex: sanitizeHexInputValue(presets[index]?.payloadRawHex || '')
          || (state.settings.sendMode === 'hex' ? sanitizeHexInputValue(item.payload) : ctx.send.textToRawHex(item.payload)),
        expectedRawHex: sanitizeHexInputValue(presets[index]?.expectedRawHex || '')
          || (state.settings.rxDisplayMode === 'hex' ? sanitizeHexInputValue(item.expected) : ctx.send.textToRawHex(item.expected)),
      }));

      state.sendDraft.text = String(snapshot.sendDraft?.text || '');
      state.sendDraft.hex = sanitizeHexInputValue(snapshot.sendDraft?.hex || '');
    } finally {
      ctx.restoringLocalPrefs = false;
    }
  }

  function syncUserConfigControls() {
    if (refs.baudRate) refs.baudRate.value = state.settings.baudRate;
    if (refs.dataBits) refs.dataBits.value = String(state.settings.dataBits);
    if (refs.stopBits) refs.stopBits.value = String(state.settings.stopBits);
    if (refs.parity) refs.parity.value = state.settings.parity;
    if (refs.onlyUsbCom) refs.onlyUsbCom.checked = state.settings.onlyUsbCom !== false;
    if (refs.releaseOnBlur) refs.releaseOnBlur.checked = state.settings.releaseSignalsOnBlur;
    if (refs.flowControl) refs.flowControl.checked = state.settings.flowControl === 'hardware';
    if (refs.autoReconnect) refs.autoReconnect.checked = state.settings.autoReconnect;
    if (refs.signalDtr) refs.signalDtr.checked = state.settings.signalDtr;
    if (refs.signalRts) refs.signalRts.checked = state.settings.signalRts;
    if (refs.signalBreak) refs.signalBreak.checked = state.settings.signalBreak;
    if (refs.rxDisplayMode) refs.rxDisplayMode.checked = state.settings.rxDisplayMode === 'hex';
    if (refs.textEncoding) refs.textEncoding.value = state.settings.textEncoding;
    if (refs.appendTimestamp) refs.appendTimestamp.checked = state.settings.appendTimestamp;
    if (refs.sendMode) refs.sendMode.checked = state.settings.sendMode === 'hex';
    if (refs.newlineMode) refs.newlineMode.value = state.settings.newlineMode;
    if (refs.appendNewline) refs.appendNewline.checked = state.settings.appendNewline;
    if (refs.mcpBridgeShare) refs.mcpBridgeShare.checked = state.settings.mcpShare !== false;
    if (refs.mcpBridgeAllowTx) {
      refs.mcpBridgeAllowTx.checked = state.settings.mcpAllowTx !== false;
      refs.mcpBridgeAllowTx.disabled = state.settings.mcpShare === false;
    }
    if (refs.autoSendInterval) refs.autoSendInterval.value = String(state.autoSend.intervalMs);
    ctx.send.syncSendInputModeUI();
    syncParserInputs();
    ctx.ui.applyTheme();
    ctx.ui.applyLayout(false);
    ctx.ui.setAdvancedPanel();
    ctx.serial.updateSignalControlsUI();
    ctx.ui.updateParserModeUI();
    ctx.send.renderExtensionButtons();
    ctx.send.renderSendConfigLists('all');
    ctx.send.syncAutoSendRuntime();
    ctx.ui.syncCustomSelects(appEl);
    ctx.ui.disableSpellcheck(appEl);
  }

  function persistLocalPrefsNow() {
    if (ctx.restoringLocalPrefs) return;
    if (typeof localPrefsCancel === 'function') {
      localPrefsCancel();
      localPrefsCancel = null;
    }
    try {
      win.localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify(buildLocalPrefsSnapshot()));
    } catch (error) {
      console.warn('save local prefs failed', error);
    }
  }

  function scheduleLocalPrefsSave() {
    if (ctx.restoringLocalPrefs) return;
    if (typeof localPrefsCancel === 'function') {
      localPrefsCancel();
      localPrefsCancel = null;
    }
    localPrefsCancel = scope.setTimeout(() => {
      localPrefsCancel = null;
      persistLocalPrefsNow();
    }, LOCAL_PREFS_DEBOUNCE_MS);
  }

  function shouldPersistAfterEvent(event) {
    const target = event.target;
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest(
      '#layout-toggle-btn, #serial-mode-btn, #parser-mode-btn, '
      + '.config-panel, .parser-panel, .charts-panel, #send-panel, #chart-list',
    ));
  }

  function applyUserConfigSnapshot(snapshot, options = {}) {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new Error('invalid-config');
    }
    const { persist = true, reconfigureSerial = true } = options;
    ctx.send.stopAutoSendTimer();
    ctx.send.clearPresetExpectations();
    applyLocalPrefsSnapshot(snapshot);
    syncUserConfigControls();
    ctx.invalidateDerivedCaches();
    ctx.scheduleRefresh();
    if (reconfigureSerial) {
      ctx.serial.scheduleSerialOpenOptionsApply('serial-options-apply', { immediate: true });
      ctx.serial.applySerialSignalOutputs();
    }
    if (persist) {
      persistLocalPrefsNow();
      if (win.GitpolarAppearance && ['light', 'dark', 'system'].includes(state.theme)) {
        win.GitpolarAppearance.save({ colorMode: state.theme }).catch(() => {});
      }
    }
  }

  function readUserConfigFromPayload(payload) {
    if (!payload || payload.type !== 'SerialWebUserConfig' || Number(payload.version) !== 1 || !payload.userConfig) {
      throw new Error('invalid-config');
    }
    return payload.userConfig;
  }

  function syncUserConfigMenuUi() {
    const confirming = Boolean(state.ui.pendingConfigAction);
    refs.configMenuRow?.classList.toggle('hidden', confirming);
    refs.configMenuConfirmRow?.classList.toggle('hidden', !confirming);
  }

  function setPendingUserConfigAction(action = '') {
    state.ui.pendingConfigAction = action === 'paste' || action === 'reset' ? action : '';
    syncUserConfigMenuUi();
  }

  function buildDefaultUserConfigSnapshot() {
    const defaultSendRaw = ctx.send.textToRawHex('PING');
    const defaultAckRaw = ctx.send.textToRawHex('ACK');
    const defaultOkRaw = ctx.send.textToRawHex('OK');
    const defaultPongRaw = ctx.send.textToRawHex('PONG');
    return {
      appVersion: VERSION,
      receiveContentSchemaVersion: RECEIVE_CONTENT_SCHEMA_VERSION,
      savedAt: Date.now(),
      robotWorkspaceVersion: 1,
      theme: browserThemeQuery.matches ? 'dark' : 'light',
      layout: {
        expanded: true,
        sidebarCollapsed: false,
        parserResultsExpanded: false,
        sendExtensionHeight: 0,
      },
      settings: {
        baudRate: '115200',
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        onlyUsbCom: true,
        releaseSignalsOnBlur: false,
        flowControl: 'none',
        signalDtr: false,
        signalRts: false,
        signalBreak: false,
        autoReconnect: true,
        rxDisplayMode: 'text',
        textEncoding: 'utf-8',
        appendTimestamp: true,
        sendMode: 'ascii',
        newlineMode: 'rn',
        appendNewline: true,
        mcpShare: true,
        mcpAllowTx: true,
      },
      parser: {
        mode: 'robot',
        robot: { angleUnit: 'deg' },
        text: { rule: '' },
        binary: { rows: [] },
      },
      charts: [],
      modules: {
        autoSendOpen: false,
        conditionSendOpen: false,
        presetSendOpen: false,
      },
      autoSend: {
        enabled: false,
        intervalMs: 1000,
        queue: [{ enabled: true, payload: 'PING', payloadRawHex: defaultSendRaw }],
      },
      conditionSend: {
        enabled: false,
        rules: [{ enabled: true, pattern: 'OK', patternRawHex: defaultOkRaw, response: 'ACK', responseRawHex: defaultAckRaw }],
      },
      presetSend: {
        enabled: false,
        items: [{ enabled: true, payload: 'PING', payloadRawHex: defaultSendRaw, expected: 'PONG', expectedRawHex: defaultPongRaw, description: '' }],
      },
      sendDraft: {
        text: '',
        hex: '',
      },
    };
  }

  async function copyUserConfig() {
    const text = JSON.stringify(buildUserConfigExportPayload());
    const copied = await writeClipboardText(text, { win, doc, nav: win.navigator });
    if (!copied) {
      throw new Error('当前无法访问剪贴板。');
    }
    ctx.toast('已复制', '当前配置已写入剪贴板。', 'success');
  }

  async function pasteUserConfig() {
    try {
      const text = await win.navigator.clipboard.readText();
      const payload = JSON.parse(text);
      applyUserConfigSnapshot(readUserConfigFromPayload(payload));
      ctx.toast('已粘贴', '已从剪贴板载入当前配置。', 'success');
    } catch {
      ctx.toast('粘贴失败', '剪贴板中未检测到有效的配置。', 'warn');
    }
  }

  function clearPolarbear_SerialWebStoredUserData() {
    const explicitKeys = [LOCAL_PREFS_KEY, 'serialweb:version-modal-seen', 'wsl-layout'];
    const clearFromStorage = (storage) => {
      if (!storage) return;
      explicitKeys.forEach((key) => {
        try {
          storage.removeItem(key);
        } catch (error) {
          console.warn('clear stored key failed', key, error);
        }
      });
      try {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index);
          if (!key) continue;
          if (key.startsWith('serialweb:') || key.startsWith('wsl-')) {
            storage.removeItem(key);
          }
        }
      } catch (error) {
        console.warn('clear serialweb storage failed', error);
      }
    };
    clearFromStorage(win.localStorage);
    clearFromStorage(win.sessionStorage);
  }

  function resetRuntimeUserDataForDefaults() {
    state.session.startMs = Date.now();
    state.session.txBytes = 0;
    state.session.rxBytes = 0;
    state.session.rawChunks = [];
    state.session.liveEvents = [];
    state.recording.active = false;
    state.recording.startedAt = 0;
    state.recording.rawChunks = [];
    state.timelines = [];
    state.activeTimelineId = 'realtime';
    state.playback.playing = false;
    state.playback.positionMs = 0;
    state.playback.lastTick = 0;
    state.ui.timelineExportOpenId = null;
    state.ui.timelinePickerSignature = '';
    refs.timelineRibbonShell?.classList.remove('picker-open');
    ctx.rx.resetRealtimeFreezeState(true);
    ctx.invalidateDerivedCaches();
  }

  async function resetUserConfigToDefaults() {
    try {
      clearPolarbear_SerialWebStoredUserData();
    } catch (error) {
      console.warn('clear user config failed', error);
    }
    try {
      if (state.serial.connected || state.serial.port || state.serial.reader || state.serial.writer) {
        await ctx.serial.disconnectSerial('manual', { awaitCleanup: true });
      }
    } catch (error) {
      console.warn('disconnect before reset failed', error);
    }
    ctx.send.stopAutoSendTimer();
    ctx.send.clearPresetExpectations();
    ctx.serial.resetSerialRuntimeStateForDefaults();
    resetRuntimeUserDataForDefaults();
    applyUserConfigSnapshot(buildDefaultUserConfigSnapshot(), { persist: true, reconfigureSerial: false });
    refs.systemMenu?.classList.remove('open');
    ctx.ui.syncOverlayBackdropState();
    ctx.ui.renderTimelineSelect();
    ctx.toast('已还原', '已恢复默认配置，仅保留示例项。', 'success');
  }

  return {
    downloadFile,
    getIndexDownloadUrl,
    handleVersionHeroAction,
    downloadLocalIndexHtml,
    normalizeBinarySchemaRowFromConfig,
    snapshotParserGraphState,
    snapshotChartConfig,
    hydrateChartFromConfig,
    syncParserInputs,
    applyParserGraphStateSnapshot,
    buildLocalPrefsSnapshot,
    snapshotTimelineGraphConfig,
    applyTimelineGraphConfig,
    buildTimelineExportPayload,
    buildUserConfigExportPayload,
    buildTimelineFromImportedPayload,
    exportTimeline,
    buildDerivedExportRuntimeForTimeline,
    buildAnalysisExportTable,
    exportAnalysisResults,
    importTimelineFromFile,
    readLocalPrefs,
    normalizePersistedSettings,
    applyLocalPrefsSnapshot,
    syncUserConfigControls,
    persistLocalPrefsNow,
    scheduleLocalPrefsSave,
    shouldPersistAfterEvent,
    applyUserConfigSnapshot,
    readUserConfigFromPayload,
    syncUserConfigMenuUi,
    setPendingUserConfigAction,
    buildDefaultUserConfigSnapshot,
    copyUserConfig,
    pasteUserConfig,
    clearPolarbear_SerialWebStoredUserData,
    resetRuntimeUserDataForDefaults,
    resetUserConfigToDefaults,
  };
}
