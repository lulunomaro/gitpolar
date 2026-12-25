/**
 * Centralized state factory, DOM reference collector, lifecycle scope container,
 * dirty-render scheduler, and toast notifications for the Web Serial workbench.
 */

import { createScope } from '../../ui/core/lifecycle.js';
import { VERSION } from './constants.js';
import { escapeHtml } from './encoding.js';

export function isWebSerialApiAvailable(nav = globalThis.navigator) {
  return Boolean(
    nav?.serial
    && typeof nav.serial.requestPort === 'function'
    && typeof nav.serial.getPorts === 'function'
  );
}

export function collectRefs(doc = globalThis.document) {
  return {
    topbar: doc.getElementById('app-topbar'),
    extensionPanel: doc.getElementById('extension-panel'),
    onlyUsbCom: doc.getElementById('only-usb-com'),
    serialModeBtn: doc.getElementById('serial-mode-btn'),
    parserModeBtn: doc.getElementById('parser-mode-btn'),
    statusPill: doc.querySelector('.status-pill'),
    logoModeSwitch: doc.getElementById('logo-mode-switch'),
    serialStatusDot: doc.getElementById('serial-status-dot'),
    serialStatusText: doc.getElementById('serial-status-text'),
    themeGroup: doc.getElementById('menu-theme-group'),
    themeOpts: doc.querySelectorAll('#menu-theme-group .menu-theme-opt'),
    timelineSelect: doc.getElementById('timeline-select'),
    stopRecordBtn: doc.getElementById('stop-record-btn'),
    timelinePickerBtn: doc.getElementById('timeline-picker-btn'),
    timelinePickerPanel: doc.getElementById('timeline-picker-panel'),
    timelineLabel: doc.getElementById('timeline-label'),
    timelineStamp: doc.getElementById('timeline-stamp'),
    timelineRibbonShell: doc.getElementById('timeline-ribbon-shell'),
    timelineHistoryStrip: doc.getElementById('timeline-history-strip'),
    timelineLiveIndicator: doc.getElementById('timeline-live-indicator'),
    timelineFreezeHub: doc.getElementById('timeline-freeze-hub'),
    timelineFreezeBtn: doc.getElementById('timeline-freeze-btn'),
    timelineFreezeIcon: doc.getElementById('timeline-freeze-icon'),
    timelineSlider: doc.getElementById('timeline-slider'),
    timelineProgress: doc.getElementById('timeline-progress'),
    systemMenuBtn: doc.getElementById('system-menu-btn'),
    systemMenu: doc.getElementById('system-menu'),
    configMenuRow: doc.getElementById('config-menu-row'),
    configMenuConfirmRow: doc.getElementById('config-menu-confirm-row'),
    copyUserConfigBtn: doc.getElementById('copy-user-config-btn'),
    pasteUserConfigBtn: doc.getElementById('paste-user-config-btn'),
    resetUserConfigBtn: doc.getElementById('reset-user-config-btn'),
    confirmUserConfigBtn: doc.getElementById('confirm-user-config-btn'),
    cancelUserConfigBtn: doc.getElementById('cancel-user-config-btn'),
    downloadLocalLink: doc.getElementById('download-local-link'),
    downloadLocalLinkHero: doc.getElementById('download-local-link-hero'),
    versionHeroActionWrap: doc.getElementById('version-hero-action-wrap'),
    versionInfoBtn: doc.getElementById('version-info-btn'),
    runtimeModeLabel: doc.getElementById('runtime-mode-label'),
    onlineModeChip: doc.getElementById('online-mode-chip'),
    versionModalBackdrop: doc.getElementById('version-modal-backdrop'),
    versionModalClose: doc.getElementById('version-modal-close'),
    versionModalTitle: doc.getElementById('version-modal-title'),
    versionCurrentLabel: doc.getElementById('version-current-label'),
    connectBtn: doc.getElementById('connect-btn'),
    baudRate: doc.getElementById('baud-rate'),
    baudRateAnchor: doc.getElementById('baud-rate-anchor'),
    baudRatePresetBtn: doc.getElementById('baud-rate-preset-btn'),
    baudRatePresetMenu: doc.getElementById('baud-rate-preset-menu'),
    dataBits: doc.getElementById('data-bits'),
    stopBits: doc.getElementById('stop-bits'),
    parity: doc.getElementById('parity'),
    releaseOnBlur: doc.getElementById('release-on-blur'),
    releaseOnBlurChip: doc.getElementById('release-on-blur-chip'),
    flowControl: doc.getElementById('flow-control'),
    flowControlChip: doc.getElementById('flow-control-chip'),
    autoReconnect: doc.getElementById('auto-reconnect'),
    deviceVid: doc.getElementById('device-vid'),
    devicePid: doc.getElementById('device-pid'),
    signalDtr: doc.getElementById('signal-dtr'),
    signalRts: doc.getElementById('signal-rts'),
    signalBreak: doc.getElementById('signal-break'),
    signalDtrChip: doc.getElementById('signal-dtr-chip'),
    signalRtsChip: doc.getElementById('signal-rts-chip'),
    signalBreakChip: doc.getElementById('signal-break-chip'),
    signalCtsReadout: doc.getElementById('signal-cts-readout'),
    signalDsrReadout: doc.getElementById('signal-dsr-readout'),
    signalDcdReadout: doc.getElementById('signal-dcd-readout'),
    signalRiReadout: doc.getElementById('signal-ri-readout'),
    signalCtsValue: doc.getElementById('signal-cts-value'),
    signalDsrValue: doc.getElementById('signal-dsr-value'),
    signalDcdValue: doc.getElementById('signal-dcd-value'),
    signalRiValue: doc.getElementById('signal-ri-value'),
    mcpBridgeField: doc.getElementById('mcp-bridge-field'),
    mcpBridgeShare: doc.getElementById('mcp-bridge-share'),
    mcpBridgeAllowTx: doc.getElementById('mcp-bridge-allow-tx'),
    advancedPanel: doc.getElementById('advanced-panel'),
    rxDisplayMode: doc.getElementById('rx-display-mode'),
    textEncoding: doc.getElementById('text-encoding'),
    appendTimestamp: doc.getElementById('append-timestamp'),
    sendMode: doc.getElementById('send-mode'),
    newlineMode: doc.getElementById('newline-mode'),
    appendNewline: doc.getElementById('append-newline'),
    layoutToggleBtn: doc.getElementById('layout-toggle-btn'),
    layoutToggleLabel: doc.getElementById('layout-toggle-label'),
    leftColumn: doc.querySelector('.left-column'),
    rightColumn: doc.querySelector('.right-column'),
    expandedLeftTop: doc.querySelector('.expanded-left-top'),
    configPanel: doc.querySelector('.config-panel'),
    parserPanel: doc.querySelector('.parser-panel'),
    chartsPanel: doc.querySelector('.charts-panel'),
    monitorPanel: doc.querySelector('.monitor-panel'),
    mobileConfigBackdrop: doc.getElementById('mobile-config-backdrop'),
    protocolMode: doc.getElementById('protocol-mode'),
    robotDashboard: doc.getElementById('robot-dashboard'),
    robotAngleUnit: doc.getElementById('robot-angle-unit'),
    robotImuStatus: doc.getElementById('robot-imu-status'),
    robotImuValues: doc.getElementById('robot-imu-values'),
    robotPacketGrid: doc.getElementById('robot-packet-grid'),
    parserResultsLabel: doc.getElementById('parser-results-label'),
    robotProtocolStatus: doc.getElementById('robot-protocol-status'),
    robotAttitudeCanvas: doc.getElementById('robot-attitude-canvas'),
    textParserPane: doc.getElementById('text-parser-pane'),
    binaryParserPane: doc.getElementById('binary-parser-pane'),
    parserModeSwitch: doc.querySelector('.parser-mode-switch'),
    textRuleOverlay: doc.getElementById('text-rule-overlay'),
    textParseRule: doc.getElementById('text-parse-rule'),
    addBinaryRowBtn: doc.getElementById('add-binary-row-btn'),
    binarySchemaList: doc.getElementById('binary-schema-list'),
    applyRecommendedRuleBtn: doc.getElementById('apply-recommended-rule-btn'),
    toggleParserResultsBtn: doc.getElementById('toggle-parser-results-btn'),
    parserPreview: doc.getElementById('parser-preview'),
    addTimeChartBtn: doc.getElementById('add-time-chart-btn'),
    addFftChartBtn: doc.getElementById('add-fft-chart-btn'),
    addBarChartBtn: doc.getElementById('add-bar-chart-btn'),
    clearChartsBtn: doc.getElementById('clear-charts-btn'),
    chartList: doc.getElementById('chart-list'),
    monitorMetaMode: doc.getElementById('monitor-meta-mode'),
    monitorMetaTx: doc.getElementById('monitor-meta-tx'),
    monitorMetaRx: doc.getElementById('monitor-meta-rx'),
    clearLiveLogBtn: doc.getElementById('clear-live-log-btn'),
    terminalJumpBtn: doc.getElementById('terminal-jump-btn'),
    terminal: doc.getElementById('terminal'),
    sendPanel: doc.getElementById('send-panel'),
    sendResizeHandle: doc.getElementById('send-resize-handle'),
    sendExtensionShell: doc.getElementById('send-extension-shell'),
    sendManualPanel: doc.getElementById('send-manual-panel'),
    sendInput: doc.getElementById('send-input'),
    sendNowBtn: doc.getElementById('send-now-btn'),
    autoSendTile: doc.getElementById('auto-send-tile'),
    conditionSendTile: doc.getElementById('condition-send-tile'),
    presetSendTile: doc.getElementById('preset-send-tile'),
    toggleAutoSendBtn: doc.getElementById('toggle-auto-send-btn'),
    toggleAutoSendEnableBtn: doc.getElementById('toggle-auto-send-enable-btn'),
    toggleConditionSendBtn: doc.getElementById('toggle-condition-send-btn'),
    toggleConditionSendEnableBtn: doc.getElementById('toggle-condition-send-enable-btn'),
    togglePresetSendBtn: doc.getElementById('toggle-preset-send-btn'),
    togglePresetSendEnableBtn: doc.getElementById('toggle-preset-send-enable-btn'),
    autoSendModule: doc.getElementById('auto-send-module'),
    conditionSendModule: doc.getElementById('condition-send-module'),
    presetSendModule: doc.getElementById('preset-send-module'),
    autoSendSwitch: doc.getElementById('auto-send-switch'),
    conditionSendSwitch: doc.getElementById('condition-send-switch'),
    presetSendSwitch: doc.getElementById('preset-send-switch'),
    autoSendInterval: doc.getElementById('auto-send-interval'),
    addAutoItemBtn: doc.getElementById('add-auto-item-btn'),
    autoSendQueue: doc.getElementById('auto-send-queue'),
    addConditionRuleBtn: doc.getElementById('add-condition-rule-btn'),
    conditionRuleList: doc.getElementById('condition-rule-list'),
    addPresetItemBtn: doc.getElementById('add-preset-item-btn'),
    presetSendList: doc.getElementById('preset-send-list'),
    timelineFileInput: doc.getElementById('timeline-file-input'),
    toastLayer: doc.getElementById('toast-layer'),
  };
}

export function createInitialState({ initialSavedTheme = 'system', supported = false, doc = globalThis.document } = {}) {
  return {
    version: VERSION,
    theme: initialSavedTheme,
    layoutExpanded: true,
    parserMode: 'robot',
    serial: {
      supported,
      connected: false,
      port: null,
      portHint: null,
      portInfoHint: null,
      disconnectedPortRef: null,
      reader: null,
      writer: null,
      disconnecting: false,
      reconnectTask: null,
      reconnectWakeResolve: null,
      reconnectSession: 0,
      reconnectCandidate: null,
      reconnectPending: false,
      reconnectWanted: false,
      reconnectPhase: 'idle',
      reconnectReason: 'none',
      reconnectFailureKind: '',
      reconnectFailureDetail: '',
      reconnectNoticeShown: false,
      reconnectSince: 0,
      reconnectResumeElapsedMs: 0,
      activeOpenSignature: '',
      pendingOpenSignature: '',
      reconfigureCancel: null,
      reconfigureTask: null,
      reconfigureQueued: false,
      signalPollStop: null,
      connectHintCancel: null,
      sendBusy: false,
      sendInFlight: Promise.resolve(),
      keepReading: false,
      connectedAt: 0,
      activeFlowControl: 'none',
      blurReleaseElapsedMs: 0,
      blurReleaseActive: false,
      connectionEpoch: 0,
      rxActiveEvent: null,
      pendingCR: false,
      pendingRxBytes: null,
      deviceInfo: {
        vid: '-',
        pid: '-',
        description: '浏览器未提供',
        online: '离线',
      },
      signalInputs: {
        cts: null,
        dsr: null,
        dcd: null,
        ri: null,
      },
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
    sendDraft: {
      text: '',
      hex: '',
    },
    session: {
      startMs: Date.now(),
      txBytes: 0,
      rxBytes: 0,
      rawChunks: [],
      liveEvents: [],
    },
    recording: {
      active: false,
      startedAt: 0,
      rawChunks: [],
    },
    timelines: [],
    activeTimelineId: 'realtime',
    playback: {
      playing: false,
      positionMs: 0,
      lastTick: 0,
    },
    parser: {
      robotUnit: 'deg',
      textRule: '',
      binarySchema: [],
    },
    derived: {
      availableFields: [],
      recommendedRule: '',
      autoDetectHint: '',
      numericSeries: {},
      chartSeries: {},
      chartIntervalMs: 1,
      resultCards: [],
    },
    derivedRuntime: {
      viewSignature: '',
      parserSignature: '',
      mode: 'text',
      sourceKind: 'realtime',
      lastRealtimeRawChunkIndex: 0,
      textBaseTimestamp: 0,
      binaryBaseTimestamp: 0,
      numericSeries: {},
      chartFrameCount: 0,
      chartFrameFirstTimestamp: 0,
      chartFrameLastTimestamp: 0,
      chartBatchTimestamp: 0,
      chartBatchFrameCount: 0,
      chartIntervalAccumMs: 0,
      chartIntervalAccumFrames: 0,
      chartFrameIntervalMs: 0,
      successfulFrames: [],
      fieldTypes: new Map(),
      latestCards: [],
      binaryRemainders: { rx: [], tx: [] },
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
      queue: [],
      stopTimer: null,
      nextIndex: 0,
    },
    conditionSend: {
      enabled: false,
      rules: [],
    },
    presetSend: {
      enabled: false,
      items: [],
      pendingExpectations: [],
    },
    ui: {
      pendingRefresh: false,
      pendingRefreshFrame: 0,
      clockTimerStop: null,
      binarySchemaReparseCancel: null,
      dirty: {
        status: true,
        timelineSelect: true,
        stats: true,
        timelineBar: true,
        derived: true,
        monitor: true,
        extensionButtons: true,
        extensionPanel: true,
        extensionHeights: true,
        charts: true,
      },
      activeViewCache: {
        signature: '',
        timeline: null,
        events: [],
        rawChunks: [],
        range: { startTs: 0, endTs: 0, durationMs: 1 },
      },
      frozenRealtimeView: null,
      liveFreezeMode: 'none',
      liveFreezeHoverSuppressed: false,
      chartRenderSignature: '',
      chartPaintPending: false,
      chartPaintForce: false,
      timelinePickerSignature: '',
      timelineExportOpenId: null,
      chartPickerOpenId: '',
      pendingConfigAction: '',
      terminalAtBottom: true,
      windowFocused: Boolean(doc?.hasFocus?.()),
      textRuleGhostVisible: false,
      connectHintUntil: 0,
      connectHintText: '',
      connectHintKind: 'default',
      compactSingle: false,
      compactConfigOpen: false,
      sidebarCollapsed: false,
      parserResultsExpanded: false,
      parserResultsCanExpand: false,
      chartDrag: null,
      sendExtensionHeightOverride: 0,
      sendExtensionResize: null,
      modePulse: {
        auto: { until: 0, tone: 'success', rafId: 0, cancelTimer: null },
        condition: { until: 0, tone: 'success', rafId: 0, cancelTimer: null },
        preset: { until: 0, tone: 'success', rafId: 0, cancelTimer: null },
      },
      parserRecommendPromptRule: '',
      parserRecommendPromptConnectionEpoch: -1,
    },
  };
}

export function createSerialContext({
  doc = globalThis.document,
  win = globalThis.window,
  usbComPortFilters = [],
} = {}) {
  const appEl = doc.getElementById('serialweb-root') || doc.body;
  const refs = collectRefs(doc);
  const browserThemeQuery = win.matchMedia('(prefers-color-scheme: dark)');
  const initialPrefsTheme = win.__serialWebInitialPrefs?.theme;
  const initialSavedTheme = (initialPrefsTheme === 'system' || initialPrefsTheme === 'dark' || initialPrefsTheme === 'light')
    ? initialPrefsTheme
    : 'system';
  const state = createInitialState({
    initialSavedTheme,
    supported: isWebSerialApiAvailable(win.navigator),
    doc,
  });
  const scope = createScope({ doc });

  const counters = {
    event: 0,
    chart: 0,
    queue: 0,
    rule: 0,
    schema: 0,
    timeline: 0,
  };

  let restoringLocalPrefs = false;

  const ctx = {
    doc,
    win,
    appEl,
    refs,
    browserThemeQuery,
    state,
    scope,
    usbComPortFilters,
    counters,
    rx: null,
    serial: null,
    charts: null,
    send: null,
    storage: null,
    ui: null,
    mcp: null,
    online: null,

    get restoringLocalPrefs() {
      return restoringLocalPrefs;
    },
    set restoringLocalPrefs(value) {
      restoringLocalPrefs = Boolean(value);
    },

    uid(prefix) {
      if (prefix === 'evt') return `${prefix}-${++counters.event}`;
      if (prefix === 'chart') return `${prefix}-${++counters.chart}`;
      if (prefix === 'queue') return `${prefix}-${++counters.queue}`;
      if (prefix === 'rule') return `${prefix}-${++counters.rule}`;
      if (prefix === 'schema') return `${prefix}-${++counters.schema}`;
      return `${prefix}-${++counters.timeline}`;
    },

    getParserSignature() {
      if (state.parserMode === 'robot') return 'robot|standardrobot-v1';
      return state.parserMode === 'text'
        ? `text|${state.parser.textRule || ''}|${state.settings.textEncoding || ''}`
        : `binary|${JSON.stringify((state.parser.binarySchema || []).map((row) => ({
            kind: row.kind,
            value: row.value,
            dataType: row.dataType,
            name: row.name,
            nameAuto: Boolean(row.nameAuto),
          })))}|${state.settings.textEncoding || ''}`;
    },

    createDerivedRuntimeSeed(mode = state.parserMode, sourceKind = 'timeline') {
      return {
        viewSignature: '',
        parserSignature: ctx.getParserSignature(),
        mode,
        sourceKind,
        lastRealtimeRawChunkIndex: 0,
        textBaseTimestamp: 0,
        binaryBaseTimestamp: 0,
        numericSeries: {},
        chartFrameCount: 0,
        chartFrameFirstTimestamp: 0,
        chartFrameLastTimestamp: 0,
        chartBatchTimestamp: 0,
        chartBatchFrameCount: 0,
        chartIntervalAccumMs: 0,
        chartIntervalAccumFrames: 0,
        chartFrameIntervalMs: 0,
        successfulFrames: [],
        fieldTypes: new Map(),
        latestCards: [],
        textNameWindow: [],
        stableTextNames: new Set(),
        binaryRemainders: { rx: [], tx: [] },
      };
    },

    resetDerivedRuntime() {
      state.derivedRuntime = ctx.createDerivedRuntimeSeed(
        state.parserMode,
        state.activeTimelineId === 'realtime' ? 'realtime' : 'timeline',
      );
      return state.derivedRuntime;
    },

    invalidateDerivedCaches() {
      ctx.resetDerivedRuntime();
      state.ui.activeViewCache.signature = '';
      state.ui.chartRenderSignature = '';
      if (refs.chartList) delete refs.chartList.dataset.rendered;
      state.charts.forEach((chart) => {
        chart.fftCache = {};
        chart.pausedData = null;
        chart.cursorMode = false;
        chart.scopeCursors = [];
        chart.scopeHover = null;
        chart.scopeSeries = null;
        chart.timeAnchor = null;
      });
    },

    invalidateDerivedDataCaches() {
      ctx.resetDerivedRuntime();
      state.ui.activeViewCache.signature = '';
      state.charts.forEach((chart) => {
        chart.fftCache = {};
      });
    },

    markUiDirty(next = null) {
      const dirty = state.ui.dirty;
      if (!next) {
        Object.keys(dirty).forEach((key) => { dirty[key] = true; });
        return;
      }
      Object.entries(next).forEach(([key, value]) => {
        if (key in dirty && value) dirty[key] = true;
      });
    },

    scheduleRefresh(nextDirty = null) {
      ctx.markUiDirty(nextDirty);
      if (state.ui.pendingRefresh || scope.disposed) return;
      state.ui.pendingRefresh = true;
      state.ui.pendingRefreshFrame = win.requestAnimationFrame(() => {
        state.ui.pendingRefresh = false;
        state.ui.pendingRefreshFrame = 0;
        ctx.ui?.renderDirty();
      });
    },

    hasDynamicClockUi() {
      return Boolean(
        state.serial.connected
        || state.serial.blurReleaseActive
        || state.serial.reconnectPhase === 'trying'
        || state.recording.active
        || state.activeTimelineId === 'realtime',
      );
    },

    ensureUiClockTimer() {
      if (state.ui.clockTimerStop) return;
      state.ui.clockTimerStop = scope.setInterval(() => {
        if (!ctx.hasDynamicClockUi()) return;
        ctx.scheduleRefresh({
          status: true,
          stats: true,
          timelineBar: true,
        });
      }, 250);
    },

    toast(title, body, kind = 'success', actions = [], options = {}) {
      if (!refs.toastLayer) return;
      const toastKey = String(options.key || `${kind}::${title}::${body}`);
      let item = Array.from(refs.toastLayer.querySelectorAll('.toast')).find((node) => node._toastKey === toastKey) || null;
      if (!item) {
        item = doc.createElement('div');
        refs.toastLayer.appendChild(item);
      } else {
        refs.toastLayer.appendChild(item);
      }
      item._toastKey = toastKey;
      item.className = `toast ${kind}`;
      const actionsHtml = actions.length
        ? `<div class="toast-actions">${actions.map((action, index) => `<button class="toast-action-btn ${escapeHtml(action.kind || '')}" type="button" data-toast-action="${index}">${escapeHtml(action.label)}</button>`).join('')}</div>`
        : '';
      item.innerHTML = `<div class="toast-head"><div class="toast-title">${escapeHtml(title)}</div><button class="toast-close" type="button" aria-label="关闭提示">×</button></div><div class="toast-body">${escapeHtml(body)}</div>${actionsHtml}`;
      const close = () => {
        if (typeof item._toastTimerCancel === 'function') {
          item._toastTimerCancel();
          item._toastTimerCancel = null;
        }
        item.remove();
      };
      item.querySelector('.toast-close')?.addEventListener('click', close);
      item.querySelectorAll('[data-toast-action]').forEach((button) => {
        button.addEventListener('click', () => {
          const action = actions[Number(button.getAttribute('data-toast-action'))];
          if (action?.onClick) action.onClick();
          if (!action?.keepOpen) close();
        });
      });
      if (typeof item._toastTimerCancel === 'function') {
        item._toastTimerCancel();
      }
      item._toastTimerCancel = scope.setTimeout(close, 10000);
    },
  };

  scope.add(() => {
    if (state.ui.pendingRefreshFrame) {
      win.cancelAnimationFrame(state.ui.pendingRefreshFrame);
      state.ui.pendingRefreshFrame = 0;
    }
    state.ui.pendingRefresh = false;
    state.ui.clockTimerStop = null;
  });

  return ctx;
}
