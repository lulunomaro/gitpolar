/*
 * standrobot串口 — gitpolar 前端集成适配版（修改日期：2026-12-04）
 * 基于 Polarbear_SerialWeb (https://github.com/zici233/Polarbear_SerialWeb) 与 Conductance-lab / SerialWeb 修改，遵循 GNU AGPL v3.0 许可发布。
 * StandardRobot++ 串口帧与调试协议参考 Serial_Port_Assistant (MIT)。完整对应源码可通过页面菜单「下载单文件离线版」(/serial/offline.html) 获取。
 */
    (() => {
      const VERSION = '2.1';
      const MAX_DERIVED_LOG_LINES = 320;
      const SERIAL_BUFFER_SIZE = 65536;
      const PRESET_EXPECTATION_TIMEOUT_MS = 1800;
      const PLAYER_STEP_MS = 250;
      const PLAYER_FAST_STEP_MS = 1000;
      const HIGH_RES_TIME_EPOCH_MS = (typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin))
        ? performance.timeOrigin
        : (Date.now() - (typeof performance !== 'undefined' ? performance.now() : 0));
      const MAX_CHART_HISTORY_MS = 60000;
      const MAX_ROBOT_RX_HISTORY_BYTES = 4 * 1024 * 1024;
      const MAX_TIME_CHART_HISTORY_MS = 30000;
      const MAX_CHART_POINTS = 180000;
      const MAX_CHART_RENDER_POINTS = 6000;
      const MAX_LIVE_EVENT_TOTAL_CHARS = 8192;
      const MAX_RX_OPEN_EVENT_BYTES = 2048;
      const MAX_RX_OPEN_EVENT_TEXT_CHARS = 2048;
      const LOCAL_PREFS_KEY = 'serialweb:prefs';
      const LOCAL_PREFS_DEBOUNCE_MS = 500;
      const RECEIVE_CONTENT_SCHEMA_VERSION = 1;
      const SERIAL_RECONFIGURE_DEBOUNCE_MS = 420;
      const SEND_EXTENSION_DEFAULT_HEIGHT = 252;
      const SEND_EXTENSION_MIN_HEIGHT = 120;
      const SEND_MONITOR_MIN_HEIGHT = 150;
      const DOWNLOAD_HTML_FILENAME = 'standrobot串口离线版.html';
      const CHART_ZOOM_MIN = 0.02;
      const CHART_ZOOM_MAX = 240;
      const MODE_PULSE_MS = 500;
      const CHART_COLORS = ['#1d7af2', '#0e9f6e', '#d97706', '#c2410c', '#8b5cf6', '#ef4444', '#14b8a6', '#ec4899'];
      const CHART_COLOR_NAMES = ['蓝色', '绿色', '黄色', '橙色', '紫色', '红色', '青色', '粉色'];
      const TIMELINE_BIN_MAGIC = new Uint8Array([0x57, 0x53, 0x4c, 0x42, 0x49, 0x4e, 0x31, 0x00]);
      const USB_COM_VENDOR_IDS = [
        0x0483, // STMicroelectronics (DJI C板 STM32F407 / 达妙 DM板 STM32H723 / ST-LINK VCP)
        0x1A86, // WCH 沁恒 (CH340 / CH341 / CH342 / CH343 / CH344 / CH347 / CH9102 / CH32V)
        0x4348, // WinChipHead 沁恒旧版 CH340/CH341
        0x10C4, // Silicon Labs (CP2102 / CP2104 / CP2105 / CP2108 / CP2102N)
        0x0403, // FTDI (FT232R / FT232H / FT2232 / FT4232 / FT231X)
        0x303A, // Espressif (ESP32-S2/S3/C3/C6/H2/P4 USB Serial & Horco CMSIS-DAP v2)
        0x067B, // Prolific (PL2303 / PL2303HX / PL2303TA / PL2303GC)
        0x0D28, // ARM / DAPLink / CMSIS-DAP Virtual COM Port
        0xC251, // Keil / ARM CMSIS-DAP / ULINK CDC
        0x1366, // SEGGER J-Link CDC UART
        0x28E9, // GigaDevice 兆易创新 GD32 USB CDC & GD-Link
        0x2E3C, // Artery 雅特力 AT32 USB CDC & AT-Link
        0x34B7, // MindMotion 灵动微 / Geeklink CMSIS-DAP
        0x2F81, // HPMicro 先楫半导体 USB CDC
        0x2E8A, // Raspberry Pi RP2040 / RP2350 CDC & Debugprobe
        0x2341, 0x2A03, // Arduino
        0x239A, // Adafruit
        0x1B4F, // SparkFun
        0x16C0, // PJRC Teensy / VOTI USB CDC
        0x04D8, 0x03EB, // Microchip / Atmel MCP2200 / MCP2221 / SAM / EDBG
        0x1FC9, 0x15A2, // NXP / Freescale MCU-Link / LPC-Link2 / i.MX RT CDC
        0x0451, 0x1CBE, // Texas Instruments XDS110 / MSP430 / Tiva CDC
        0x04B4, 0x058B, // Cypress / Infineon KitProg3 / USB-Serial
        0x1915, // Nordic nRF USB CDC
        0x04E2, // MaxLinear / Exar XR21B1411 / XR21V1410
        0x0557, // ATEN UC232A
        0x9710, // MosChip USB-Serial
        0x04D9, // Holtek USB-UART
        0x1D50, // OpenMoko / Black Magic Probe / CANable CDC
        0x0525, 0x1D6B, // Linux USB Gadget Serial (Jetson / RK3588 / RDK / OrangePi)
        0x1209  // pid.codes open-source USB CDC
      ];
      const USB_COM_PORT_FILTERS = USB_COM_VENDOR_IDS.map((usbVendorId) => ({ usbVendorId }));
      const appEl = document.getElementById('serialweb-root') || document.body;

      const refs = {
        topbar: document.getElementById('app-topbar'),
        extensionPanel: document.getElementById('extension-panel'),
        onlyUsbCom: document.getElementById('only-usb-com'),
        serialModeBtn: document.getElementById('serial-mode-btn'),
        parserModeBtn: document.getElementById('parser-mode-btn'),
        statusPill: document.querySelector('.status-pill'),
        logoModeSwitch: document.getElementById('logo-mode-switch'),
        serialStatusDot: document.getElementById('serial-status-dot'),
        serialStatusText: document.getElementById('serial-status-text'),
        themeGroup: document.getElementById('menu-theme-group'),
        themeOpts: document.querySelectorAll('#menu-theme-group .menu-theme-opt'),
        timelineSelect: document.getElementById('timeline-select'),
        stopRecordBtn: document.getElementById('stop-record-btn'),
        timelinePickerBtn: document.getElementById('timeline-picker-btn'),
        timelinePickerPanel: document.getElementById('timeline-picker-panel'),
        timelineLabel: document.getElementById('timeline-label'),
        timelineStamp: document.getElementById('timeline-stamp'),
        timelineRibbonShell: document.getElementById('timeline-ribbon-shell'),
        timelineHistoryStrip: document.getElementById('timeline-history-strip'),
        timelineLiveIndicator: document.getElementById('timeline-live-indicator'),
        timelineFreezeHub: document.getElementById('timeline-freeze-hub'),
        timelineFreezeBtn: document.getElementById('timeline-freeze-btn'),
        timelineFreezeIcon: document.getElementById('timeline-freeze-icon'),
        timelineSlider: document.getElementById('timeline-slider'),
        timelineProgress: document.getElementById('timeline-progress'),
        systemMenuBtn: document.getElementById('system-menu-btn'),
        systemMenu: document.getElementById('system-menu'),
        configMenuRow: document.getElementById('config-menu-row'),
        configMenuConfirmRow: document.getElementById('config-menu-confirm-row'),
        copyUserConfigBtn: document.getElementById('copy-user-config-btn'),
        pasteUserConfigBtn: document.getElementById('paste-user-config-btn'),
        resetUserConfigBtn: document.getElementById('reset-user-config-btn'),
        confirmUserConfigBtn: document.getElementById('confirm-user-config-btn'),
        cancelUserConfigBtn: document.getElementById('cancel-user-config-btn'),
        downloadLocalLink: document.getElementById('download-local-link'),
        downloadLocalLinkHero: document.getElementById('download-local-link-hero'),
        versionHeroActionWrap: document.getElementById('version-hero-action-wrap'),
        versionInfoBtn: document.getElementById('version-info-btn'),
        runtimeModeLabel: document.getElementById('runtime-mode-label'),
        onlineModeChip: document.getElementById('online-mode-chip'),
        versionModalBackdrop: document.getElementById('version-modal-backdrop'),
        versionModalClose: document.getElementById('version-modal-close'),
        versionModalTitle: document.getElementById('version-modal-title'),
        versionCurrentLabel: document.getElementById('version-current-label'),
        connectBtn: document.getElementById('connect-btn'),
        baudRate: document.getElementById('baud-rate'),
        baudRateAnchor: document.getElementById('baud-rate-anchor'),
        baudRatePresetBtn: document.getElementById('baud-rate-preset-btn'),
        baudRatePresetMenu: document.getElementById('baud-rate-preset-menu'),
        dataBits: document.getElementById('data-bits'),
        stopBits: document.getElementById('stop-bits'),
        parity: document.getElementById('parity'),
        releaseOnBlur: document.getElementById('release-on-blur'),
        releaseOnBlurChip: document.getElementById('release-on-blur-chip'),
        flowControl: document.getElementById('flow-control'),
        flowControlChip: document.getElementById('flow-control-chip'),
        autoReconnect: document.getElementById('auto-reconnect'),
        deviceVid: document.getElementById('device-vid'),
        devicePid: document.getElementById('device-pid'),
        signalDtr: document.getElementById('signal-dtr'),
        signalRts: document.getElementById('signal-rts'),
        signalBreak: document.getElementById('signal-break'),
        signalDtrChip: document.getElementById('signal-dtr-chip'),
        signalRtsChip: document.getElementById('signal-rts-chip'),
        signalBreakChip: document.getElementById('signal-break-chip'),
        signalCtsReadout: document.getElementById('signal-cts-readout'),
        signalDsrReadout: document.getElementById('signal-dsr-readout'),
        signalDcdReadout: document.getElementById('signal-dcd-readout'),
        signalRiReadout: document.getElementById('signal-ri-readout'),
        signalCtsValue: document.getElementById('signal-cts-value'),
        signalDsrValue: document.getElementById('signal-dsr-value'),
        signalDcdValue: document.getElementById('signal-dcd-value'),
        signalRiValue: document.getElementById('signal-ri-value'),
        mcpBridgeField: document.getElementById('mcp-bridge-field'),
        mcpBridgeShare: document.getElementById('mcp-bridge-share'),
        mcpBridgeAllowTx: document.getElementById('mcp-bridge-allow-tx'),
        advancedPanel: document.getElementById('advanced-panel'),
        rxDisplayMode: document.getElementById('rx-display-mode'),
        textEncoding: document.getElementById('text-encoding'),
        appendTimestamp: document.getElementById('append-timestamp'),
        sendMode: document.getElementById('send-mode'),
        newlineMode: document.getElementById('newline-mode'),
        appendNewline: document.getElementById('append-newline'),
        layoutToggleBtn: document.getElementById('layout-toggle-btn'),
        layoutToggleLabel: document.getElementById('layout-toggle-label'),
        leftColumn: document.querySelector('.left-column'),
        rightColumn: document.querySelector('.right-column'),
        expandedLeftTop: document.querySelector('.expanded-left-top'),
        configPanel: document.querySelector('.config-panel'),
        parserPanel: document.querySelector('.parser-panel'),
        chartsPanel: document.querySelector('.charts-panel'),
        monitorPanel: document.querySelector('.monitor-panel'),
        mobileConfigBackdrop: document.getElementById('mobile-config-backdrop'),
        protocolMode: document.getElementById('protocol-mode'),
        robotDashboard: document.getElementById('robot-dashboard'),
        robotAngleUnit: document.getElementById('robot-angle-unit'),
        robotImuStatus: document.getElementById('robot-imu-status'),
        robotImuValues: document.getElementById('robot-imu-values'),
        robotPacketGrid: document.getElementById('robot-packet-grid'),
        parserResultsLabel: document.getElementById('parser-results-label'),
        robotProtocolStatus: document.getElementById('robot-protocol-status'),
        robotAttitudeCanvas: document.getElementById('robot-attitude-canvas'),
        textParserPane: document.getElementById('text-parser-pane'),
        binaryParserPane: document.getElementById('binary-parser-pane'),
        parserModeSwitch: document.querySelector('.parser-mode-switch'),
        textRuleOverlay: document.getElementById('text-rule-overlay'),
        textParseRule: document.getElementById('text-parse-rule'),
        addBinaryRowBtn: document.getElementById('add-binary-row-btn'),
        binarySchemaList: document.getElementById('binary-schema-list'),
        applyRecommendedRuleBtn: document.getElementById('apply-recommended-rule-btn'),
        toggleParserResultsBtn: document.getElementById('toggle-parser-results-btn'),
        parserPreview: document.getElementById('parser-preview'),
        addTimeChartBtn: document.getElementById('add-time-chart-btn'),
        addFftChartBtn: document.getElementById('add-fft-chart-btn'),
        addBarChartBtn: document.getElementById('add-bar-chart-btn'),
        clearChartsBtn: document.getElementById('clear-charts-btn'),
        chartList: document.getElementById('chart-list'),
        monitorMetaMode: document.getElementById('monitor-meta-mode'),
        monitorMetaTx: document.getElementById('monitor-meta-tx'),
        monitorMetaRx: document.getElementById('monitor-meta-rx'),
        clearLiveLogBtn: document.getElementById('clear-live-log-btn'),
        terminalJumpBtn: document.getElementById('terminal-jump-btn'),
        terminal: document.getElementById('terminal'),
        sendPanel: document.getElementById('send-panel'),
        sendResizeHandle: document.getElementById('send-resize-handle'),
        sendExtensionShell: document.getElementById('send-extension-shell'),
        sendManualPanel: document.getElementById('send-manual-panel'),
        sendInput: document.getElementById('send-input'),
        sendNowBtn: document.getElementById('send-now-btn'),
        autoSendTile: document.getElementById('auto-send-tile'),
        conditionSendTile: document.getElementById('condition-send-tile'),
        presetSendTile: document.getElementById('preset-send-tile'),
        toggleAutoSendBtn: document.getElementById('toggle-auto-send-btn'),
        toggleAutoSendEnableBtn: document.getElementById('toggle-auto-send-enable-btn'),
        toggleConditionSendBtn: document.getElementById('toggle-condition-send-btn'),
        toggleConditionSendEnableBtn: document.getElementById('toggle-condition-send-enable-btn'),
        togglePresetSendBtn: document.getElementById('toggle-preset-send-btn'),
        togglePresetSendEnableBtn: document.getElementById('toggle-preset-send-enable-btn'),
        autoSendModule: document.getElementById('auto-send-module'),
        conditionSendModule: document.getElementById('condition-send-module'),
        presetSendModule: document.getElementById('preset-send-module'),
        autoSendSwitch: document.getElementById('auto-send-switch'),
        conditionSendSwitch: document.getElementById('condition-send-switch'),
        presetSendSwitch: document.getElementById('preset-send-switch'),
        autoSendInterval: document.getElementById('auto-send-interval'),
        addAutoItemBtn: document.getElementById('add-auto-item-btn'),
        autoSendQueue: document.getElementById('auto-send-queue'),
        addConditionRuleBtn: document.getElementById('add-condition-rule-btn'),
        conditionRuleList: document.getElementById('condition-rule-list'),
        addPresetItemBtn: document.getElementById('add-preset-item-btn'),
        presetSendList: document.getElementById('preset-send-list'),
        timelineFileInput: document.getElementById('timeline-file-input'),
        toastLayer: document.getElementById('toast-layer')
      };

      const browserThemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

      const initialSavedTheme = (window.__serialWebInitialPrefs && (window.__serialWebInitialPrefs.theme === 'system' || window.__serialWebInitialPrefs.theme === 'dark' || window.__serialWebInitialPrefs.theme === 'light'))
        ? window.__serialWebInitialPrefs.theme
        : 'system';
      const state = {
        version: VERSION,
        theme: initialSavedTheme,
        layoutExpanded: true,
        parserMode: 'robot',
        serial: {
          supported: isWebSerialApiAvailable(),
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
          reconfigureTimer: 0,
          reconfigureTask: null,
          reconfigureQueued: false,
          signalPollTimer: null,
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
            online: '离线'
          },
          signalInputs: {
            cts: null,
            dsr: null,
            dcd: null,
            ri: null
          }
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
          mcpAllowTx: true
        },
        sendDraft: {
          text: '',
          hex: ''
        },
        session: {
          startMs: Date.now(),
          txBytes: 0,
          rxBytes: 0,
          rawChunks: [],
          liveEvents: []
        },
        recording: {
          active: false,
          startedAt: 0,
          rawChunks: []
        },
        timelines: [],
        activeTimelineId: 'realtime',
        playback: {
          playing: false,
          positionMs: 0,
          lastTick: 0
        },
        parser: {
          robotUnit: 'deg',
          textRule: '',
          binarySchema: []
        },
        derived: {
          availableFields: [],
          recommendedRule: '',
          autoDetectHint: '',
          numericSeries: {},
          chartSeries: {},
          chartIntervalMs: 1,
          resultCards: []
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
          binaryRemainders: { rx: [], tx: [] }
        },
        charts: [],
        modules: {
          autoSendOpen: false,
          conditionSendOpen: false,
          presetSendOpen: false
        },
        autoSend: {
          enabled: false,
          intervalMs: 1000,
          queue: [],
          timerId: null,
          nextIndex: 0
        },
        conditionSend: {
          enabled: false,
          rules: []
        },
        presetSend: {
          enabled: false,
          items: [],
          pendingExpectations: []
        },
        ui: {
          pendingRefresh: false,
          clockTimerId: null,
          binarySchemaReparseTimerId: null,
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
            charts: true
          },
          activeViewCache: {
            signature: '',
            timeline: null,
            events: [],
            rawChunks: [],
          range: { startTs: 0, endTs: 0, durationMs: 1 }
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
          windowFocused: document.hasFocus(),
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
            auto: { until: 0, tone: 'success', rafId: 0, timerId: 0 },
            condition: { until: 0, tone: 'success', rafId: 0, timerId: 0 },
            preset: { until: 0, tone: 'success', rafId: 0, timerId: 0 }
          },
          parserRecommendPromptRule: '',
          parserRecommendPromptConnectionEpoch: -1
        }
      };

      let eventIdCounter = 0;
      let chartIdCounter = 0;
      let queueIdCounter = 0;
      let ruleIdCounter = 0;
      let schemaRowIdCounter = 0;
      let timelineIdCounter = 0;
      let playerFrame = null;
      let localPrefsTimerId = 0;
      let restoringLocalPrefs = false;
      let activeReorderDrag = null;

      function markUiDirty(next = null) {
        const dirty = state.ui.dirty;
        if (!next) {
          Object.keys(dirty).forEach((key) => { dirty[key] = true; });
          return;
        }
        Object.entries(next).forEach(([key, value]) => {
          if (key in dirty && value) dirty[key] = true;
        });
      }

      function uid(prefix) {
        if (prefix === 'evt') return `${prefix}-${++eventIdCounter}`;
        if (prefix === 'chart') return `${prefix}-${++chartIdCounter}`;
        if (prefix === 'queue') return `${prefix}-${++queueIdCounter}`;
        if (prefix === 'rule') return `${prefix}-${++ruleIdCounter}`;
        if (prefix === 'schema') return `${prefix}-${++schemaRowIdCounter}`;
        return `${prefix}-${++timelineIdCounter}`;
      }

      function resetDerivedRuntime() {
        state.derivedRuntime = createDerivedRuntimeSeed(
          state.parserMode,
          state.activeTimelineId === 'realtime' ? 'realtime' : 'timeline'
        );
        return state.derivedRuntime;
      }

      function invalidateDerivedCaches() {
        resetDerivedRuntime();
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
      }

      function invalidateDerivedDataCaches() {
        resetDerivedRuntime();
        state.ui.activeViewCache.signature = '';
        state.charts.forEach((chart) => {
          chart.fftCache = {};
        });
      }

      function clearRealtimeHistoryData() {
        state.session.rawChunks = [];
        state.session.liveEvents = [];
        state.session.txBytes = 0;
        state.session.rxBytes = 0;
        state.serial.rxActiveEvent = null;
        invalidateDerivedCaches();
        if (state.activeTimelineId === 'realtime') scheduleRefresh();
        requestAnimationFrame(forceTerminalToLatest);
        notifyMcpBridgeHistoryCleared();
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

      function hasDynamicClockUi() {
        return Boolean(
          state.serial.connected
          || state.serial.blurReleaseActive
          || state.serial.reconnectPhase === 'trying'
          || state.recording.active
          || state.activeTimelineId === 'realtime'
        );
      }

      function ensureUiClockTimer() {
        if (state.ui.clockTimerId) return;
        state.ui.clockTimerId = window.setInterval(() => {
          if (!hasDynamicClockUi()) return;
          scheduleRefresh({
            status: true,
            stats: true,
            timelineBar: true
          });
        }, 250);
      }

      function escapeHtml(text) {
        return String(text)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function escapeRegex(text) {
        return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }

      function clamp(num, min, max) {
        return Math.min(max, Math.max(min, num));
      }

      function formatDuration(ms) {
        const total = Math.max(0, Math.floor(ms / 1000));
        const h = String(Math.floor(total / 3600)).padStart(2, '0');
        const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
        const s = String(total % 60).padStart(2, '0');
        return `${h}:${m}:${s}`;
      }

      function nowPreciseMs() {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
          return HIGH_RES_TIME_EPOCH_MS + performance.now();
        }
        return Date.now();
      }

      function normalizeTimestampMs(value, fallback = nowPreciseMs()) {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : fallback;
      }

      function formatStamp(ts) {
        const date = new Date(normalizeTimestampMs(ts));
        const tenths = Math.floor(date.getMilliseconds() / 100);
        return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}:${date.getSeconds().toString().padStart(2, '0')}.${tenths}`;
      }

      function formatTimelineClock(ms) {
        const total = Math.max(0, Math.floor(ms));
        const minutes = Math.floor(total / 60000);
        const seconds = Math.floor((total % 60000) / 1000);
        const millis = total % 1000;
        return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
      }

      function shouldWaitForBlurReconnect() {
        return Boolean(state.settings.releaseSignalsOnBlur)
          && (!state.ui.windowFocused || document.visibilityState === 'hidden');
      }

      function enterBlurReconnectWait(elapsedMs = state.serial.blurReleaseElapsedMs) {
        state.serial.reconnectWanted = false;
        state.serial.reconnectPending = false;
        state.serial.reconnectPhase = 'idle';
        state.serial.reconnectReason = 'blur-release';
        state.serial.reconnectCandidate = null;
        state.serial.blurReleaseActive = true;
        state.serial.blurReleaseElapsedMs = Math.max(0, elapsedMs || 0);
        wakeReconnectLoop();
        updateSerialStatus();
      }

      function bytesToHex(bytes) {
        return Array.from(bytes || []).map((value) => value.toString(16).padStart(2, '0').toUpperCase()).join(' ');
      }

      function normalizeHexString(input) {
        return input.replace(/0x/gi, ' ').replace(/[^0-9a-fA-F]/g, ' ').trim();
      }

      function parseHexString(input) {
        const normalized = normalizeHexString(String(input || ''));
        if (!normalized) return new Uint8Array();
        const parts = normalized.split(/\s+/).filter(Boolean);
        const values = [];
        for (const part of parts) {
          if (part.length > 2) {
            for (let i = 0; i < part.length; i += 2) {
              const piece = part.slice(i, i + 2);
              if (!/^[0-9a-fA-F]{2}$/.test(piece)) {
                throw new Error(`非法 HEX 字节: ${piece}`);
              }
              values.push(parseInt(piece, 16));
            }
            continue;
          }
          if (!/^[0-9a-fA-F]{1,2}$/.test(part)) {
            throw new Error(`非法 HEX 字节: ${part}`);
          }
          values.push(parseInt(part, 16));
        }
        return Uint8Array.from(values);
      }

      function appendLineEnding(bytes, newlineMode) {
        const suffix = newlineMode === 'r' ? [0x0d] : newlineMode === 'n' ? [0x0a] : [0x0d, 0x0a];
        const merged = new Uint8Array(bytes.length + suffix.length);
        merged.set(bytes, 0);
        merged.set(suffix, bytes.length);
        return merged;
      }

      function createRawChunk(direction, bytes, timestamp = nowPreciseMs(), metadata = {}) {
        const normalizedBytes = Array.from(bytes || []);
        return {
          id: uid('raw'),
          timestamp: normalizeTimestampMs(timestamp),
          direction,
          type: direction,
          bytes: normalizedBytes,
          metadata: { ...metadata }
        };
      }

      function getRawChunkDisplayLength(chunk) {
        const bytes = Uint8Array.from(chunk?.bytes || []);
        if (!bytes.length) return 0;
        const text = decodeBytes(bytes, state.settings.textEncoding);
        return String(text || '').length || bytes.length;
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
            Number(endTs).toFixed(3)
          ].join('|'),
          timeline: null,
          events: liveEvents.map((event) => ({
            ...event,
            bytes: Array.isArray(event?.bytes) ? event.bytes.slice() : [],
            metadata: event?.metadata ? { ...event.metadata } : {}
          })),
          rawChunks: rawChunks.map((chunk) => ({
            ...chunk,
            bytes: Array.isArray(chunk?.bytes) ? chunk.bytes.slice() : [],
            metadata: chunk?.metadata ? { ...chunk.metadata } : {}
          })),
          range: {
            startTs: state.session.startMs,
            endTs,
            durationMs: Math.max(1, endTs - state.session.startMs)
          }
        };
      }

      function refreshRealtimeFreezeView() {
        invalidateDerivedDataCaches();
        scheduleRefresh({ stats: true, timelineBar: true, derived: true, monitor: true, charts: true });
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

      function hasTerminalTextSelection() {
        const selection = window.getSelection?.();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
        const anchor = selection.anchorNode;
        const focus = selection.focusNode;
        return Boolean(
          refs.terminal
          && ((anchor && refs.terminal.contains(anchor)) || (focus && refs.terminal.contains(focus)))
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

      function newlineText(mode) {
        if (mode === 'r') return '\r';
        if (mode === 'n') return '\n';
        return '\r\n';
      }

      function normalizeTextLineEndings(text, newlineMode) {
        return String(text ?? '').replace(/\r\n|\r|\n/g, newlineText(newlineMode));
      }

      function normalizeEncodingLabel(encoding) {
        const enc = String(encoding || 'utf-8').toLowerCase();
        if (enc === 'utf8') return 'utf-8';
        if (enc === 'iso-8859-1' || enc === 'iso8859-1') return 'latin1';
        if (enc === 'utf16le' || enc === 'utf-16') return 'utf-16le';
        return enc;
      }

      function decodeBytes(bytes, encoding) {
        const enc = normalizeEncodingLabel(encoding);
        const source = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
        // latin1 / ascii 自行解码：TextDecoder('latin1'|'ascii') 等价于 windows-1252，
        // 与下方自定义编码器在 0x80–0x9F 段不一致，这里统一为严格语义
        if (enc === 'latin1') {
          let out = '';
          for (let index = 0; index < source.length; index += 1) {
            out += String.fromCharCode(source[index]);
          }
          return out;
        }
        if (enc === 'ascii') {
          let out = '';
          for (let index = 0; index < source.length; index += 1) {
            const byte = source[index];
            out += byte <= 0x7f ? String.fromCharCode(byte) : '\uFFFD';
          }
          return out;
        }
        try {
          return new TextDecoder(enc).decode(source);
        } catch (error) {
          return new TextDecoder('utf-8').decode(source);
        }
      }

      function encodeText(text, encoding) {
        const value = String(text || '');
        const enc = normalizeEncodingLabel(encoding);
        if (enc === 'ascii') {
          // 严格 US-ASCII：超出 7 位的字符替换为 '?'，不再静默掩码成错误字节
          return Uint8Array.from(Array.from(value).map((char) => {
            const code = char.codePointAt(0) || 0;
            return code <= 0x7f ? code : 0x3f;
          }));
        }
        if (enc === 'latin1') {
          // ISO-8859-1：超出 0xFF 的字符替换为 '?'，与解码方向保持一致
          return Uint8Array.from(Array.from(value).map((char) => {
            const code = char.codePointAt(0) || 0;
            return code <= 0xff ? code : 0x3f;
          }));
        }
        if (enc === 'utf-16le') {
          const buffer = new Uint8Array(value.length * 2);
          for (let index = 0; index < value.length; index += 1) {
            const code = value.charCodeAt(index);
            buffer[index * 2] = code & 0xff;
            buffer[index * 2 + 1] = code >> 8;
          }
          return buffer;
        }
        return new TextEncoder().encode(value);
      }

      function safeHexBytes(value) {
        try {
          return Array.from(parseHexString(value));
        } catch (error) {
          return [];
        }
      }

      function encodeBase64Utf8(text) {
        return btoa(unescape(encodeURIComponent(String(text ?? ''))));
      }

      function decodeBase64Utf8(text) {
        return decodeURIComponent(escape(atob(text)));
      }

      function bytesToCompactHex(bytes) {
        return bytesToHex(bytes).replace(/\s+/g, '');
      }

      function formatFileTimestamp(ts) {
        const date = new Date(normalizeTimestampMs(ts));
        const pad2 = (value) => String(value).padStart(2, '0');
        return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
      }

      function sanitizeFileStem(name, fallback = 'timeline') {
        const normalized = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '_');
        return normalized || fallback;
      }

      function formatReadableTimestamp(ts) {
        const date = new Date(normalizeTimestampMs(ts));
        const pad2 = (value) => String(value).padStart(2, '0');
        return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
      }

      function toast(title, body, kind = 'success', actions = [], options = {}) {
        const toastKey = String(options.key || `${kind}::${title}::${body}`);
        let item = Array.from(refs.toastLayer.querySelectorAll('.toast')).find((node) => node._toastKey === toastKey) || null;
        if (!item) {
          item = document.createElement('div');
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
          if (item._toastTimer) {
            clearTimeout(item._toastTimer);
            item._toastTimer = 0;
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
        if (item._toastTimer) {
          clearTimeout(item._toastTimer);
        }
        item._toastTimer = setTimeout(close, 10000);
      }

      function getSerialErrorInfo(error, fallback = '串口操作失败') {
        const message = String(error?.message || '').trim();
        if (error?.name === 'NotFoundError') {
          return { kind: 'cancelled', detail: '未选择串口设备' };
        }
        if (message && /access denied|permission|denied/i.test(message)) {
          return { kind: 'permission', detail: '串口访问被拒绝，请检查系统权限' };
        }
        if (error?.name === 'InvalidStateError') {
          return { kind: 'occupied', detail: '串口已被占用或当前状态不可操作' };
        }
        if (message && /busy|in use|claimed|resource busy|already open/i.test(message)) {
          return { kind: 'occupied', detail: '串口已被占用，请关闭其他串口软件后重试' };
        }
        if (
          error?.name === 'NetworkError'
          || (message && /device has been lost|disconnected|not found|failed to open|port is closed|network error/i.test(message))
        ) {
          return { kind: 'missing', detail: '串口设备已断开或不可用' };
        }
        return { kind: 'generic', detail: message || fallback };
      }

      function isWebSerialApiAvailable() {
        return Boolean(
          navigator?.serial
          && typeof navigator.serial.requestPort === 'function'
          && typeof navigator.serial.getPorts === 'function'
        );
      }

      function getUnifiedConnectionFailureDetail() {
        return '串口可能被占用，请关闭其他串口软件后重试';
      }

      // 首次连接失败多一句浏览器提示：不支持 Web Serial 时现象与「被占用」相同
      function getInitialConnectionFailureDetail() {
        return getUnifiedConnectionFailureDetail() + '。请确认使用的是 Chrome 或 Edge 浏览器。';
      }

      function showConnectButtonHint(text, kind = 'default', durationMs = 2000) {
        state.ui.connectHintText = text;
        state.ui.connectHintKind = kind;
        state.ui.connectHintUntil = Date.now() + durationMs;
        updateSerialStatus();
        window.setTimeout(() => {
          if (Date.now() >= state.ui.connectHintUntil) {
            state.ui.connectHintUntil = 0;
            state.ui.connectHintText = '';
            state.ui.connectHintKind = 'default';
            updateSerialStatus();
          }
        }, durationMs + 20);
      }

      function shortConnectHint(action) {
        return `${action} | 串口可能被占用`;
      }

      function normalizeSendOptions(sendOptions = state.settings) {
        return {
          sendMode: sendOptions.sendMode === 'hex' ? 'hex' : 'ascii',
          textEncoding: sendOptions.textEncoding || state.settings.textEncoding,
          appendNewline: typeof sendOptions.appendNewline === 'boolean' ? sendOptions.appendNewline : Boolean(state.settings.appendNewline),
          newlineMode: ['r', 'n', 'rn'].includes(sendOptions.newlineMode) ? sendOptions.newlineMode : (['r', 'n', 'rn'].includes(state.settings.newlineMode) ? state.settings.newlineMode : 'rn')
        };
      }

      function getSendInputPlaceholder() {
        return state.settings.sendMode === 'hex'
          ? '输入原始十六进制内容'
          : '输入发送内容';
      }

      function sanitizeHexInputValue(value) {
        return String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
      }

      function formatHexInputDisplay(raw) {
        const groups = String(raw || '').match(/.{1,2}/g);
        return groups ? groups.join(' ') : '';
      }

      function bytesToRawHex(bytes) {
        return sanitizeHexInputValue(bytesToHex(bytes));
      }

      function textToRawHex(text) {
        return bytesToRawHex(encodeText(String(text || ''), state.settings.textEncoding));
      }

      function rawHexToText(raw) {
        const normalized = sanitizeHexInputValue(raw);
        if (!normalized) return '';
        try {
          return decodeBytes(parseHexString(normalized), state.settings.textEncoding);
        } catch (error) {
          return '';
        }
      }

      function preservedRawHexAttrs(raw, displayText) {
        const normalized = sanitizeHexInputValue(raw);
        if (!normalized) return '';
        return ` data-raw-hex="${escapeHtml(normalized)}" data-preserved-text="${escapeHtml(displayText)}"`;
      }

      function getTextInputRawHex(input) {
        const preservedRaw = sanitizeHexInputValue(input.dataset.rawHex || '');
        if (preservedRaw && input.value === (input.dataset.preservedText || '')) {
          return preservedRaw;
        }
        return textToRawHex(input.value);
      }

      function getFieldDisplayForMode(record, valueKey, rawKey, mode) {
        if (mode === 'hex') {
          const raw = sanitizeHexInputValue(record?.[rawKey] || record?.[valueKey] || '');
          return formatHexInputDisplay(raw);
        }
        return String(record?.[valueKey] || '');
      }

      function getFieldPreservedRawAttrs(record, rawKey, displayText, mode) {
        return mode === 'hex' ? '' : preservedRawHexAttrs(record?.[rawKey] || '', displayText);
      }

      function setFieldFromRawHex(record, valueKey, rawKey, raw, mode) {
        const normalized = sanitizeHexInputValue(raw);
        record[rawKey] = normalized;
        record[valueKey] = mode === 'hex'
          ? formatHexInputDisplay(normalized)
          : rawHexToText(normalized);
      }

      function convertFieldForMode(record, valueKey, rawKey, previousMode, nextMode) {
        const raw = previousMode === 'hex'
          ? sanitizeHexInputValue(record?.[rawKey] || record?.[valueKey] || '')
          : (sanitizeHexInputValue(record?.[rawKey] || '') || textToRawHex(record?.[valueKey] || ''));
        setFieldFromRawHex(record, valueKey, rawKey, raw, nextMode);
      }

      function hasByteBackedValue(displayValue, rawHex = '') {
        return Boolean(String(displayValue || '').trim() || sanitizeHexInputValue(rawHex).length);
      }

      function getSendPayloadArgs(displayValue, rawHex = '', sendOptions = state.settings) {
        const raw = sanitizeHexInputValue(rawHex || '');
        if (raw && sendOptions.sendMode === 'hex') {
          return {
            payload: raw,
            sendOptions: {
              ...sendOptions,
              displayTextOverride: String(displayValue || '')
            }
          };
        }
        return {
          payload: String(displayValue || ''),
          sendOptions
        };
      }

      function getSendRecordPayloadArgs(record, valueKey = 'payload', rawKey = 'payloadRawHex', sendOptions = state.settings) {
        const displayValue = String(record?.[valueKey] || '');
        const raw = sanitizeHexInputValue(record?.[rawKey] || '')
          || (sendOptions.sendMode === 'hex' ? sanitizeHexInputValue(displayValue) : '');
        return getSendPayloadArgs(displayValue, raw, sendOptions);
      }

      function countHexCharsBefore(text, index) {
        if (index <= 0) return 0;
        return sanitizeHexInputValue(String(text || '').slice(0, index)).length;
      }

      function getDisplayCaretFromRawIndex(rawIndex) {
        if (rawIndex <= 0) return 0;
        return rawIndex + Math.floor((rawIndex - 1) / 2);
      }

      function getSendModePlaceholder() {
        return state.settings.sendMode === 'hex'
          ? 'HEX 内容，例如 AA 55 01'
          : '发送内容';
      }

      function getSendDisplayBytes(value, mode = state.settings.sendMode) {
        return mode === 'hex'
          ? parseHexString(String(value || ''))
          : encodeText(String(value || ''), state.settings.textEncoding);
      }

      function formatSendBytesForMode(bytes, mode = state.settings.sendMode) {
        return mode === 'hex'
          ? bytesToHex(bytes)
          : decodeBytes(bytes, state.settings.textEncoding);
      }

      function convertSendDisplayValue(value, fromMode, toMode) {
        if (fromMode === toMode) {
          return toMode === 'hex'
            ? formatHexInputDisplay(sanitizeHexInputValue(value))
            : String(value || '');
        }
        try {
          return formatSendBytesForMode(getSendDisplayBytes(value, fromMode), toMode);
        } catch (error) {
          return '';
        }
      }

      function normalizeSendContentForMode(value, mode = state.settings.sendMode) {
        return mode === 'hex'
          ? formatHexInputDisplay(sanitizeHexInputValue(value))
          : String(value || '');
      }

      function looksLikeHexDisplayValue(value) {
        const text = String(value || '').trim();
        if (!text) return false;
        if (!/^[0-9a-fA-FxX\s,;:_-]+$/.test(text)) return false;
        return sanitizeHexInputValue(text).length > 0;
      }

      function normalizePersistedSendContent(value, mode = state.settings.sendMode) {
        const text = String(value || '');
        if (mode !== 'hex') return text;
        if (looksLikeHexDisplayValue(text)) {
          try {
            return bytesToHex(parseHexString(text));
          } catch (error) {
            return formatHexInputDisplay(sanitizeHexInputValue(text));
          }
        }
        return formatSendBytesForMode(encodeText(text, state.settings.textEncoding), 'hex');
      }

      function normalizeHexInputElement(input) {
        const originalValue = input.value;
        const selectionStart = input.selectionStart ?? originalValue.length;
        const rawCursor = countHexCharsBefore(originalValue, selectionStart);
        const raw = sanitizeHexInputValue(originalValue);
        const display = formatHexInputDisplay(raw);
        input.dataset.rawHex = raw;
        if (input.value !== display) {
          input.value = display;
        }
        const displayCaret = Math.min(display.length, getDisplayCaretFromRawIndex(rawCursor));
        input.setSelectionRange?.(displayCaret, displayCaret);
        return display;
      }

      function normalizeSendContentInputValue(input) {
        if (state.settings.sendMode === 'hex') {
          return normalizeHexInputElement(input);
        }
        const raw = getTextInputRawHex(input);
        input.dataset.rawHex = raw;
        input.dataset.preservedText = input.value;
        return input.value;
      }

      function getDefaultSendContent(text) {
        return normalizeSendContentForMode(
          state.settings.sendMode === 'hex'
            ? formatSendBytesForMode(encodeText(text, state.settings.textEncoding), 'hex')
            : text
        );
      }

      function getReceiveModePlaceholder() {
        return state.settings.rxDisplayMode === 'hex'
          ? 'HEX 匹配内容，例如 4F 4B'
          : '匹配内容';
      }

      function receiveModeToDisplayMode(mode = state.settings.rxDisplayMode) {
        return mode === 'hex' ? 'hex' : 'ascii';
      }

      function convertReceiveDisplayValue(value, fromMode, toMode) {
        return convertSendDisplayValue(value, receiveModeToDisplayMode(fromMode), receiveModeToDisplayMode(toMode));
      }

      function normalizeReceiveContentForMode(value, mode = state.settings.rxDisplayMode) {
        return mode === 'hex'
          ? formatHexInputDisplay(sanitizeHexInputValue(value))
          : String(value || '');
      }

      function normalizePersistedReceiveContent(value, mode = state.settings.rxDisplayMode) {
        const text = String(value || '');
        if (mode !== 'hex') return text;
        if (looksLikeHexDisplayValue(text)) {
          try {
            return bytesToHex(parseHexString(text));
          } catch (error) {
            return formatHexInputDisplay(sanitizeHexInputValue(text));
          }
        }
        return formatSendBytesForMode(encodeText(text, state.settings.textEncoding), 'hex');
      }

      function normalizeSnapshotReceiveContent(value, mode = state.settings.rxDisplayMode, schemaVersion = 0) {
        const text = String(value || '');
        if (Number(schemaVersion) >= RECEIVE_CONTENT_SCHEMA_VERSION) {
          return normalizePersistedReceiveContent(text, mode);
        }
        return mode === 'hex'
          ? convertReceiveDisplayValue(text, 'text', 'hex')
          : text;
      }

      function normalizeReceiveContentInputValue(input) {
        if (state.settings.rxDisplayMode === 'hex') {
          return normalizeHexInputElement(input);
        }
        const raw = getTextInputRawHex(input);
        input.dataset.rawHex = raw;
        input.dataset.preservedText = input.value;
        return input.value;
      }

      function getDefaultReceiveContent(text) {
        return normalizeReceiveContentForMode(
          state.settings.rxDisplayMode === 'hex'
            ? formatSendBytesForMode(encodeText(text, state.settings.textEncoding), 'hex')
            : text
        );
      }

      function captureReceiveContentInputsFromRefs(mode = state.settings.rxDisplayMode) {
        refs.conditionRuleList?.querySelectorAll('[data-rule-id]').forEach((row) => {
          const rule = state.conditionSend.rules.find((entry) => entry.id === row.dataset.ruleId);
          const input = row.querySelector('[data-rule-pattern]');
          if (rule && input) {
            rule.pattern = mode === 'hex' ? normalizeReceiveContentInputValue(input) : input.value;
            rule.patternRawHex = mode === 'hex'
              ? sanitizeHexInputValue(input.dataset.rawHex || input.value)
              : getTextInputRawHex(input);
          }
        });
        refs.presetSendList?.querySelectorAll('[data-preset-id]').forEach((row) => {
          const item = state.presetSend.items.find((entry) => entry.id === row.dataset.presetId);
          const input = row.querySelector('[data-preset-expected]');
          if (item && input) {
            item.expected = mode === 'hex' ? normalizeReceiveContentInputValue(input) : input.value;
            item.expectedRawHex = mode === 'hex'
              ? sanitizeHexInputValue(input.dataset.rawHex || input.value)
              : getTextInputRawHex(input);
          }
        });
      }

      function switchReceiveDisplayMode(nextMode) {
        nextMode = nextMode === 'hex' ? 'hex' : 'text';
        const previousMode = state.settings.rxDisplayMode === 'hex' ? 'hex' : 'text';
        if (previousMode === nextMode) return;
        captureReceiveContentInputsFromRefs(previousMode);
        state.conditionSend.rules.forEach((rule) => {
          convertFieldForMode(rule, 'pattern', 'patternRawHex', previousMode, nextMode);
        });
        state.presetSend.items.forEach((item) => {
          convertFieldForMode(item, 'expected', 'expectedRawHex', previousMode, nextMode);
        });
        state.settings.rxDisplayMode = nextMode;
        renderSendConfigLists('condition');
        renderSendConfigLists('preset');
        scheduleLocalPrefsSave();
        scheduleRefresh({ monitor: true, extensionPanel: true });
      }

      function syncSendInputModeUI() {
        refs.sendInput.placeholder = getSendInputPlaceholder();
        if (state.settings.sendMode === 'hex') {
          const raw = sanitizeHexInputValue(
            state.sendDraft.hex
            || convertSendDisplayValue(state.sendDraft.text, 'ascii', 'hex')
            || refs.sendInput.dataset.rawHex
            || refs.sendInput.value
          );
          state.sendDraft.hex = raw;
          refs.sendInput.dataset.rawHex = raw;
          delete refs.sendInput.dataset.preservedText;
          refs.sendInput.value = formatHexInputDisplay(raw);
        } else {
          const displayText = String(state.sendDraft.text || rawHexToText(state.sendDraft.hex) || '');
          refs.sendInput.value = displayText;
          if (state.sendDraft.hex) {
            refs.sendInput.dataset.rawHex = sanitizeHexInputValue(state.sendDraft.hex);
            refs.sendInput.dataset.preservedText = displayText;
          } else {
            delete refs.sendInput.dataset.rawHex;
            delete refs.sendInput.dataset.preservedText;
          }
          state.sendDraft.text = refs.sendInput.value;
        }
      }

      function normalizeSendInputValue() {
        if (state.settings.sendMode !== 'hex') {
          state.sendDraft.text = refs.sendInput.value;
          state.sendDraft.hex = getTextInputRawHex(refs.sendInput);
          refs.sendInput.dataset.rawHex = state.sendDraft.hex;
          refs.sendInput.dataset.preservedText = refs.sendInput.value;
          return;
        }
        const display = normalizeHexInputElement(refs.sendInput);
        const raw = refs.sendInput.dataset.rawHex || sanitizeHexInputValue(display);
        state.sendDraft.hex = raw;
      }

      function captureSendDraftFromInput() {
        if (!refs.sendInput) return;
        if (state.settings.sendMode === 'hex') {
          state.sendDraft.hex = sanitizeHexInputValue(refs.sendInput.dataset.rawHex || refs.sendInput.value);
          return;
        }
        state.sendDraft.text = refs.sendInput.value;
        state.sendDraft.hex = getTextInputRawHex(refs.sendInput);
      }

      function captureSendContentInputsFromRefs(mode = state.settings.sendMode) {
        if (refs.sendInput) {
          captureSendDraftFromInput();
        }
        refs.autoSendQueue?.querySelectorAll('[data-queue-id]').forEach((row) => {
          const item = state.autoSend.queue.find((entry) => entry.id === row.dataset.queueId);
          const input = row.querySelector('[data-queue-payload]');
          if (item && input) {
            item.payload = mode === 'hex' ? normalizeSendContentInputValue(input) : input.value;
            item.payloadRawHex = mode === 'hex'
              ? sanitizeHexInputValue(input.dataset.rawHex || input.value)
              : getTextInputRawHex(input);
          }
        });
        refs.conditionRuleList?.querySelectorAll('[data-rule-id]').forEach((row) => {
          const rule = state.conditionSend.rules.find((entry) => entry.id === row.dataset.ruleId);
          const input = row.querySelector('[data-rule-response]');
          if (rule && input) {
            rule.response = mode === 'hex' ? normalizeSendContentInputValue(input) : input.value;
            rule.responseRawHex = mode === 'hex'
              ? sanitizeHexInputValue(input.dataset.rawHex || input.value)
              : getTextInputRawHex(input);
          }
        });
        refs.presetSendList?.querySelectorAll('[data-preset-id]').forEach((row) => {
          const item = state.presetSend.items.find((entry) => entry.id === row.dataset.presetId);
          const input = row.querySelector('[data-preset-payload]');
          if (item && input) {
            item.payload = mode === 'hex' ? normalizeSendContentInputValue(input) : input.value;
            item.payloadRawHex = mode === 'hex'
              ? sanitizeHexInputValue(input.dataset.rawHex || input.value)
              : getTextInputRawHex(input);
          }
        });
      }

      function switchSendDisplayMode(nextMode) {
        const previousMode = state.settings.sendMode === 'hex' ? 'hex' : 'ascii';
        if (previousMode === nextMode) return;
        captureSendContentInputsFromRefs(previousMode);
        if (nextMode === 'hex') {
          state.sendDraft.hex = sanitizeHexInputValue(state.sendDraft.hex || textToRawHex(state.sendDraft.text));
        } else {
          state.sendDraft.text = rawHexToText(state.sendDraft.hex);
        }
        state.autoSend.queue.forEach((item) => {
          convertFieldForMode(item, 'payload', 'payloadRawHex', previousMode, nextMode);
        });
        state.conditionSend.rules.forEach((rule) => {
          convertFieldForMode(rule, 'response', 'responseRawHex', previousMode, nextMode);
        });
        state.presetSend.items.forEach((item) => {
          convertFieldForMode(item, 'payload', 'payloadRawHex', previousMode, nextMode);
        });
        state.settings.sendMode = nextMode;
        syncSendInputModeUI();
        renderSendConfigLists();
        scheduleLocalPrefsSave();
      }

      function captureSettingsInputsFromRefs() {
        if (!refs.baudRate) return;
        const serialOptions = syncSerialOptionState(getSerialOpenOptions());
        state.settings.baudRate = String(serialOptions.baudRate);
        state.settings.dataBits = serialOptions.dataBits;
        state.settings.stopBits = serialOptions.stopBits;
        state.settings.parity = serialOptions.parity;
        state.settings.releaseSignalsOnBlur = Boolean(refs.releaseOnBlur?.checked);
        state.settings.flowControl = serialOptions.flowControl;
        state.settings.signalDtr = Boolean(refs.signalDtr?.checked);
        state.settings.signalRts = Boolean(refs.signalRts?.checked);
        state.settings.signalBreak = Boolean(refs.signalBreak?.checked);
        state.settings.autoReconnect = Boolean(refs.autoReconnect?.checked);
        state.settings.rxDisplayMode = refs.rxDisplayMode?.checked ? 'hex' : 'text';
        state.settings.textEncoding = refs.textEncoding?.value || state.settings.textEncoding;
        state.settings.appendTimestamp = Boolean(refs.appendTimestamp?.checked);
        state.settings.sendMode = refs.sendMode?.checked ? 'hex' : 'ascii';
        state.settings.newlineMode = refs.newlineMode?.value || state.settings.newlineMode;
        state.settings.appendNewline = Boolean(refs.appendNewline?.checked);
        if (refs.mcpBridgeShare) state.settings.mcpShare = Boolean(refs.mcpBridgeShare.checked);
        if (refs.mcpBridgeAllowTx) state.settings.mcpAllowTx = Boolean(refs.mcpBridgeAllowTx.checked);
      }

      function buildPayloadFrame(payload, sendOptions = state.settings) {
        const displayTextOverride = typeof sendOptions?.displayTextOverride === 'string'
          ? sendOptions.displayTextOverride
          : null;
        const options = normalizeSendOptions(sendOptions);
        let bytes;
        let displayText = String(payload ?? '');
        if (options.sendMode === 'hex') {
          bytes = parseHexString(displayText);
          displayText = displayTextOverride ?? bytesToHex(bytes);
        } else {
          const normalizedText = normalizeTextLineEndings(displayText, options.newlineMode);
          bytes = encodeText(normalizedText, options.textEncoding);
          displayText = displayTextOverride ?? displayText;
        }
        if (options.appendNewline) {
          bytes = appendLineEnding(bytes, options.newlineMode);
        }
        return { bytes, displayText, options };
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
        ensureBinarySchemaRow();
        state.charts = Array.isArray(snapshot.charts)
          ? snapshot.charts.map((chart) => hydrateChartFromConfig(chart))
          : Array.isArray(snapshot.items)
            ? snapshot.items.map((chart) => hydrateChartFromConfig(chart))
            : [];
        state.ui.chartPickerOpenId = '';
        invalidateDerivedCaches();
        syncParserInputs();
      }

      function snapshotTimelineGraphConfig() {
        return {
          version: 2,
          userConfig: buildLocalPrefsSnapshot()
        };
      }

      function applyTimelineGraphConfig(snapshot) {
        if (!snapshot || typeof snapshot !== 'object') return;
        const userConfig = snapshot.userConfig && typeof snapshot.userConfig === 'object'
          ? { ...snapshot.userConfig }
          : snapshot.userConfig;
        if (userConfig && window.GitpolarAppearance?.current?.colorMode) {
          userConfig.theme = window.GitpolarAppearance.current.colorMode;
        }
        applyUserConfigSnapshot(userConfig, { persist: false });
      }

      function resolveTheme(theme) {
        if (theme === 'system') return browserThemeQuery.matches ? 'dark' : 'light';
        return theme;
      }

      function applyTheme() {
        var resolved = resolveTheme(state.theme);
        appEl.classList.toggle('theme-dark', resolved === 'dark');
        if (!window.GitpolarAppearance) {
          document.documentElement.classList.toggle('theme-dark', resolved === 'dark');
        }
        if (refs.themeGroup) {
          refs.themeGroup.classList.remove('pos-light', 'pos-dark');
          if (state.theme === 'light') refs.themeGroup.classList.add('pos-light');
          else if (state.theme === 'dark') refs.themeGroup.classList.add('pos-dark');
          refs.themeOpts.forEach(function(opt) {
            opt.classList.toggle('is-active', opt.dataset.theme === state.theme);
          });
        }
      }

      function syncThemeFromBrowser() {
        if (state.theme === 'system') {
          applyTheme();
          renderCharts();
        }
      }

      if (typeof browserThemeQuery.addEventListener === 'function') {
        browserThemeQuery.addEventListener('change', syncThemeFromBrowser);
      } else if (typeof browserThemeQuery.addListener === 'function') {
        browserThemeQuery.addListener(syncThemeFromBrowser);
      }

      function handleThemeChange(theme, fromSite = false) {
        state.theme = theme;
        applyTheme();
        scheduleRefresh({ derived: true });
        renderCharts();
        scheduleLocalPrefsSave();
        if (!fromSite && window.GitpolarAppearance && ['light', 'dark', 'system'].includes(theme)) {
          window.GitpolarAppearance.save({ colorMode: theme }).catch(() => {});
        }
      }

      function toggleTheme() {
        var next = state.theme === 'system' ? 'light' : state.theme === 'light' ? 'dark' : 'system';
        handleThemeChange(next);
      }

      function shouldEnhanceSelect(select) {
        if (!select || select.tagName !== 'SELECT') return false;
        if (select.id === 'timeline-select') return false;
        if (select.classList.contains('hidden')) return false;
        if (select.multiple) return false;
        const size = Number(select.getAttribute('size'));
        if (Number.isFinite(size) && size > 1) return false;
        return true;
      }

      function closeCustomSelectMenus(exceptShell = null) {
        document.querySelectorAll('.custom-select.open').forEach((shell) => {
          if (exceptShell && shell === exceptShell) return;
          shell.classList.remove('open');
          const trigger = shell.querySelector('.custom-select-trigger');
          const menu = shell._customSelectMenu || shell.querySelector('.custom-select-menu');
          if (trigger) trigger.setAttribute('aria-expanded', 'false');
          if (menu) menu.classList.remove('open');
        });
      }

      function disposeCustomSelects(root = document) {
        root.querySelectorAll?.('.custom-select').forEach((shell) => {
          const menu = shell._customSelectMenu || shell.querySelector('.custom-select-menu');
          if (menu && menu.parentElement === appEl) {
            menu.remove();
          }
          shell._customSelectMenu = null;
        });
      }

      function getCustomSelectMenu(shell) {
        return shell?._customSelectMenu || shell?.querySelector('.custom-select-menu') || null;
      }

      function positionCustomSelectMenu(shell) {
        const trigger = shell?.querySelector('.custom-select-trigger');
        const menu = getCustomSelectMenu(shell);
        if (!trigger || !menu) return;
        const rect = trigger.getBoundingClientRect();
        const viewportGap = 12;
        const offset = 8;
        const belowSpace = window.innerHeight - rect.bottom - viewportGap;
        const aboveSpace = rect.top - viewportGap;
        const preferTop = belowSpace < 180 && aboveSpace > belowSpace;
        const maxHeight = Math.max(120, Math.min(240, preferTop ? aboveSpace - offset : belowSpace - offset));
        const naturalHeight = menu.scrollHeight || 0;
        const menuHeight = Math.min(naturalHeight || maxHeight, maxHeight);
        const top = preferTop
          ? Math.max(viewportGap, rect.top - offset - menuHeight)
          : Math.min(window.innerHeight - viewportGap - menuHeight, rect.bottom + offset);
        menu.style.left = `${Math.round(rect.left)}px`;
        menu.style.top = `${Math.round(top)}px`;
        menu.style.width = `${Math.round(rect.width)}px`;
        menu.style.maxHeight = `${Math.round(maxHeight)}px`;
        menu.dataset.placement = preferTop ? 'top' : 'bottom';
      }

      function syncOpenCustomSelectMenus() {
        document.querySelectorAll('.custom-select.open').forEach((shell) => {
          positionCustomSelectMenu(shell);
        });
      }

      function syncCustomSelectShell(shell, select) {
        if (!shell || !select) return;
        const trigger = shell.querySelector('.custom-select-trigger');
        const label = shell.querySelector('.custom-select-label');
        const menu = getCustomSelectMenu(shell);
        const selectedOption = select.options[select.selectedIndex] || select.options[0] || null;
        const labelText = selectedOption ? selectedOption.textContent.trim() : '';
        shell.classList.toggle('compact', select.classList.contains('compact-select'));
        shell.classList.toggle('is-disabled', !!select.disabled);
        trigger.disabled = !!select.disabled;
        label.textContent = labelText;
        trigger.title = labelText;
        menu.innerHTML = '';
        Array.from(select.options).forEach((option, index) => {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'custom-select-option';
          if (option.selected) item.classList.add('active');
          item.disabled = !!option.disabled;
          item.dataset.selectIndex = String(index);
          item.textContent = option.textContent;
          menu.appendChild(item);
        });
      }

      function toggleCustomSelect(shell) {
        const willOpen = !shell.classList.contains('open');
        closeBaudRateMenu();
        closeTimelinePicker();
        document.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
        closeCustomSelectMenus(willOpen ? shell : null);
        shell.classList.toggle('open', willOpen);
        const trigger = shell.querySelector('.custom-select-trigger');
        const menu = getCustomSelectMenu(shell);
        if (trigger) trigger.setAttribute('aria-expanded', String(willOpen));
        if (menu) {
          menu.classList.toggle('open', willOpen);
          if (willOpen) {
            positionCustomSelectMenu(shell);
          }
        }
      }

      function ensureCustomSelect(select) {
        if (!shouldEnhanceSelect(select)) return;
        let shell = select.parentElement && select.parentElement.classList.contains('custom-select')
          ? select.parentElement
          : null;

        if (!shell) {
          shell = document.createElement('div');
          shell.className = 'custom-select';
          select.parentNode.insertBefore(shell, select);
          shell.appendChild(select);

          const trigger = document.createElement('button');
          trigger.type = 'button';
          trigger.className = 'custom-select-trigger';
          trigger.setAttribute('aria-haspopup', 'listbox');
          trigger.setAttribute('aria-expanded', 'false');

          const label = document.createElement('span');
          label.className = 'custom-select-label';

          const caret = document.createElement('span');
          caret.className = 'custom-select-caret';
          caret.setAttribute('aria-hidden', 'true');
          caret.textContent = '▾';

          const menu = document.createElement('div');
          menu.className = 'floating-menu custom-select-menu';
          appEl.appendChild(menu);
          shell._customSelectMenu = menu;

          trigger.append(label, caret);
          shell.append(trigger);

          select.classList.add('custom-select-native');
          select.tabIndex = -1;

          trigger.addEventListener('click', (event) => {
            event.stopPropagation();
            if (select.disabled) return;
            toggleCustomSelect(shell);
          });

          menu.addEventListener('click', (event) => {
            const optionButton = event.target.closest('[data-select-index]');
            if (!optionButton || optionButton.disabled) return;
            event.stopPropagation();
            const nextIndex = Number(optionButton.dataset.selectIndex);
            if (!Number.isFinite(nextIndex)) {
              shell.classList.remove('open');
              return;
            }
            if (select.selectedIndex !== nextIndex) {
              select.selectedIndex = nextIndex;
              select.dispatchEvent(new Event('input', { bubbles: true }));
              select.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              syncCustomSelectShell(shell, select);
            }
            shell.classList.remove('open');
            menu.classList.remove('open');
            trigger.setAttribute('aria-expanded', 'false');
          });

          select.addEventListener('change', () => {
            syncCustomSelectShell(shell, select);
          });
        }

        const detachedMenu = getCustomSelectMenu(shell);
        if (detachedMenu && detachedMenu.parentElement !== appEl) {
          appEl.appendChild(detachedMenu);
          shell._customSelectMenu = detachedMenu;
        }
        syncCustomSelectShell(shell, select);
      }

      function syncCustomSelects(root = document) {
        root.querySelectorAll('select').forEach((select) => {
          ensureCustomSelect(select);
        });
        disableSpellcheck(root);
      }

      function disableSpellcheck(root = appEl) {
        const apply = (element) => {
          element.setAttribute('spellcheck', 'false');
          element.spellcheck = false;
        };
        if (root instanceof Element && root.matches('input, textarea, [contenteditable]')) {
          apply(root);
        }
        root.querySelectorAll?.('input, textarea, [contenteditable]').forEach(apply);
      }

      function isCompactSingleViewport() {
        return window.innerWidth <= 720;
      }

      function closeBaudRateMenu() {
        refs.baudRateAnchor.classList.remove('open');
        refs.baudRatePresetMenu.classList.remove('open');
      }

      function toggleBaudRateMenu() {
        const willOpen = !refs.baudRatePresetMenu.classList.contains('open');
        closeTimelinePicker();
        closeCustomSelectMenus();
        document.querySelectorAll('.floating-menu.open').forEach((menu) => {
          if (menu !== refs.baudRatePresetMenu) menu.classList.remove('open');
        });
        refs.baudRateAnchor.classList.toggle('open', willOpen);
        refs.baudRatePresetMenu.classList.toggle('open', willOpen);
      }

      function syncCompactLayoutState() {
        const compact = isCompactSingleViewport();
        state.ui.compactSingle = compact;
        if (!compact) {
          state.ui.compactConfigOpen = false;
        }

        appEl.classList.toggle('compact-single', compact);
        appEl.classList.toggle('sidebar-collapsed', !compact && state.ui.sidebarCollapsed);
        appEl.classList.toggle('compact-config-open', compact && state.ui.compactConfigOpen);
        appEl.classList.toggle('config-collapsed', false);

        if (refs.topbar) {
          const top = Math.round(refs.topbar.getBoundingClientRect().bottom + 12);
          appEl.style.setProperty('--compact-float-top', `${top}px`);
        }

        syncOverlayBackdropState();
        refs.serialModeBtn?.classList.toggle('is-active', !state.layoutExpanded);
        refs.parserModeBtn?.classList.toggle('is-active', state.layoutExpanded);
        if (refs.serialModeBtn) {
          if (!state.layoutExpanded) refs.serialModeBtn.setAttribute('aria-current', 'page');
          else refs.serialModeBtn.removeAttribute('aria-current');
        }
        if (refs.parserModeBtn) {
          if (state.layoutExpanded) refs.parserModeBtn.setAttribute('aria-current', 'page');
          else refs.parserModeBtn.removeAttribute('aria-current');
        }
        refs.logoModeSwitch?.classList.toggle('parser-active', state.layoutExpanded);
      }

      function setCompactConfigOpen(open) {
        if (!state.ui.compactSingle) {
          state.ui.compactConfigOpen = false;
          syncCompactLayoutState();
          return;
        }
        if (open) {
          closeTimelinePicker();
        }
        state.ui.compactConfigOpen = open;
        syncCompactLayoutState();
        if (open && state.layoutExpanded) {
          requestAnimationFrame(() => requestAnimationFrame(forceTerminalToLatest));
        }
      }

      function toggleSidebarCollapse() {
        if (state.ui.compactSingle) {
          setCompactConfigOpen(!state.ui.compactConfigOpen);
          return;
        }
        state.ui.compactConfigOpen = false;
        state.ui.sidebarCollapsed = !state.ui.sidebarCollapsed;
        syncCompactLayoutState();
        scheduleLocalPrefsSave();
      }

      function toggleLayoutMode() {
        state.layoutExpanded = !state.layoutExpanded;
        if (!state.ui.compactSingle) {
          state.ui.compactConfigOpen = false;
        }
        applyLayout();
        scheduleRefresh();
        scheduleLocalPrefsSave();
      }

      function arrangeWorkspacePanels() {
        const {
          leftColumn,
          rightColumn,
          expandedLeftTop,
          configPanel,
          parserPanel,
          chartsPanel,
          monitorPanel
        } = refs;
        if (!leftColumn || !rightColumn || !expandedLeftTop || !configPanel || !parserPanel || !chartsPanel || !monitorPanel) {
          return;
        }

        if (state.layoutExpanded) {
          expandedLeftTop.appendChild(configPanel);
          leftColumn.appendChild(expandedLeftTop);
          rightColumn.appendChild(parserPanel);
          rightColumn.appendChild(chartsPanel);
        } else {
          expandedLeftTop.appendChild(configPanel);
          leftColumn.appendChild(expandedLeftTop);
          rightColumn.appendChild(monitorPanel);
          rightColumn.appendChild(chartsPanel);
        }
      }

      function applyLayout(animate = true) {
        arrangeWorkspacePanels();
        appEl.classList.toggle('layout-expanded', state.layoutExpanded);
        refs.layoutToggleLabel.textContent = '图形解析模式';
        refs.layoutToggleBtn.title = '图形解析模式';
        if (animate && refs.layoutToggleBtn) {
          refs.layoutToggleBtn.animate([
            { transform: 'scale(0.98)' },
            { transform: 'scale(1)' }
          ], { duration: 180, easing: 'ease-out' });
        }
        syncCompactLayoutState();
        renderCharts();
        requestAnimationFrame(refreshParserResultsExpansionAvailability);
      }

      function setAdvancedPanel() {
        refs.advancedPanel.classList.remove('hidden');
      }

      function updateParserModeUI() {
        refs.parserModeSwitch?.classList.toggle('parser-active', state.parserMode === 'binary');
        document.querySelectorAll('[data-parser-mode]').forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.parserMode === state.parserMode);
        });
        refs.protocolMode.value = state.parserMode;
        refs.robotAngleUnit.value = state.parser.robotUnit;
        refs.robotDashboard.classList.toggle('hidden', state.parserMode !== 'robot');
        refs.textParserPane.classList.toggle('hidden', state.parserMode !== 'text');
        refs.binaryParserPane.classList.toggle('hidden', state.parserMode !== 'binary');
      }

      function toggleMenu(menuEl) {
        const willOpen = !menuEl.classList.contains('open');
        closeTimelinePicker();
        closeBaudRateMenu();
        closeCustomSelectMenus();
        if (!willOpen) {
          setPendingUserConfigAction('');
        }
        document.querySelectorAll('.floating-menu.open').forEach((menu) => {
          if (menu !== menuEl) menu.classList.remove('open');
        });
        menuEl.classList.toggle('open', willOpen);
        syncOverlayBackdropState();
      }

      function syncOverlayBackdropState() {
        const pickerOpen = refs.timelineRibbonShell?.classList.contains('picker-open');
        const systemMenuOpen = refs.systemMenu?.classList.contains('open');
        const showBackdrop = Boolean(state.ui.compactConfigOpen || pickerOpen || systemMenuOpen);
        appEl.classList.toggle('ui-backdrop-open', showBackdrop);
        refs.mobileConfigBackdrop.setAttribute('aria-hidden', showBackdrop ? 'false' : 'true');
      }

      function closeTimelinePicker() {
        refs.timelineRibbonShell.classList.remove('picker-open');
        if (state.ui.timelineExportOpenId) {
          state.ui.timelineExportOpenId = null;
          renderTimelineSelect();
        }
        syncOverlayBackdropState();
      }

      function toggleTimelinePicker() {
        const willOpen = !refs.timelineRibbonShell.classList.contains('picker-open');
        closeBaudRateMenu();
        closeCustomSelectMenus();
        document.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
        if (!willOpen) {
          closeTimelinePicker();
          return;
        }
        if (state.ui.compactSingle && state.ui.compactConfigOpen) {
          state.ui.compactConfigOpen = false;
          syncCompactLayoutState();
        }
        renderTimelineSelect();
        refs.timelineRibbonShell.classList.add('picker-open');
        syncOverlayBackdropState();
      }

      function openVersionModal() {
        refs.versionModalBackdrop?.classList.add('open');
        refs.versionModalBackdrop?.setAttribute('aria-hidden', 'false');
        document.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
        syncOverlayBackdropState();
        refs.versionModalClose?.focus();
      }

      function closeVersionModal() {
        refs.versionModalBackdrop?.classList.remove('open');
        refs.versionModalBackdrop?.setAttribute('aria-hidden', 'true');
      }

      function isLocalOfflineRuntime() {
        if (window.__STANDROBOT_OFFLINE_STANDALONE) return true;
        const host = window.location.hostname;
        return window.location.protocol === 'file:'
          || host === 'localhost'
          || host === '127.0.0.1'
          || host === '::1'
          || host === '[::1]';
      }

      function syncVersionDisplay() {
        const localMode = isLocalOfflineRuntime();
        const versionLabel = localMode ? `离线版本 v${VERSION}` : `在线版本 v${VERSION}`;
        appEl.classList.toggle('runtime-local', localMode);
        refs.versionInfoBtn?.classList.toggle('is-local', localMode);
        if (refs.runtimeModeLabel) refs.runtimeModeLabel.textContent = `关于 v${VERSION}`;
        if (refs.onlineModeChip) {
          refs.onlineModeChip.textContent = localMode ? '本地模式' : '在线模式';
          refs.onlineModeChip.setAttribute('aria-hidden', 'false');
          refs.onlineModeChip.title = localMode ? '当前使用本地文件或本地站点' : '当前使用在线站点';
        }
        if (refs.versionModalTitle) {
          refs.versionModalTitle.textContent = `standrobot串口 ${versionLabel}`;
        }
        if (refs.versionCurrentLabel) {
          refs.versionCurrentLabel.textContent = versionLabel;
        }
        syncVersionHeroAction(localMode);
      }

      function syncVersionHeroAction(localMode) {
        const action = refs.downloadLocalLinkHero;
        if (action) {
          action.textContent = '下载离线版到本地';
          action.setAttribute('href', window.location.protocol === 'file:' ? 'index.html' : '/serial/offline.html');
          action.setAttribute('download', DOWNLOAD_HTML_FILENAME);
          action.removeAttribute('target');
          action.removeAttribute('rel');
        }
        refs.versionHeroActionWrap?.classList.toggle('hidden', localMode);
      }

      function closeMenus(event) {
        const target = event?.target instanceof Element ? event.target : null;
        if (!target || (!target.closest('.chart-config') && !target.closest('.chart-axis-binding-picker') && !target.closest('.chart-toolbar') && !target.closest('.chart-order-tools') && !target.closest('[data-chart-view-chip]'))) {
          let closedChartConfig = false;
          state.charts.forEach((chart) => {
            if (!chart.open) return;
            chart.open = false;
            closedChartConfig = true;
            const panel = refs.chartList?.querySelector(`[data-chart-id="${chart.id}"]`);
            if (panel) {
              panel.classList.remove('is-open');
              const config = panel.querySelector('.chart-config');
              if (config) config.classList.remove('open');
            }
          });
          if (closedChartConfig) scheduleChartPaint();
        }
        if (!target || (!target.closest('.chart-axis-binding-picker') && !target.closest('[data-chart-view-chip]'))) {
          state.ui.chartPickerOpenId = '';
          state.charts.forEach((chart) => syncChartViewUi(chart));
        }
        if (target?.closest('.menu-anchor')) return;
        if (target?.closest('#timeline-ribbon-shell')) return;
        if (target?.closest('#baud-rate-anchor')) return;
        if (target?.closest('.custom-select')) return;
        if (!target.closest('.menu-anchor')) {
          setPendingUserConfigAction('');
        }
        document.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
        refs.baudRateAnchor?.classList.remove('open');
        closeCustomSelectMenus();
        closeTimelinePicker();
      }

      function addSystemLog(message, level = 'sys') {
        console.info(`[${level}] ${message}`);
        const text = String(message || '');
        const timestamp = nowPreciseMs();
        const event = buildEvent(level, [], text, {
          timestamp,
          metadata: { level }
        });
        state.session.liveEvents.push(event);
        trimLiveEvents();
        if (state.activeTimelineId === 'realtime') {
          scheduleRefresh({
            stats: false,
            timelineBar: false,
            derived: false,
            monitor: true,
            charts: false,
            extensionButtons: false,
            extensionPanel: false
          });
        }
      }

      function addInitialWebSerialStatusLog() {
        state.serial.supported = isWebSerialApiAvailable();
        if (state.serial.supported) {
          addSystemLog('Web Serial API 已就绪', 'meta');
        } else if (!window.isSecureContext && window.location.protocol === 'http:') {
          addSystemLog('当前为 HTTP 访问，浏览器已禁用串口权限；请先安装内网根证书并切换至 HTTPS 访问。', 'error');
        } else {
          addSystemLog('当前浏览器不支持 Web Serial API，请使用桌面版 Chrome 或 Edge 访问。', 'error');
        }
        updateSerialStatus();
      }

      function resetRxSegmentationState() {
        state.serial.rxActiveEvent = null;
        state.serial.pendingCR = false;
        state.serial.pendingRxBytes = null;
      }

      function resetSerialSendQueue() {
        state.serial.sendBusy = false;
        state.serial.sendInFlight = Promise.resolve();
      }

      async function performSerialWrite(bytes) {
        if (!state.serial.connected || !state.serial.writer || state.serial.disconnecting) {
          return false;
        }
        state.serial.sendBusy = true;
        try {
          await state.serial.writer.ready;
          if (!state.serial.connected || !state.serial.writer || state.serial.disconnecting) {
            return false;
          }
          await state.serial.writer.write(bytes);
          return true;
        } finally {
          state.serial.sendBusy = false;
        }
      }

      function normalizeRxSegmentText(text) {
        return String(text ?? '').replace(/\r\n|\r|\n$/, '');
      }

      // 合并两个字节串（用于把上一 chunk 遗留的未完成字节拼到下一次读取前面）
      function concatRxBytes(head, tail) {
        const a = head instanceof Uint8Array ? head : Uint8Array.from(head || []);
        const b = tail instanceof Uint8Array ? tail : Uint8Array.from(tail || []);
        if (!a.length) return b;
        if (!b.length) return a;
        const merged = new Uint8Array(a.length + b.length);
        merged.set(a, 0);
        merged.set(b, a.length);
        return merged;
      }

      // 本段末尾未完成的多字节序列所占字节数：需携带到下次读取合并解码，否则产生 U+FFFD
      function getIncompleteRxTailLength(bytes, encoding) {
        const length = bytes?.length || 0;
        if (!length) return 0;
        const enc = String(encoding || 'utf-8').toLowerCase();
        if (enc === 'utf-16le' || enc === 'utf-16' || enc === 'utf16le') {
          return length % 2 === 1 ? 1 : 0;
        }
        if (enc !== 'utf-8' && enc !== 'utf8') return 0;
        let continuations = 0;
        let index = length - 1;
        while (index >= 0 && bytes[index] >= 0x80 && bytes[index] <= 0xbf) {
          continuations += 1;
          index -= 1;
        }
        if (index < 0) return 0;
        const lead = bytes[index];
        let expected = 0;
        if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
        else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
        else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
        else return 0;
        const available = continuations + 1;
        return available < expected ? available : 0;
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

      function forEachRxDisplayChunk(segmentBytes, handler, encoding = state.settings.textEncoding) {
        const bytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes || []);
        if (!bytes.length) return;
        const segmentCount = Math.max(1, Math.ceil(bytes.length / MAX_RX_OPEN_EVENT_BYTES));
        let segmentIndex = 0;
        let offset = 0;
        while (offset < bytes.length) {
          let end = Math.min(bytes.length, offset + MAX_RX_OPEN_EVENT_BYTES);
          // 切片边界回退到字符起点，避免多字节字符被切断后分别解码成 U+FFFD
          if (end < bytes.length) {
            let guard = 0;
            while (end > offset && guard < 8) {
              const tailLength = getIncompleteRxTailLength(bytes.subarray(offset, end), encoding);
              if (tailLength === 0) break;
              end -= tailLength;
              guard += 1;
            }
            if (end <= offset) {
              end = Math.min(bytes.length, offset + MAX_RX_OPEN_EVENT_BYTES);
            }
          }
          handler(bytes.slice(offset, end), segmentIndex, segmentCount);
          offset = end;
          segmentIndex += 1;
        }
      }

      function isUtf16LeEncoding(encoding) {
        return normalizeEncodingLabel(encoding) === 'utf-16le';
      }

      // 编码感知地识别行终止符：UTF-16LE 按 2 字节码元判断，返回 { endIndex, loneCR } 或 null
      function getRxLineTerminator(source, index, encoding) {
        if (isUtf16LeEncoding(encoding)) {
          if (index + 1 >= source.length) return null;
          const codeUnit = source[index] | (source[index + 1] << 8);
          if (codeUnit === 0x000a) return { endIndex: index + 2, loneCR: false };
          if (codeUnit === 0x000d) {
            const hasLf = index + 3 < source.length && source[index + 2] === 0x0a && source[index + 3] === 0x00;
            return { endIndex: hasLf ? index + 4 : index + 2, loneCR: !hasLf };
          }
          return null;
        }
        const value = source[index];
        if (value === 0x0d) {
          const hasLf = index + 1 < source.length && source[index + 1] === 0x0a;
          return { endIndex: hasLf ? index + 2 : index + 1, loneCR: !hasLf };
        }
        if (value === 0x0a) return { endIndex: index + 1, loneCR: false };
        return null;
      }

      // 上一 chunk 以孤立 CR 收尾时，下一 chunk 开头需跳过的 LF 字节数
      function getRxLeadingLfSkip(source, encoding) {
        if (isUtf16LeEncoding(encoding)) {
          return (source.length >= 2 && source[0] === 0x0a && source[1] === 0x00) ? 2 : 0;
        }
        return source[0] === 0x0a ? 1 : 0;
      }

      // 将一段接收字节按行切分（实时与回放两条路径共用，避免逻辑漂移）
      function segmentRxSource(source, encoding, carry) {
        const step = isUtf16LeEncoding(encoding) ? 2 : 1;
        const lines = [];
        let tail = null;
        let segmentStart = 0;
        let index = 0;
        if (carry.pendingCR) {
          carry.pendingCR = false;
          const skip = getRxLeadingLfSkip(source, encoding);
          if (skip) {
            index = skip;
            segmentStart = skip;
          }
        }
        while (index < source.length) {
          const terminator = getRxLineTerminator(source, index, encoding);
          if (terminator) {
            const segmentBytes = source.slice(segmentStart, terminator.endIndex);
            if (segmentBytes.length) lines.push(segmentBytes);
            carry.pendingCR = terminator.loneCR && terminator.endIndex === source.length;
            index = terminator.endIndex;
            segmentStart = terminator.endIndex;
            continue;
          }
          index += step;
        }
        if (segmentStart < source.length) {
          tail = source.slice(segmentStart);
        }
        return { lines, tail };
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
        scheduleRefresh({
          stats: true,
          timelineBar: true,
          derived: true,
          monitor: true,
          charts: true,
          extensionButtons: true,
          extensionPanel: true
        });
        scheduleMcpBridgeSync(320);
      }

      function buildEvent(direction, bytes, displayText, extra = {}) {
        const timestamp = normalizeTimestampMs(extra.timestamp);
        const text = displayText ?? decodeBytes(bytes, state.settings.textEncoding);
        return {
          id: uid('evt'),
          timestamp,
          direction,
          type: direction,
          bytes: Array.from(bytes || []),
          text,
          rawText: text,
          hex: bytesToHex(bytes),
          metadata: extra.metadata || {}
        };
      }

      function getEventDisplayText(event) {
        return String(event?.rawText || event?.text || '');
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
        invalidateDerivedDataCaches();
        scheduleRefresh();
      }

      function createRxEventFromSegment(segmentBytes, timestamp, rawChunkId = '', metadataExtra = {}) {
        const bytes = segmentBytes instanceof Uint8Array ? segmentBytes : Uint8Array.from(segmentBytes);
        const text = normalizeRxSegmentText(decodeBytes(bytes, state.settings.textEncoding));
        return buildEvent('rx', bytes, text, {
          timestamp,
          metadata: {
            ...(metadataExtra || {}),
            rxOpen: true,
            rawChunkIds: rawChunkId ? [rawChunkId] : []
          }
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
            ...new Set([...(event.metadata?.rawChunkIds || []), ...(rawChunkId ? [rawChunkId] : [])])
          ]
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
          syntheticSplit
        };
        state.serial.rxActiveEvent = null;
        if (processRules) {
          processPresetExpectations(event);
          processConditionRules(event);
        }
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
            syntheticSplit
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
                rawChunkIds: chunk.id ? [chunk.id] : []
              }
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
            rxOpen: true
          };
        }
        return events;
      }

      function expandTextSamplesFromRawChunks(rawChunks = []) {
        return rebuildEventsFromRawChunks(rawChunks)
          .filter(isParsableTextSampleEvent)
          .map((event) => createTextSampleFromEvent(event));
      }

      // 未收到换行的半条（rxOpen 为 true）不参与解析；超长兜底切分出来的仍参与
      function isParsableTextSampleEvent(event) {
        if (!event) return false;
        if (event.direction !== 'rx' && event.direction !== 'tx') return false;
        return event.metadata?.rxOpen !== true;
      }

      function expandTextSamplesFromEvents(events = []) {
        return (events || [])
          .filter(isParsableTextSampleEvent)
          .map((event) => createTextSampleFromEvent(event));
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
          rawText: text
        };
      }

      function processConditionRules(event) {
        if (!state.conditionSend.enabled || !state.serial.connected || state.serial.disconnecting) return;
        state.conditionSend.rules.forEach((rule) => {
          if (!rule.enabled || !hasByteBackedValue(rule.pattern, rule.patternRawHex) || !hasByteBackedValue(rule.response, rule.responseRawHex)) return;
          const matched = matchesConditionRule(event, rule);
          if (matched) {
            const conditionDescription = getConditionRuleDescription(rule);
            event.metadata = {
              ...(event.metadata || {}),
              conditionMatched: true,
              conditionDescription
            };
            mergeRawChunkMetadata(event.metadata.rawChunkIds, {
              conditionMatched: true,
              conditionDescription
            });
            const { payload, sendOptions } = getSendRecordPayloadArgs(rule, 'response', 'responseRawHex');
            sendPayload(payload, 'condition', sendOptions, {
              conditionSend: true,
              conditionDescription
            }).then((success) => {
              if (success) pulseMode('condition');
            });
          }
        });
      }

      function captureEvent(direction, bytes, displayText, extra = {}) {
        const event = buildEvent(direction, bytes, displayText, extra);
        processPresetExpectations(event);
        state.session.liveEvents.push(event);
        trimLiveEvents();
        if (direction === 'tx') state.session.txBytes += event.bytes.length || 0;
        if (direction === 'rx') {
          state.session.rxBytes += event.bytes.length || 0;
          processConditionRules(event);
        }
        scheduleRefresh({
          stats: true,
          timelineBar: true,
          derived: true,
          monitor: true,
          charts: true,
          extensionButtons: true,
          extensionPanel: true
        });
        scheduleMcpBridgeSync(260);
        return event;
      }

      function updateSerialStatus() {
        scheduleMcpBridgeSync(120);
        refs.serialStatusDot.className = `status-dot ${state.serial.connected ? 'connected' : (state.serial.supported ? 'warn' : 'offline')}`;
        refs.serialStatusText.textContent = state.serial.connected
          ? '串口已连接'
          : (state.serial.supported ? '就绪，等待连接' : '不支持 Web Serial API');
        refs.deviceVid.textContent = state.serial.deviceInfo.vid;
        refs.devicePid.textContent = state.serial.deviceInfo.pid;
        const hintActive = Date.now() < state.ui.connectHintUntil && !!state.ui.connectHintText;
        const releaseActive = Boolean(state.serial.blurReleaseActive);
        const reconnecting = !state.serial.connected && state.serial.reconnectPhase === 'trying';
        const applyingOptions = reconnecting && isSerialOptionsApplyReason(state.serial.reconnectReason);
        refs.connectBtn.classList.toggle('is-disconnect', state.serial.connected && !releaseActive && !hintActive);
        refs.connectBtn.classList.toggle('is-release-hold', releaseActive || reconnecting);
        refs.connectBtn.classList.toggle('is-hint-error', !state.serial.supported || (hintActive && state.ui.connectHintKind === 'error'));
        if (!state.serial.supported) {
          const isHttpLan = !window.isSecureContext && window.location.protocol === 'http:' && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname);
          if (isHttpLan) {
            refs.serialStatusText.textContent = '首次需安装证书启用串口';
            refs.connectBtn.textContent = '安装证书并连接串口';
            refs.connectBtn.title = '首次使用自动下载安装内网证书，完成后自动进入 HTTPS 打开 COM 串口';
          } else {
            refs.connectBtn.textContent = '不支持 Web Serial API';
            refs.connectBtn.title = '请使用桌面 Chrome 或 Edge，并通过 HTTPS 或 localhost 访问。';
          }
          updateSignalControlsUI();
          return;
        }
        refs.connectBtn.title = state.serial.connected ? '断开串口连接' : '连接串口设备';
        if (hintActive) {
          refs.connectBtn.textContent = state.ui.connectHintText;
          updateSignalControlsUI();
          return;
        }
        if (reconnecting) {
          refs.connectBtn.textContent = applyingOptions
            ? '正在应用参数 | 请稍候'
            : (
                state.serial.reconnectFailureKind && state.serial.reconnectFailureKind !== 'missing'
                  ? '重连失败 | 串口可能被占用'
                  : '正在重连 | 点击取消重连'
              );
        } else if (releaseActive) {
          refs.connectBtn.textContent = `失焦断连 | ${formatDuration(state.serial.blurReleaseElapsedMs)}`;
        } else if (state.serial.connected) {
          const elapsed = formatDuration(Date.now() - state.serial.connectedAt);
          refs.connectBtn.textContent = `断开连接 | ${elapsed}`;
        } else {
          refs.connectBtn.textContent = '连接设备 | 当前未连接';
        }
        updateSignalControlsUI();
      }

      function signalValueLabel(value) {
        if (value === true) return '开';
        if (value === false) return '关';
        return '-';
      }

      function isAutoHardwareFlowControlActive() {
        if (state.serial.connected) {
          return state.serial.activeFlowControl === 'hardware';
        }
        return state.settings.flowControl === 'hardware';
      }

      function isSignalReleaseActive() {
        return state.settings.releaseSignalsOnBlur
          && (!state.ui.windowFocused || document.visibilityState === 'hidden');
      }

      function getEffectiveSignalOutputs() {
        const releaseActive = isSignalReleaseActive();
        const autoHardwareFlow = isAutoHardwareFlowControlActive();
        return {
          releaseActive,
          autoHardwareFlow,
          dtr: releaseActive ? false : Boolean(state.settings.signalDtr),
          rts: releaseActive ? false : (autoHardwareFlow ? false : Boolean(state.settings.signalRts)),
          break: releaseActive ? false : Boolean(state.settings.signalBreak)
        };
      }

      function updateSignalControlsUI() {
        const effective = getEffectiveSignalOutputs();
        const autoHardwareFlowConfigured = state.settings.flowControl === 'hardware';
        const rtsManaged = effective.autoHardwareFlow;

        if (refs.onlyUsbCom) refs.onlyUsbCom.checked = state.settings.onlyUsbCom !== false;
        refs.releaseOnBlur.checked = state.settings.releaseSignalsOnBlur;
        refs.releaseOnBlur.disabled = !state.serial.supported;
        refs.releaseOnBlurChip.classList.toggle('is-disabled', !state.serial.supported);

        refs.flowControl.checked = autoHardwareFlowConfigured;
        refs.flowControl.disabled = !state.serial.supported;
        refs.flowControlChip.classList.toggle('is-disabled', !state.serial.supported);

        const outputDefs = [
          { input: refs.signalDtr, chip: refs.signalDtrChip, value: effective.dtr, disabled: !state.serial.supported },
          { input: refs.signalRts, chip: refs.signalRtsChip, value: effective.rts, disabled: !state.serial.supported || rtsManaged },
          { input: refs.signalBreak, chip: refs.signalBreakChip, value: effective.break, disabled: !state.serial.supported }
        ];
        outputDefs.forEach(({ input, chip, value, disabled }) => {
          input.checked = value;
          input.disabled = disabled;
          chip.classList.toggle('is-disabled', disabled);
        });
        refs.signalRtsChip.title = rtsManaged
          ? 'RTS/CTS 流控生效时，RTS 由系统自动接管。'
          : '手动控制 RTS';

        const inputDefs = [
          { el: refs.signalCtsReadout, valueEl: refs.signalCtsValue, value: state.serial.signalInputs.cts },
          { el: refs.signalDsrReadout, valueEl: refs.signalDsrValue, value: state.serial.signalInputs.dsr },
          { el: refs.signalDcdReadout, valueEl: refs.signalDcdValue, value: state.serial.signalInputs.dcd },
          { el: refs.signalRiReadout, valueEl: refs.signalRiValue, value: state.serial.signalInputs.ri }
        ];
        inputDefs.forEach(({ el, valueEl, value }) => {
          valueEl.textContent = signalValueLabel(value);
          el.classList.toggle('is-on', value === true);
        });
      }

      async function applySerialSignalOutputs() {
        if (!state.serial.connected || !state.serial.port || typeof state.serial.port.setSignals !== 'function') return;
        try {
          const effective = getEffectiveSignalOutputs();
          const signalPayload = {
            dataTerminalReady: effective.dtr,
            break: effective.break
          };
          if (effective.releaseActive || !effective.autoHardwareFlow) {
            signalPayload.requestToSend = effective.rts;
          }
          await state.serial.port.setSignals(signalPayload);
          updateSignalControlsUI();
        } catch (error) {
          console.warn('setSignals failed', error);
        }
      }

      async function refreshSerialSignalInputs() {
        if (!state.serial.connected || !state.serial.port || typeof state.serial.port.getSignals !== 'function') {
          state.serial.signalInputs.cts = null;
          state.serial.signalInputs.dsr = null;
          state.serial.signalInputs.dcd = null;
          state.serial.signalInputs.ri = null;
          updateSignalControlsUI();
          return;
        }
        try {
          const signals = await state.serial.port.getSignals();
          state.serial.signalInputs.cts = typeof signals.clearToSend === 'boolean' ? signals.clearToSend : null;
          state.serial.signalInputs.dsr = typeof signals.dataSetReady === 'boolean' ? signals.dataSetReady : null;
          state.serial.signalInputs.dcd = typeof signals.dataCarrierDetect === 'boolean' ? signals.dataCarrierDetect : null;
          state.serial.signalInputs.ri = typeof signals.ringIndicator === 'boolean' ? signals.ringIndicator : null;
          updateSignalControlsUI();
        } catch (error) {
          console.warn('getSignals failed', error);
        }
      }

      function startSerialSignalPolling() {
        stopSerialSignalPolling();
        if (!state.serial.connected) return;
        refreshSerialSignalInputs();
        state.serial.signalPollTimer = window.setInterval(() => {
          refreshSerialSignalInputs();
        }, 800);
      }

      function stopSerialSignalPolling() {
        if (state.serial.signalPollTimer) {
          clearInterval(state.serial.signalPollTimer);
          state.serial.signalPollTimer = null;
        }
      }

      function normalizeSerialBaudRate(value, fallback = state.settings.baudRate) {
        const fallbackValue = Math.max(1, Math.floor(Number(fallback) || 115200));
        const parsed = Number(String(value ?? '').trim());
        if (!Number.isFinite(parsed) || parsed < 1) return fallbackValue;
        return Math.max(1, Math.floor(parsed));
      }

      function normalizeSerialDataBits(value) {
        const parsed = Number(value);
        return [7, 8].includes(parsed) ? parsed : 8;
      }

      function normalizeSerialStopBits(value) {
        const parsed = Number(value);
        return [1, 2].includes(parsed) ? parsed : 1;
      }

      function normalizeSerialParity(value) {
        return ['none', 'even', 'odd'].includes(value) ? value : 'none';
      }

      function getSerialOpenOptions({ commit = false } = {}) {
        const options = {
          baudRate: normalizeSerialBaudRate(refs.baudRate?.value, state.settings.baudRate),
          dataBits: normalizeSerialDataBits(refs.dataBits?.value || state.settings.dataBits),
          stopBits: normalizeSerialStopBits(refs.stopBits?.value || state.settings.stopBits),
          parity: normalizeSerialParity(refs.parity?.value || state.settings.parity),
          flowControl: refs.flowControl?.checked ? 'hardware' : 'none',
          bufferSize: SERIAL_BUFFER_SIZE
        };
        if (commit) {
          refs.baudRate.value = String(options.baudRate);
          refs.dataBits.value = String(options.dataBits);
          refs.stopBits.value = String(options.stopBits);
          refs.parity.value = options.parity;
          refs.flowControl.checked = options.flowControl === 'hardware';
          syncCustomSelects(refs.configPanel || document);
        }
        return options;
      }

      function getSerialOpenOptionsSignature(options = getSerialOpenOptions()) {
        return [
          options.baudRate,
          options.dataBits,
          options.stopBits,
          options.parity,
          options.flowControl
        ].join('|');
      }

      function isSerialOptionsApplyReason(reason) {
        return reason === 'serial-options-apply' || reason === 'flow-control-apply';
      }

      function clearSerialReconfigureTimer() {
        if (state.serial.reconfigureTimer) {
          clearTimeout(state.serial.reconfigureTimer);
          state.serial.reconfigureTimer = 0;
        }
      }

      function setSerialOptionsApplyState(reason) {
        state.serial.reconnectWanted = true;
        state.serial.reconnectPending = true;
        state.serial.reconnectPhase = 'trying';
        state.serial.reconnectReason = isSerialOptionsApplyReason(reason) ? reason : 'serial-options-apply';
        state.serial.reconnectFailureKind = '';
        state.serial.reconnectFailureDetail = '';
        state.serial.reconnectNoticeShown = false;
        state.serial.reconnectSince = 0;
        state.serial.reconnectResumeElapsedMs = state.serial.connectedAt
          ? Math.max(0, Date.now() - state.serial.connectedAt)
          : 0;
        updateSerialStatus();
      }

      async function applySerialOpenOptionsNow(reason = 'serial-options-change') {
        clearSerialReconfigureTimer();
        const options = syncSerialOptionState(getSerialOpenOptions({ commit: true }));
        const nextSignature = getSerialOpenOptionsSignature(options);
        state.serial.pendingOpenSignature = nextSignature;
        updateSignalControlsUI();

        if (state.serial.reconfigureTask) {
          state.serial.reconfigureQueued = true;
          return state.serial.reconfigureTask;
        }
        if (!state.serial.connected || state.serial.disconnecting || state.serial.blurReleaseActive) {
          state.serial.pendingOpenSignature = '';
          return false;
        }
        if (nextSignature === state.serial.activeOpenSignature) {
          state.serial.pendingOpenSignature = '';
          return true;
        }

        const task = (async () => {
          while (true) {
            state.serial.reconfigureQueued = false;
            const currentOptions = syncSerialOptionState(getSerialOpenOptions({ commit: true }));
            const currentSignature = getSerialOpenOptionsSignature(currentOptions);
            state.serial.pendingOpenSignature = currentSignature;

            if (!state.serial.connected || state.serial.disconnecting || state.serial.blurReleaseActive) {
              return false;
            }
            if (currentSignature === state.serial.activeOpenSignature) {
              state.serial.pendingOpenSignature = '';
              return true;
            }

            const targetPort = state.serial.port || state.serial.portHint;
            if (!targetPort) {
              toast('参数未应用', '当前串口句柄不可用，请重新连接设备。', 'warn');
              return false;
            }

            const applyReason = isSerialOptionsApplyReason(reason) ? reason : 'serial-options-apply';
            setSerialOptionsApplyState(applyReason);
            await disconnectSerial(applyReason, { awaitCleanup: true });
            const connected = await connectSerial(applyReason, targetPort);
            if (!connected) {
              return false;
            }

            const latestSignature = getSerialOpenOptionsSignature(getSerialOpenOptions());
            if (!state.serial.reconfigureQueued && latestSignature === state.serial.activeOpenSignature) {
              state.serial.pendingOpenSignature = '';
              return true;
            }
          }
        })().finally(() => {
          state.serial.reconfigureTask = null;
          state.serial.reconfigureQueued = false;
          state.serial.pendingOpenSignature = '';
          updateSerialStatus();
        });

        state.serial.reconfigureTask = task;
        return task;
      }

      function scheduleSerialOpenOptionsApply(reason = 'serial-options-change', { immediate = false } = {}) {
        const options = syncSerialOptionState(getSerialOpenOptions({ commit: immediate }));
        const signature = getSerialOpenOptionsSignature(options);
        state.serial.pendingOpenSignature = signature;
        updateSignalControlsUI();
        if (!state.serial.connected && !state.serial.reconfigureTask) {
          state.serial.pendingOpenSignature = '';
          return;
        }
        if (signature === state.serial.activeOpenSignature && !state.serial.reconfigureTask) {
          state.serial.pendingOpenSignature = '';
          return;
        }
        clearSerialReconfigureTimer();
        if (immediate) {
          applySerialOpenOptionsNow(reason).catch((error) => {
            console.warn('apply serial options failed', error);
          });
          return;
        }
        state.serial.reconfigureTimer = window.setTimeout(() => {
          state.serial.reconfigureTimer = 0;
          applySerialOpenOptionsNow(reason).catch((error) => {
            console.warn('apply serial options failed', error);
          });
        }, SERIAL_RECONFIGURE_DEBOUNCE_MS);
      }

      function syncSerialOptionState(options = getSerialOpenOptions()) {
        state.settings.baudRate = String(options.baudRate);
        state.settings.dataBits = options.dataBits;
        state.settings.stopBits = options.stopBits;
        state.settings.parity = options.parity;
        state.settings.flowControl = options.flowControl;
        return options;
      }

      function cachePortInfoHint(port) {
        const info = port?.getInfo ? port.getInfo() : {};
        state.serial.portInfoHint = {
          usbVendorId: info.usbVendorId || null,
          usbProductId: info.usbProductId || null
        };
      }

      function syncSerialPortInfo(port) {
        const info = port?.getInfo ? port.getInfo() : {};
        cachePortInfoHint(port);
        state.serial.deviceInfo.vid = info.usbVendorId ? `0x${info.usbVendorId.toString(16).toUpperCase()}` : '-';
        state.serial.deviceInfo.pid = info.usbProductId ? `0x${info.usbProductId.toString(16).toUpperCase()}` : '-';
        state.serial.deviceInfo.description = info.usbVendorId || info.usbProductId ? 'USB Serial Device' : 'Browser metadata unavailable';
        state.serial.deviceInfo.online = 'Online';
      }

      function clearSerialPortInfo() {
        state.serial.deviceInfo.vid = '-';
        state.serial.deviceInfo.pid = '-';
        state.serial.deviceInfo.description = '浏览器未提供';
        state.serial.deviceInfo.online = 'Offline';
        state.serial.signalInputs.cts = null;
        state.serial.signalInputs.dsr = null;
        state.serial.signalInputs.dcd = null;
        state.serial.signalInputs.ri = null;
      }

      function portMatchesInfoHint(port) {
        if (!port || !state.serial.portInfoHint) return false;
        const info = port.getInfo ? port.getInfo() : {};
        return Boolean(
          state.serial.portInfoHint.usbVendorId
          && state.serial.portInfoHint.usbProductId
          && info.usbVendorId === state.serial.portInfoHint.usbVendorId
          && info.usbProductId === state.serial.portInfoHint.usbProductId
        );
      }

      function shouldScheduleReconnect(reason = 'auto') {
        if (!state.serial.portHint) return false;
        if (reason === 'blur-release') {
          return Boolean(state.settings.releaseSignalsOnBlur)
            && state.ui.windowFocused
            && document.visibilityState === 'visible';
        }
        return Boolean(state.settings.autoReconnect);
      }

      function resetReconnectState(keepReleaseState = false) {
        state.serial.reconnectSession += 1;
        state.serial.reconnectWanted = false;
        state.serial.reconnectPending = false;
        state.serial.reconnectCandidate = null;
        state.serial.reconnectPhase = 'idle';
        state.serial.reconnectReason = 'none';
        state.serial.reconnectFailureKind = '';
        state.serial.reconnectFailureDetail = '';
        state.serial.reconnectNoticeShown = false;
        state.serial.reconnectSince = 0;
        state.serial.reconnectResumeElapsedMs = 0;
        if (state.serial.reconnectWakeResolve) {
          state.serial.reconnectWakeResolve();
          state.serial.reconnectWakeResolve = null;
        }
        if (!keepReleaseState) {
          state.serial.blurReleaseActive = false;
          state.serial.blurReleaseElapsedMs = 0;
        }
      }

      function markReconnectPending(reason = 'auto') {
        if (state.serial.reconnectPhase === 'trying') return;
        state.serial.reconnectWanted = true;
        state.serial.reconnectPending = true;
        state.serial.reconnectPhase = 'trying';
        state.serial.reconnectReason = reason;
        state.serial.reconnectFailureKind = '';
        state.serial.reconnectFailureDetail = '';
        state.serial.reconnectNoticeShown = false;
        state.serial.reconnectSince = 0;
        updateSerialStatus();
      }

      function cancelReconnectState(options = {}) {
        const {
          keepReleaseState = false,
          clearPortHint = false
        } = options;
        resetReconnectState(keepReleaseState);
        if (clearPortHint) {
          state.serial.port = null;
          state.serial.portHint = null;
          state.serial.portInfoHint = null;
          state.serial.disconnectedPortRef = null;
        }
        updateSerialStatus();
      }

      function wakeReconnectLoop() {
        if (state.serial.reconnectWakeResolve) {
          const resolve = state.serial.reconnectWakeResolve;
          state.serial.reconnectWakeResolve = null;
          resolve();
        }
      }

      function waitForReconnectWake(delayMs, session) {
        return new Promise((resolve) => {
          const timer = window.setTimeout(() => {
            if (state.serial.reconnectWakeResolve === wake) {
              state.serial.reconnectWakeResolve = null;
            }
            resolve();
          }, delayMs);
          const wake = () => {
            clearTimeout(timer);
            if (state.serial.reconnectSession !== session) {
              resolve();
              return;
            }
            resolve();
          };
          state.serial.reconnectWakeResolve = wake;
        });
      }

      function beginReconnectLoop(reason = 'auto') {
        if (state.serial.reconnectTask) {
          state.serial.reconnectPending = true;
          wakeReconnectLoop();
          return state.serial.reconnectTask;
        }
        const session = ++state.serial.reconnectSession;
        state.serial.reconnectWanted = true;
        state.serial.reconnectPending = true;
        state.serial.reconnectReason = reason;
        state.serial.reconnectPhase = 'trying';
        state.serial.reconnectFailureDetail = '';
        state.serial.reconnectFailureKind = '';
        state.serial.reconnectNoticeShown = false;
        state.serial.reconnectSince = 0;
        state.serial.reconnectTask = (async () => {
          while (
            state.serial.reconnectWanted
            && !state.serial.connected
            && state.serial.reconnectSession === session
          ) {
            if (state.serial.reconnectReason !== 'blur-release' && shouldWaitForBlurReconnect()) {
              enterBlurReconnectWait(state.serial.blurReleaseElapsedMs || 0);
              break;
            }
            if (state.serial.disconnecting) {
              await waitForReconnectWake(30, session);
              continue;
            }
            state.serial.reconnectPhase = 'trying';
            updateSerialStatus();
            try {
              const connected = await attemptReconnectOnce(session);
              if (connected) {
                return true;
              }
            } catch (error) {
              const errInfo = getSerialErrorInfo(error, '自动重连失败');
              surfaceReconnectFailure(errInfo.detail, errInfo.kind);
            }
            if (!state.serial.reconnectWanted || state.serial.connected || state.serial.reconnectSession !== session) {
              break;
            }
            state.serial.reconnectPending = false;
            await waitForReconnectWake(20, session);
          }
          return false;
        })().finally(() => {
          if (state.serial.reconnectWakeResolve) {
            state.serial.reconnectWakeResolve = null;
          }
          state.serial.reconnectTask = null;
          if (!state.serial.connected && state.serial.reconnectWanted && state.serial.reconnectSession === session) {
            state.serial.reconnectPhase = 'idle';
          }
          updateSerialStatus();
        });
        return state.serial.reconnectTask;
      }

      function scheduleReconnect(reason = 'auto') {
        if (!shouldScheduleReconnect(reason)) return null;
        state.serial.reconnectWanted = true;
        state.serial.reconnectPending = true;
        state.serial.reconnectReason = reason;
        state.serial.reconnectFailureKind = '';
        state.serial.reconnectFailureDetail = '';
        state.serial.reconnectNoticeShown = false;
        state.serial.reconnectSince = 0;
        state.serial.reconnectPhase = 'trying';
        updateSerialStatus();
        const task = beginReconnectLoop(reason);
        wakeReconnectLoop();
        return task;
      }

      function surfaceReconnectFailure(detail, kind = 'generic') {
        if (!state.serial.reconnectSince) {
          state.serial.reconnectSince = Date.now();
        }
        const displayDetail = kind === 'missing' ? detail : getUnifiedConnectionFailureDetail();
        state.serial.reconnectFailureDetail = displayDetail;
        state.serial.reconnectFailureKind = kind;
        const elapsed = Date.now() - state.serial.reconnectSince;
        if (elapsed < 900) {
          return;
        }
        updateSerialStatus();
        if (!state.serial.reconnectNoticeShown && kind !== 'missing') {
          toast('重连失败', displayDetail, 'error');
          addSystemLog(`重连失败: ${displayDetail}`, 'error');
          state.serial.reconnectNoticeShown = true;
        }
      }

      async function attemptReconnectOnce(session) {
        const physicalReconnect = state.serial.reconnectReason === 'auto' || state.serial.reconnectReason === 'lost';
        const blurReconnect = state.serial.reconnectReason === 'blur-release';
        if (
          state.serial.connected
          || (!state.serial.reconnectCandidate && !state.serial.portInfoHint && !state.serial.portHint)
        ) return false;
        if (state.serial.reconnectSession !== session || !state.serial.reconnectWanted) return false;
        let port = null;
        if (state.serial.reconnectCandidate) {
          port = state.serial.reconnectCandidate;
          state.serial.reconnectCandidate = null;
        } else {
          const ports = await navigator.serial.getPorts();
          if (state.serial.reconnectSession !== session || !state.serial.reconnectWanted) return false;
          const usablePorts = physicalReconnect
            ? ports.filter((item) => item !== state.serial.disconnectedPortRef)
            : ports;
          if (!ports.length) {
            state.serial.port = null;
            if (!state.serial.reconnectSince) {
              state.serial.reconnectSince = Date.now();
            }
            state.serial.reconnectFailureKind = 'missing';
            state.serial.reconnectFailureDetail = '串口设备已断开或不可用';
            updateSerialStatus();
            return false;
          }
          if (blurReconnect && state.serial.portHint && ports.includes(state.serial.portHint)) {
            port = state.serial.portHint;
          }
          if (!port) {
            const matches = usablePorts.filter((item) => portMatchesInfoHint(item));
            if (matches.length === 1) {
              port = matches[0];
            }
          }
          if (!port && !physicalReconnect && usablePorts.length === 1) {
            port = usablePorts[0];
          }
          if (!port && blurReconnect && ports.length === 1) {
            port = ports[0];
          }
        }
        if (!port) {
          state.serial.reconnectFailureKind = 'missing';
          state.serial.reconnectFailureDetail = physicalReconnect ? '等待原串口设备恢复' : '等待串口恢复可用';
          updateSerialStatus();
          return false;
        }
        state.serial.port = port;
        state.serial.portHint = port;
        const connected = await connectSerial('reconnect', port, session);
        if (connected) {
          resetReconnectState();
          updateSerialStatus();
        }
        return connected;
      }

      async function connectSerial(source = 'manual', preferredPort = null, reconnectSession = 0) {
        if (!state.serial.supported) {
          toast('不支持 Web Serial API', '请使用桌面 Chrome 或 Edge，并通过 HTTPS 或 localhost 访问。', 'error');
          return false;
        }

        let port = null;
        try {
          const options = getSerialOpenOptions({ commit: true });
          syncSerialOptionState(options);
          port = source === 'manual'
            ? await navigator.serial.requestPort(state.settings.onlyUsbCom !== false ? { filters: USB_COM_PORT_FILTERS } : {})
            : (preferredPort || state.serial.portHint);
          if (!port) return false;
          state.serial.port = port;
          state.serial.portHint = port;
          await port.open(options);
          if (source === 'reconnect' && (reconnectSession !== state.serial.reconnectSession || !state.serial.reconnectWanted)) {
            await port.close().catch(() => {});
            return false;
          }
          state.serial.reader = port.readable.getReader();
          state.serial.writer = port.writable.getWriter();
          state.serial.keepReading = true;
          state.serial.disconnecting = false;
          state.serial.connected = true;
          state.serial.disconnectedPortRef = null;
          resetSerialSendQueue();
          const resumedFromBlur = source === 'reconnect' && state.serial.reconnectReason === 'blur-release';
          const resumedFromOptionsApply = isSerialOptionsApplyReason(source) || isSerialOptionsApplyReason(state.serial.reconnectReason);
          if (resumedFromBlur) {
            state.serial.connectedAt = Date.now() - state.serial.blurReleaseElapsedMs;
          } else if (resumedFromOptionsApply) {
            state.serial.connectedAt = Date.now() - state.serial.reconnectResumeElapsedMs;
          } else {
            state.serial.connectedAt = Date.now();
          }
          if (!isSerialOptionsApplyReason(source)) {
            state.serial.connectionEpoch += 1;
          }
          state.serial.activeFlowControl = options.flowControl;
          state.serial.activeOpenSignature = getSerialOpenOptionsSignature(options);
          state.serial.pendingOpenSignature = '';
          state.serial.blurReleaseActive = false;
          state.serial.blurReleaseElapsedMs = 0;
          resetReconnectState();
          syncSerialPortInfo(port);
          updateSerialStatus();
          await applySerialSignalOutputs();
          startSerialSignalPolling();
          syncAutoSendRuntime();
          addSystemLog('串口已连接，波特率 ' + options.baudRate + '。', 'meta');
          readLoop();
          if (!isSerialOptionsApplyReason(source)) {
            const latestSignature = getSerialOpenOptionsSignature(getSerialOpenOptions());
            if (latestSignature !== state.serial.activeOpenSignature) {
              scheduleSerialOpenOptionsApply('serial-options-post-connect', { immediate: true });
            }
          }
          return true;
        } catch (error) {
          if (error && error.name === 'NotFoundError') {
            addSystemLog('用户取消了串口选择。', 'meta');
            return false;
          }
          console.error(error);
          const errInfo = getSerialErrorInfo(error, '串口连接失败');
          const reconnectFailureKind = source === 'reconnect'
            && state.serial.reconnectReason === 'blur-release'
            && preferredPort
            && errInfo.kind !== 'cancelled'
            ? 'generic'
            : errInfo.kind;
          const detail = getUnifiedConnectionFailureDetail();
          const failedResources = {
            reader: state.serial.reader,
            writer: state.serial.writer,
            port: state.serial.port
          };
          if (source === 'reconnect') {
            surfaceReconnectFailure(detail, reconnectFailureKind);
          } else if (source === 'auto-initial') {
            // 加载时自动连接上次授权的设备失败（多半是设备没插）：非用户主动操作，
            // 只记一条日志，不弹错误提示、不改按钮提示
            addSystemLog('未能自动连接上次使用的串口设备。', 'meta');
            resetReconnectState();
          } else {
            const initialDetail = getInitialConnectionFailureDetail();
            toast('连接失败', initialDetail, 'error');
            showConnectButtonHint(shortConnectHint('连接失败'), 'error');
            addSystemLog(`连接失败: ${initialDetail}`, 'error');
            resetReconnectState();
          }
          state.serial.reader = null;
          state.serial.writer = null;
          state.serial.port = null;
          cleanupSerialResources(failedResources);
          state.serial.connected = false;
          state.serial.keepReading = false;
          state.serial.connectedAt = 0;
          state.serial.activeFlowControl = 'none';
          state.serial.activeOpenSignature = '';
          state.serial.pendingOpenSignature = '';
          clearSerialPortInfo();
          updateSerialStatus();
          return false;
        }
      }

      async function releaseSerialResources(resources) {
        const {
          reader = null,
          writer = null,
          port = null
        } = resources || {};
        if (!reader && !writer && !port) return;
        try {
          if (reader) {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        } catch (error) {
          console.warn('reader cleanup failed', error);
        }
        try {
          if (writer) {
            writer.releaseLock();
          }
        } catch (error) {
          console.warn('writer cleanup failed', error);
        }
        try {
          if (port) {
            await port.close().catch(() => {});
          }
        } catch (error) {
          console.warn('port cleanup failed', error);
        }
      }

      function cleanupSerialResources(resources) {
        Promise.resolve().then(() => releaseSerialResources(resources));
      }

      async function disconnectSerial(reason = 'manual', options = {}) {
        if (state.serial.disconnecting) return;
        const { awaitCleanup = false } = options;
        const manual = reason === 'manual';
        const blurRelease = reason === 'blur-release';
        const serialOptionsApply = isSerialOptionsApplyReason(reason);
        const shouldReconnect = reason === 'lost' || reason === 'blur-release';
        if (manual) {
          clearSerialReconfigureTimer();
          state.serial.reconfigureQueued = false;
        }
        const elapsedBeforeDisconnect = state.serial.connectedAt
          ? Math.max(0, Date.now() - state.serial.connectedAt)
          : state.serial.blurReleaseElapsedMs;
        state.serial.disconnecting = true;
        state.serial.keepReading = false;
        resetRxSegmentationState();
        clearPresetExpectations(null, 'error');
        resetSerialSendQueue();
        stopAutoSendTimer();
        stopSerialSignalPolling();
        const resources = {
          reader: state.serial.reader,
          writer: state.serial.writer,
          port: state.serial.port
        };
        if (reason === 'lost') {
          state.serial.disconnectedPortRef = resources.port || state.serial.portHint || null;
        } else if (manual) {
          state.serial.disconnectedPortRef = null;
        }
        state.serial.reader = null;
        state.serial.writer = null;
        state.serial.port = null;
        if (manual) {
          state.serial.reconnectWanted = false;
          state.serial.reconnectPending = false;
        }
        state.serial.connected = false;
        state.serial.connectedAt = 0;
        state.serial.activeFlowControl = 'none';
        if (manual) {
          state.serial.blurReleaseActive = false;
          state.serial.blurReleaseElapsedMs = 0;
        } else if (reason === 'lost') {
          state.serial.blurReleaseElapsedMs = elapsedBeforeDisconnect;
        } else if (serialOptionsApply) {
          state.serial.reconnectResumeElapsedMs = elapsedBeforeDisconnect;
        }
        state.serial.activeOpenSignature = '';
        if (!serialOptionsApply) {
          state.serial.pendingOpenSignature = '';
        }
        clearSerialPortInfo();
        if (!shouldReconnect && !serialOptionsApply) {
          resetReconnectState();
        } else if (reason === 'lost' && shouldWaitForBlurReconnect()) {
          enterBlurReconnectWait(elapsedBeforeDisconnect);
        } else if (reason === 'lost' && shouldScheduleReconnect(reason)) {
          markReconnectPending(reason);
        } else if (reason === 'blur-release') {
          state.serial.reconnectWanted = false;
          state.serial.reconnectPending = false;
          state.serial.reconnectPhase = 'idle';
          state.serial.reconnectReason = 'blur-release';
          if (awaitCleanup) {
            await releaseSerialResources(resources);
          } else {
            cleanupSerialResources(resources);
          }
        }
        state.serial.disconnecting = false;
        updateSerialStatus();
        if (manual) {
          state.serial.portHint = null;
          state.serial.portInfoHint = null;
          state.serial.disconnectedPortRef = null;
          if (awaitCleanup) {
            await releaseSerialResources(resources);
          } else {
            cleanupSerialResources(resources);
          }
          addSystemLog('串口已断开。', 'meta');
        } else if (blurRelease || state.serial.blurReleaseActive) {
          addSystemLog('页面失焦，已释放串口连接。', 'meta');
        } else if (reason === 'lost') {
          addSystemLog('串口连接已丢失。', 'error');
        }
        if (reason === 'lost') {
          if (awaitCleanup) {
            await releaseSerialResources(resources);
          } else {
            cleanupSerialResources(resources);
          }
          scheduleReconnect(reason);
        } else if (!manual && reason !== 'blur-release') {
          if (awaitCleanup) {
            await releaseSerialResources(resources);
          } else {
            cleanupSerialResources(resources);
          }
        }
      }

      async function disconnectForBlurRelease() {
        if (!state.serial.connected) return;
        state.serial.blurReleaseElapsedMs = Math.max(0, Date.now() - state.serial.connectedAt);
        state.serial.blurReleaseActive = true;
        updateSerialStatus();
        await disconnectSerial('blur-release');
      }

      async function readLoop() {
        while (state.serial.keepReading && state.serial.reader) {
          try {
            const { value, done } = await state.serial.reader.read();
            if (done) {
              break;
            }
            if (value && value.byteLength) {
              const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
              const timestamp = nowPreciseMs();
              try {
                queueRxBytes(bytes, timestamp, { source: 'serial-read' });
              } catch (processingError) {
                console.error('queueRxBytes failed', processingError);
                addSystemLog(`接收数据处理失败: ${processingError?.message || processingError}`, 'error');
              }
            }
          } catch (error) {
            console.error(error);
            if (!state.serial.disconnecting) {
              await disconnectSerial('lost');
            }
            break;
          }
        }
        if (state.serial.connected && state.serial.keepReading) {
          await disconnectSerial('lost');
        }
      }

      async function sendPayload(payload, source = 'manual', sendOptions = state.settings, metadataExtra = {}) {
        if (!state.serial.connected || !state.serial.writer) {
          toast('发送失败', '串口未连接，无法发送当前内容。', 'warn');
          return false;
        }
        try {
          const { bytes, displayText } = buildPayloadFrame(payload, sendOptions);
          const { onCapturedEvent, ...metadataFields } = metadataExtra && typeof metadataExtra === 'object' ? metadataExtra : {};
          const isManual = source === 'manual' || source === 'mcp';
          if (!isManual && state.serial.sendBusy) {
            return false;
          }
          if (isManual && state.serial.sendBusy) {
            await state.serial.sendInFlight.catch(() => {});
          }
          const task = (async () => {
            const timestamp = nowPreciseMs();
            if (state.serial.rxActiveEvent) {
              finalizeRxActiveEvent(timestamp, { processRules: true, syntheticSplit: true });
            }
            const sent = await performSerialWrite(bytes);
            if (!sent) {
              return false;
            }
            const txMetadata = { source, ...metadataFields };
            const rawChunk = recordRawChunk('tx', bytes, timestamp, txMetadata);
            const event = captureEvent('tx', bytes, displayText, {
              timestamp,
              metadata: {
                ...txMetadata,
                rawChunkIds: [rawChunk.id],
              }
            });
            if (typeof onCapturedEvent === 'function') {
              onCapturedEvent(event, rawChunk);
            }
            return true;
          })();
          state.serial.sendInFlight = task.catch(() => {});
          return await task;
        } catch (error) {
          console.error(error);
          toast('发送失败', error.message || '串口写入失败。', 'error');
          addSystemLog('发送失败：' + (error.message || '串口写入失败。'), 'error');
          return false;
        }
      }

      function getRecordedRawChunkSlice() {
        return (state.recording.rawChunks || []).slice()
          .filter((chunk) => chunk.direction === 'rx' || chunk.direction === 'tx');
      }

      function startRecording() {
        state.activeTimelineId = 'realtime';
        invalidateDerivedCaches();
        state.recording.active = true;
        state.recording.startedAt = nowPreciseMs();
        state.recording.rawChunks = [];
        state.ui.timelineExportOpenId = null;
        refs.timelineRibbonShell.classList.remove('picker-open');
        refs.stopRecordBtn.textContent = '';
        refs.stopRecordBtn.classList.add('is-recording');
        refs.stopRecordBtn.title = '结束录制';
        scheduleRefresh();
      }

      function archiveCurrentRecording() {
        if (!state.recording.active) return;
        const rawChunks = getRecordedRawChunkSlice();
        const now = nowPreciseMs();
        const clipIndex = state.timelines.length + 1;
        const timelineName = `REC-${String(clipIndex).padStart(2, '0')}-${formatFileTimestamp(now)}`;
        const startTs = rawChunks.length ? normalizeTimestampMs(rawChunks[0].timestamp, state.recording.startedAt || now) : (state.recording.startedAt || now);
        const endTs = rawChunks.length ? normalizeTimestampMs(rawChunks[rawChunks.length - 1].timestamp, now) : now;
        const timeline = {
          id: uid('timeline'),
          name: timelineName,
          createdAt: now,
          startTs,
          endTs,
          durationMs: Math.max(1, endTs - startTs),
          rawChunks: rawChunks.map((chunk) => ({
            ...chunk,
            relativeMs: chunk.timestamp - startTs
          })),
          graphConfig: snapshotTimelineGraphConfig()
        };
        prepareTimelineIndexes(timeline);
        state.timelines.push(timeline);
        invalidateDerivedCaches();
        state.recording.active = false;
        state.recording.startedAt = 0;
        state.recording.rawChunks = [];
        state.ui.timelineExportOpenId = null;
        refs.stopRecordBtn.textContent = 'REC';
        refs.stopRecordBtn.classList.remove('is-recording', 'is-playback', 'is-playing');
        refs.stopRecordBtn.title = '开始录制';
        renderTimelineSelect();
        toast('录制已保存', `${timeline.name} 已归档，共 ${(timeline.rawChunks || []).length} 段。`, 'success');
        addSystemLog(`录制已保存：${timeline.name}（${(timeline.rawChunks || []).length} 段）。`, 'meta');
        scheduleRefresh();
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
              state.settings.textEncoding
            ].join('|')
          : [
              'tl',
              timeline.id,
              Number(state.playback.positionMs).toFixed(3),
              timeline.rawChunks?.length || 0,
              state.settings.textEncoding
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
              durationMs: Math.max(1, (lastEvent ? lastEvent.timestamp : nowPreciseMs()) - state.session.startMs)
            }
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
            durationMs: timeline.durationMs
          }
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

      function prepareTimelineIndexes(timeline) {
        if (!timeline || timeline.indexesReady) return timeline;
        timeline.rawChunkRelativeMsIndex = (timeline.rawChunks || []).map((chunk) => Number(chunk.relativeMs ?? (chunk.timestamp - timeline.startTs)) || 0);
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

      async function tryInitialSerialConnectPrompt() {
        if (!state.serial.supported || state.serial.connected) return;
        try {
          const authorizedPorts = await navigator.serial.getPorts();
          const candidatePorts = state.settings.onlyUsbCom !== false
            ? authorizedPorts.filter((item) => Boolean(item?.getInfo?.()?.usbVendorId))
            : authorizedPorts;
          if (candidatePorts.length === 1) {
            await connectSerial('auto-initial', candidatePorts[0]);
          }
        } catch (error) {
          console.error(error);
        }
      }

      function setActiveTimeline(timelineId) {
        if (timelineId !== 'realtime' && state.recording.active) {
          archiveCurrentRecording();
        }
        resetRealtimeFreezeState(true);
        state.activeTimelineId = timelineId;
        invalidateDerivedCaches();
        state.ui.timelineExportOpenId = null;
        refs.timelineRibbonShell.classList.remove('picker-open');
        state.playback.playing = false;
        if (playerFrame) {
          cancelAnimationFrame(playerFrame);
          playerFrame = null;
        }
        const timeline = getActiveTimeline();
        if (timeline) {
          state.playback.positionMs = timeline.durationMs;
          if (timeline.graphConfig) {
            applyTimelineGraphConfig(timeline.graphConfig);
          }
        }
        renderTimelineSelect();
        scheduleRefresh();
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

      function renderTimelineSelect() {
        const value = state.activeTimelineId;
        const signature = JSON.stringify({
          active: value,
          recording: state.recording.active,
          exportOpenId: state.ui.timelineExportOpenId,
          timelines: state.timelines.map((timeline) => ({
            id: timeline.id,
            name: timeline.name,
            chunks: (timeline.rawChunks || []).length,
            durationMs: timeline.durationMs
          }))
        });
        if (refs.timelineSelect.value === value && state.ui.timelinePickerSignature === signature) {
          return;
        }
        state.ui.timelinePickerSignature = signature;
        refs.timelineSelect.innerHTML = '';
        const realtimeOption = document.createElement('option');
        realtimeOption.value = 'realtime';
        realtimeOption.textContent = '实时模式';
        refs.timelineSelect.appendChild(realtimeOption);
        state.timelines.forEach((timeline) => {
          const option = document.createElement('option');
          option.value = timeline.id;
          option.textContent = timeline.name;
          refs.timelineSelect.appendChild(option);
        });
        refs.timelineSelect.value = value;

        const realtimeRow = `
          <button class="timeline-pick-item ${value === 'realtime' ? 'active' : ''}" data-timeline-pick="realtime">
            <span class="timeline-pick-name">实时模式</span>
            ${state.recording.active ? '<span class="timeline-pick-meta">当前录制中</span>' : ''}
          </button>
        `;

        const timelineRows = state.timelines.map((timeline) => {
          const isActive = value === timeline.id;
          const isTimelineExportOpen = state.ui.timelineExportOpenId === `${timeline.id}:timeline`;
          const isAnalysisExportOpen = state.ui.timelineExportOpenId === `${timeline.id}:analysis`;
          return `
            <div class="timeline-pick-row ${isTimelineExportOpen ? 'timeline-export-open' : ''} ${isAnalysisExportOpen ? 'analysis-export-open' : ''}">
              <div class="timeline-pick-main">
                <button class="timeline-pick-item ${isActive ? 'active' : ''}" data-timeline-pick="${escapeHtml(timeline.id)}">
                  <span class="timeline-pick-name">${escapeHtml(timeline.name)}</span>
                  <span class="timeline-pick-meta">${(timeline.rawChunks || []).length} 段 · ${formatTimelineClock(timeline.durationMs)}</span>
                </button>
                <button class="timeline-export-btn ${isTimelineExportOpen ? 'active' : ''}" data-export-toggle="${escapeHtml(timeline.id)}" data-export-kind="timeline" title="导出时间线" aria-label="导出时间线">
                  <svg class="timeline-export-icon" viewBox="0 0 24 24" fill="none" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M12 3v10"></path>
                    <path d="M8 9l4 4 4-4"></path>
                    <path d="M5 15v3a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3"></path>
                  </svg>
                  <span class="timeline-export-label">导出时间线</span>
                </button>
                <button class="timeline-export-btn analysis ${isAnalysisExportOpen ? 'active' : ''}" data-export-toggle="${escapeHtml(timeline.id)}" data-export-kind="analysis" title="导出解析结果" aria-label="导出解析结果">
                  <svg class="timeline-export-icon" viewBox="0 0 24 24" fill="none" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M5 19h14"></path>
                    <path d="M7 16l3-4 3 2 4-6"></path>
                    <path d="M17 10h2v2"></path>
                  </svg>
                  <span class="timeline-export-label">导出解析结果</span>
                </button>
                <div class="timeline-export-menu timeline-data-menu">
                  <button class="timeline-export-option" data-export-format="bin" data-export-for="${escapeHtml(timeline.id)}">BIN</button>
                  <button class="timeline-export-option" data-export-format="txt" data-export-for="${escapeHtml(timeline.id)}">TXT</button>
                  <button class="timeline-export-option" data-export-format="csv" data-export-for="${escapeHtml(timeline.id)}">CSV</button>
                </div>
                <div class="timeline-export-menu timeline-analysis-menu">
                  <button class="timeline-export-option" data-analysis-format="txt" data-analysis-for="${escapeHtml(timeline.id)}">TXT</button>
                  <button class="timeline-export-option" data-analysis-format="csv" data-analysis-for="${escapeHtml(timeline.id)}">CSV</button>
                </div>
              </div>
            </div>
          `;
        }).join('');

        refs.timelinePickerPanel.innerHTML = [
          realtimeRow,
          timelineRows,
          `
            <button class="timeline-pick-item timeline-import-item" data-import-timeline="1">
              <span class="timeline-pick-name">导入时间线</span>
            </button>
          `
        ].join('');
      }

      function renderStats() {
        const timeline = getActiveTimeline();
        const isRealtime = !timeline;
        const timelineName = isRealtime ? '实时模式' : '回放模式';
        const activeRawChunks = getActiveRawChunks();
        const txBytes = isRealtime
          ? String(state.session.txBytes || 0)
          : String(activeRawChunks.filter((chunk) => chunk.direction === 'tx').reduce((sum, chunk) => sum + (Array.isArray(chunk.bytes) ? chunk.bytes.length : 0), 0));
        const rxBytes = isRealtime
          ? String(state.session.rxBytes || 0)
          : String(activeRawChunks.filter((chunk) => chunk.direction === 'rx').reduce((sum, chunk) => sum + (Array.isArray(chunk.bytes) ? chunk.bytes.length : 0), 0));
        const uptime = formatDuration(Date.now() - state.session.startMs);
        const connected = state.serial.connected;
        if (refs.statUptime) refs.statUptime.textContent = uptime;
        if (refs.statTimeline) refs.statTimeline.textContent = isRealtime ? timelineName : (timeline?.name || '回放模式');
        if (refs.statTxCount) refs.statTxCount.textContent = txBytes;
        if (refs.statRxCount) refs.statRxCount.textContent = rxBytes;
        if (refs.monitorMetaMode) refs.monitorMetaMode.textContent = isRealtime ? (connected ? timelineName : '-') : timelineName;
        if (refs.monitorMetaTx) refs.monitorMetaTx.textContent = isRealtime ? (connected ? txBytes : '-') : txBytes;
        if (refs.monitorMetaRx) refs.monitorMetaRx.textContent = isRealtime ? (connected ? rxBytes : '-') : rxBytes;
      }

      function renderTimelineBar() {
        const timeline = getActiveTimeline();
        const isRealtime = !timeline;
        const freezeAvailable = isRealtimeFreezeAvailable();
        const isLiveFrozen = freezeAvailable && state.ui.liveFreezeMode !== 'none';
        const total = isRealtime ? Math.max(1, getActiveRange().durationMs) : Math.max(1, timeline.durationMs);
        const position = isRealtime ? total : clamp(state.playback.positionMs, 0, total);
        const progress = total ? (position / total) * 100 : 0;
        const releaseActive = Boolean(state.serial.blurReleaseActive);
        const reconnecting = !state.serial.connected && state.serial.reconnectPhase === 'trying';
        const disconnected = !state.serial.connected && !releaseActive && !reconnecting;

        refs.timelineRibbonShell.classList.toggle('is-recording', isRealtime && state.recording.active);
        refs.timelineRibbonShell.classList.toggle('is-serial-offline', isRealtime && disconnected);
        refs.timelineRibbonShell.classList.toggle('is-serial-waiting', isRealtime && (releaseActive || reconnecting));
        refs.timelineRibbonShell.classList.toggle('is-live-frozen', isLiveFrozen);
        refs.timelineRibbonShell.classList.toggle('is-freeze-available', freezeAvailable);
        refs.timelineFreezeHub?.classList.toggle('hidden', !freezeAvailable);
        refs.timelineLiveIndicator.classList.toggle('hidden', !isRealtime);
        refs.timelineHistoryStrip.classList.toggle('hidden', isRealtime);
        refs.timelineSlider.disabled = isRealtime;
        refs.timelineSlider.value = String(total ? clamp((position / total) * 1000, 0, 1000) : 0);
        refs.timelineProgress.style.width = `${progress}%`;
        if (refs.timelineFreezeBtn) {
          const locked = state.ui.liveFreezeMode === 'locked';
          refs.timelineFreezeBtn.classList.toggle('is-locked', locked);
          refs.timelineFreezeBtn.setAttribute('aria-pressed', locked ? 'true' : 'false');
          refs.timelineFreezeBtn.title = locked ? '解除冻结实时视图' : '冻结实时视图';
        }
        if (refs.timelineFreezeIcon) {
          refs.timelineFreezeIcon.innerHTML = state.ui.liveFreezeMode === 'locked'
            ? '<path d="M5.5 7V5.5a2.5 2.5 0 0 1 5 0V7"></path><rect x="4" y="7" width="8" height="6" rx="1.5"></rect>'
            : '<path d="M6 3.5v9"></path><path d="M10 3.5v9"></path>';
        }
        refs.stopRecordBtn.classList.remove('is-recording', 'is-playback', 'is-playing', 'is-detached');

        if (isRealtime) {
          const lastChunk = state.session.rawChunks[state.session.rawChunks.length - 1];
          const latestText = lastChunk ? `最新 ${formatStamp(lastChunk.timestamp)}` : '等待串口数据';
          refs.timelineLabel.textContent = '实时模式';
          refs.timelineStamp.textContent = state.recording.active
            ? `录制 ${formatDuration(Date.now() - state.recording.startedAt)} · ${latestText}`
            : latestText;
          if (!state.serial.connected || reconnecting || releaseActive) {
            refs.stopRecordBtn.textContent = '';
            refs.stopRecordBtn.classList.add('is-detached');
            refs.stopRecordBtn.title = reconnecting || releaseActive ? '连接暂停中' : '串口未连接';
          } else {
            refs.stopRecordBtn.textContent = state.recording.active ? '' : 'REC';
            refs.stopRecordBtn.classList.toggle('is-recording', state.recording.active);
            refs.stopRecordBtn.title = state.recording.active ? '结束录制' : '开始录制';
          }
        } else {
          refs.timelineLabel.textContent = timeline.name;
          refs.timelineStamp.textContent = `${timeline.name} · ${formatTimelineClock(position)} / ${formatTimelineClock(total)}`;
          refs.stopRecordBtn.textContent = '';
          refs.stopRecordBtn.classList.add('is-playback');
          refs.stopRecordBtn.classList.toggle('is-playing', state.playback.playing);
          refs.stopRecordBtn.title = state.playback.playing ? '暂停回放' : '播放回放';
        }
      }

      function copyMonitorTagMetadata(target, source) {
        if (!target || !source) return target;
        [
          'presetExpectedMatch',
          'presetSend',
          'presetDescription',
          'presetStatus',
          'presetHasExpectation',
          'conditionMatched',
          'conditionSend',
          'conditionDescription'
        ].forEach((key) => {
          if (Object.prototype.hasOwnProperty.call(source, key)) {
            target[key] = source[key];
          }
        });
        return target;
      }

      function getPresetMonitorStatus(metadata = {}) {
        const status = String(metadata.presetStatus || '').trim();
        if (status === 'success' || status === 'error' || status === 'sent') return status;
        return 'waiting';
      }

      function getPresetMonitorTag(metadata = {}) {
        if (!metadata?.presetSend && !metadata?.presetExpectedMatch && !metadata?.presetDescription) return null;
        const status = getPresetMonitorStatus(metadata);
        const label = String(metadata.presetDescription || metadata.presetExpectedMatch || '预设发送').trim() || '预设发送';
        const tone = status === 'success' ? 'green' : status === 'error' ? 'red' : 'blue';
        const text = status === 'success'
          ? `√ 预设：${label}`
          : status === 'error'
            ? `× 预设：${label}`
            : `预设：${label}`;
        return { text, tone };
      }

      function getConditionMonitorTag(metadata = {}) {
        if (!metadata?.conditionMatched && !metadata?.conditionSend && !metadata?.conditionDescription) return null;
        const label = String(metadata.conditionDescription || '触发发送').trim() || '触发发送';
        return { text: `触发：${label}`, tone: 'green' };
      }

      function getMonitorInlineTags(metadata = {}) {
        return [getPresetMonitorTag(metadata), getConditionMonitorTag(metadata)].filter(Boolean);
      }

      function renderMonitor() {
        if (shouldPreserveTerminalSelectionForMonitor()) {
          renderTerminalJumpButton();
          return;
        }
        const sourceEvents = getActiveEvents();
        const shouldStickToBottom = Boolean(state.ui.terminalAtBottom);
        const showTimestamps = state.settings.appendTimestamp && !state.layoutExpanded;
        const showRawHex = state.settings.rxDisplayMode === 'hex';
        const monitorPanelWidth = refs.monitorPanel?.clientWidth || 0;
        refs.monitorPanel?.classList.toggle('is-meta-compact', monitorPanelWidth > 0 && monitorPanelWidth < 520);
        const entries = [];
        const pushMonitorEntry = (event, payloadOverride = null) => {
          const directionLabel = event.direction === 'rx' ? 'RX' : event.direction === 'tx' ? 'TX' : event.direction.toUpperCase();
          const stamp = showTimestamps ? formatStamp(event.timestamp) : '';
          let payload = payloadOverride ?? event.text;
          if (!payloadOverride && showRawHex && (event.direction === 'rx' || event.direction === 'tx')) {
            payload = event.hex || bytesToHex(event.bytes);
          }
          if (showRawHex && (event.direction === 'tx' || event.direction === 'rx') && !payload) {
            payload = event.hex || '';
          }
          const inlineTags = getMonitorInlineTags(event.metadata);
          entries.push({
            event,
            directionLabel,
            stamp,
            payload,
            inlineTags,
            charLength: String(payload || '').length
              + inlineTags.reduce((sum, tag) => sum + String(tag?.text || '').length, 0)
              + String(directionLabel || '').length
              + String(stamp || '').length
          });
        };
        sourceEvents.forEach((event) => pushMonitorEntry(event));
        const visibleEntries = [];
        let totalChars = 0;
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const entry = entries[index];
          const nextTotal = totalChars + entry.charLength;
          if (visibleEntries.length && nextTotal > MAX_LIVE_EVENT_TOTAL_CHARS) {
            break;
          }
          visibleEntries.unshift(entry);
          totalChars = nextTotal;
        }
        const parts = [];
        for (const { event, directionLabel, stamp, payload, inlineTags } of visibleEntries) {
          const classes = [
            'log-line',
            event.direction,
            ...(showTimestamps ? [] : ['no-stamp'])
          ].join(' ');
          const presetTagHtml = (inlineTags || [])
            .map((tag) => ` <span class="preset-inline-tag preset-tag-${escapeHtml(tag.tone)}">${escapeHtml(tag.text)}</span>`)
            .join('');
          parts.push(`
            <div class="${escapeHtml(classes)}">
              ${showTimestamps ? `<span class="stamp">[${escapeHtml(stamp)}]</span>` : ''}
              <span class="dir">${escapeHtml(directionLabel)}</span>
              <span class="payload">${escapeHtml(payload)}${presetTagHtml}</span>
            </div>
          `);
        }
        refs.terminal.innerHTML = parts.join('') || '<div class="panel-subtitle">当前没有日志内容</div>';
        if (shouldStickToBottom) {
          refs.terminal.scrollTop = refs.terminal.scrollHeight;
        }
        renderTerminalJumpButton();
      }

      function parseRelaxedJson(text) {
        const source = String(text || '').trim();
        if (!source) return null;
        try {
          return JSON.parse(source);
        } catch (error) {}
        try {
          const withQuotedKeys = source
            .replace(/([{,]\s*)([A-Za-z_][\w.-]*)(\s*:)/g, '$1"$2"$3')
            .replace(/'/g, '"');
          return JSON.parse(withQuotedKeys);
        } catch (error) {}
        return null;
      }

      function flattenObject(obj, prefix = '', target = {}) {
        Object.entries(obj || {}).forEach(([key, value]) => {
          const nextKey = prefix ? `${prefix}.${key}` : key;
          if (Array.isArray(value)) {
            value.forEach((item, index) => {
              if (typeof item === 'number') {
                target[`${nextKey}[${index}]`] = item;
              } else if (item && typeof item === 'object') {
                flattenObject(item, `${nextKey}[${index}]`, target);
              }
            });
          } else if (value && typeof value === 'object') {
            flattenObject(value, nextKey, target);
          } else {
            target[nextKey] = value;
          }
        });
        return target;
      }

      const BINARY_DATA_TYPES = [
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
        { value: 'bool8', label: 'Bool(8bit)', bytes: 1 }
      ];

      function createBinarySchemaRow(kind = 'data') {
        const row = {
          id: uid('schema'),
          kind,
          value: '',
          dataType: 'int8',
          name: '',
          nameAuto: kind === 'data'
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

      function getBinaryTypeMeta(type) {
        return BINARY_DATA_TYPES.find((item) => item.value === type) || BINARY_DATA_TYPES[0];
      }

      function getBinaryDefaultName(type, index) {
        if (type === 'bool8') return `bool${index}`;
        if (String(type).startsWith('float')) return `float${index}`;
        if (String(type).startsWith('int')) return `int${index}`;
        if (String(type).startsWith('uint')) return `uint${index}`;
        return `data${index}`;
      }

      function buildBinaryTypeOptions(selectedType) {
        return BINARY_DATA_TYPES
          .map((item) => `<option value="${item.value}" ${item.value === selectedType ? 'selected' : ''}>${escapeHtml(item.label)}</option>`)
          .join('');
      }

      function renderBinarySchemaTable() {
        ensureBinarySchemaRow();
        disposeCustomSelects(refs.binarySchemaList);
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
                  ? `<input class="compact-input" value="SUM8" readonly tabindex="-1">`
                  : `<select class="compact-select" data-binary-type>${buildBinaryTypeOptions(row.dataType || 'int8')}</select>`}
              <input class="compact-input" data-binary-name value="${escapeHtml(row.name || '')}" placeholder="name 标签">
              <button class="mini-btn" type="button" aria-label="删除此行" title="删除此行" data-remove-binary-row ${state.parser.binarySchema.length > 1 ? '' : 'disabled'}>×</button>
            </div>
          `;
        }).join('');
        syncCustomSelects(refs.binarySchemaList);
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
        if (state.ui.binarySchemaReparseTimerId) {
          clearTimeout(state.ui.binarySchemaReparseTimerId);
        }
        state.ui.binarySchemaReparseTimerId = setTimeout(() => {
          state.ui.binarySchemaReparseTimerId = null;
          invalidateDerivedCaches();
          if (needsRerender) {
            renderBinarySchemaTable();
          }
          scheduleRefresh();
        }, 80);
      }

      // /intN 与 /floatN 共用同一数值模式：整数、小数、正负号都接受，类型变化不会失配
      const AUTO_RULE_NUMERIC_SOURCE = '[+-]?(?:\\d+\\.\\d+|\\d+\\.|\\.\\d+|\\d+)';

      // 解析规则只允许单行：换行在入口处清掉，不参与解析
      function normalizeTextRule(ruleText) {
        return String(ruleText ?? '').replace(/[\r\n]+/g, '');
      }

      function tokenizeTemplateRule(ruleText) {
        const source = normalizeTextRule(ruleText);
        const segments = [];
        const matcher = /\/(name|int|float)(\d+)/g;
        let lastIndex = 0;
        let match;
        while ((match = matcher.exec(source)) !== null) {
          if (match.index > lastIndex) {
            segments.push({ type: 'literal', value: source.slice(lastIndex, match.index) });
          }
          segments.push({
            type: 'tag',
            kind: match[1],
            index: Number(match[2]),
            raw: match[0]
          });
          lastIndex = match.index + match[0].length;
        }
        if (lastIndex < source.length) {
          segments.push({ type: 'literal', value: source.slice(lastIndex) });
        }
        return segments;
      }

      function isAutoRuleFloatToken(token) {
        return /^[+-]?(?:\d+\.\d+|\d+\.|\.\d+)$/.test(String(token || ''));
      }

      function isAutoRuleIntToken(token) {
        return /^[+-]?\d+$/.test(String(token || ''));
      }

      function isAutoRuleNameToken(token) {
        return /^[\p{L}\p{N}](?:[\p{L}\p{N}_-]|[ \t]+(?=[\p{L}]))*$/u.test(String(token || ''));
      }

      function getAutoRuleValueKind(previousValue, currentValue) {
        const previous = String(previousValue || '');
        const current = String(currentValue || '');
        if (isAutoRuleFloatToken(previous) || isAutoRuleFloatToken(current)) return 'float';
        if (isAutoRuleIntToken(previous) && isAutoRuleIntToken(current)) return 'int';
        if (isAutoRuleNameToken(previous) && isAutoRuleNameToken(current)) return 'name';
        return '';
      }

      // 紧跟数值（可隔空格）且后面不是分隔符的字母是单位（3.316V、1500 rpm），并回字面量
      function isAutoRuleNumericValueSegment(segment) {
        return Boolean(segment && segment.type === 'value' && (segment.kind === 'int' || segment.kind === 'float'));
      }

      function isAutoRuleUnitAfterNumeric(segments) {
        const previous = segments[segments.length - 1];
        if (!previous) return false;
        if (isAutoRuleNumericValueSegment(previous)) return true;
        if (previous.type === 'literal' && /^[ \t]+$/.test(previous.value)) {
          return isAutoRuleNumericValueSegment(segments[segments.length - 2]);
        }
        return false;
      }

      function tokenizeAutoRuleFrame(text) {
        const source = String(text || '');
        const matcher = /[+-]?(?:\d+\.\d+|\d+\.|\.\d+|\d+)|[\p{L}\p{N}](?:[\p{L}\p{N}_-]|[ \t]+(?=[\p{L}]))*/gu;
        const segments = [];
        let lastIndex = 0;
        let match;
        while ((match = matcher.exec(source)) !== null) {
          if (match.index > lastIndex) {
            segments.push({ type: 'literal', value: source.slice(lastIndex, match.index) });
          }
          const value = match[0];
          const numericKind = isAutoRuleFloatToken(value) ? 'float' : isAutoRuleIntToken(value) ? 'int' : '';
          const followedByLabelSeparator = /^[ \t]*[=:：]/.test(source.slice(match.index + value.length));
          if (!numericKind && !followedByLabelSeparator && isAutoRuleUnitAfterNumeric(segments)) {
            const previous = segments[segments.length - 1];
            if (previous.type === 'literal') previous.value += value;
            else segments.push({ type: 'literal', value });
          } else {
            segments.push({
              type: 'value',
              kind: numericKind || 'name',
              value
            });
          }
          lastIndex = match.index + value.length;
        }
        if (lastIndex < source.length) {
          segments.push({ type: 'literal', value: source.slice(lastIndex) });
        }
        return segments;
      }

      function autoRuleShapesMatch(previousSegments, currentSegments) {
        if (previousSegments.length !== currentSegments.length) return false;
        for (let index = 0; index < previousSegments.length; index += 1) {
          const previous = previousSegments[index];
          const current = currentSegments[index];
          if (previous.type !== current.type) return false;
          if (previous.type === 'literal' && previous.value !== current.value) return false;
          if (previous.type === 'value' && !getAutoRuleValueKind(previous.value, current.value)) return false;
        }
        return true;
      }

      function isAutoRuleDynamicNameSeparator(text) {
        // 字段名与值之间的分隔符：'='、':' 或全角 '：'
        return /^[\s]*[=:：][\s]*$/.test(String(text || ''));
      }

      function getAutoRuleNameValuePairs(segments) {
        const pairs = [];
        let index = 0;
        while (index < segments.length) {
          // 字段间可跳过任意固定字面量（单位、逗号、空格），但不能吃掉 name 与值的分隔符
          if (segments[index]?.type === 'literal' && !isAutoRuleDynamicNameSeparator(segments[index].value)) {
            index += 1;
            continue;
          }
          const name = segments[index];
          const separator = segments[index + 1];
          const value = segments[index + 2];
          if (
            !name || name.type !== 'value' || name.kind !== 'name'
            || !separator || separator.type !== 'literal' || !isAutoRuleDynamicNameSeparator(separator.value)
            || !value || value.type !== 'value' || (value.kind !== 'int' && value.kind !== 'float')
          ) {
            return [];
          }
          pairs.push({ name, separator, value, valueIndex: index + 2 });
          index += 3;
        }
        return pairs;
      }

      function buildAutoDetectedNameValuePairRule(previousSegments, currentSegments, changedIndexes) {
        const previousPairs = getAutoRuleNameValuePairs(previousSegments);
        const currentPairs = getAutoRuleNameValuePairs(currentSegments);
        if (currentPairs.length < 2 || previousPairs.length !== currentPairs.length) return '';
        let hasChangedValue = false;
        let valueKind = 'int';
        for (let index = 0; index < currentPairs.length; index += 1) {
          const previous = previousPairs[index];
          const current = currentPairs[index];
          if (previous.name.value !== current.name.value) return '';
          if (!getAutoRuleValueKind(previous.value.value, current.value.value)) return '';
          if (current.value.kind === 'float' || previous.value.kind === 'float') valueKind = 'float';
          if (changedIndexes.has(current.valueIndex)) hasChangedValue = true;
        }
        // 用实际观察到的分隔符生成规则，单字段行才能走严格正则并带出字段名
        const separatorText = currentPairs[0]?.separator?.value || '=';
        return hasChangedValue ? `/name0${separatorText}/${valueKind}0` : '';
      }

      function shouldPromoteStableAutoRuleName(segments, index, changedIndexes) {
        const segment = segments[index];
        if (!segment || segment.type !== 'value' || segment.kind !== 'name' || !isAutoRuleNameToken(segment.value)) return false;
        const nextLiteral = segments[index + 1];
        if (!nextLiteral || nextLiteral.type !== 'literal' || !isAutoRuleDynamicNameSeparator(nextLiteral.value)) return false;
        for (let nextIndex = index + 2; nextIndex < segments.length; nextIndex += 1) {
          const next = segments[nextIndex];
          if (next.type === 'literal' && /[,;，；\r\n]/.test(next.value)) return false;
          if (next.type === 'value') return changedIndexes.has(nextIndex);
        }
        return false;
      }

      function buildAutoDetectedRuleFromPair(previous, current) {
        const previousSegments = tokenizeAutoRuleFrame(previous);
        const currentSegments = tokenizeAutoRuleFrame(current);
        if (!autoRuleShapesMatch(previousSegments, currentSegments)) return '';
        const changedIndexes = new Set();
        for (let index = 0; index < currentSegments.length; index += 1) {
          if (currentSegments[index].type === 'value' && currentSegments[index].value !== previousSegments[index].value) {
            changedIndexes.add(index);
          }
        }
        if (!changedIndexes.size) return '';
        const pairRule = buildAutoDetectedNameValuePairRule(previousSegments, currentSegments, changedIndexes);
        if (pairRule) return pairRule;
        // 编号与 name 对齐：name 与其后的数值共用同一字段序号，数值用掉才推进
        let fieldCursor = 0;
        return currentSegments.map((segment, index) => {
          if (segment.type === 'literal') return segment.value;
          const promoteStableName = !changedIndexes.has(index)
            && shouldPromoteStableAutoRuleName(currentSegments, index, changedIndexes);
          if (!changedIndexes.has(index) && !promoteStableName) return segment.value;
          const kind = promoteStableName
            ? 'name'
            : getAutoRuleValueKind(previousSegments[index].value, segment.value);
          if (!kind) return segment.value;
          const tagIndex = fieldCursor;
          if (kind !== 'name') fieldCursor += 1;
          return `/${kind}${tagIndex}`;
        }).join('');
      }

      function buildAutoDetectedRule(events) {
        // 只取 RX：解析只处理 RX，算上 TX 会出现「按钮可用但解析不出结果」
        const candidates = events
          .filter((event) => event.direction === 'rx')
          .map((event) => getEventDisplayText(event).trim())
          .filter(Boolean)
          .slice(-12);
        if (candidates.length < 2) {
          state.derived.autoDetectHint = '需要至少两行接收数据（以换行结尾）才能自动识别';
          return '';
        }
        for (let index = candidates.length - 1; index > 0; index -= 1) {
          const rule = buildAutoDetectedRuleFromPair(candidates[index - 1], candidates[index]);
          if (rule) {
            state.derived.autoDetectHint = '';
            return rule;
          }
        }
        state.derived.autoDetectHint = '最近这些行的结构不一致，或数值没有发生变化，无法自动识别；可手动编写规则';
        return '';
      }

      function renderTextRuleOverlay() {
        if (!refs.textRuleOverlay || !refs.textParseRule) return;
        const liveText = String(state.parser.textRule || '');
        const ghostText = state.ui.textRuleGhostVisible && state.derived.recommendedRule ? state.derived.recommendedRule : '';
        const sourceText = ghostText || liveText;
        const ghost = Boolean(ghostText);
        const segments = tokenizeTemplateRule(sourceText);
        const html = segments.length
          ? segments.map((segment) => {
            if (segment.type === 'tag') {
              return `<span class="text-rule-tag kind-${escapeHtml(segment.kind)}">${escapeHtml(segment.raw)}</span>`;
            }
            return escapeHtml(segment.value);
          }).join('')
          : '<span class="panel-subtitle">/name0=/float0,/name1=/int0;</span>';
        refs.textRuleOverlay.classList.toggle('is-ghost', ghost);
        refs.textRuleOverlay.innerHTML = `${html}<span aria-hidden="true">&#8203;</span>`;
        refs.textRuleOverlay.scrollTop = refs.textParseRule.scrollTop;
        refs.textRuleOverlay.scrollLeft = refs.textParseRule.scrollLeft;
      }

      function deriveTemplatePlaceholders(segments) {
        const placeholders = [];
        for (let i = 0; i < segments.length; i += 1) {
          const segment = segments[i];
          if (segment.type !== 'tag') continue;
          placeholders.push({ key: `${segment.kind}${segment.index}`, value: '-' });
        }
        return placeholders;
      }

      function getSuffixBoundKey(groups, values, group, fallbackKey) {
        const matchingName = groups.find((g) => g.kind === 'name' && g.index === group.index);
        if (matchingName) {
          const nameText = String(values?.[matchingName.raw] || '').trim();
          if (nameText) return nameText;
        }
        return fallbackKey;
      }

      function getConfiguredTextFields(segments) {
        const fields = [];
        (segments || []).forEach((segment) => {
          if (segment.type !== 'tag') return;
          if (segment.kind !== 'name') {
            const hasMatchingName = segments.some((s) => s.type === 'tag' && s.kind === 'name' && s.index === segment.index);
            if (hasMatchingName) return;
          }
          fields.push({
            key: `parsed.${segment.kind}${segment.index}`,
            type: segment.kind === 'name' ? 'text' : 'numeric'
          });
        });
        return fields;
      }

      function getConfiguredBinaryFields(schema) {
        const fields = [];
        let dataIndex = 0;
        (schema || []).forEach((row) => {
          if (row.kind === 'data') {
            const name = String(row.name || getBinaryDefaultName(row.dataType, dataIndex)).trim() || getBinaryDefaultName(row.dataType, dataIndex);
            if (row.dataType === 'bool8') {
              fields.push({ key: `parsed.${name}`, type: 'text' });
              for (let bit = 0; bit < 8; bit += 1) {
                fields.push({ key: `parsed.${name}.${bit}`, type: 'numeric' });
              }
            } else {
              fields.push({ key: `parsed.${name}`, type: 'numeric' });
            }
            dataIndex += 1;
          } else if (row.kind === 'checksum') {
            const checksumName = String(row.name || 'checksum').trim() || 'checksum';
            fields.push({ key: `parsed.${checksumName}`, type: 'numeric' });
          }
        });
        return fields;
      }

      function mergeAvailableFields(configuredFields, runtimeFieldTypes) {
        const merged = new Map();
        (configuredFields || []).forEach((field) => {
          if (!field?.key) return;
          merged.set(field.key, field.type || 'numeric');
        });
        (runtimeFieldTypes instanceof Map ? Array.from(runtimeFieldTypes.entries()) : []).forEach(([key, type]) => {
          if (!key) return;
          merged.set(key, type || 'numeric');
        });
        return Array.from(merged.entries()).map(([key, type]) => ({ key, type }));
      }

      function buildTemplateRegex(segments) {
        let groupIndex = 0;
        const groups = [];
        const pattern = segments.map((segment) => {
          if (segment.type === 'literal') {
            return escapeRegex(segment.value);
          }
          groupIndex += 1;
          groups.push({ groupIndex, kind: segment.kind, index: segment.index, raw: segment.raw });
          if (segment.kind === 'int' || segment.kind === 'float') {
            return '(' + AUTO_RULE_NUMERIC_SOURCE + ')';
          }
          return '([\\p{L}\\p{N}](?:[\\p{L}\\p{N}_-]|[ \\t]+(?=[\\p{L}]))*)?';
        }).join('');
        return {
          regex: new RegExp(`^${pattern}$`, 'u'),
          groups
        };
      }

      function buildTemplateValuePairs(groups, values) {
        const cards = [];
        const mappedValues = {};
        groups.forEach((group) => {
          const value = values[group.raw];
          if (group.kind === 'name') {
            const hasMatchingValue = groups.some((g) => g.kind !== 'name' && g.index === group.index);
            if (!hasMatchingValue && value != null && value !== '') {
              const nameKey = `${group.kind}${group.index}`;
              cards.push({ key: nameKey, value });
              mappedValues[nameKey] = value;
            }
            return;
          }
          const key = getSuffixBoundKey(groups, values, group, `${group.kind}${group.index}`);
          cards.push({ key, value });
          mappedValues[key] = value;
        });
        return {
          cards,
          values: mappedValues
        };
      }

      function convertTemplateValue(kind, raw) {
        // int 也走数值解析：统一匹配后 /intN 同样可能收到带小数点的值
        if (kind === 'int' || kind === 'float') {
          const value = Number.parseFloat(raw);
          return Number.isFinite(value) ? value : raw;
        }
        return raw;
      }

      function parseRepeatedTemplateNameValuePairs(source, groups) {
        if (groups.length !== 2 || groups[0].kind !== 'name' || !['int', 'float'].includes(groups[1].kind)) return null;
        const valuePattern = '(' + AUTO_RULE_NUMERIC_SOURCE + ')';
        const pairRegex = new RegExp(`([\\p{L}\\p{N}](?:[\\p{L}\\p{N}_-]|[ \\t]+(?=[\\p{L}]))*)\\s*[=:：]\\s*${valuePattern}`, 'gu');
        const cards = [];
        const values = {};
        let match;
        while ((match = pairRegex.exec(source)) !== null) {
          const key = String(match[1] || '').trim();
          if (!key) continue;
          const value = convertTemplateValue(groups[1].kind, match[2]);
          cards.push({ key, value });
          values[key] = value;
        }
        return cards.length ? { cards, values } : null;
      }

      function applyTemplateRule(text, ruleText) {
        const segments = tokenizeTemplateRule(ruleText);
        if (!segments.some((segment) => segment.type === 'tag')) {
          return null;
        }
        const { regex, groups } = buildTemplateRegex(segments);
        // 换行不参与解析：单行数据本不该带换行，这里再兜底清一次
        const source = String(text || '').replace(/[\r\n]+/g, '').trim();
        const matched = source.match(regex);
        const values = {};
        const parseMatch = (matchResult) => {
          groups.forEach((group) => {
            values[group.raw] = convertTemplateValue(group.kind, matchResult[group.groupIndex] || '');
          });
          return buildTemplateValuePairs(groups, values);
        };
        if (matched) {
          const result = parseMatch(matched);
          return {
            values: result.values,
            cards: result.cards,
            segments
          };
        }
        const repeatedResult = parseRepeatedTemplateNameValuePairs(source, groups);
        if (repeatedResult) {
          return {
            values: repeatedResult.values,
            cards: repeatedResult.cards,
            segments
          };
        }
        // 两档都不命中即视为本行不匹配：宽松兜底会忽略字面量、把数值错配到别的字段
        return null;
      }

      function decodeFloat16Bits(bits) {
        const sign = (bits & 0x8000) ? -1 : 1;
        const exponent = (bits >> 10) & 0x1F;
        const fraction = bits & 0x03FF;
        if (exponent === 0) {
          if (fraction === 0) return sign * 0;
          return sign * Math.pow(2, -14) * (fraction / 1024);
        }
        if (exponent === 0x1F) {
          if (fraction === 0) return sign * Infinity;
          return Number.NaN;
        }
        return sign * Math.pow(2, exponent - 15) * (1 + (fraction / 1024));
      }

      function decodeUnsignedFloat16Bits(bits) {
        const exponent = (bits >> 10) & 0x1F;
        const fraction = bits & 0x03FF;
        if (exponent === 0) {
          if (fraction === 0) return 0;
          return Math.pow(2, -14) * (fraction / 1024);
        }
        if (exponent === 0x1F) {
          if (fraction === 0) return Infinity;
          return Number.NaN;
        }
        return Math.pow(2, exponent - 15) * (1 + (fraction / 1024));
      }

      function readBinaryValue(view, offset, type) {
        switch (type) {
          case 'uint8': return view.getUint8(offset);
          case 'int8': return view.getInt8(offset);
          case 'uint16le': return view.getUint16(offset, true);
          case 'uint16be': return view.getUint16(offset, false);
          case 'int16le': return view.getInt16(offset, true);
          case 'int16be': return view.getInt16(offset, false);
          case 'ufloat16le': return decodeUnsignedFloat16Bits(view.getUint16(offset, true));
          case 'ufloat16be': return decodeUnsignedFloat16Bits(view.getUint16(offset, false));
          case 'float16le': return decodeFloat16Bits(view.getUint16(offset, true));
          case 'float16be': return decodeFloat16Bits(view.getUint16(offset, false));
          case 'uint32le': return view.getUint32(offset, true);
          case 'uint32be': return view.getUint32(offset, false);
          case 'int32le': return view.getInt32(offset, true);
          case 'int32be': return view.getInt32(offset, false);
          case 'float32le': return view.getFloat32(offset, true);
          case 'float32be': return view.getFloat32(offset, false);
          default: return view.getUint8(offset);
        }
      }

      function computeChecksum8(bytes) {
        return (Array.isArray(bytes) ? bytes : Array.from(bytes || []))
          .reduce((sum, value) => (sum + (Number(value) & 0xFF)) & 0xFF, 0);
      }

      function parseBinarySchemaFrameAt(buffer, schema, startIndex = 0) {
        if (!Array.isArray(schema) || !schema.length) return null;
        const bytes = Array.isArray(buffer) ? buffer : Array.from(buffer || []);
        if (startIndex >= bytes.length) {
          return { status: 'incomplete', nextIndex: startIndex };
        }
        const view = new DataView(Uint8Array.from(bytes).buffer);
        const cards = [];
        const values = {};
        const checksumBytes = [];
        let offset = startIndex;
        for (const row of schema) {
          if (row.kind === 'gap') {
            const literal = safeHexBytes(row.value);
            if (!literal.length) {
              if (offset + 1 > bytes.length) {
                return { status: 'incomplete', nextIndex: startIndex };
              }
              offset += 1;
              continue;
            }
            if (offset + literal.length > bytes.length) {
              return { status: 'incomplete', nextIndex: startIndex };
            }
            const ok = literal.every((value, index) => bytes[offset + index] === value);
            if (!ok) {
              return { status: 'mismatch', nextIndex: startIndex + 1 };
            }
            offset += literal.length;
            continue;
          }
          if (row.kind === 'header' || row.kind === 'footer') {
            const literal = safeHexBytes(row.value);
            if (!literal.length) continue;
            if (offset + literal.length > bytes.length) {
              return { status: 'incomplete', nextIndex: startIndex };
            }
            const ok = literal.every((value, index) => bytes[offset + index] === value);
            if (!ok) {
              return { status: 'mismatch', nextIndex: startIndex + 1 };
            }
            offset += literal.length;
            continue;
          }
          if (row.kind === 'checksum') {
            if (offset + 1 > bytes.length) {
              return { status: 'incomplete', nextIndex: startIndex };
            }
            const checksumByte = bytes[offset] & 0xFF;
            const expectedChecksum = computeChecksum8(checksumBytes);
            const checksumName = String(row.name || 'checksum').trim() || 'checksum';
            const checksumOk = checksumByte === expectedChecksum;
            const actualHex = bytesToCompactHex([checksumByte]);
            const expectedHex = bytesToCompactHex([expectedChecksum]);
            cards.push({
              key: checksumName,
              value: checksumByte,
              display: checksumOk ? actualHex : `${actualHex}!=${expectedHex}`,
              status: checksumOk ? 'ok' : 'error'
            });
            values[checksumName] = checksumByte;
            offset += 1;
            continue;
          }
          const meta = getBinaryTypeMeta(row.dataType);
          if (offset + meta.bytes > bytes.length) {
            return { status: 'incomplete', nextIndex: startIndex };
          }
          const baseName = String(row.name || `${row.dataType}${cards.length}`).trim();
          if (row.dataType === 'bool8') {
            const raw = view.getUint8(offset);
            const bitString = raw.toString(2).padStart(8, '0');
            cards.push({ key: baseName, value: bitString, display: bitString });
            values[baseName] = bitString;
            for (let bit = 0; bit < 8; bit += 1) {
              const key = `${baseName}.${bit}`;
              const value = Boolean(raw & (1 << bit));
              values[key] = value ? 1 : 0;
            }
            checksumBytes.push(raw);
            offset += 1;
            continue;
          }
          const value = readBinaryValue(view, offset, row.dataType);
          cards.push({ key: baseName, value });
          values[baseName] = value;
          for (let i = 0; i < meta.bytes; i += 1) {
            checksumBytes.push(bytes[offset + i] & 0xFF);
          }
          offset += meta.bytes;
        }
        return {
          status: 'ok',
          nextIndex: offset,
          frame: {
            cards,
            values,
            bytes: Uint8Array.from(bytes.slice(startIndex, offset))
          }
        };
      }

      function getBinarySyncHeader(schema) {
        const headerRow = (schema || []).find((row) => row.kind === 'header' && safeHexBytes(row.value).length);
        return headerRow ? safeHexBytes(headerRow.value) : [];
      }

      function findSubarrayIndex(source, pattern, fromIndex = 0) {
        if (!pattern.length) return fromIndex;
        const maxStart = source.length - pattern.length;
        for (let i = fromIndex; i <= maxStart; i += 1) {
          let matched = true;
          for (let j = 0; j < pattern.length; j += 1) {
            if (source[i + j] !== pattern[j]) {
              matched = false;
              break;
            }
          }
          if (matched) return i;
        }
        return -1;
      }

      function extractBinarySchemaFramesFromBytes(bufferBytes, schema) {
        const bytes = Array.isArray(bufferBytes) ? bufferBytes : Array.from(bufferBytes || []);
        const frames = [];
        const header = getBinarySyncHeader(schema);
        const retainTail = Math.max(32, header.length > 0 ? header.length - 1 : 0);
        let offset = 0;

        while (offset < bytes.length) {
          if (header.length) {
            const headerIndex = findSubarrayIndex(bytes, header, offset);
            if (headerIndex === -1) {
              return { frames, remainder: bytes.slice(Math.max(offset, bytes.length - retainTail)) };
            }
            offset = headerIndex;
          }

          const parsed = parseBinarySchemaFrameAt(bytes, schema, offset);
          if (!parsed || parsed.status === 'incomplete') {
            break;
          }
          if (parsed.status === 'mismatch') {
            offset = Math.max(offset + 1, parsed.nextIndex || (offset + 1));
            continue;
          }
          frames.push(parsed.frame);
          offset = parsed.nextIndex;
        }

        return { frames, remainder: bytes.slice(offset) };
      }

      function buildRecommendedRule(events) {
        return buildAutoDetectedRule(events);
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

      // Protocol verification source and revision are recorded in README.md.
      const ROBOT_IMU_FIELDS = ['yaw', 'pitch', 'roll', 'yaw_vel', 'pitch_vel', 'roll_vel'];
      const ROBOT_IMU_LABELS = { yaw: 'Yaw 偏航角', pitch: 'Pitch 俯仰角', roll: 'Roll 横滚角', yaw_vel: 'Yaw 角速度', pitch_vel: 'Pitch 角速度', roll_vel: 'Roll 角速度' };

      function robotCrc(bytes, width) {
        let crc = width === 8 ? 0xff : 0xffff;
        const polynomial = width === 8 ? 0x8c : 0x8408;
        for (const byte of bytes) {
          crc ^= byte;
          for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ polynomial : crc >>> 1;
        }
        return crc;
      }

      function createRobotRuntime() {
        return { buffer: [], valid: 0, crc8Errors: 0, crc16Errors: 0, payloadErrors: 0, unknown: 0, discarded: 0, imu: null, latestPackets: Object.create(null), lastId: null, lastTimestamp: null, deviceTimestamp: null };
      }

      function decodeRobotPayload(id, payload) {
        if (payload.length < 4) throw new Error('缺少设备时间戳');
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const deviceTimestamp = view.getUint32(0, true);
        const values = {};
        const read = (name, type, offset) => {
          const sizes = { u8: 1, u16: 2, u32: 4, f32: 4 };
          if (offset + sizes[type] > payload.length) throw new Error('载荷长度不足');
          const value = type === 'u8' ? view.getUint8(offset) : type === 'u16' ? view.getUint16(offset, true) : type === 'u32' ? view.getUint32(offset, true) : view.getFloat32(offset, true);
          if (!Number.isFinite(value)) throw new Error('非有限数值');
          values[name] = value;
          return value;
        };
        const floats = (group, names) => names.forEach((name, index) => read(group + '.' + name, 'f32', 4 + index * 4));
        if (id === 1) {
          if ((payload.length - 4) % 15 !== 0) throw new Error('自定义数据项长度错误');
          const decoder = new TextDecoder('utf-8', { fatal: true });
          for (let offset = 4; offset < payload.length; offset += 15) {
            let end = offset + 10;
            while (end > offset && payload[end - 1] === 0) end -= 1;
            const name = decoder.decode(payload.slice(offset, end));
            const type = payload[offset + 10];
            if (type !== 0 && type !== 1) throw new Error('未知自定义数据类型');
            if (name) read('debug.' + name, type === 0 ? 'u32' : 'f32', offset + 11);
          }
        } else if (id === 2) {
          if (payload.length !== 28) throw new Error('IMU 载荷应为 28 字节');
          floats('imu', ROBOT_IMU_FIELDS);
        } else if (id === 3) {
          const types = read('robot.types', 'u16', 4);
          const flags = read('robot.state', 'u8', 6);
          ['chassis', 'gimbal', 'shoot', 'arm', 'custom_controller'].forEach((name, i) => {
            values['robot.type.' + name] = (types >>> (i * 3)) & 7;
            values['robot.online.' + name] = (flags >>> i) & 1;
          });
        } else if (id === 4) {
          const flags = read('game.status', 'u8', 4);
          values['game.game_type'] = flags & 15;
          values['game.game_progress'] = flags >>> 4;
          read('game.stage_remain_time', 'u16', 5);
        } else if (id === 0x1c || (id === 5 && payload.length >= 16)) {
          floats('pid', ['fdb', 'ref', 'pid_out']);
        } else if (id === 6 && payload.length >= 36) {
          ['red', 'blue'].forEach((team, teamIndex) => ['1_robot', '2_robot', '3_robot', '4_robot', '5_robot', '7_robot', 'outpost', 'base'].forEach((name, i) => read('hp.' + team + '_' + name, 'u16', 4 + teamIndex * 16 + i * 2)));
        } else if (id === 7) {
          read('event.event_data', 'u32', 4);
        } else if (id === 0x1e || (id === 8 && payload.length >= 16)) {
          floats('motion', ['vx', 'vy', 'wz']);
        } else if (id === 9 && payload.length >= 44) {
          floats('position', ['hero_x', 'hero_y', 'engineer_x', 'engineer_y', 'standard_3_x', 'standard_3_y', 'standard_4_x', 'standard_4_y', 'standard_5_x', 'standard_5_y']);
        } else if (id === 10) {
          read('status.robot_id', 'u8', 4);
          read('status.robot_level', 'u8', 5);
          ['current_hp', 'maximum_hp', 'shooter_barrel_cooling_value', 'shooter_barrel_heat_limit', 'chassis_power_limit'].forEach((name, i) => read('status.' + name, 'u16', 6 + i * 2));
          ['robot_pos_x', 'robot_pos_y', 'robot_pos_angle'].forEach((name, i) => read('status.' + name, 'f32', 16 + i * 4));
          const flags = read('status.armor_and_reason', 'u8', 28);
          values['status.armor_id'] = flags & 15;
          values['status.hp_deduction_reason'] = flags >>> 4;
          ['projectile_allowance_17mm', 'projectile_allowance_42mm', 'remaining_gold_coin', 'projectile_allowance_fortress'].forEach((name, i) => read('status.' + name, 'u16', 29 + i * 2));
        } else if (id === 11 && payload.length >= 28) {
          ['robot_id', 'robot_level', 'current_up', 'current_down', 'maximum_hp', 'shooter_barrel_cooling_value', 'shooter_barrel_heat_limit', 'shooter_17mm_1_barrel_heat'].forEach((name, i) => read('status.' + name, 'u8', 4 + i));
          ['robot_pos_x', 'robot_pos_y', 'robot_pos_angle'].forEach((name, i) => read('status.' + name, 'f32', 12 + i * 4));
          ['armor_id', 'hp_deduction_reason', 'projectile_allowance_17mm_1', 'remaining_gold_coin'].forEach((name, i) => read('status.' + name, 'u8', 24 + i));
        } else if (id === 0x1d || (id === 12 && payload.length === 12)) {
          floats('joint', ['pitch1', 'yaw1']);
        } else {
          return { deviceTimestamp, values: null };
        }
        return { deviceTimestamp, values };
      }

      function processDerivedRobotChunk(runtime, chunk) {
        if (chunk.direction !== 'rx') return;
        const robot = runtime.robot || (runtime.robot = createRobotRuntime());
        // Never interpret binary data via the terminal's character decoder or line splitting.
        for (const byte of chunk.bytes || []) robot.buffer.push(byte);
        let offset = 0;
        while (offset < robot.buffer.length) {
          if (robot.buffer[offset] !== 0x5a) { robot.discarded += 1; offset += 1; continue; }
          if (robot.buffer.length - offset < 4) break;
          if (robotCrc(robot.buffer.slice(offset, offset + 3), 8) !== robot.buffer[offset + 3]) {
            robot.crc8Errors += 1; offset += 1; continue;
          }
          const length = robot.buffer[offset + 1];
          const size = length + 6;
          if (robot.buffer.length - offset < size) break;
          const frame = Uint8Array.from(robot.buffer.slice(offset, offset + size));
          if (robotCrc(frame.subarray(0, size - 2), 16) !== (frame[size - 2] | (frame[size - 1] << 8))) {
            robot.crc16Errors += 1; offset += 1; continue;
          }
          offset += size;
          const id = frame[2];
          let decoded;
          try { decoded = decodeRobotPayload(id, frame.subarray(4, size - 2)); }
          catch { robot.payloadErrors += 1; continue; }
          robot.valid += 1;
          robot.lastId = id;
          robot.lastTimestamp = normalizeTimestampMs(chunk.timestamp);
          robot.deviceTimestamp = decoded.deviceTimestamp;
          if (!decoded.values) { robot.unknown += 1; continue; }
          const group = Object.keys(decoded.values)[0]?.split('.')[0];
          if (group && group !== 'debug' && group !== 'imu') robot.latestPackets[group] = { id, deviceTimestamp: decoded.deviceTimestamp, timestamp: robot.lastTimestamp, values: decoded.values };
          if (!runtime.binaryBaseTimestamp) runtime.binaryBaseTimestamp = robot.lastTimestamp;
          runtime.textBaseTimestamp = runtime.binaryBaseTimestamp;
          updateDerivedChartFrameStats(runtime, robot.lastTimestamp);
          const hasNumeric = pushDerivedChartValues(runtime, decoded.values, robot.lastTimestamp, 'parsed');
          if (hasNumeric && runtime.successfulFrames.length) runtime.successfulFrames[runtime.successfulFrames.length - 1].t = Math.max(0, robot.lastTimestamp - runtime.binaryBaseTimestamp);
          if (runtime.successfulFrames.length > MAX_CHART_POINTS) runtime.successfulFrames.splice(0, runtime.successfulFrames.length - MAX_CHART_POINTS);
          if (!runtime.allCardsMap) runtime.allCardsMap = Object.create(null);
          Object.entries(decoded.values).forEach(([key, value]) => { runtime.allCardsMap[key] = value; });
          runtime.latestCards = Object.entries(runtime.allCardsMap).map(([key, value]) => ({ key, value }));
          if (id === 2) robot.imu = { values: decoded.values, timestamp: robot.lastTimestamp, deviceTimestamp: decoded.deviceTimestamp };
        }
        robot.buffer = robot.buffer.slice(offset);
      }

      const ROBOT_CHART_GROUPS = [['debug', '自定义调试数据']];

      function getRobotChartGroupHint(chart) {
        const count = chart.bindings.length;
        const hasData = chart.bindings.some((key) => state.derived.numericSeries[key]?.length);
        if (!count || !hasData) return '等待数据';
        return '已绑定 ' + count + ' 个通道';
      }

      function syncRobotChartBindings() {
        if (state.parserMode !== 'robot') return;
        let changed = false;
        state.charts.forEach((chart) => {
          if (chart.robotGroup !== 'debug') { chart.robotGroup = 'debug'; setScopePaused(chart, false); changed = true; }
          if (chart.name === 'IMU 欧拉角 · rad') { chart.name = '自定义调试数据'; changed = true; }
          const bindings = getChartSelectableFields(chart.type).map((field) => field.key);
          const previous = new Set(chart.bindings);
          if (bindings.length === previous.size && bindings.every((key) => previous.has(key))) return;
          chart.bindings = bindings;
          chart.hiddenBindings = (chart.hiddenBindings || []).filter((key) => bindings.includes(key));
          chart.scopeCursors = [];
          changed = true;
        });
        if (changed) {
          delete refs.chartList.dataset.rendered;
          markUiDirty({ charts: true });
        }
      }

      function renderRobotChartGroups(chart) {
        if (state.parserMode !== 'robot') return '';
        return `<select data-chart-robot-group aria-label="选择绘图数据类型">${ROBOT_CHART_GROUPS.map(([value, label]) => `<option value="${value}" selected>${label}</option>`).join('')}</select><span class="panel-subtitle" data-chart-robot-hint>${getRobotChartGroupHint(chart)}</span>`;
      }

      const ROBOT_INFO_GROUPS = [['robot', '机器人信息'], ['game', '比赛状态'], ['event', '事件'], ['pid', 'PID 调参'], ['motion', '运动数据'], ['hp', '机器人 HP'], ['position', '机器人位置'], ['status', '机器人状态'], ['joint', '关节状态']];

      function getRobotInfoFieldLabel(key) {
        const modules = { chassis: '底盘', gimbal: '云台', shoot: '发射机构', arm: '机械臂', custom_controller: '自定义控制器' };
        const parts = key.split('.');
        if (parts[0] === 'robot' && (parts[1] === 'type' || parts[1] === 'online')) return (modules[parts[2]] || parts[2]) + (parts[1] === 'type' ? '类型' : '状态');
        const field = parts.slice(1).join('.');
        if (parts[0] === 'hp') {
          const team = field.startsWith('red_') ? '红方' : '蓝方';
          const role = field.slice(field.indexOf('_') + 1);
          return team + ({ '1_robot': '1 号机器人', '2_robot': '2 号机器人', '3_robot': '3 号机器人', '4_robot': '4 号机器人', '5_robot': '5 号机器人', '7_robot': '7 号机器人', outpost: '前哨站', base: '基地' }[role] || role);
        }
        if (parts[0] === 'position') {
          const split = field.lastIndexOf('_');
          const name = field.slice(0, split);
          return ({ hero: '英雄', engineer: '工程', standard_3: '3 号步兵', standard_4: '4 号步兵', standard_5: '5 号步兵' }[name] || name) + ' ' + field.slice(split + 1).toUpperCase();
        }
        const labels = {
          types: '类型位域', state: '状态位域', status: '比赛状态位域', game_type: '比赛类型', game_progress: '比赛进度', stage_remain_time: '阶段剩余时间', event_data: '事件位域',
          fdb: '反馈值 fdb', ref: '目标值 ref', pid_out: '控制输出 pid_out', vx: 'X 方向速度 vx', vy: 'Y 方向速度 vy', wz: '角速度 wz', pitch1: 'Pitch 关节', yaw1: 'Yaw 关节',
          robot_id: '机器人 ID', robot_level: '机器人等级', current_hp: '当前血量', maximum_hp: '最大血量', current_up: '旧版 current_up', current_down: '旧版 current_down',
          shooter_barrel_cooling_value: '枪口冷却值', shooter_barrel_heat_limit: '枪口热量上限', chassis_power_limit: '底盘功率上限', shooter_17mm_1_barrel_heat: '17mm 枪口热量',
          robot_pos_x: '位置 X', robot_pos_y: '位置 Y', robot_pos_angle: '朝向角', armor_and_reason: '装甲/扣血位域', armor_id: '装甲 ID', hp_deduction_reason: '扣血原因',
          projectile_allowance_17mm: '17mm 弹丸余量', projectile_allowance_17mm_1: '17mm 弹丸余量', projectile_allowance_42mm: '42mm 弹丸余量', remaining_gold_coin: '剩余金币', projectile_allowance_fortress: '堡垒弹丸余量'
        };
        return labels[field] || field;
      }

      function formatRobotInfoValue(key, value) {
        if (key.startsWith('robot.online.')) return value ? '在线' : '离线';
        const hexWidth = key === 'event.event_data' ? 8 : key === 'robot.types' ? 4 : key === 'robot.state' ? 2 : 0;
        if (hexWidth) return '0x' + value.toString(16).toUpperCase().padStart(hexWidth, '0');
        return Number.isInteger(value) ? String(value) : Number(value.toPrecision(7)).toString();
      }

      function renderRobotInfoPackets(robot) {
        refs.robotPacketGrid.innerHTML = ROBOT_INFO_GROUPS.map(([group, title]) => {
          const packet = robot.latestPackets[group];
          const meta = packet ? 'ID 0x' + packet.id.toString(16).toUpperCase().padStart(2, '0') + ' · 设备时间戳 ' + packet.deviceTimestamp : '等待数据包';
          const fields = packet ? Object.entries(packet.values).map(([key, value]) => `<div class="robot-packet-field"><dt title="${escapeHtml(key)}">${escapeHtml(getRobotInfoFieldLabel(key))}</dt><dd>${escapeHtml(formatRobotInfoValue(key, value))}</dd></div>`).join('') : '';
          return `<section class="robot-packet-card" data-robot-packet="${group}" data-packet-state="${packet ? 'received' : 'waiting'}"><div class="robot-packet-head"><strong>${title}</strong><small>${meta}</small></div>${packet ? '<dl class="robot-packet-fields">' + fields + '</dl>' : ''}</section>`;
        }).join('');
      }


      function renderRobotDashboard() {
        if (state.parserMode !== 'robot') return;
        const robot = state.derivedRuntime.robot || createRobotRuntime();
        renderRobotInfoPackets(robot);
        const imu = robot.imu;
        const degrees = state.parser.robotUnit === 'deg';
        const scale = degrees ? 180 / Math.PI : 1;
        refs.robotImuStatus.textContent = imu ? `设备时间戳 ${imu.deviceTimestamp} · 接收于 ${formatReadableTimestamp(imu.timestamp)}` : '等待 IMU 数据 · ID 0x02';
        refs.robotImuValues.innerHTML = ROBOT_IMU_FIELDS.map((name) => {
          const value = imu ? (imu.values['imu.' + name] * scale).toFixed(3) : '—';
          const unit = degrees ? (name.endsWith('_vel') ? '°/s' : '°') : (name.endsWith('_vel') ? 'rad/s' : 'rad');
          return `<div class="robot-imu-card" data-imu-axis="${name.split('_')[0]}"><strong>${ROBOT_IMU_LABELS[name]}</strong><b>${value}</b><small>${unit}</small></div>`;
        }).join('');
        const lastId = robot.lastId === null ? '—' : '0x' + robot.lastId.toString(16).padStart(2, '0').toUpperCase();
        refs.robotProtocolStatus.innerHTML = [`有效帧 ${robot.valid}`, `CRC8 错误 ${robot.crc8Errors}`, `CRC16 错误 ${robot.crc16Errors}`, `载荷错误 ${robot.payloadErrors}`, `未支持 ID ${robot.unknown}`, `待接收 ${robot.buffer.length} B`, `最近 ID ${lastId}`].map((text) => `<span>${text}</span>`).join('');
        drawRobotAttitude(imu?.values || null);
      }

      function drawRobotAttitude(values) {
        const canvas = refs.robotAttitudeCanvas;
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        if (!width || !height) return;
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);
        const yaw = values?.['imu.yaw'] || 0, pitch = values?.['imu.pitch'] || 0, roll = values?.['imu.roll'] || 0;
        const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
        // Right-handed body orientation: Rz(yaw) * Ry(pitch) * Rx(roll).
        const rotate = ([x, y, z]) => [cy * cp * x + (cy * sp * sr - sy * cr) * y + (cy * sp * cr + sy * sr) * z, sy * cp * x + (sy * sp * sr + cy * cr) * y + (sy * sp * cr - cy * sr) * z, -sp * x + cp * sr * y + cp * cr * z];
        const elevation = Math.PI / 7;
        const se = Math.sin(elevation), ce = Math.cos(elevation), diagonal = Math.SQRT1_2;
        const size = Math.min((width - 76) / 3.6, (height - 56) / 3.5);
        const project = ([x, y, z]) => [width / 2 + (x - y) * diagonal * size, height / 2 + ((x + y) * diagonal * se - z * ce) * size];
        const depth = ([x, y, z]) => (x + y) * diagonal * ce + z * se;
        const theme = getComputedStyle(appEl);
        // World coordinates share the body origin and camera, but never use rotate().
        const extent = 1.35, floor = -1.1, ceiling = 1.25;
        const referenceLine = (from, to) => {
          ctx.beginPath(); ctx.moveTo(...project(from)); ctx.lineTo(...project(to)); ctx.stroke();
        };
        ctx.save();
        ctx.fillStyle = theme.getPropertyValue('--accent').trim();
        ctx.globalAlpha = 0.035;
        [
          [[-extent,-extent,floor],[extent,-extent,floor],[extent,extent,floor],[-extent,extent,floor]],
          [[-extent,-extent,floor],[-extent,extent,floor],[-extent,extent,ceiling],[-extent,-extent,ceiling]],
          [[-extent,-extent,floor],[extent,-extent,floor],[extent,-extent,ceiling],[-extent,-extent,ceiling]]
        ].forEach(plane => {
          ctx.beginPath();
          plane.forEach((point, i) => i ? ctx.lineTo(...project(point)) : ctx.moveTo(...project(point)));
          ctx.closePath(); ctx.fill();
        });
        ctx.strokeStyle = theme.getPropertyValue('--text-soft').trim();
        ctx.globalAlpha = 0.22; ctx.lineWidth = 0.8;
        for (let i = 0; i <= 6; i += 1) {
          const offset = -extent + 2 * extent * i / 6;
          const z = floor + (ceiling - floor) * i / 6;
          referenceLine([offset,-extent,floor], [offset,extent,floor]);
          referenceLine([-extent,offset,floor], [extent,offset,floor]);
          referenceLine([-extent,offset,floor], [-extent,offset,ceiling]);
          referenceLine([offset,-extent,floor], [offset,-extent,ceiling]);
          referenceLine([-extent,-extent,z], [-extent,extent,z]);
          referenceLine([-extent,-extent,z], [extent,-extent,z]);
        }
        ctx.globalAlpha = 0.6; ctx.lineWidth = 1.2;
        ctx.font = '600 11px "Segoe UI", sans-serif';
        ctx.textBaseline = 'middle';
        [
          { vector: [1,0,0], color: '#ef4444', label: 'X₀', offset: [10,-12], align: 'left' },
          { vector: [0,1,0], color: '#3b82f6', label: 'Y₀', offset: [-10,-12], align: 'right' },
          { vector: [0,0,1], color: '#22c55e', label: 'Z₀', offset: [-36,8], align: 'right' }
        ].forEach(axis => {
          const from = axis.vector.map(value => value * -1.8);
          const to = axis.vector.map(value => value * 2.05);
          ctx.strokeStyle = axis.color; ctx.fillStyle = axis.color;
          ctx.setLineDash([4, 4]); referenceLine(from, to); ctx.setLineDash([]);
          const origin = project([0,0,0]), tip = project(to);
          const angle = Math.atan2(tip[1] - origin[1], tip[0] - origin[0]);
          ctx.beginPath(); ctx.moveTo(...tip);
          ctx.lineTo(tip[0] - 7 * Math.cos(angle - 0.45), tip[1] - 7 * Math.sin(angle - 0.45));
          ctx.lineTo(tip[0] - 7 * Math.cos(angle + 0.45), tip[1] - 7 * Math.sin(angle + 0.45));
          ctx.closePath(); ctx.fill();
          ctx.textAlign = axis.align;
          ctx.fillText(axis.label, tip[0] + axis.offset[0], tip[1] + axis.offset[1]);
        });
        ctx.restore();
        const corners = [[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]].map(point => rotate(point.map(value => value * 0.72)));
        const faces = [
          { vertices: [0,3,2,1], normal: [0,0,-1] }, { vertices: [4,5,6,7], normal: [0,0,1] },
          { vertices: [0,1,5,4], normal: [0,-1,0] }, { vertices: [3,7,6,2], normal: [0,1,0] },
          { vertices: [0,4,7,3], normal: [-1,0,0] }, { vertices: [1,2,6,5], normal: [1,0,0] }
        ];
        const scene = [];
        ctx.lineJoin = 'round';
        faces.forEach(face => {
          const normal = rotate(face.normal);
          if (depth(normal) <= 0) return;
          scene.push({ depth: face.vertices.reduce((sum, i) => sum + depth(corners[i]), 0) / 4, draw: () => {
            const light = Math.max(0, normal[0] * -0.3 + normal[1] * -0.4 + normal[2] * 0.866);
            ctx.fillStyle = `rgb(${Math.round(10 + light * 35)}, ${Math.round(112 + light * 55)}, ${Math.round(222 + light * 33)})`;
            ctx.strokeStyle = 'rgba(15, 100, 210, 0.55)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            face.vertices.forEach((i, n) => n ? ctx.lineTo(...project(corners[i])) : ctx.moveTo(...project(corners[i])));
            ctx.closePath(); ctx.fill(); ctx.stroke();
          } });
        });
        const axes = [
          { vector: [1,0,0], color: '#ef4444', label: 'X · Roll' },
          { vector: [0,1,0], color: '#3b82f6', label: 'Y · Pitch' },
          { vector: [0,0,1], color: '#22c55e', label: 'Z · Yaw' }
        ];
        axes.forEach(axis => {
          const direction = rotate(axis.vector);
          [-1, 1].forEach(sign => {
            const a = direction.map(value => value * 0.72 * sign);
            const b = direction.map(value => value * (sign > 0 ? 1.85 : 1.35) * sign);
            scene.push({ depth: depth(a), draw: () => {
              const from = project(a), to = project(b);
              ctx.strokeStyle = axis.color; ctx.fillStyle = axis.color;
              ctx.globalAlpha = sign > 0 ? 1 : 0.35;
              ctx.lineWidth = sign > 0 ? 2.5 : 1.5;
              ctx.beginPath(); ctx.moveTo(...from); ctx.lineTo(...to); ctx.stroke();
              if (sign > 0) {
                const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
                ctx.beginPath(); ctx.moveTo(...to);
                ctx.lineTo(to[0] - 11 * Math.cos(angle - 0.4), to[1] - 11 * Math.sin(angle - 0.4));
                ctx.lineTo(to[0] - 11 * Math.cos(angle + 0.4), to[1] - 11 * Math.sin(angle + 0.4));
                ctx.closePath(); ctx.fill();
              }
              ctx.globalAlpha = 1;
            } });
          });
        });
        scene.sort((a, b) => a.depth - b.depth).forEach(item => item.draw());
        const labelBackground = theme.getPropertyValue('--bg').trim();
        const labelText = theme.getPropertyValue('--text').trim();
        const placed = [];
        ctx.font = '600 12px "Segoe UI", sans-serif';
        axes.forEach(axis => {
          const tip = project(rotate(axis.vector.map(value => value * 1.85)));
          const dx = tip[0] - width / 2, dy = tip[1] - height / 2;
          const length = Math.hypot(dx, dy) || 1;
          const boxWidth = ctx.measureText(axis.label).width + 18, boxHeight = 25;
          const labelRadius = Math.max(length, size * 1.6);
          const ux = length > 1 ? dx / length : 1, uy = length > 1 ? dy / length : 0;
          let x = Math.max(6, Math.min(width - boxWidth - 6, width / 2 + ux * (labelRadius + boxWidth / 2 + 10) - boxWidth / 2));
          let y = Math.max(6, Math.min(height - boxHeight - 6, height / 2 + uy * (labelRadius + boxHeight / 2 + 10) - boxHeight / 2));
          for (let attempt = 0; attempt < 6; attempt += 1) {
            const overlap = placed.find(box => x < box.x + box.width + 4 && x + boxWidth + 4 > box.x && y < box.y + boxHeight + 4 && y + boxHeight + 4 > box.y);
            if (!overlap) break;
            y = overlap.y + boxHeight + 5;
            if (y + boxHeight > height - 6) y = overlap.y - boxHeight - 5;
          }
          placed.push({ x, y, width: boxWidth });
          if (length < size * 1.6) {
            ctx.strokeStyle = axis.color; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
            ctx.beginPath(); ctx.moveTo(...tip); ctx.lineTo(x + boxWidth / 2, y + boxHeight / 2); ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.fillStyle = labelBackground;
          ctx.strokeStyle = axis.color;
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.roundRect(x, y, boxWidth, boxHeight, 6); ctx.fill(); ctx.stroke();
          ctx.fillStyle = labelText;
          ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
          ctx.fillText(axis.label, x + boxWidth / 2, y + boxHeight / 2);
        });
        ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
        if (!values) {
          ctx.fillStyle = theme.getPropertyValue('--text-soft').trim();
          ctx.font = '12px sans-serif'; ctx.fillText('等待姿态数据', 12, height - 10);
        }
      }


      function getParserSignature() {
        if (state.parserMode === 'robot') return 'robot|standardrobot-v1';
        return state.parserMode === 'text'
          ? `text|${state.parser.textRule || ''}|${state.settings.textEncoding || ''}`
          : `binary|${JSON.stringify((state.parser.binarySchema || []).map((row) => ({
              kind: row.kind,
              value: row.value,
              dataType: row.dataType,
              name: row.name,
              nameAuto: Boolean(row.nameAuto)
            })))}|${state.settings.textEncoding || ''}`;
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
            values: { ...(values || {}) }
          });
        }
        return hasNumeric;
      }

      function parseTextSample(sample, ruleText) {
        const sourceText = sample.rawText || sample.text || '';
        if (!sourceText) return null;
        if (ruleText) {
          return applyTemplateRule(sourceText, ruleText);
        }
        const jsonObject = parseRelaxedJson(sourceText);
        if (jsonObject && typeof jsonObject === 'object') {
          const flat = flattenObject(jsonObject);
          return {
            cards: Object.entries(flat).map(([key, value]) => ({ key, value })),
            values: flat
          };
        }
        return null;
      }

      // 频域图要求等间隔采样：字段在最近 STABLE_TEXT_NAME_WINDOW 行都出现才算稳定
      const STABLE_TEXT_NAME_WINDOW = 5;

      function trackStableTextNames(runtime, presentNames) {
        if (!Array.isArray(runtime.textNameWindow)) runtime.textNameWindow = [];
        runtime.textNameWindow.push(presentNames instanceof Set ? presentNames : new Set());
        while (runtime.textNameWindow.length > STABLE_TEXT_NAME_WINDOW) runtime.textNameWindow.shift();
        const window = runtime.textNameWindow;
        // 只有一行时不能算稳定（否则一接上就全部可勾选）
        const stable = window.length >= 2 ? new Set(window[0]) : new Set();
        if (window.length >= 2) {
          for (let i = 1; i < window.length; i += 1) {
            stable.forEach(function(name) { if (!window[i].has(name)) stable.delete(name); });
          }
        }
        runtime.stableTextNames = stable;
        return stable;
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
          'raw.any.sum': sample.byteSum || 0
        };
        Object.entries(rawValues).forEach(([key, value]) => {
          pushNumericSeries(runtime.numericSeries, key, relative, value);
          runtime.fieldTypes.set(key, 'numeric');
        });
        const parsed = parseTextSample(sample, ruleText);
        if (parsed && parsed.cards?.length) {
          if (!runtime.allCardsMap) runtime.allCardsMap = {};
          parsed.cards.forEach(function(c) { runtime.allCardsMap[c.key] = c.value; });
          runtime.latestCards = Object.keys(runtime.allCardsMap).map(function(k) { return { key: k, value: runtime.allCardsMap[k] }; });
          if (ruleText && parsed.cards.length > 0) {
            var ruleSegments = tokenizeTemplateRule(ruleText);
            var rawTagNames = {};
            ruleSegments.forEach(function(s) { if (s.type === 'tag') rawTagNames[s.kind + s.index] = true; });
            var presentNames = new Set();
            parsed.cards.forEach(function(c) {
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
          'raw.any.sum': sum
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
          frame.cards.forEach(function(c) { runtime.allCardsMap[c.key] = c.value; });
          runtime.latestCards = Object.keys(runtime.allCardsMap).map(function(k) { return { key: k, value: runtime.allCardsMap[k] }; });
          pushDerivedChartValues(runtime, frame.values, timestamp, 'parsed');
          updateDerivedChartFrameStats(runtime, timestamp);
        });
      }

      function estimateDerivedChartIntervalMs(runtime) {
        const trackedInterval = Number(runtime?.chartFrameIntervalMs);
        return Math.max(0.001, Number.isFinite(trackedInterval) && trackedInterval > 0 ? trackedInterval : 1);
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
          intervalMs: interval
        };
      }

      function deriveData() {
        const allEvents = getActiveEvents();
        const allRawChunks = getActiveRawChunks();
        const activeEvents = allEvents.slice(-MAX_DERIVED_LOG_LINES);
        const ruleSegments = tokenizeTemplateRule(state.parser.textRule);
        let runtime = state.derivedRuntime;
        const currentViewSignature = getActiveViewData().signature;
        const parserSignature = getParserSignature();
        const sourceKind = state.activeTimelineId === 'realtime' ? 'realtime' : 'timeline';
        const canIncremental = (state.parserMode === 'binary' || state.parserMode === 'robot')
          && runtime.viewSignature
          && runtime.parserSignature === parserSignature
          && runtime.mode === state.parserMode
          && runtime.sourceKind === 'realtime'
          && sourceKind === 'realtime';

        const robotAppendIndex = state.parserMode === 'robot' && runtime.robotLastChunkId
          ? allRawChunks.findIndex((chunk) => chunk.id === runtime.robotLastChunkId) : -1;
        const robotCanAppend = state.parserMode === 'robot' && canIncremental && robotAppendIndex >= 0;
        if (!canIncremental || (!robotCanAppend && runtime.viewSignature !== currentViewSignature)) {
          runtime = resetDerivedRuntime();
          runtime.viewSignature = currentViewSignature;
          runtime.parserSignature = parserSignature;
          runtime.mode = state.parserMode;
          runtime.sourceKind = sourceKind;
          if (state.parserMode === 'robot') {
            allRawChunks.forEach((chunk) => processDerivedRobotChunk(runtime, chunk));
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
          allRawChunks.slice(robotAppendIndex + 1).forEach((chunk) => processDerivedRobotChunk(runtime, chunk));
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
          ? [...ROBOT_IMU_FIELDS.map((name) => ({ key: `parsed.imu.${name}`, type: 'numeric' })),
              ...Array.from(runtime.fieldTypes, ([key, type]) => ({ key, type }))]
          : state.parserMode === 'text'
          ? getConfiguredTextFields(ruleSegments)
          : (() => {
              ensureBinarySchemaRow();
              return getConfiguredBinaryFields(state.parser.binarySchema);
            })();
        state.derived.numericSeries = runtime.numericSeries;
        state.derived.configuredFields = configuredFields;
        state.derived.availableFields = mergeAvailableFields(configuredFields, runtime.fieldTypes);
        var stableTextNames = runtime.stableTextNames instanceof Set ? runtime.stableTextNames : new Set();
        state.derived.stableNameFields = Array.from(stableTextNames).map(function(name) { return 'parsed.' + name; });
        state.derived.recommendedRule = buildRecommendedRule(activeEvents);
        const chartIntervalMs = estimateDerivedChartIntervalMs(runtime);
        const chartTracks = state.parserMode === 'robot'
          ? { intervalMs: chartIntervalMs, series: runtime.numericSeries }
          : buildDerivedChartTracks(runtime, chartIntervalMs);
        state.derived.chartIntervalMs = chartTracks.intervalMs;
        state.derived.chartSeries = chartTracks.series;
        state.derived.resultCards = runtime.latestCards.length
          ? runtime.latestCards
          : state.parserMode === 'robot' ? [] : state.parserMode === 'text'
            ? deriveTemplatePlaceholders(ruleSegments)
            : (() => {
                const cards = [];
                let dataIndex = 0;
                state.parser.binarySchema.forEach((row) => {
                  if (row.kind === 'data') {
                    const name = String(row.name || getBinaryDefaultName(row.dataType, dataIndex)).trim() || getBinaryDefaultName(row.dataType, dataIndex);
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

      function refreshChartChannelLists() {
        if (state.parserMode === 'robot') {
          syncRobotChartBindings();
          refs.chartList?.querySelectorAll('[data-chart-robot-hint]').forEach((hint) => {
            const chart = state.charts.find((item) => item.id === hint.closest('[data-chart-id]').dataset.chartId);
            if (chart) hint.textContent = getRobotChartGroupHint(chart);
          });
          return;
        }
        var allNumeric = state.derived.availableFields.filter(function(f) { return f.type === 'numeric' && f.key.startsWith('parsed.'); });
        var configuredMap = {};
        (state.derived.configuredFields || []).forEach(function(f) { configuredMap[f.key] = true; });
        (state.derived.stableNameFields || []).forEach(function(k) { configuredMap[k] = true; });
        var allMap = {};
        allNumeric.forEach(function(f) { allMap[f.key] = f; });
        refs.chartList?.querySelectorAll('[data-chart-id]').forEach(function(panel) {
          var list = panel.querySelector('.scope-channel-list');
          if (!list) return;
          var chartId = panel.dataset.chartId;
          var chart = state.charts.find(function(c) { return c.id === chartId; });
          if (!chart) return;
          var isFft = chart.type === 'fft';
          var showFields = isFft ? allNumeric : allNumeric;
          var bound = chart.bindings || [];
          var existingLabels = list.querySelectorAll('label');
          var seenKeys = {};
          existingLabels.forEach(function(label) {
            var input = label.querySelector('input[data-chart-binding]');
            if (!input) return;
            var key = input.dataset.chartBinding;
            seenKeys[key] = true;
            if (allMap[key]) {
              var canSelect = !isFft || configuredMap[key];
              input.checked = bound.includes(key) && canSelect;
              input.disabled = !canSelect;
              label.style.opacity = canSelect ? '' : '0.45';
              label.style.cursor = canSelect ? '' : 'not-allowed';
            } else {
              label.remove();
            }
          });
          if (showFields.length) {
            var oldPlaceholder = list.querySelector('.panel-subtitle');
            if (oldPlaceholder) oldPlaceholder.remove();
          }
          showFields.forEach(function(field) {
            if (seenKeys[field.key]) return;
            var canSelect = !isFft || configuredMap[field.key];
            var checked = (bound.includes(field.key) && canSelect) ? ' checked' : '';
            var disabled = canSelect ? '' : ' disabled';
            var style = canSelect ? '' : ' style="opacity:0.45;cursor:not-allowed"';
            var html = '<label' + style + '><span>' + escapeHtml(getFieldDisplayLabel(field.key)) + '</span><input type="checkbox" data-chart-binding="' + escapeHtml(field.key) + '"' + checked + disabled + '></label>';
            list.insertAdjacentHTML('beforeend', html);
          });
          if (!showFields.length) {
            list.innerHTML = '<span class="panel-subtitle">暂无数值通道</span>';
          }
        });
      }

      function renderDerivedViews() {
        if (state.parserMode === 'robot') state.derived.resultCards = state.derived.resultCards.filter((item) => item.key.startsWith('debug.')).map((item) => ({ ...item, label: item.key.slice(6) }));
        refs.parserResultsLabel.textContent = state.parserMode === 'robot' ? '自定义调试数据' : '实时解析结果';
        renderRobotDashboard();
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
        refreshChartChannelLists();
        refs.parserPreview.innerHTML = state.derived.resultCards.map((item) => {
          const isPlaceholder = item.value === '-' || item.value === undefined || item.value === null;
          const display = item.display ?? (isPlaceholder ? '-' : String(item.value));
          const color = getResultCardColor(item.key);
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
          toast(
            '发现解析可用',
            '检测到稳定的文本解析模板，可直接应用，并自动添加时域图与频域图。',
            'success',
            [
              {
                label: '应用添加并转到',
                kind: 'primary',
                onClick: () => applyRecommendedRule({ addCharts: true, switchToParser: true })
              },
              {
                label: '仅应用解析配置',
                onClick: () => applyRecommendedRule()
              }
            ]
          );
        }
      }

      function createChart(type) {
        const normalizedType = type === 'fft' ? 'fft' : type === 'bar' ? 'bar' : 'time';
        const chartTitle = normalizedType === 'time'
          ? `时域图 ${chartIdCounter}`
          : normalizedType === 'fft'
            ? `频域图 ${chartIdCounter}`
            : `柱状图 ${chartIdCounter}`;
        return {
          id: uid('chart'),
          type: normalizedType,
          name: chartTitle,
          open: false,
          bindings: [],
          bindingColors: {},
          robotGroup: state.parserMode === 'robot' ? 'debug' : '',
          channelPickerOpen: false,
          yAxisBindingKey: '',
          bindingViewY: {},
          heightPx: 220,
          alignScale: true,
          fftWindow: 4096,
          fftFrameIntervalMs: '',
          fftWindowFunction: 'hann',
          fftRemoveDc: true,
          timeWindowMs: 10000,
          hiddenBindings: [],
          scopeCursors: [],
          viewMode: 'auto',
          viewZoomX: 1,
          viewZoomY: 1,
          viewOffsetX: 0,
          viewOffsetY: 0,
          viewFollowLatestX: true,
          viewBaseXMin: null,
          viewBaseXMax: null,
          viewBaseYMin: null,
          viewBaseYMax: null
        };
      }

      function applyChartAutoPreset(chart) {
        resetChartView(chart);
        syncChartViewUi(chart);
      }

      function getFieldDisplayLabel(key) {
        if (key.startsWith('parsed.imu.')) {
          const name = key.slice(11);
          return (ROBOT_IMU_LABELS[name] || name) + (name.endsWith('_vel') ? ' (rad/s)' : ' (rad)');
        }
        if (key.startsWith('parsed.debug.')) return key.slice(13);
        const rawLabels = {
          'raw.rx.length': '接收字节数',
          'raw.rx.sum': '接收字节和',
          'raw.rx.byte0': '接收首字节',
          'raw.tx.length': '发送字节数',
          'raw.tx.sum': '发送字节和',
          'raw.tx.byte0': '发送首字节',
          'raw.any.length': '原始字节数',
          'raw.any.sum': '原始字节和'
        };
        if (rawLabels[key]) return rawLabels[key];
        if (key.startsWith('parsed.')) {
          return key.slice(7);
        }
        return key;
      }

      function getFieldColor(key) {
        const numericFields = getChartSelectableFields().map((field) => field.key);
        const index = Math.max(0, numericFields.indexOf(key));
        return CHART_COLORS[index % CHART_COLORS.length];
      }

      function getChartFieldColor(chart, key) {
        const color = chart.bindingColors?.[key];
        return CHART_COLORS.includes(color) ? color : getFieldColor(key);
      }

      function getResultCardColor(key) {
        const parsedKey = `parsed.${key}`;
        if (state.derived.availableFields.some((field) => field.key === parsedKey)) return getFieldColor(parsedKey);
        return 'var(--text-soft)';
      }

      function ensureChartYAxisBinding(chart) {
        if (!chart || (chart.type !== 'time' && chart.type !== 'fft')) return '';
        const keys = chart.bindings || [];
        if (!keys.length) {
          chart.yAxisBindingKey = '';
          return '';
        }
        if (chart.yAxisBindingKey === '__all__' && canSelectChartYAxisBinding(chart)) {
          return chart.yAxisBindingKey;
        }
        if (!keys.includes(chart.yAxisBindingKey)) {
          chart.yAxisBindingKey = keys[0];
        }
        if (!chart.bindingViewY || typeof chart.bindingViewY !== 'object') {
          chart.bindingViewY = {};
        }
        if (!chart.bindingViewY[chart.yAxisBindingKey]) {
          chart.bindingViewY[chart.yAxisBindingKey] = {
            zoom: 1,
            offset: 0,
            baseMin: null,
            baseMax: null
          };
        }
        return chart.yAxisBindingKey;
      }

      function canSelectChartYAxisBinding(chart) {
        return Boolean(
          chart
          && (chart.type === 'time' || chart.type === 'fft')
          && !chart.alignScale
          && Array.isArray(chart.bindings)
          && chart.bindings.length > 1
        );
      }

      function canOpenChartViewPicker(chart) {
        return Boolean(
          chart
          && (chart.type === 'time' || chart.type === 'fft')
          && Array.isArray(chart.bindings)
          && chart.bindings.length > 1
        );
      }

      function getChartViewChipLabel(chart) {
        if (chart.alignScale || !canOpenChartViewPicker(chart)) return '统一量程';
        if (chart.viewMode !== 'manual') return '差异量程';
        const key = ensureChartYAxisBinding(chart);
        return `调整通道:${key === '__all__' ? '全部' : getFieldDisplayLabel(key)}`;
      }

      function getBindingDragOffsetDelta(startBindingState, yPixelShift, plotHeight) {
        const zoom = Math.max(1e-6, Number(startBindingState?.zoom) || 1);
        return (yPixelShift / Math.max(1, plotHeight)) / zoom;
      }

      function syncChartCanvasHeightUi(chart) {
        const panel = refs.chartList?.querySelector(`[data-chart-id="${chart.id}"]`);
        if (!panel) return;
        const wrap = panel.querySelector('.chart-canvas-wrap');
        if (wrap) {
          const nextHeight = Math.max(140, Number(chart.heightPx) || 220);
          wrap.style.height = `${nextHeight}px`;
          const canvas = wrap.querySelector('canvas');
          if (canvas) {
            canvas.style.height = `${nextHeight}px`;
          }
        }
        const heightInput = panel.querySelector('[data-chart-height]');
        if (heightInput) {
          heightInput.value = String(Math.max(140, Math.round(Number(chart.heightPx) || 220)));
        }
      }

      function getChartFrameIntervalMs(chart, points = []) {
        const parsed = Number(chart?.fftFrameIntervalMs);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
        const chartInterval = Number(state.derived.chartIntervalMs);
        if (state.parserMode !== 'robot' && Number.isFinite(chartInterval) && chartInterval > 0) return chartInterval;
        const source = Array.isArray(points) ? points : [];
        if (source.length < 2) return null;
        const deltas = [];
        for (let i = 1; i < source.length; i += 1) {
          const delta = source[i].t - source[i - 1].t;
          if (Number.isFinite(delta) && delta > 0) deltas.push(delta);
        }
        if (!deltas.length) return null;
        deltas.sort((a, b) => a - b);
        return deltas[Math.floor(deltas.length / 2)];
      }

      function getChartSelectableFields(forType) {
        return state.derived.availableFields.filter((field) => {
          if (field.type !== 'numeric') return false;
          if (!field.key.startsWith('parsed.')) return false;
          if (state.parserMode === 'robot' && !field.key.startsWith('parsed.debug.')) return false;
          if (forType === 'fft') {
            var configured = state.derived.configuredFields || [];
            if (configured.some(function(f) { return f.key === field.key; })) return true;
            var stable = state.derived.stableNameFields || [];
            if (stable.indexOf(field.key) !== -1) return true;
            return false;
          }
          return true;
        });
      }

      function normalizeChartBindings(chart, selectableFields) {
        if (state.parserMode === 'robot') chart.bindings = chart.bindings.filter((key) => key.startsWith('parsed.debug.'));
        if (!selectableFields) selectableFields = getChartSelectableFields(chart && chart.type);
        const available = Array.isArray(selectableFields) ? selectableFields : [];
        if (!available.length) {
          chart.bindings = Array.isArray(chart.bindings) ? [...new Set(chart.bindings)] : [];
          return chart.bindings.map((key) => ({ key, type: 'numeric' }));
        }
        const allowed = new Set(available.map((field) => field.key));
        chart.bindings = chart.bindings.filter((key) => allowed.has(key));
        return available;
      }

      function getChartRenderSignature() {
        return state.charts.map((chart) =>
          `${chart.id}:${chart.type}:${(chart.bindings || []).sort().join(',')}:${chart.open ? '1' : '0'}:${chart.alignScale ? '1' : '0'}`
        ).join('|');
      }

      function renderAutoSendQueue() {
        ensureAutoSendQueueItem();
        const allowRemove = state.autoSend.queue.length > 1;
        const headHtml = '<div class="queue-send-head-shell"><div class="queue-send-head"><span></span><span>发送内容</span><span></span></div></div>';
        refs.autoSendQueue.innerHTML = headHtml + state.autoSend.queue.map((item) => {
          const payloadValue = getFieldDisplayForMode(item, 'payload', 'payloadRawHex', state.settings.sendMode);
          const payloadAttrs = getFieldPreservedRawAttrs(item, 'payloadRawHex', payloadValue, state.settings.sendMode);
          return `
          <div class="queue-item queue-inline" data-queue-id="${item.id}">
            <div class="queue-inline-row">
              <button class="reorder-drag-handle" type="button" title="拖动排序" aria-label="拖动排序" data-reorder-handle>↕</button>
              <input type="checkbox" data-queue-enable ${item.enabled ? 'checked' : ''}>
              <input class="compact-input" data-queue-payload${payloadAttrs} value="${escapeHtml(payloadValue)}" placeholder="${escapeHtml(getSendModePlaceholder())}">
              <button class="mini-btn" data-remove-queue ${allowRemove ? '' : 'disabled'}>删除</button>
            </div>
          </div>
        `;
        }).join('');
      }

      function renderConditionRules() {
        ensureConditionRuleItem();
        const allowRemove = state.conditionSend.rules.length > 1;
        const headHtml = `
          <div class="condition-send-head-shell">
            <div class="condition-send-head">
              <span></span>
              <span>触发内容</span>
              <span>发送内容</span>
              <span></span>
            </div>
          </div>
        `;
        const itemHtml = state.conditionSend.rules.map((rule) => {
          const patternValue = getFieldDisplayForMode(rule, 'pattern', 'patternRawHex', state.settings.rxDisplayMode);
          const patternAttrs = getFieldPreservedRawAttrs(rule, 'patternRawHex', patternValue, state.settings.rxDisplayMode);
          const responseValue = getFieldDisplayForMode(rule, 'response', 'responseRawHex', state.settings.sendMode);
          const responseAttrs = getFieldPreservedRawAttrs(rule, 'responseRawHex', responseValue, state.settings.sendMode);
          return `
          <div class="rule-item rule-compact" data-rule-id="${rule.id}">
            <div class="rule-inline-row">
              <button class="reorder-drag-handle" type="button" title="拖动排序" aria-label="拖动排序" data-reorder-handle>↕</button>
              <input type="checkbox" data-rule-enable ${rule.enabled ? 'checked' : ''}>
              <input class="compact-input" data-rule-pattern${patternAttrs} value="${escapeHtml(patternValue)}" placeholder="${escapeHtml(getReceiveModePlaceholder())}">
              <input class="compact-input" data-rule-response${responseAttrs} value="${escapeHtml(responseValue)}" placeholder="${escapeHtml(state.settings.sendMode === 'hex' ? '命中后发送 HEX 内容' : '命中后发送内容')}">
              <button class="mini-btn" data-remove-rule ${allowRemove ? '' : 'disabled'}>删除</button>
            </div>
          </div>
        `;
        }).join('');
        refs.conditionRuleList.innerHTML = headHtml + itemHtml;
      }

      function renderPresetSendList() {
        ensurePresetSendItem();
        const allowRemove = state.presetSend.items.length > 1;
        const headHtml = `
          <div class="preset-send-head-shell">
            <div class="preset-send-head">
              <span>发送内容</span>
              <span>期望接收</span>
              <span>描述</span>
              <span>快捷键</span>
              <span></span>
              <span></span>
            </div>
          </div>
        `;
        const itemHtml = state.presetSend.items.map((item) => {
          const payloadValue = getFieldDisplayForMode(item, 'payload', 'payloadRawHex', state.settings.sendMode);
          const payloadAttrs = getFieldPreservedRawAttrs(item, 'payloadRawHex', payloadValue, state.settings.sendMode);
          const expectedValue = getFieldDisplayForMode(item, 'expected', 'expectedRawHex', state.settings.rxDisplayMode);
          const expectedAttrs = getFieldPreservedRawAttrs(item, 'expectedRawHex', expectedValue, state.settings.rxDisplayMode);
          return `
          <div class="queue-item preset-inline" data-preset-id="${item.id}">
            <div class="preset-inline-row">
              <button class="reorder-drag-handle" type="button" title="拖动排序" aria-label="拖动排序" data-reorder-handle>↕</button>
              <input class="compact-input" data-preset-payload${payloadAttrs} value="${escapeHtml(payloadValue)}" placeholder="${escapeHtml(getSendModePlaceholder())}">
              <input class="compact-input" data-preset-expected${expectedAttrs} value="${escapeHtml(expectedValue)}" placeholder="${escapeHtml('期望接收，留空不匹配')}">
              <input class="compact-input" data-preset-description value="${escapeHtml(item.description || '')}" placeholder="描述">
              <input class="compact-input" data-preset-shortcut value="${escapeHtml(item.shortcut || '')}" placeholder="-" maxlength="1">
              <button class="mini-btn" data-send-preset>发送</button>
              <button class="mini-btn" data-remove-preset ${allowRemove ? '' : 'disabled'}>删除</button>
            </div>
          </div>
        `;
        }).join('');
        refs.presetSendList.innerHTML = headHtml + itemHtml;
      }

      function renderSendConfigLists(target = 'all') {
        if (target === 'all' || target === 'auto') {
          renderAutoSendQueue();
        }
        if (target === 'all' || target === 'condition') {
          renderConditionRules();
        }
        if (target === 'all' || target === 'preset') {
          renderPresetSendList();
        }
        disableSpellcheck(refs.extensionPanel);
      }

      function getReorderConfigFromHandle(handle) {
        if (!handle) return null;
        const queueRow = handle.closest('[data-queue-id]');
        if (queueRow && refs.autoSendQueue?.contains(queueRow)) {
          return {
            container: refs.autoSendQueue,
            rowSelector: '[data-queue-id]',
            items: state.autoSend.queue,
            getId: (row) => row.dataset.queueId,
            capture: () => captureSendContentInputsFromRefs(),
            render: () => renderSendConfigLists('auto'),
            afterMove: () => {
              state.autoSend.nextIndex = clamp(state.autoSend.nextIndex, 0, Math.max(0, state.autoSend.queue.length - 1));
              scheduleLocalPrefsSave();
            }
          };
        }
        const ruleRow = handle.closest('[data-rule-id]');
        if (ruleRow && refs.conditionRuleList?.contains(ruleRow)) {
          return {
            container: refs.conditionRuleList,
            rowSelector: '[data-rule-id]',
            items: state.conditionSend.rules,
            getId: (row) => row.dataset.ruleId,
            capture: () => {
              captureReceiveContentInputsFromRefs();
              captureSendContentInputsFromRefs();
            },
            render: () => renderSendConfigLists('condition'),
            afterMove: () => scheduleLocalPrefsSave()
          };
        }
        const presetRow = handle.closest('[data-preset-id]');
        if (presetRow && refs.presetSendList?.contains(presetRow)) {
          return {
            container: refs.presetSendList,
            rowSelector: '[data-preset-id]',
            items: state.presetSend.items,
            getId: (row) => row.dataset.presetId,
            capture: () => {
              captureReceiveContentInputsFromRefs();
              captureSendContentInputsFromRefs();
            },
            render: () => renderSendConfigLists('preset'),
            afterMove: () => scheduleLocalPrefsSave()
          };
        }
        const binaryRow = handle.closest('[data-binary-row-id]');
        if (binaryRow && refs.binarySchemaList?.contains(binaryRow)) {
          return {
            container: refs.binarySchemaList,
            rowSelector: '[data-binary-row-id]',
            items: state.parser.binarySchema,
            getId: (row) => row.dataset.binaryRowId,
            capture: () => captureBinarySchemaInputsFromRefs(),
            render: () => renderBinarySchemaTable(),
            afterMove: () => {
              invalidateDerivedCaches();
              scheduleLocalPrefsSave();
              scheduleRefresh();
            }
          };
        }
        return null;
      }

      function findReorderItemIndex(config, id) {
        return (config?.items || []).findIndex((item) => item.id === id);
      }

      function moveReorderItem(config, draggedId, targetId, insertAfter) {
        const items = config?.items || [];
        const previousOrder = items.map((item) => item.id).join('|');
        const fromIndex = findReorderItemIndex(config, draggedId);
        const targetIndex = findReorderItemIndex(config, targetId);
        if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) return false;
        const [item] = items.splice(fromIndex, 1);
        let nextIndex = findReorderItemIndex(config, targetId);
        if (nextIndex < 0) {
          items.splice(fromIndex, 0, item);
          return false;
        }
        if (insertAfter) nextIndex += 1;
        items.splice(nextIndex, 0, item);
        return previousOrder !== items.map((entry) => entry.id).join('|');
      }

      function markReorderDraggedRow(config, draggedId) {
        const row = Array.from(config.container.querySelectorAll(config.rowSelector))
          .find((item) => config.getId(item) === draggedId);
        row?.classList.add('is-reorder-dragging');
      }

      function captureReorderRects(config) {
        const rects = new Map();
        config.container.querySelectorAll(config.rowSelector).forEach((row) => {
          const id = config.getId(row);
          if (!id) return;
          const rect = row.getBoundingClientRect();
          rects.set(id, { top: rect.top, left: rect.left });
        });
        return rects;
      }

      function animateReorderTransition(config, previousRects) {
        const rows = Array.from(config.container.querySelectorAll(config.rowSelector));
        rows.forEach((row) => {
          const id = config.getId(row);
          const previous = previousRects.get(id);
          if (!previous) return;
          const rect = row.getBoundingClientRect();
          const dx = previous.left - rect.left;
          const dy = previous.top - rect.top;
          if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
          row.classList.add('is-reorder-animating');
          row.style.transition = 'none';
          row.style.transform = `translate(${dx}px, ${dy}px)`;
          requestAnimationFrame(() => {
            row.style.transition = 'transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1)';
            row.style.transform = '';
          });
          const cleanup = () => {
            row.classList.remove('is-reorder-animating');
            row.style.transition = '';
            row.style.transform = '';
            row.removeEventListener('transitionend', cleanup);
          };
          row.addEventListener('transitionend', cleanup);
          window.setTimeout(cleanup, 220);
        });
      }

      function beginReorderDrag(event) {
        const handle = event.target instanceof Element ? event.target.closest('[data-reorder-handle]') : null;
        if (!handle) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        const config = getReorderConfigFromHandle(handle);
        if (!config || !Array.isArray(config.items) || config.items.length < 2) return;
        const row = handle.closest(config.rowSelector);
        const draggedId = row ? config.getId(row) : '';
        if (!draggedId) return;
        event.preventDefault();
        event.stopPropagation();
        closeCustomSelectMenus();
        config.capture();
        activeReorderDrag = {
          pointerId: event.pointerId,
          config,
          draggedId,
          moved: false
        };
        appEl.classList.add('reorder-drag-active');
        markReorderDraggedRow(config, draggedId);
      }

      function updateReorderDrag(event) {
        const drag = activeReorderDrag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.preventDefault();
        const { config, draggedId } = drag;
        const target = document.elementFromPoint(event.clientX, event.clientY);
        const targetRow = target instanceof Element ? target.closest(config.rowSelector) : null;
        if (!targetRow || !config.container.contains(targetRow)) return;
        const targetId = config.getId(targetRow);
        if (!targetId || targetId === draggedId) return;
        const rect = targetRow.getBoundingClientRect();
        const insertAfter = event.clientY > rect.top + rect.height / 2;
        const previousRects = captureReorderRects(config);
        if (!moveReorderItem(config, draggedId, targetId, insertAfter)) return;
        drag.moved = true;
        config.render();
        animateReorderTransition(config, previousRects);
        markReorderDraggedRow(config, draggedId);
        config.afterMove();
      }

      function finishReorderDrag(event) {
        const drag = activeReorderDrag;
        if (!drag || (event.pointerId !== undefined && drag.pointerId !== event.pointerId)) return;
        drag.config.container.querySelectorAll('.is-reorder-dragging').forEach((row) => {
          row.classList.remove('is-reorder-dragging');
        });
        appEl.classList.remove('reorder-drag-active');
        if (drag.moved) {
          scheduleLocalPrefsSave();
        }
        activeReorderDrag = null;
      }

      function toggleSendModule(mode) {
        const keyMap = {
          auto: 'autoSendOpen',
          condition: 'conditionSendOpen',
          preset: 'presetSendOpen'
        };
        const targetKey = keyMap[mode];
        if (!targetKey) return;
        const nextOpen = !state.modules[targetKey];
        Object.values(keyMap).forEach((key) => {
          state.modules[key] = false;
        });
        state.modules[targetKey] = nextOpen;
        scheduleLocalPrefsSave();
        scheduleRefresh();
      }

      function ensureAutoSendQueueItem() {
        if (state.autoSend.queue.length === 0) {
          state.autoSend.queue.push({ id: uid('queue'), enabled: true, payload: '' });
        }
      }

      function ensureConditionRuleItem() {
        if (state.conditionSend.rules.length === 0) {
          state.conditionSend.rules.push({ id: uid('rule'), enabled: true, pattern: '', response: '' });
        }
      }

      function ensurePresetSendItem() {
        if (state.presetSend.items.length === 0) {
          state.presetSend.items.push({ id: uid('queue'), enabled: true, payload: getDefaultSendContent('PING'), expected: getDefaultReceiveContent('PONG'), description: '' });
        }
      }

      function clearModePulse(mode) {
        const pulse = state.ui.modePulse[mode];
        if (!pulse) return;
        if (pulse.rafId) {
          cancelAnimationFrame(pulse.rafId);
          pulse.rafId = 0;
        }
        if (pulse.timerId) {
          clearTimeout(pulse.timerId);
          pulse.timerId = 0;
        }
        pulse.until = 0;
        pulse.tone = '';
      }

      function pulseMode(mode, tone = 'success') {
        if (mode === 'auto' && isAutoModeConstantLit()) {
          clearModePulse('auto');
          scheduleRefresh();
          return;
        }
        const pulse = state.ui.modePulse[mode] || { until: 0, tone: 'success', rafId: 0, timerId: 0 };
        state.ui.modePulse[mode] = pulse;
        clearModePulse(mode);
        scheduleRefresh();
        pulse.rafId = requestAnimationFrame(() => {
          pulse.rafId = 0;
          pulse.tone = tone;
          pulse.until = Date.now() + MODE_PULSE_MS;
          pulse.timerId = window.setTimeout(() => {
            pulse.timerId = 0;
            scheduleRefresh();
          }, MODE_PULSE_MS + 40);
          scheduleRefresh();
        });
      }

      function isAutoModeConstantLit() {
        return state.autoSend.enabled && state.autoSend.intervalMs > 0 && state.autoSend.intervalMs < MODE_PULSE_MS;
      }

      function getSendExtensionHeightBounds() {
        const monitorBody = refs.sendPanel?.parentElement;
        const modebar = refs.sendPanel?.querySelector('.send-modebar');
        if (!monitorBody || !refs.sendPanel || !refs.sendManualPanel || !modebar) {
          return {
            min: SEND_EXTENSION_MIN_HEIGHT,
            max: SEND_EXTENSION_DEFAULT_HEIGHT,
            auto: SEND_EXTENSION_DEFAULT_HEIGHT,
            measurable: false
          };
        }
        const bodyHeight = monitorBody.clientHeight || 0;
        if (bodyHeight <= 0 || refs.sendPanel.offsetParent === null) {
          return {
            min: SEND_EXTENSION_MIN_HEIGHT,
            max: Math.max(SEND_EXTENSION_MIN_HEIGHT, Number(state.ui.sendExtensionHeightOverride) || SEND_EXTENSION_DEFAULT_HEIGHT),
            auto: Number(state.ui.sendExtensionHeightOverride) || SEND_EXTENSION_DEFAULT_HEIGHT,
            measurable: false
          };
        }
        const monitorBodyStyle = getComputedStyle(monitorBody);
        const monitorGap = parseFloat(monitorBodyStyle.rowGap || monitorBodyStyle.gap) || 0;
        const panelHeight = refs.sendPanel.offsetHeight || 0;
        const shellHeight = refs.sendExtensionShell?.offsetHeight || 0;
        const measuredFixedHeight = panelHeight > 0 ? Math.max(0, panelHeight - shellHeight) : 0;
        const fallbackFixedHeight = refs.sendManualPanel.offsetHeight + modebar.offsetHeight + 20;
        const fixedHeight = (measuredFixedHeight || fallbackFixedHeight) + monitorGap;
        const min = SEND_EXTENSION_MIN_HEIGHT;
        const availableMax = Math.floor(bodyHeight - fixedHeight - SEND_MONITOR_MIN_HEIGHT);
        const max = Math.max(min, availableMax);
        const balancedHeight = Math.floor(Math.max(min, (bodyHeight - fixedHeight) / 2));
        const auto = clamp(Math.min(SEND_EXTENSION_DEFAULT_HEIGHT, balancedHeight), min, max);
        return { min, max, auto, measurable: true };
      }

      function getCurrentSendExtensionHeight() {
        const bounds = getSendExtensionHeightBounds();
        const cssValue = parseFloat(getComputedStyle(refs.sendPanel).getPropertyValue('--send-extension-h'));
        const measured = refs.sendExtensionShell?.offsetHeight || 0;
        return clamp(Number.isFinite(cssValue) && cssValue > 0 ? cssValue : (measured || bounds.auto), bounds.min, bounds.max);
      }

      function updateSendExtensionHeight() {
        const bounds = getSendExtensionHeightBounds();
        const override = Number(state.ui.sendExtensionHeightOverride) || 0;
        if (!bounds.measurable) {
          const preservedHeight = override > 0
            ? override
            : (parseFloat(getComputedStyle(refs.sendPanel).getPropertyValue('--send-extension-h')) || bounds.auto);
          refs.sendPanel?.style.setProperty('--send-extension-h', `${Math.round(preservedHeight)}px`);
          return;
        }
        const nextHeight = override > 0
          ? clamp(override, bounds.min, bounds.max)
          : bounds.auto;
        refs.sendPanel?.style.setProperty('--send-extension-h', `${Math.round(nextHeight)}px`);
      }

      function isSendExtensionOpen() {
        return Boolean(state.modules.autoSendOpen || state.modules.conditionSendOpen || state.modules.presetSendOpen);
      }

      function beginSendExtensionResize(event) {
        if (!isSendExtensionOpen()) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault();
        const startHeight = getCurrentSendExtensionHeight();
        state.ui.sendExtensionResize = {
          pointerId: event.pointerId,
          startY: event.clientY,
          startHeight,
          bounds: getSendExtensionHeightBounds()
        };
        appEl.classList.add('send-extension-resizing');
        refs.sendResizeHandle?.setPointerCapture?.(event.pointerId);
      }

      function updateSendExtensionResize(event) {
        const drag = state.ui.sendExtensionResize;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.preventDefault();
        const deltaY = event.clientY - drag.startY;
        const bounds = drag.bounds || getSendExtensionHeightBounds();
        const nextHeight = clamp(drag.startHeight - deltaY, bounds.min, bounds.max);
        state.ui.sendExtensionHeightOverride = nextHeight;
        refs.sendPanel?.style.setProperty('--send-extension-h', `${Math.round(nextHeight)}px`);
      }

      function endSendExtensionResize(event) {
        const drag = state.ui.sendExtensionResize;
        if (!drag || drag.pointerId !== event.pointerId) return;
        state.ui.sendExtensionResize = null;
        appEl.classList.remove('send-extension-resizing');
        refs.sendResizeHandle?.releasePointerCapture?.(event.pointerId);
        scheduleLocalPrefsSave();
      }

      function isModePulsed(mode) {
        return Date.now() < (state.ui.modePulse[mode]?.until || 0);
      }

      function getModePulseTone(mode) {
        if (!isModePulsed(mode)) return '';
        return state.ui.modePulse[mode]?.tone || 'success';
      }

      function clearPresetExpectationTimeout(entry) {
        if (entry?.timerId) {
          clearTimeout(entry.timerId);
          entry.timerId = null;
        }
      }

      function getPresetDescription(item) {
        return String(item?.description || '').trim()
          || String(item?.payload || '').trim()
          || '预设发送';
      }

      function getConditionRuleDescription(rule) {
        const pattern = String(rule?.pattern || '').trim();
        const rawHex = sanitizeHexInputValue(rule?.patternRawHex || '');
        return pattern || rawHex || '触发发送';
      }

      function mergeRawChunkMetadata(rawChunkIds, metadataPatch) {
        const ids = new Set((rawChunkIds || []).filter(Boolean));
        if (!ids.size) return;
        const mergeChunk = (chunk) => {
          if (!chunk || !ids.has(chunk.id)) return;
          chunk.metadata = {
            ...(chunk.metadata || {}),
            ...metadataPatch
          };
        };
        state.session.rawChunks.forEach(mergeChunk);
        state.recording.rawChunks.forEach(mergeChunk);
      }

      function setPresetExpectationLogState(entry, status) {
        if (!entry) return;
        const normalizedStatus = status === 'success' ? 'success' : status === 'error' ? 'error' : 'waiting';
        const metadataPatch = {
          presetSend: true,
          presetDescription: entry.description || entry.name || '预设发送',
          presetStatus: normalizedStatus,
          presetHasExpectation: true
        };
        if (entry.txEvent) {
          entry.txEvent.metadata = {
            ...(entry.txEvent.metadata || {}),
            ...metadataPatch
          };
        }
        mergeRawChunkMetadata(entry.rawChunkIds, metadataPatch);
        scheduleRefresh({ monitor: true, timelineBar: true });
      }

      function removePresetExpectation(entry) {
        clearPresetExpectationTimeout(entry);
        state.presetSend.pendingExpectations = state.presetSend.pendingExpectations.filter((item) => item !== entry);
      }

      function clearPresetExpectations(itemId = null, finalStatus = '') {
        state.presetSend.pendingExpectations.forEach((entry) => {
          if (!itemId || entry.itemId === itemId) {
            if (finalStatus) {
              setPresetExpectationLogState(entry, finalStatus);
            }
            clearPresetExpectationTimeout(entry);
          }
        });
        if (itemId) {
          state.presetSend.pendingExpectations = state.presetSend.pendingExpectations.filter((entry) => entry.itemId !== itemId);
          return;
        }
        state.presetSend.pendingExpectations = [];
      }

      function registerPresetExpectation(item, txEvent = null, rawChunk = null) {
        const expected = String(item.expected || '').trim();
        const expectedRawHex = sanitizeHexInputValue(item.expectedRawHex || '');
        if (!hasByteBackedValue(expected, expectedRawHex)) {
          clearPresetExpectations(item.id, 'error');
          pulseMode('preset', 'success');
          return;
        }
        clearPresetExpectations(item.id, 'error');
        const description = getPresetDescription(item);
        const rawChunkIds = [
          ...(txEvent?.metadata?.rawChunkIds || []),
          ...(rawChunk?.id ? [rawChunk.id] : [])
        ];
        const entry = {
          id: uid('rule'),
          itemId: item.id,
          expected,
          expectedRawHex,
          name: description,
          description,
          txEvent,
          rawChunkIds: [...new Set(rawChunkIds)],
          createdAt: Date.now(),
          timerId: null
        };
        entry.timerId = window.setTimeout(() => {
          setPresetExpectationLogState(entry, 'error');
          removePresetExpectation(entry);
          pulseMode('preset', 'error');
        }, PRESET_EXPECTATION_TIMEOUT_MS);
        state.presetSend.pendingExpectations.push(entry);
      }

      function isTerminalNearBottom() {
        const distance = refs.terminal.scrollHeight - refs.terminal.scrollTop - refs.terminal.clientHeight;
        return distance <= 20;
      }

      function forceTerminalToLatest() {
        state.ui.terminalAtBottom = true;
        refs.terminal.scrollTop = refs.terminal.scrollHeight;
        renderTerminalJumpButton();
      }

      function renderTerminalJumpButton() {
        state.ui.terminalAtBottom = isTerminalNearBottom();
        refs.terminalJumpBtn.classList.toggle('visible', !state.ui.terminalAtBottom);
      }

      function autosizeExtensionTextarea(textarea) {
        if (!textarea) return;
        textarea.style.height = '0px';
        textarea.style.height = `${Math.max(textarea.scrollHeight, 70)}px`;
      }

      function syncExtensionTextareaHeights() {
        requestAnimationFrame(() => {
          document.querySelectorAll('#extension-panel textarea').forEach((textarea) => {
            autosizeExtensionTextarea(textarea);
          });
        });
      }

      function bytesContainSequence(sourceBytes, expectedBytes) {
        const source = Array.from(sourceBytes || []).map((value) => Number(value) & 0xFF);
        const pattern = Array.from(expectedBytes || []).map((value) => Number(value) & 0xFF);
        if (!pattern.length || pattern.length > source.length) return false;
        const maxStart = source.length - pattern.length;
        for (let start = 0; start <= maxStart; start += 1) {
          let matched = true;
          for (let index = 0; index < pattern.length; index += 1) {
            if (source[start + index] !== pattern[index]) {
              matched = false;
              break;
            }
          }
          if (matched) return true;
        }
        return false;
      }

      function bytesEqualSequence(sourceBytes, expectedBytes) {
        const source = Array.from(sourceBytes || []).map((value) => Number(value) & 0xFF);
        const pattern = Array.from(expectedBytes || []).map((value) => Number(value) & 0xFF);
        return source.length === pattern.length && source.every((value, index) => value === pattern[index]);
      }

      function parseReceiveHexBytes(value) {
        try {
          return Array.from(parseHexString(value));
        } catch (error) {
          return [];
        }
      }

      function matchesConditionRule(event, rule) {
        const pattern = String(rule?.pattern || '').trim();
        const rawExpectedBytes = parseReceiveHexBytes(rule?.patternRawHex || '');
        if (!pattern && !rawExpectedBytes.length) return false;
        if (state.settings.rxDisplayMode === 'hex') {
          const expectedBytes = parseReceiveHexBytes(pattern || rule?.patternRawHex || '');
          if (!expectedBytes.length) return false;
          return bytesContainSequence(event.bytes, expectedBytes);
        }
        const text = getEventDisplayText(event);
        if (rawExpectedBytes.length) {
          if (bytesContainSequence(event.bytes, rawExpectedBytes)) return true;
        }
        if (!pattern) return false;
        return String(text).includes(pattern);
      }

      function matchesPresetExpectation(event, expectedText, expectedRawHex = '') {
        const expected = String(expectedText || '').trim();
        const rawExpectedBytes = parseReceiveHexBytes(expectedRawHex);
        if (!expected && !rawExpectedBytes.length) return false;
        if (state.settings.rxDisplayMode === 'hex') {
          const expectedBytes = parseReceiveHexBytes(expected || expectedRawHex);
          return expectedBytes.length > 0 && bytesContainSequence(event.bytes, expectedBytes);
        }
        const text = getEventDisplayText(event);
        if (rawExpectedBytes.length && bytesContainSequence(event.bytes, rawExpectedBytes)) {
          return true;
        }
        if (!expected) return false;
        return String(text).includes(expected) || String(text).trim() === expected;
      }

      function processPresetExpectations(event) {
        if (event.direction !== 'rx') return;
        event.metadata = event.metadata || {};
        const matched = state.presetSend.pendingExpectations.find((entry) => {
          const expected = String(entry.expected || '').trim();
          return matchesPresetExpectation(event, expected, entry.expectedRawHex);
        });
        if (!matched) return;
        event.metadata.presetExpectedMatch = matched.description || matched.name;
        event.metadata.presetDescription = matched.description || matched.name;
        event.metadata.presetStatus = 'success';
        mergeRawChunkMetadata(event.metadata.rawChunkIds, {
          presetExpectedMatch: event.metadata.presetExpectedMatch,
          presetDescription: event.metadata.presetDescription,
          presetStatus: 'success'
        });
        setPresetExpectationLogState(matched, 'success');
        removePresetExpectation(matched);
        pulseMode('preset', 'success');
      }

      function syncAutoSendRuntime() {
        ensureAutoSendQueueItem();
        if (state.autoSend.enabled) {
          startAutoSendTimer();
        } else {
          stopAutoSendTimer();
        }
      }

      function toggleSendModeEnabled(mode) {
        if (mode === 'auto') {
          state.autoSend.enabled = !state.autoSend.enabled;
          syncAutoSendRuntime();
          scheduleLocalPrefsSave();
          scheduleRefresh();
          return;
        }
        if (mode === 'condition') {
          state.conditionSend.enabled = !state.conditionSend.enabled;
          ensureConditionRuleItem();
          scheduleLocalPrefsSave();
          scheduleRefresh();
          return;
        }
        if (mode === 'preset') {
          state.presetSend.enabled = !state.presetSend.enabled;
          ensurePresetSendItem();
          scheduleLocalPrefsSave();
          scheduleRefresh();
          return;
        }
      }

      function renderExtensionPanel() {
        const open = state.modules.autoSendOpen
          || state.modules.conditionSendOpen
          || state.modules.presetSendOpen;
        const autoSteady = isAutoModeConstantLit();
        updateSendExtensionHeight();
        refs.sendPanel.classList.toggle('module-open', open);
        refs.sendManualPanel.classList.remove('hidden');
        refs.sendExtensionShell.classList.toggle('open', open);
        refs.autoSendModule.classList.toggle('hidden', !state.modules.autoSendOpen);
        refs.conditionSendModule.classList.toggle('hidden', !state.modules.conditionSendOpen);
        refs.presetSendModule.classList.toggle('hidden', !state.modules.presetSendOpen);
        refs.autoSendModule.classList.toggle('is-enabled', state.autoSend.enabled);
        refs.conditionSendModule.classList.toggle('is-enabled', state.conditionSend.enabled);
        refs.presetSendModule.classList.toggle('is-enabled', state.presetSend.enabled);
        refs.autoSendModule.classList.toggle('is-steady-success', autoSteady);
        refs.conditionSendModule.classList.remove('is-steady-success');
        refs.presetSendModule.classList.remove('is-steady-success');
        ['auto', 'condition', 'preset'].forEach((mode) => {
          const card = mode === 'auto' ? refs.autoSendModule : mode === 'condition' ? refs.conditionSendModule : refs.presetSendModule;
          const tone = mode === 'auto' && autoSteady ? '' : getModePulseTone(mode);
          card.classList.toggle('is-pulse-success', tone === 'success');
          card.classList.toggle('is-pulse-error', tone === 'error');
        });
      }

      function renderChartPanel(chart) {
        const fieldItems = normalizeChartBindings(chart);
        const yAxisBindingKey = ensureChartYAxisBinding(chart);
        var configuredMap = {};
        if (chart.type === 'fft') {
          (state.derived.configuredFields || []).forEach(function(f) { configuredMap[f.key] = true; });
          (state.derived.stableNameFields || []).forEach(function(k) { configuredMap[k] = true; });
        }
        const channelList = (chart.type === 'fft'
          ? state.derived.availableFields.filter(function(f) { return f.type === 'numeric' && f.key.startsWith('parsed.'); })
          : fieldItems
        ).filter((field) => state.parserMode !== 'robot' || field.key.startsWith('parsed.debug.')).map((field) => {
          var canSelect = chart.type !== 'fft' || configuredMap[field.key];
          var checked = chart.bindings.includes(field.key) && canSelect && !(chart.hiddenBindings || []).includes(field.key) ? ' checked' : '';
          var disabled = canSelect ? '' : ' disabled';
          var style = canSelect ? '' : ' style="opacity:0.45;cursor:not-allowed"';
          const attribute = state.parserMode === 'robot' ? 'data-scope-channel-select' : 'data-chart-binding';
          return '<label' + style + '><span>' + escapeHtml(getFieldDisplayLabel(field.key)) + '</span><input type="checkbox" ' + attribute + '="' + escapeHtml(field.key) + '"' + checked + disabled + '></label>';
        }).join('') || '<span class="panel-subtitle">暂无数值通道</span>';
        const dataSelector = `<section class="scope-data-selector" aria-label="绘图数据与通道选择">
          <div class="scope-data-row ${state.parserMode === 'robot' ? 'has-packets' : ''}">
            ${state.parserMode === 'robot' ? '<div class="scope-packet-field"><label>数据包</label>' + renderRobotChartGroups(chart) + '</div>' : ''}
            <details class="scope-channel-picker" data-scope-channel-panel ${chart.channelPickerOpen ? 'open' : ''}>
              <summary><span data-scope-channel-summary>选择通道</span></summary>
              <div class="scope-channel-list">${channelList}</div>
            </details>
          </div>
        </section>`;
        const yAxisBindingOptions = [
          `<label class="toggle-row chart-align-toggle ${fieldItems.length > 1 ? '' : 'is-disabled'}">
            <div>
              <div class="mini-label">统一量程</div>
            </div>
            <input type="checkbox" data-chart-align-scale ${chart.alignScale ? 'checked' : ''} ${fieldItems.length > 1 ? '' : 'disabled'}>
          </label>`,
          `<div class="chart-axis-binding-group ${!canSelectChartYAxisBinding(chart) ? 'hidden' : ''}" data-chart-y-binding-group>
            <button class="chart-axis-binding-option ${yAxisBindingKey === '__all__' ? 'is-active' : ''}" type="button" data-chart-y-binding-option="__all__">全部通道</button>
            ${chart.bindings.map((key) => `<button class="chart-axis-binding-option is-colorized ${key === yAxisBindingKey ? 'is-active' : ''}" style="--picker-color:${getChartFieldColor(chart, key)};--picker-color-strong:${getChartFieldColor(chart, key)}" type="button" data-chart-y-binding-option="${escapeHtml(key)}">${escapeHtml(getFieldDisplayLabel(key))}</button>`).join('')}
          </div>`
        ].join('');
        const chartHeight = Math.max(140, Number(chart.heightPx) || 220);
        chart.heightPx = chartHeight;
        if (fieldItems.length <= 1) {
          chart.alignScale = true;
        }

        const barConfig = '';
        const settingsIcon = `
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3.2"></circle>
            <path d="M19.4 15a1 1 0 0 0 .2 1.1l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1 1 0 0 0-1.1-.2 1 1 0 0 0-.6.9V20a2 2 0 1 1-4 0v-.2a1 1 0 0 0-.7-.9 1 1 0 0 0-1.1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1 1 0 0 0 .2-1.1 1 1 0 0 0-.9-.6H4a2 2 0 1 1 0-4h.2a1 1 0 0 0 .9-.7 1 1 0 0 0-.2-1.1l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1 1 0 0 0 1.1.2 1 1 0 0 0 .6-.9V4a2 2 0 1 1 4 0v.2a1 1 0 0 0 .7.9 1 1 0 0 0 1.1-.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1 1 0 0 0-.2 1.1 1 1 0 0 0 .9.6H20a2 2 0 1 1 0 4h-.2a1 1 0 0 0-.9.7z"></path>
          </svg>
        `;
        const moveUpIcon = `
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 5l-5 5"></path>
            <path d="M12 5l5 5"></path>
            <path d="M12 6v13"></path>
          </svg>
        `;
        const moveDownIcon = `
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 19l-5-5"></path>
            <path d="M12 19l5-5"></path>
            <path d="M12 5v13"></path>
          </svg>
        `;
        const closeIcon = `
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12"></path>
            <path d="M18 6l-12 12"></path>
          </svg>
        `;
        const scopeTiming = chart.type === 'bar' ? '' : `<div class="chart-config-pair">
          <div class="chart-config-field"><label>采样周期 Δt (ms)</label><input type="number" data-chart-fft-frame-interval value="${escapeHtml(chart.fftFrameIntervalMs)}" min="0.001" step="any" placeholder="自动 · 接收时间估计"></div>
          ${chart.type === 'time' ? '<div class="chart-config-field"><label>显示时长 (s)</label><input type="number" data-scope-time-window value="' + chart.timeWindowMs / 1000 + '" min="0.01" max="60" step="any"></div>' : ''}
        </div>`;
        const timeConfig = chart.type === 'time' ? `
          <div class="chart-config-section">
            ${scopeTiming}
          </div>
        ` : `
          <div class="chart-config-section">
            <div class="chart-config-pair">
              <div class="chart-config-field">
                <label>FFT 采样点数</label>
                <select data-chart-fft-window>${[16,32,64,128,256,512,1024,2048,4096,8192,16384,32768].map((n) => '<option value="' + n + '"' + (normalizeFftSize(chart.fftWindow) === n ? ' selected' : '') + '>' + n + '</option>').join('')}</select>
              </div>
              <div class="chart-config-field">
                <label>窗函数</label><select data-scope-fft-function><option value="hann" ${chart.fftWindowFunction !== 'rect' ? 'selected' : ''}>Hann · 抑制泄漏</option><option value="rect" ${chart.fftWindowFunction === 'rect' ? 'selected' : ''}>矩形 · 整周期信号</option></select>
              </div>
            </div>
            <label class="toggle-row"><span>去直流（减去均值）</span><input type="checkbox" data-scope-remove-dc ${chart.fftRemoveDc !== false ? 'checked' : ''}></label>
            ${scopeTiming}
          </div>
        `;

        return `
          <article class="chart-panel ${chart.open ? 'is-open' : ''}" data-chart-id="${chart.id}">
            <div class="chart-order-tools">
              <button class="chart-tool-btn" type="button" data-chart-move-up title="上移" aria-label="上移">${moveUpIcon}</button>
              <button class="chart-tool-btn" type="button" data-chart-move-down title="下移" aria-label="下移">${moveDownIcon}</button>
            </div>
            <div class="chart-panel-resize-handle chart-panel-resize-handle-top" data-chart-panel-resize="top"></div>
            <div class="scope-header"><strong>${escapeHtml(chart.name)}</strong><div class="chart-toolbar">
              <button class="chart-tool-btn scope-text-btn" type="button" data-scope-pause aria-pressed="false">暂停</button>
              ${chart.type !== 'bar' ? '<button class="chart-tool-btn scope-text-btn" type="button" data-scope-cursor aria-pressed="false">游标</button>' : '<button type="button" class="hidden" data-scope-cursor></button>'}
              <button class="chart-tool-btn chart-auto-btn ${chart.viewMode === 'auto' ? 'is-active' : ''}" type="button" data-chart-auto title="应用常用范围" aria-label="应用常用范围">AUTO</button>
              <button class="chart-tool-btn" type="button" data-chart-toggle title="图表设置" aria-label="图表设置">${settingsIcon}</button>
              <button class="chart-tool-btn" type="button" data-chart-remove title="关闭图表" aria-label="关闭图表">${closeIcon}</button>
            </div>
            </div>
            <div class="scope-info-row"><div class="scope-info" data-scope-info>等待数据</div>
            <div class="chart-view-chip ${canOpenChartViewPicker(chart) ? 'is-selectable' : ''}" data-chart-view-chip>${getChartViewChipLabel(chart)}</div>
            </div>
            <div class="chart-config chart-flyout ${chart.open ? 'open' : ''}">
              ${chart.type === 'bar' ? barConfig : timeConfig}
              <div class="chart-config-section"><div class="mini-label">曲线颜色</div><div data-chart-colors></div></div>
            </div>
            ${dataSelector}
            <div class="chart-canvas-wrap" style="height:${chartHeight}px">
              ${yAxisBindingOptions ? `<div class="chart-axis-binding-picker chart-flyout">${yAxisBindingOptions}</div>` : ''}
              <div class="chart-axis-overlay chart-axis-overlay-y" data-chart-axis-y-label>缩放纵轴</div>
              ${chart.type !== 'bar' ? '<div class="chart-axis-overlay chart-axis-overlay-x" data-chart-axis-x-label>缩放横轴</div>' : ''}
              <canvas id="canvas-${chart.id}" width="1024" height="220"></canvas>
            </div>
            <div class="scope-legend" data-scope-legend></div>
            <div class="scope-readout" data-scope-readout></div>
            <div class="chart-panel-resize-handle chart-panel-resize-handle-bottom" data-chart-panel-resize="bottom"></div>
          </article>
        `;
      }

      function captureChartScrollState() {
        const list = refs.chartList;
        if (!list) return null;
        const scrollSelectors = [
          '.scope-channel-picker[open] .scope-channel-list',
          '.chart-axis-binding-picker'
        ];
        const state = { listTop: list.scrollTop || 0, panels: [] };
        list.querySelectorAll('[data-chart-id]').forEach((panel) => {
          const panelState = { id: panel.dataset.chartId, items: [] };
          scrollSelectors.forEach((selector, selectorIndex) => {
            panel.querySelectorAll(selector).forEach((node, index) => {
              if (node.scrollHeight > node.clientHeight + 1 && node.scrollTop > 0) {
                panelState.items.push({ selectorIndex, index, top: node.scrollTop });
              }
            });
          });
          if (panelState.items.length) state.panels.push(panelState);
        });
        return state;
      }

      function restoreChartScrollState(state) {
        const list = refs.chartList;
        if (!list || !state) return;
        const scrollSelectors = [
          '.scope-channel-picker[open] .scope-channel-list',
          '.chart-axis-binding-picker'
        ];
        if (state.listTop > 0) {
          list.scrollTop = Math.min(state.listTop, Math.max(0, list.scrollHeight - list.clientHeight));
        }
        (state.panels || []).forEach((panelState) => {
          const panel = list.querySelector(`[data-chart-id="${(typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(panelState.id) : panelState.id}"]`);
          if (!panel) return;
          panelState.items.forEach((item) => {
            const node = panel.querySelectorAll(scrollSelectors[item.selectorIndex])[item.index];
            if (!node) return;
            node.scrollTop = Math.min(item.top, Math.max(0, node.scrollHeight - node.clientHeight));
          });
        });
      }

      function renderCharts(force = false) {
        syncRobotChartBindings();
        if (force || !refs.chartList.dataset.rendered) {
          refs.chartList.querySelectorAll('[data-scope-channel-panel]').forEach((picker) => {
            const chart = state.charts.find((item) => item.id === picker.closest('[data-chart-id]').dataset.chartId);
            if (chart) chart.channelPickerOpen = picker.open;
          });
          const scrollState = captureChartScrollState();
          disposeCustomSelects(refs.chartList);
          refs.chartList.innerHTML = state.charts.length
            ? state.charts.map((chart) => renderChartPanel(chart)).join('')
            : '<div class="panel-subtitle">暂无图表</div>';
          refs.chartList.dataset.rendered = 'true';
          syncCustomSelects(refs.chartList);
          restoreChartScrollState(scrollState);
        }
        scheduleChartPaint(force);
      }

      function scheduleChartPaint(force = false) {
        state.ui.chartPaintForce = state.ui.chartPaintForce || force;
        if (state.ui.chartPaintPending) return;
        state.ui.chartPaintPending = true;
        requestAnimationFrame(() => {
          state.ui.chartPaintPending = false;
          const paintForce = state.ui.chartPaintForce;
          state.ui.chartPaintForce = false;
          state.charts.forEach((chart) => {
            syncChartViewUi(chart);
            syncChartCanvasHeightUi(chart);
            drawChart(chart, paintForce);
          });
        });
      }

      function isPointerInsideChartOrderRegion(panel, clientX, clientY) {
        if (!(panel instanceof Element) || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
        const removeBtn = panel.querySelector('[data-chart-remove]');
        const orderTools = panel.querySelector('.chart-order-tools');
        if (!removeBtn || !orderTools) return false;
        const removeRect = removeBtn.getBoundingClientRect();
        const toolsRect = orderTools.getBoundingClientRect();
        const left = Math.min(removeRect.left, toolsRect.left);
        const right = Math.max(removeRect.right, toolsRect.right);
        const top = Math.min(removeRect.top, toolsRect.top);
        const bottom = Math.max(removeRect.bottom, toolsRect.bottom);
        return clientX >= left && clientX <= right && clientY >= top && clientY <= bottom;
      }

      function positionChartBindingPicker(chart) {
        const panel = refs.chartList?.querySelector(`[data-chart-id="${chart.id}"]`);
        if (!panel) return;
        const picker = panel.querySelector('.chart-axis-binding-picker');
        const chip = panel.querySelector('[data-chart-view-chip]');
        if (!picker || !chip) return;
        const pickerOpen = panel.classList.contains('binding-picker-open');
        if (!pickerOpen) {
          picker.classList.remove('open-up');
          return;
        }

        const margin = 12;
        const gap = 8;
        const viewportW = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        const viewportH = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        const chipRect = chip.getBoundingClientRect();
        const previousScrollTop = picker.scrollTop || 0;

        const pickerWidth = Math.min(
          Math.max(188, Math.ceil(picker.getBoundingClientRect().width || picker.offsetWidth || 188)),
          Math.max(80, viewportW - margin * 2)
        );
        const naturalHeight = Math.min(
          Math.max(48, Math.ceil(picker.scrollHeight || picker.offsetHeight || 48)),
          Math.max(48, viewportH - margin * 2)
        );
        const spaceBelow = Math.max(0, viewportH - chipRect.bottom - gap - margin);
        const spaceAbove = Math.max(0, chipRect.top - gap - margin);
        const shouldOpenUp = spaceBelow < Math.min(naturalHeight, 180) && spaceAbove > spaceBelow;
        const availableHeight = Math.max(48, shouldOpenUp ? spaceAbove : spaceBelow);
        const maxHeight = Math.max(48, Math.min(naturalHeight, availableHeight));
        const isHeightClipped = naturalHeight > maxHeight + 1;
        const minLeft = margin;
        const maxLeft = Math.max(margin, viewportW - pickerWidth - margin);
        const left = clamp(chipRect.left, minLeft, maxLeft);
        const downTop = Math.min(chipRect.bottom + gap, viewportH - margin - maxHeight);
        const upTop = Math.max(margin, chipRect.top - gap - maxHeight);
        const top = shouldOpenUp ? upTop : Math.max(margin, downTop);

        picker.classList.toggle('open-up', shouldOpenUp);
        picker.style.setProperty('--chart-axis-picker-x', `${Math.round(left)}px`);
        picker.style.setProperty('--chart-axis-picker-y', `${Math.round(top)}px`);
        picker.style.setProperty('--chart-axis-picker-max-h', `${Math.round(maxHeight)}px`);
        picker.style.overflowY = isHeightClipped ? 'auto' : 'hidden';
        if (isHeightClipped && previousScrollTop > 0) {
          picker.scrollTop = Math.min(previousScrollTop, Math.max(0, picker.scrollHeight - picker.clientHeight));
        }
      }

      function positionActiveChartBindingPicker() {
        if (!state.ui.chartPickerOpenId) return;
        const chart = state.charts.find((entry) => entry.id === state.ui.chartPickerOpenId);
        if (!chart) return;
        positionChartBindingPicker(chart);
      }

      function syncChartViewUi(chart) {
        const panel = refs.chartList?.querySelector(`[data-chart-id="${chart.id}"]`);
        if (!panel) return;
        const pickerWasOpen = panel.classList.contains('binding-picker-open');
        const autoBtn = panel.querySelector('[data-chart-auto]');
        if (autoBtn) autoBtn.classList.toggle('is-active', chart.viewMode === 'auto');
        const chip = panel.querySelector('[data-chart-view-chip]');
        if (chip) {
          chip.textContent = getChartViewChipLabel(chart);
          chip.classList.toggle('is-selectable', canOpenChartViewPicker(chart));
        }
        if (!canOpenChartViewPicker(chart)) {
          if (state.ui.chartPickerOpenId === chart.id) state.ui.chartPickerOpenId = '';
        }
        const pickerShouldOpen = state.ui.chartPickerOpenId === chart.id && canOpenChartViewPicker(chart);
        panel.classList.toggle('binding-picker-open', pickerShouldOpen);
        const picker = panel.querySelector('.chart-axis-binding-picker');
        if (picker) {
          picker.classList.toggle('no-enter', pickerWasOpen && pickerShouldOpen);
          const alignScaleInput = picker.querySelector('[data-chart-align-scale]');
          if (alignScaleInput) {
            alignScaleInput.checked = Boolean(chart.alignScale);
            alignScaleInput.disabled = !(Array.isArray(chart.bindings) && chart.bindings.length > 1);
          }
          const bindingGroup = picker.querySelector('[data-chart-y-binding-group]');
          if (bindingGroup) {
            bindingGroup.classList.toggle('hidden', !canSelectChartYAxisBinding(chart));
          }
          positionChartBindingPicker(chart);
        }
        panel.querySelectorAll('[data-chart-y-binding-option]').forEach((button) => {
          button.classList.toggle('is-active', button.dataset.chartYBindingOption === chart.yAxisBindingKey);
          if (button.dataset.chartYBindingOption !== '__all__') {
            const color = getChartFieldColor(chart, button.dataset.chartYBindingOption);
            button.style.setProperty('--picker-color', color);
            button.style.setProperty('--picker-color-strong', color);
          }
        });
        const yLabel = panel.querySelector('[data-chart-axis-y-label]');
        if (yLabel) yLabel.textContent = '缩放纵轴';
        const xLabel = panel.querySelector('[data-chart-axis-x-label]');
        if (xLabel) xLabel.textContent = '缩放横轴';
      }

      function clampChartViewValue(value, min, max, fallback) {
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) return fallback;
        return clamp(numeric, min, max);
      }

      function setChartManualView(chart, meta = chart.drawMeta) {
        if (chart.viewMode !== 'manual' && meta) {
          chart.viewBaseXMin = Number.isFinite(meta.xRange?.min) ? meta.xRange.min : meta.xClampMin;
          chart.viewBaseXMax = Number.isFinite(meta.xRange?.max) ? meta.xRange.max : meta.xClampMax;
          if (!chart.alignScale && meta.perKeyAutoRange) {
            ensureChartYAxisBinding(chart);
            (chart.bindings || []).forEach((key) => {
              const autoRange = meta.perKeyAutoRange[key] || { min: meta.yClampMin, max: meta.yClampMax };
              if (!chart.bindingViewY[key]) {
                chart.bindingViewY[key] = { zoom: 1, offset: 0, baseMin: chart.type === 'fft' ? 0 : autoRange.min, baseMax: autoRange.max };
                return;
              }
              if (!Number.isFinite(chart.bindingViewY[key].baseMin)) chart.bindingViewY[key].baseMin = chart.type === 'fft' ? 0 : autoRange.min;
              if (!Number.isFinite(chart.bindingViewY[key].baseMax)) chart.bindingViewY[key].baseMax = autoRange.max;
              if (!Number.isFinite(chart.bindingViewY[key].zoom)) chart.bindingViewY[key].zoom = 1;
              if (!Number.isFinite(chart.bindingViewY[key].offset)) chart.bindingViewY[key].offset = 0;
            });
          } else {
            chart.viewBaseYMin = chart.type === 'fft' ? 0 : (Number.isFinite(meta.yRange?.min) ? meta.yRange.min : meta.yClampMin);
            chart.viewBaseYMax = Number.isFinite(meta.yRange?.max) ? meta.yRange.max : meta.yClampMax;
          }
        }
        chart.viewMode = 'manual';
        syncChartViewUi(chart);
      }

      function resetChartView(chart) {
        chart.viewMode = 'auto';
        chart.timeAnchor = null;
        chart.viewZoomX = 1;
        chart.viewZoomY = 1;
        chart.viewOffsetX = 0;
        chart.viewOffsetY = 0;
        chart.viewFollowLatestX = true;
        chart.viewBaseXMin = null;
        chart.viewBaseXMax = null;
        chart.viewBaseYMin = null;
        chart.viewBaseYMax = null;
        chart.bindingViewY = {};
        syncChartViewUi(chart);
      }

      function getViewRange(baseMin, baseMax, zoom, offset, clampMin = null, clampMax = null, zoomMin = CHART_ZOOM_MIN, zoomMax = CHART_ZOOM_MAX) {
        const safeBaseMin = Number.isFinite(baseMin) ? baseMin : 0;
        const safeBaseMax = Number.isFinite(baseMax) && baseMax > safeBaseMin ? baseMax : safeBaseMin + 1;
        const baseRange = Math.max(1e-9, safeBaseMax - safeBaseMin);
        const safeZoom = clampChartViewValue(zoom, zoomMin, zoomMax, 1);
        const safeOffset = Number.isFinite(Number(offset)) ? Number(offset) : 0;
        const visibleRange = baseRange / safeZoom;
        let center = ((safeBaseMin + safeBaseMax) * 0.5) + (safeOffset * baseRange);
        if (Number.isFinite(clampMin) && Number.isFinite(clampMax) && clampMax > clampMin && visibleRange <= (clampMax - clampMin)) {
          center = clamp(center, clampMin + visibleRange * 0.5, clampMax - visibleRange * 0.5);
        }
        return {
          min: center - visibleRange * 0.5,
          max: center + visibleRange * 0.5,
          range: visibleRange
        };
      }

      function getAnchoredPositiveRange(baseMax, zoom, zoomMin = CHART_ZOOM_MIN, zoomMax = CHART_ZOOM_MAX) {
        const safeBaseMax = Math.max(1e-6, Number.isFinite(baseMax) ? baseMax : 1);
        const safeZoom = clampChartViewValue(zoom, zoomMin, zoomMax, 1);
        const visibleMax = Math.max(1e-6, safeBaseMax / safeZoom);
        return {
          min: 0,
          max: visibleMax,
          range: visibleMax
        };
      }

      function formatAxisValue(value) {
        if (!Number.isFinite(value)) return '-';
        const abs = Math.abs(value);
        if (abs >= 1000) return value.toFixed(0);
        if (abs >= 100) return value.toFixed(1);
        if (abs >= 10) return value.toFixed(2);
        if (abs >= 1) return value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
        return value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
      }

      function formatRelativeSeconds(value, anchorMs) {
        if (!Number.isFinite(value) || !Number.isFinite(anchorMs)) return '-';
        const seconds = (value - anchorMs) / 1000;
        if (Math.abs(seconds) < 0.05) return '0s';
        const abs = Math.abs(seconds);
        const formatted = abs >= 10
          ? abs.toFixed(0)
          : abs >= 1
            ? abs.toFixed(1).replace(/\.0$/, '')
            : abs.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
        return `${seconds < 0 ? '-' : ''}${formatted}s`;
      }

      function getNiceTickStep(range, maxTicks) {
        const rough = Math.max(1e-9, range) / Math.max(2, maxTicks);
        const power = 10 ** Math.floor(Math.log10(rough));
        const normalized = rough / power;
        if (normalized <= 1) return power;
        if (normalized <= 2) return 2 * power;
        if (normalized <= 5) return 5 * power;
        return 10 * power;
      }

      function buildAxisTicks(min, max, pixelSpan, targetPx = 72) {
        const range = Math.max(1e-9, max - min);
        const desired = Math.max(2, Math.floor(pixelSpan / targetPx));
        const step = getNiceTickStep(range, desired);
        const ticks = [];
        const start = Math.ceil(min / step) * step;
        const epsilon = step / 1000;
        for (let value = start; value <= max + epsilon; value += step) {
          ticks.push(Number(value.toFixed(10)));
        }
        if (!ticks.length) {
          ticks.push(min, max);
        }
        return ticks;
      }

      function sliceSeriesWithNeighbors(points, getX, min, max) {
        if (!Array.isArray(points) || !points.length) return [];
        let left = 0, right = points.length;
        while (left < right) { const mid = (left + right) >>> 1; if (getX(points[mid]) < min) left = mid + 1; else right = mid; }
        const start = Math.max(0, left - 1);
        right = points.length;
        while (left < right) { const mid = (left + right) >>> 1; if (getX(points[mid]) <= max) left = mid + 1; else right = mid; }
        return points.slice(start, Math.min(points.length, left + 1));
      }

      function formatScopeTimeTick(value, spanMs) {
        const digits = clamp(Math.ceil(-Math.log10(Math.max(1e-9, spanMs / 10000))) + 1, 0, 6);
        const seconds = value / 1000;
        return Number(seconds.toFixed(digits)).toString() + 's';
      }

      function normalizeFftSize(value) {
        return nextPowerOfTwo(clamp(Number(value) || 4096, 16, 32768));
      }

      function getScopeSeries(chart, key, tailCount = 0) {
        if (chart.scopeSeries?.[key]) return chart.scopeSeries[key];
        const source = chart.pausedData ? (chart.pausedData[key] || []) : (state.derived.numericSeries[key] || []);
        const points = tailCount > 0 ? source.slice(-tailCount) : source;
        const interval = Number(chart.fftFrameIntervalMs);
        const series = Number.isFinite(interval) && interval > 0 ? points.map((point, index) => ({ ...point, t: (point.i ?? index) * interval, source: point })) : points;
        if (chart.scopeSeries) chart.scopeSeries[key] = series;
        return series;
      }

      function getSeriesExtents(points, getValue) {
        let min = Infinity, max = -Infinity;
        for (const point of points) { const value = getValue(point); if (Number.isFinite(value)) { min = Math.min(min, value); max = Math.max(max, value); } }
        return { min, max };
      }

      function nearestScopePoint(points, x, getX) {
        if (!points.length) return null;
        let left = 0, right = points.length;
        while (left < right) { const mid = (left + right) >>> 1; if (getX(points[mid]) < x) left = mid + 1; else right = mid; }
        const after = points[Math.min(left, points.length - 1)];
        const before = points[Math.max(0, left - 1)];
        return Math.abs(getX(before) - x) <= Math.abs(getX(after) - x) ? before : after;
      }

      function setScopePaused(chart, paused) {
        chart.pausedData = paused ? Object.fromEntries(chart.bindings.map((key) => [key, (state.derived.numericSeries[key] || []).slice()])) : null;
        chart.scopeHover = null;
        chart.scopeCursors = [];
        if (!paused) { chart.cursorMode = false; resetChartView(chart); }
      }

      function getScopeReadings(chart, x) {
        return (chart.scopeTracks || []).map((track) => {
          const point = nearestScopePoint(track.points, x, track.getX);
          return point ? { key: track.key, x: track.getX(point), value: track.getY(point) } : null;
        }).filter(Boolean);
      }

      function updateScopePointer(info) {
        const chart = info.chart, meta = info.meta;
        if (chart.type === 'bar') return;
        const inside = info.x >= meta.left && info.x <= meta.right && info.y >= meta.top && info.y <= meta.bottom;
        chart.scopeHover = inside ? { x: meta.xRange.min + ((info.x - meta.left) / meta.plotW) * meta.xRange.range + (meta.anchorTime || 0), y: info.y } : null;
        scheduleChartPaint();
      }

      function drawScopeOverlay(ctx, chart) {
        const meta = chart.drawMeta;
        if (!meta || chart.type === 'bar') return;
        const markers = (chart.scopeCursors || []).map((cursor, index) => ({ ...cursor, label: index ? 'B' : 'A' }));
        if (chart.scopeHover) markers.push({ ...chart.scopeHover, label: '' });
        ctx.save();
        ctx.beginPath(); ctx.rect(meta.left, meta.top, meta.plotW, meta.plotH); ctx.clip();
        ctx.font = '11px sans-serif';
        markers.forEach((marker) => {
          const x = meta.left + (marker.x - (meta.anchorTime || 0) - meta.xRange.min) / meta.xRange.range * meta.plotW;
          if (x < meta.left || x > meta.right) return;
          ctx.strokeStyle = marker.label ? '#e9a23b' : (appEl.classList.contains('theme-dark') ? '#b9c5df' : '#65718a');
          ctx.fillStyle = ctx.strokeStyle; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
          ctx.beginPath(); ctx.moveTo(x, meta.top); ctx.lineTo(x, meta.bottom); ctx.stroke();
          if (marker.label) ctx.fillText(marker.label, x + 5, meta.top + 14);
          else if (Number.isFinite(marker.y)) { ctx.beginPath(); ctx.moveTo(meta.left, marker.y); ctx.lineTo(meta.right, marker.y); ctx.stroke(); }
        });
        ctx.restore();
      }

      function syncScopeReadout(chart) {
        const panel = refs.chartList.querySelector(`[data-chart-id="${chart.id}"]`);
        if (!panel) return;
        panel.querySelectorAll('[data-scope-channel-select], [data-chart-binding]').forEach((input) => {
          const key = input.dataset.scopeChannelSelect || input.dataset.chartBinding;
          input.checked = chart.bindings.includes(key) && !input.disabled && !(chart.hiddenBindings || []).includes(key);
        });
        const channelInputs = Array.from(panel.querySelectorAll('.scope-channel-list input[type="checkbox"]'));
        const channelSummary = panel.querySelector('[data-scope-channel-summary]');
        if (channelSummary) channelSummary.textContent = '选择通道 · ' + channelInputs.filter((input) => input.checked && !input.disabled).length + '/' + channelInputs.length;
        const pause = panel.querySelector('[data-scope-pause]');
        pause.textContent = chart.pausedData ? '继续' : '暂停';
        pause.setAttribute('aria-pressed', String(Boolean(chart.pausedData)));
        const cursor = panel.querySelector('[data-scope-cursor]');
        cursor.classList.toggle('is-active', Boolean(chart.cursorMode));
        cursor.setAttribute('aria-pressed', String(Boolean(chart.cursorMode)));
        panel.querySelector('[data-scope-info]').textContent = chart.scopeInfo || '等待数据';
        const readout = panel.querySelector('[data-scope-readout]');
        const a = chart.scopeCursors?.[0], b = chart.scopeCursors?.[1];
        if (a && b) {
          const dx = Math.abs(b.x - a.x);
          const dy = b.value - a.value;
          readout.textContent = chart.type === 'fft'
            ? `Δf ${formatAxisValue(dx)} Hz · ΔA ${formatAxisValue(dy)} · ${getFieldDisplayLabel(a.key)}`
            : `Δt ${formatAxisValue(dx)} ms · ΔY ${formatAxisValue(dy)}${dx > 0 ? ' · 1/Δt ' + formatAxisValue(1000 / dx) + ' Hz' : ''} · ${getFieldDisplayLabel(a.key)}`;
        } else if (chart.scopeHover) {
          const coordinate = chart.scopeHover.x - (chart.drawMeta?.anchorTime || 0);
          readout.textContent = `${chart.type === 'fft' ? 'f ' : 't '}${formatAxisValue(coordinate)} ${chart.type === 'fft' ? 'Hz' : 'ms'}`;
        } else readout.textContent = '';
        const readings = chart.scopeHover ? getScopeReadings(chart, chart.scopeHover.x) : [];
        const legend = panel.querySelector('[data-scope-legend]');
        const signature = JSON.stringify(chart.bindings);
        const colorPicker = panel.querySelector('[data-chart-colors]');
        if (colorPicker.dataset.bindings !== signature) {
          colorPicker.innerHTML = chart.bindings.map((key) => `<div class="chart-color-row"><span>${escapeHtml(getFieldDisplayLabel(key))}</span><div class="chart-color-options" role="group" aria-label="${escapeHtml(getFieldDisplayLabel(key))}曲线颜色">${CHART_COLORS.map((color, index) => `<button type="button" class="chart-color-swatch" data-chart-color-key="${escapeHtml(key)}" data-chart-color="${color}" style="--swatch-color:${color}" title="${CHART_COLOR_NAMES[index]}" aria-label="${CHART_COLOR_NAMES[index]}" aria-pressed="false"></button>`).join('')}</div></div>`).join('') || '<span class="panel-subtitle">请先选择通道</span>';
          colorPicker.dataset.bindings = signature;
        }
        colorPicker.querySelectorAll('[data-chart-color]').forEach((button) => {
          button.setAttribute('aria-pressed', String(getChartFieldColor(chart, button.dataset.chartColorKey) === button.dataset.chartColor));
        });
        if (legend.dataset.bindings !== signature) {
          legend.innerHTML = chart.bindings.map((key) => `<button class="scope-channel" type="button" data-scope-channel="${escapeHtml(key)}" style="--scope-color:${getFieldColor(key)}"><i></i><span>${escapeHtml(getFieldDisplayLabel(key))}</span><b data-scope-value>—</b></button>`).join('');
          legend.dataset.bindings = signature;
        }
        legend.querySelectorAll('[data-scope-channel]').forEach((button) => {
          const key = button.dataset.scopeChannel;
          button.style.setProperty('--scope-color', getChartFieldColor(chart, key));
          const hidden = (chart.hiddenBindings || []).includes(key);
          button.classList.toggle('is-muted', hidden);
          button.setAttribute('aria-pressed', String(!hidden));
          const points = getScopeSeries(chart, key, 1);
          const latest = points[points.length - 1]?.v;
          const reading = readings.find((item) => item.key === key);
          const track = chart.scopeTracks?.find((item) => item.key === key);
          const value = reading ? reading.value : chart.type === 'fft' ? track?.peak?.a : latest;
          button.querySelector('[data-scope-value]').textContent = Number.isFinite(value) ? formatAxisValue(value) : '—';
          button.title = chart.type === 'fft' && track?.peak ? `峰值 ${formatAxisValue(track.peak.f)} Hz · 幅值 ${formatAxisValue(track.peak.a)}` : getFieldDisplayLabel(key);
        });
      }


      function samplePixelPath(points, maxPoints) {
        if (!Array.isArray(points)) return [];
        const limit = Math.max(2, Math.floor(maxPoints));
        if (points.length <= limit) return points;
        if (limit < 4) return [points[0], points[points.length - 1]];
        const firstX = points[0].x, span = Math.max(1e-9, points[points.length - 1].x - firstX);
        const bins = new Array(Math.max(1, Math.floor(limit / 4)));
        points.forEach((point, index) => {
          const i = Math.min(bins.length - 1, Math.max(0, Math.floor((point.x - firstX) / span * bins.length)));
          const item = { point, index };
          const bin = bins[i] || (bins[i] = { first: item, last: item, min: item, max: item });
          bin.last = item;
          if (point.y < bin.min.point.y) bin.min = item;
          if (point.y > bin.max.point.y) bin.max = item;
        });
        const result = [];
        bins.forEach((bin) => {
          if (!bin) return;
          const items = [bin.first, bin.min, bin.max, bin.last].sort((a, b) => a.index - b.index);
          let lastIndex = -1;
          items.forEach((item) => { if (item.index !== lastIndex) result.push(item.point); lastIndex = item.index; });
        });
        return result;
      }

      function extendPixelPathAcrossFrame(pixelPoints, plotLeft, plotRight, frameMin, frameMax) {
        if (!Array.isArray(pixelPoints) || pixelPoints.length < 2) return pixelPoints || [];
        const next = pixelPoints.map((point) => ({ ...point }));
        const first = next[0];
        const second = next[1];
        if (first.x < frameMin && second.x > first.x) {
          const t = clamp((frameMin - first.x) / Math.max(1e-9, second.x - first.x), 0, 1);
          next[0] = {
            ...first,
            x: frameMin,
            y: first.y + ((second.y - first.y) * t)
          };
        } else if (first.x < frameMin) {
          next[0].x = frameMin;
        }
        const lastIndex = next.length - 1;
        const last = next[lastIndex];
        const prev = next[lastIndex - 1];
        if (last.x > frameMax && last.x > prev.x) {
          const t = clamp((frameMax - prev.x) / Math.max(1e-9, last.x - prev.x), 0, 1);
          next[lastIndex] = {
            ...last,
            x: frameMax,
            y: prev.y + ((last.y - prev.y) * t)
          };
        } else if (last.x > frameMax) {
          next[lastIndex].x = frameMax;
        }
        return next;
      }

      function drawGrid(ctx, left, top, plotW, plotH, xRange, yRange, xTicks, yTicks) {
        ctx.save();
        ctx.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(143,168,184,0.15)' : 'rgba(25,48,72,0.08)';
        ctx.lineWidth = 1;
        yTicks.forEach((tick) => {
          const y = top + (1 - ((tick - yRange.min) / Math.max(1e-9, yRange.range))) * plotH;
          ctx.beginPath();
          ctx.moveTo(left, y);
          ctx.lineTo(left + plotW, y);
          ctx.stroke();
        });
        xTicks.forEach((tick) => {
          const x = left + ((tick - xRange.min) / Math.max(1e-9, xRange.range)) * plotW;
          ctx.beginPath();
          ctx.moveTo(x, top);
          ctx.lineTo(x, top + plotH);
          ctx.stroke();
        });
        ctx.restore();
      }

      function drawAxes(ctx, width, height, padding, xRange, yRange, xTitle, yTitle, xTicks, yTicks, formatX = formatAxisValue, formatY = formatAxisValue) {
        const left = padding.left;
        const top = padding.top;
        const plotW = width - padding.left - padding.right;
        const plotH = height - padding.top - padding.bottom;
        const right = left + plotW;
        const bottom = top + plotH;
        ctx.save();
        ctx.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(210,228,236,0.22)' : 'rgba(25,48,72,0.16)';
        ctx.fillStyle = appEl.classList.contains('theme-dark') ? 'rgba(220,235,242,0.72)' : 'rgba(18,36,54,0.66)';
        ctx.lineWidth = 1;
        ctx.font = '11px "Segoe UI", "PingFang SC", sans-serif';
        ctx.beginPath();
        ctx.moveTo(left, top);
        ctx.lineTo(left, bottom);
        ctx.lineTo(right, bottom);
        ctx.stroke();
        xTicks.forEach((xValue) => {
          const x = left + ((xValue - xRange.min) / Math.max(1e-9, xRange.range)) * plotW;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(formatX(xValue), x, bottom + 6);
        });
        yTicks.forEach((yValue) => {
          const y = bottom - ((yValue - yRange.min) / Math.max(1e-9, yRange.range)) * plotH;
          ctx.textAlign = 'right';
          ctx.textBaseline = 'middle';
          ctx.fillText(formatY(yValue), left - 8, y);
        });
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(xTitle, left + plotW * 0.5, height - 7);
        ctx.save();
        ctx.translate(12, top + plotH * 0.5);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(yTitle, 0, 0);
        ctx.restore();
        ctx.restore();
      }

      function drawTimeChart(ctx, width, height, chart, keys) {
        const padding = { top: 10, right: 14, bottom: 36, left: 58 };
        const plotW = width - padding.left - padding.right;
        const plotH = height - padding.top - padding.bottom;
        const seriesList = keys.map((key) => {
          return getScopeSeries(chart, key);
        });
        let maxTime = 10000;
        let hasData = false;
        seriesList.forEach((points) => {
          if (!points.length) return;
          const firstT = Number(points[0]?.t);
          const lastT = Number(points[points.length - 1]?.t);
          if (!Number.isFinite(firstT) || !Number.isFinite(lastT)) return;
          if (!hasData) {
            maxTime = lastT;
            hasData = true;
            return;
          }
          if (lastT > maxTime) maxTime = lastT;
        });
        if (chart.viewFollowLatestX || !Number.isFinite(chart.timeAnchor)) chart.timeAnchor = maxTime;
        maxTime = chart.timeAnchor;
        const autoRangeMs = clamp(Number(chart.timeWindowMs) || 10000, 10, 60000);
        const baseTimeMin = -autoRangeMs;
        const baseTimeMax = 0;
        let manualBaseXMin = Number.isFinite(chart.viewBaseXMin) ? chart.viewBaseXMin : baseTimeMin;
        let manualBaseXMax = Number.isFinite(chart.viewBaseXMax) ? chart.viewBaseXMax : baseTimeMax;
        const xRange = chart.viewMode === 'manual'
          ? getViewRange(manualBaseXMin, manualBaseXMax, chart.viewZoomX, chart.viewOffsetX)
          : { min: baseTimeMin, max: baseTimeMax, range: autoRangeMs };
        chart.scopeInfo = (chart.pausedData ? '已暂停' : chart.viewFollowLatestX ? '实时跟随' : '历史查看') + ' · 视窗 ' + formatAxisValue(xRange.range / 1000) + ' s · ' + (Number(chart.fftFrameIntervalMs) > 0 ? '固定 Δt ' + chart.fftFrameIntervalMs + ' ms' : '接收时间轴');
        const xOuterMin = xRange.min - ((padding.left / Math.max(1e-9, plotW)) * xRange.range);
        const xOuterMax = xRange.max + ((padding.right / Math.max(1e-9, plotW)) * xRange.range);
        const visibleData = keys.map((key, index) => ({
          key,
          points: sliceSeriesWithNeighbors(
            seriesList[index],
            (item) => item.t - maxTime,
            xOuterMin,
            xOuterMax
          ).map((item) => ({ relT: item.t - maxTime, v: item.v }))
        }));
        let minV = Infinity;
        let maxV = -Infinity;
        visibleData.forEach((entry) => {
          entry.points.forEach((point) => {
            minV = Math.min(minV, point.v);
            maxV = Math.max(maxV, point.v);
          });
        });
        if (!Number.isFinite(minV) || !Number.isFinite(maxV) || minV === maxV) {
          minV = (Number.isFinite(minV) ? minV : 0) - 1;
          maxV = (Number.isFinite(maxV) ? maxV : 0) + 1;
        }
        const margin = (maxV - minV) * 0.08; minV -= margin; maxV += margin;
        const perKeyAutoRange = {};
        visibleData.forEach((entry) => {
          const extent = getSeriesExtents(entry.points, (point) => point.v);
          let localMin = extent.min, localMax = extent.max;
          if (!Number.isFinite(localMin) || !Number.isFinite(localMax) || localMin === localMax) {
            localMin = (Number.isFinite(localMin) ? localMin : 0) - 1;
            localMax = (Number.isFinite(localMax) ? localMax : 0) + 1;
          }
          const margin = (localMax - localMin) * 0.08;
          perKeyAutoRange[entry.key] = { min: localMin - margin, max: localMax + margin, range: Math.max(1e-9, (localMax - localMin) + margin * 2) };
        });
        const yBase = { min: minV, max: maxV };
        const yAxisBindingKey = !chart.alignScale ? ensureChartYAxisBinding(chart) : '';
        const controlsAllChannels = yAxisBindingKey === '__all__';
        if (!chart.alignScale) {
          if (!chart.bindingViewY || typeof chart.bindingViewY !== 'object') {
            chart.bindingViewY = {};
          }
          keys.forEach((key) => {
            const autoRange = perKeyAutoRange[key] || yBase;
            if (!chart.bindingViewY[key]) {
              chart.bindingViewY[key] = { zoom: 1, offset: 0, baseMin: autoRange.min, baseMax: autoRange.max };
              return;
            }
            if (!Number.isFinite(chart.bindingViewY[key].baseMin)) chart.bindingViewY[key].baseMin = autoRange.min;
            if (!Number.isFinite(chart.bindingViewY[key].baseMax)) chart.bindingViewY[key].baseMax = autoRange.max;
            if (!Number.isFinite(chart.bindingViewY[key].zoom)) chart.bindingViewY[key].zoom = 1;
            if (!Number.isFinite(chart.bindingViewY[key].offset)) chart.bindingViewY[key].offset = 0;
          });
        }
        const bindingView = yAxisBindingKey ? (chart.bindingViewY?.[yAxisBindingKey] || { zoom: 1, offset: 0, baseMin: null, baseMax: null }) : null;
        const selectedAutoRange = yAxisBindingKey && perKeyAutoRange[yAxisBindingKey] ? perKeyAutoRange[yAxisBindingKey] : yBase;
        const manualBaseYMin = chart.alignScale
          ? (Number.isFinite(chart.viewBaseYMin) ? chart.viewBaseYMin : yBase.min)
          : (controlsAllChannels
              ? yBase.min
              : (Number.isFinite(bindingView?.baseMin) ? bindingView.baseMin : selectedAutoRange.min));
        const manualBaseYMax = chart.alignScale
          ? (Number.isFinite(chart.viewBaseYMax) ? chart.viewBaseYMax : yBase.max)
          : (controlsAllChannels
              ? yBase.max
              : (Number.isFinite(bindingView?.baseMax) ? bindingView.baseMax : selectedAutoRange.max));
        const baseYTitle = '幅值';
        const yAxisTitle = !chart.alignScale && yAxisBindingKey
          ? `${baseYTitle}（${yAxisBindingKey === '__all__' ? '全部通道' : getFieldDisplayLabel(yAxisBindingKey)}）`
          : baseYTitle;
        const yRange = chart.viewMode === 'manual'
          ? getViewRange(
              manualBaseYMin,
              manualBaseYMax,
              chart.alignScale ? chart.viewZoomY : (bindingView?.zoom || 1),
              chart.alignScale ? chart.viewOffsetY : (bindingView?.offset || 0),
              null,
              null,
              1e-6,
              Number.POSITIVE_INFINITY
            )
          : (chart.alignScale
              ? { min: yBase.min, max: yBase.max, range: Math.max(1e-9, yBase.max - yBase.min) }
              : { min: selectedAutoRange.min, max: selectedAutoRange.max, range: Math.max(1e-9, selectedAutoRange.max - selectedAutoRange.min) });
        const xTicks = buildAxisTicks(xRange.min, xRange.max, plotW, 40);
        const yTicks = buildAxisTicks(yRange.min, yRange.max, plotH, 28);
        chart.drawMeta = {
          canvasWidth: width,
          canvasHeight: height,
          left: padding.left,
          top: padding.top,
          right: padding.left + plotW,
          bottom: padding.top + plotH,
          plotW,
          plotH,
          xAxisZoneHeight: padding.bottom,
          yAxisZoneWidth: padding.left,
          xRange,
          yRange,
          xClampMin: manualBaseXMin,
          xClampMax: manualBaseXMax,
          yClampMin: chart.viewMode === 'manual' ? manualBaseYMin : yBase.min,
          yClampMax: chart.viewMode === 'manual' ? manualBaseYMax : yBase.max,
          xTitle: '时间',
          yTitle: yAxisTitle,
          type: 'time',
          anchorTime: maxTime,
          yBindingKey: yAxisBindingKey,
          controlsAllChannels,
          perKeyAutoRange
        };
        drawGrid(ctx, padding.left, padding.top, plotW, plotH, xRange, yRange, xTicks, yTicks);
        if (xOuterMin <= 0 && xOuterMax >= 0) {
          const zeroX = ((0 - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width;
          ctx.save();
          ctx.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(58, 204, 154, 0.9)' : 'rgba(14, 159, 110, 0.9)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(zeroX, padding.top);
          ctx.lineTo(zeroX, padding.top + plotH);
          ctx.stroke();
          ctx.restore();
        }
        drawAxes(
          ctx,
          width,
          height,
          padding,
          xRange,
          yRange,
          '时间 (s)',
          yAxisTitle,
          xTicks,
          yTicks,
          (value) => formatScopeTimeTick(value, xRange.range),
          formatAxisValue
        );
        ctx.save(); ctx.beginPath(); ctx.rect(padding.left, padding.top, plotW, plotH); ctx.clip();
        visibleData.forEach((entry, index) => {
          const extent = getSeriesExtents(entry.points, (point) => point.v);
          let localMin = chart.alignScale ? minV : extent.min;
          let localMax = chart.alignScale ? maxV : extent.max;
          if (!Number.isFinite(localMin) || !Number.isFinite(localMax) || localMin === localMax) {
            localMin = (Number.isFinite(localMin) ? localMin : 0) - 1;
            localMax = (Number.isFinite(localMax) ? localMax : 0) + 1;
          }
          const activeYRange = chart.alignScale
            ? yRange
            : (chart.viewMode === 'manual'
              ? (() => {
                  const bindingState = chart.bindingViewY?.[entry.key] || {};
                  const autoRange = perKeyAutoRange[entry.key] || { min: localMin, max: localMax, range: Math.max(1e-9, localMax - localMin) };
                  const baseMin = Number.isFinite(bindingState.baseMin) ? bindingState.baseMin : autoRange.min;
                  const baseMax = Number.isFinite(bindingState.baseMax) ? bindingState.baseMax : autoRange.max;
                  return getViewRange(
                    baseMin,
                    baseMax,
                    bindingState.zoom || 1,
                    bindingState.offset || 0,
                    null,
                    null,
                    1e-6,
                    Number.POSITIVE_INFINITY
                  );
                })()
              : (perKeyAutoRange[entry.key] || { min: localMin, max: localMax, range: Math.max(1e-9, localMax - localMin) }));
          const color = getChartFieldColor(chart, entry.key);
          chart.scopeTracks.push({ key: entry.key, points: seriesList[index], getX: (p) => p.t, getY: (p) => p.v });
          const reducedPixelPoints = samplePixelPath(
            entry.points.map((point) => ({
              x: ((point.relT - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width,
              y: padding.top + (1 - (point.v - activeYRange.min) / Math.max(1e-9, activeYRange.range)) * plotH
            })),
            Math.max(2, Math.floor(width * 1.5))
          );
          const pixelPoints = extendPixelPathAcrossFrame(
            reducedPixelPoints,
            0,
            width,
            0,
            width
          );
          ctx.beginPath();
          ctx.lineWidth = 2;
          ctx.strokeStyle = color;
          pixelPoints.forEach((point, pointIndex) => {
            if (pointIndex === 0) ctx.moveTo(point.x, point.y); else ctx.lineTo(point.x, point.y);
          });
          ctx.stroke();

        });
        ctx.restore();
      }

      function reverseBits(value, bitCount) {
        let result = 0;
        for (let i = 0; i < bitCount; i += 1) {
          result = (result << 1) | ((value >> i) & 1);
        }
        return result;
      }

      function nextPowerOfTwo(value) {
        let size = 1;
        const target = Math.max(2, Math.floor(value));
        while (size < target) size <<= 1;
        return size;
      }

      function computeSpectrum(samples, sampleRateHz = 1, options = {}) {
        const source = (Array.isArray(samples) ? samples : Array.from(samples || [])).slice(-32768);
        if (source.length < 4 || !(sampleRateHz > 0) || !source.every(Number.isFinite)) return [];
        const n = nextPowerOfTwo(source.length);
        const bits = Math.round(Math.log2(n));
        const real = new Float64Array(n);
        const imag = new Float64Array(n);
        const mean = options.removeDc === false ? 0 : source.reduce((sum, value) => sum + value, 0) / source.length;
        let windowGain = 0;

        for (let i = 0; i < source.length; i += 1) {
          const windowFactor = options.windowFunction === 'rect' ? 1 : 0.5 * (1 - Math.cos((2 * Math.PI * i) / source.length));
          real[i] = (source[i] - mean) * windowFactor;
          windowGain += windowFactor;
        }

        for (let i = 0; i < n; i += 1) {
          const j = reverseBits(i, bits);
          if (j <= i) continue;
          const realTemp = real[i];
          real[i] = real[j];
          real[j] = realTemp;
          const imagTemp = imag[i];
          imag[i] = imag[j];
          imag[j] = imagTemp;
        }

        for (let size = 2; size <= n; size <<= 1) {
          const halfSize = size >> 1;
          const phaseStep = (-2 * Math.PI) / size;
          for (let start = 0; start < n; start += size) {
            for (let offset = 0; offset < halfSize; offset += 1) {
              const evenIndex = start + offset;
              const oddIndex = evenIndex + halfSize;
              const phase = phaseStep * offset;
              const twiddleReal = Math.cos(phase);
              const twiddleImag = Math.sin(phase);
              const oddReal = real[oddIndex] * twiddleReal - imag[oddIndex] * twiddleImag;
              const oddImag = real[oddIndex] * twiddleImag + imag[oddIndex] * twiddleReal;
              real[oddIndex] = real[evenIndex] - oddReal;
              imag[oddIndex] = imag[evenIndex] - oddImag;
              real[evenIndex] += oddReal;
              imag[evenIndex] += oddImag;
            }
          }
        }

        const normalization = Math.max(1e-9, windowGain);
        const spectrum = [];
        for (let k = 0; k <= (n >> 1); k += 1) {
          const magnitudeRaw = Math.hypot(real[k], imag[k]);
          const magnitude = (k === 0 || k === (n >> 1) ? magnitudeRaw : magnitudeRaw * 2) / normalization;
          spectrum.push({ f: (k * sampleRateHz) / n, a: magnitude });
        }
        return spectrum;
      }

      function getFftCacheEntry(chart, key, points, windowSize, sampleRateHz) {
        if (!chart.fftCache || typeof chart.fftCache !== 'object') chart.fftCache = {};
        const relevant = points.slice(-normalizeFftSize(windowSize));
        if (relevant.length < 4) return { spectrum: [], sampleCount: relevant.length };
        const head = relevant[0].source || relevant[0], tail = relevant[relevant.length - 1].source || relevant[relevant.length - 1];
        const cacheKey = [windowSize, sampleRateHz, relevant.length, chart.fftWindowFunction, chart.fftRemoveDc !== false].join('|');
        const cached = chart.fftCache[key];
        if (cached?.cacheKey === cacheKey && cached.head === head && cached.tail === tail) return cached;
        const spectrum = computeSpectrum(relevant.map((item) => item.v), sampleRateHz, { windowFunction: chart.fftWindowFunction, removeDc: chart.fftRemoveDc });
        const entry = { spectrum, cacheKey, head, tail, sampleCount: relevant.length, fftSize: nextPowerOfTwo(relevant.length) };
        chart.fftCache[key] = entry;
        return entry;
      }

      function drawBarChart(ctx, width, height, chart, keys) {
        const padding = { top: 8, right: 12, bottom: 40, left: 46 };
        const plotW = width - padding.left - padding.right;
        const plotH = height - padding.top - padding.bottom;
        var bindKeys = Array.isArray(chart.bindings) ? chart.bindings : [];
        var barCount = Math.max(1, bindKeys.length);
        var latestValues = [];
        bindKeys.forEach(function(key, index) {
          var series = getScopeSeries(chart, key, 1);
          var value = 0;
          var color = getChartFieldColor(chart, key);
          if (Array.isArray(series) && series.length) {
            var last = series[series.length - 1];
            if (last && Number.isFinite(last.v)) value = last.v;
          }
          latestValues.push({ key: key, value: value, color: color });
        });
        var autoMax = Math.max(1, ...latestValues.map(function(d) { return d.value; }));
        var yMin = 0;
        var yPadding = autoMax * 0.15;
        var autoMaxPadded = autoMax + yPadding;
        var yRangeObj;
        if (chart.viewMode === 'manual') {
          var manualYMin = 0;
          var manualYMax = Number.isFinite(chart.viewBaseYMax) ? chart.viewBaseYMax : autoMaxPadded;
          var manualZoom = Math.max(0.01, Number(chart.viewZoomY) || 1);
          var manualOffset = Number(chart.viewOffsetY) || 0;
          var center = (manualYMin + manualYMax) / 2;
          var halfRange = ((manualYMax - manualYMin) / 2) / Math.max(1e-9, manualZoom);
          center -= manualOffset * (manualYMax - manualYMin);
          var rangeMin = Math.max(0, center - halfRange);
          var rangeMax = center + halfRange;
          if (!Number.isFinite(rangeMin) || !Number.isFinite(rangeMax) || rangeMin >= rangeMax) {
            rangeMin = 0;
            rangeMax = autoMaxPadded;
          }
          yRangeObj = { min: rangeMin, max: rangeMax, range: rangeMax - rangeMin };
        } else {
          yRangeObj = { min: yMin, max: autoMaxPadded, range: autoMaxPadded - yMin };
        }
        var segW = plotW / barCount;
        var fillRatio = 0.55;
        var barWidth = Math.max(8, Math.min(60, segW * fillRatio));
        var xRangeObj = { min: 0, max: barCount, range: barCount };
        var xTicks = latestValues.map(function(d, i) { return i + 0.5; });
        var yTicks = buildAxisTicks(yRangeObj.min, yRangeObj.max, plotH, 28);
        drawGrid(ctx, padding.left, padding.top, plotW, plotH, xRangeObj, yRangeObj, xTicks, yTicks);
        drawAxes(ctx, width, height, padding, xRangeObj, yRangeObj, '通道', '幅值', xTicks, yTicks,
          function(v) {
            var idx = Math.round(v) - 1;
            return (idx >= 0 && idx < latestValues.length) ? getFieldDisplayLabel(latestValues[idx].key) : '';
          },
          formatAxisValue
        );
        latestValues.forEach(function(d, i) {
          if (d.value <= 0) return;
          var centerX = padding.left + (i + 0.5) * segW;
          var barLeft = centerX - barWidth / 2;
          var barBottom = padding.top + plotH;
          var barTop = barBottom - (d.value / Math.max(1e-9, yRangeObj.range)) * plotH;
          var barHeight = Math.max(0, barBottom - barTop);
          if (barHeight < 1) return;
          ctx.save();
          ctx.fillStyle = d.color;
          ctx.shadowColor = 'rgba(0,0,0,0.12)';
          ctx.shadowBlur = 4;
          ctx.shadowOffsetY = 2;
          ctx.beginPath();
          ctx.roundRect(barLeft, barTop, barWidth, barHeight, [4, 4, 0, 0]);
          ctx.fill();
          ctx.restore();
          ctx.save();
          ctx.fillStyle = appEl.classList.contains('theme-dark') ? '#f0f6fc' : '#1f2328';
          ctx.font = 'bold 11px "Segoe UI", "PingFang SC", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.fillText(formatAxisValue(d.value), centerX, barTop - 4);
          ctx.restore();
        });
        chart.drawMeta = {
          canvasWidth: width,
          canvasHeight: height,
          left: padding.left,
          top: padding.top,
          right: padding.left + plotW,
          bottom: padding.top + plotH,
          plotW: plotW,
          plotH: plotH,
          xAxisZoneHeight: padding.bottom,
          yAxisZoneWidth: padding.left,
          xRange: xRangeObj,
          yRange: yRangeObj
        };
      }

      function drawFftChart(ctx, width, height, chart, keys) {
        const padding = { top: 10, right: 14, bottom: 36, left: 58 };
        const plotW = width - padding.left - padding.right;
        const plotH = height - padding.top - padding.bottom;
        const windowSize = normalizeFftSize(chart.fftWindow);
        const frameIntervalHint = Number(chart.fftFrameIntervalMs);
        const freqMin = 0;
        const manualBaseXMin = Number.isFinite(chart.viewBaseXMin) ? chart.viewBaseXMin : freqMin;
        const spectrumEntries = [];
        const yAxisBindingKey = !chart.alignScale ? ensureChartYAxisBinding(chart) : '';
        const controlsAllChannels = yAxisBindingKey === '__all__';
        keys.forEach((key, index) => {
          const points = getScopeSeries(chart, key, windowSize);
          if (points.length < 4) {
            spectrumEntries.push({ key, index, spectrum: [], spectrumSlice: [], ampMax: 1 });
            return;
          }
          const inferredIntervalMs = Number.isFinite(frameIntervalHint) && frameIntervalHint > 0
            ? frameIntervalHint
            : getChartFrameIntervalMs(chart, points);
          if (!(inferredIntervalMs > 0)) {
            spectrumEntries.push({ key, index, spectrum: [], spectrumSlice: [], ampMax: 1, timingUnknown: true });
            return;
          }
          const sampleRateHz = 1000 / inferredIntervalMs;
          const fftEntry = getFftCacheEntry(chart, key, points, windowSize, sampleRateHz);
          const spectrum = fftEntry.spectrum;
          spectrumEntries.push({
            key,
            index,
            spectrum,
            spectrumSlice: [],
            ampMax: 1,
            sampleRateHz,
            sampleCount: fftEntry.sampleCount,
            fftSize: fftEntry.fftSize,
            batched: !(frameIntervalHint > 0) && points.some((point, i) => i > 0 && point.t <= points[i - 1].t)
          });
        });
        chart.scopeTracks = spectrumEntries.map((entry) => {
          let peak = null;
          for (const point of entry.spectrum) if (!peak || point.a > peak.a) peak = point;
          return { key: entry.key, points: entry.spectrum, getX: (p) => p.f, getY: (p) => p.a, peak };
        });
        const primary = spectrumEntries.find((entry) => entry.spectrum.length);
        const peak = chart.scopeTracks.reduce((best, track) => track.peak && (!best || track.peak.a > best.a) ? track.peak : best, null);
        chart.scopeInfo = primary
          ? 'Fs ' + formatAxisValue(primary.sampleRateHz) + ' Hz · N ' + primary.sampleCount + '/' + windowSize + ' · FFT ' + primary.fftSize + ' · Δf ' + formatAxisValue(primary.sampleRateHz / primary.fftSize) + ' Hz' + (peak ? ' · 峰值 ' + formatAxisValue(peak.f) + ' Hz / ' + formatAxisValue(peak.a) : '') + (primary.sampleCount < windowSize ? ' · 采样积累中' : '') + (primary.batched ? ' · 检测到批量接收，请设置 Δt' : frameIntervalHint > 0 ? ' · 固定 Δt' : ' · 采样率为接收时间估计')
          : spectrumEntries.some((entry) => entry.timingUnknown) ? '无法推断采样率，请在设置中填写采样周期 Δt' : '等待至少 4 个采样点';
        let autoFreqMax = 0;
        spectrumEntries.forEach((entry) => {
          autoFreqMax = Math.max(autoFreqMax, (Number(entry.sampleRateHz) || 0) / 2);
        });
        if (!(autoFreqMax > 0)) autoFreqMax = 1;
        const manualBaseXMax = Number.isFinite(chart.viewBaseXMax) ? chart.viewBaseXMax : autoFreqMax;
        const xRange = chart.viewMode === 'manual'
          ? getViewRange(manualBaseXMin, manualBaseXMax, chart.viewZoomX, chart.viewOffsetX)
          : { min: freqMin, max: autoFreqMax, range: Math.max(1e-9, autoFreqMax - freqMin) };
        const xOuterMin = xRange.min - ((padding.left / Math.max(1e-9, plotW)) * xRange.range);
        const xOuterMax = xRange.max + ((padding.right / Math.max(1e-9, plotW)) * xRange.range);
        let globalAmpMax = 0;
        spectrumEntries.forEach((entry) => {
          entry.spectrumSlice = sliceSeriesWithNeighbors(
            entry.spectrum,
            (item) => item.f,
            xOuterMin,
            xOuterMax
          );
          if (!entry.spectrumSlice.length) {
            entry.ampMax = 1;
            return;
          }
          let ampMax = Math.max(...entry.spectrumSlice.map((item) => item.a));
          if (!Number.isFinite(ampMax) || ampMax <= 0) {
            ampMax = 1;
          }
          entry.ampMax = ampMax * 1.08;
          globalAmpMax = Math.max(globalAmpMax, entry.ampMax);
        });
        if (!Number.isFinite(globalAmpMax) || globalAmpMax <= 0) {
          globalAmpMax = 1;
        }
        if (!chart.alignScale) {
          if (!chart.bindingViewY || typeof chart.bindingViewY !== 'object') {
            chart.bindingViewY = {};
          }
          keys.forEach((key) => {
            const autoRange = spectrumEntries.find((entry) => entry.key === key) || { ampMax: globalAmpMax };
            const baseMax = Number.isFinite(autoRange.ampMax) ? autoRange.ampMax : globalAmpMax;
            if (!chart.bindingViewY[key]) {
              chart.bindingViewY[key] = { zoom: 1, offset: 0, baseMin: 0, baseMax };
              return;
            }
            chart.bindingViewY[key].baseMin = 0;
            if (!Number.isFinite(chart.bindingViewY[key].baseMax)) chart.bindingViewY[key].baseMax = baseMax;
            if (!Number.isFinite(chart.bindingViewY[key].zoom)) chart.bindingViewY[key].zoom = 1;
            chart.bindingViewY[key].offset = 0;
          });
        }
        const selectedAutoRange = yAxisBindingKey && yAxisBindingKey !== '__all__'
          ? (spectrumEntries.find((entry) => entry.key === yAxisBindingKey) || { ampMax: globalAmpMax })
          : { ampMax: globalAmpMax };
        const manualBaseYMin = 0;
        const manualBaseYMax = chart.alignScale
          ? (Number.isFinite(chart.viewBaseYMax) ? chart.viewBaseYMax : globalAmpMax)
          : (controlsAllChannels
              ? globalAmpMax
              : (Number.isFinite(chart.bindingViewY?.[yAxisBindingKey]?.baseMax) ? chart.bindingViewY[yAxisBindingKey].baseMax : selectedAutoRange.ampMax));
        const yAxisTitle = !chart.alignScale && yAxisBindingKey
          ? `幅值（${yAxisBindingKey === '__all__' ? '全部通道' : getFieldDisplayLabel(yAxisBindingKey)}）`
          : '幅值';
        const yRange = chart.viewMode === 'manual'
          ? getAnchoredPositiveRange(
              manualBaseYMax,
              chart.alignScale ? chart.viewZoomY : (controlsAllChannels ? chart.viewZoomY : (chart.bindingViewY?.[yAxisBindingKey]?.zoom || 1)),
              1e-6,
              Number.POSITIVE_INFINITY
            )
          : (chart.alignScale
              ? { min: 0, max: globalAmpMax, range: Math.max(1e-9, globalAmpMax) }
              : (controlsAllChannels
                  ? { min: 0, max: globalAmpMax, range: Math.max(1e-9, globalAmpMax) }
                  : { min: 0, max: selectedAutoRange.ampMax, range: Math.max(1e-9, selectedAutoRange.ampMax) }));
        const xTicks = buildAxisTicks(xRange.min, xRange.max, plotW, 40);
        const yTicks = buildAxisTicks(yRange.min, yRange.max, plotH, 28);
        chart.drawMeta = {
          canvasWidth: width,
          canvasHeight: height,
          left: padding.left,
          top: padding.top,
          right: padding.left + plotW,
          bottom: padding.top + plotH,
          plotW,
          plotH,
          xAxisZoneHeight: padding.bottom,
          yAxisZoneWidth: padding.left,
          xRange,
          yRange,
          xClampMin: chart.viewMode === 'manual' ? manualBaseXMin : freqMin,
          xClampMax: chart.viewMode === 'manual' ? manualBaseXMax : autoFreqMax,
          yClampMin: 0,
          yClampMax: chart.viewMode === 'manual' ? manualBaseYMax : globalAmpMax,
          xTitle: '频率 (Hz)',
          yTitle: yAxisTitle,
          type: 'fft',
          yBindingKey: yAxisBindingKey,
          controlsAllChannels,
          perKeyAutoRange: Object.fromEntries(spectrumEntries.map(({ key, ampMax }) => [key, { min: 0, max: ampMax, range: Math.max(1e-9, ampMax) }]))
        };
        drawGrid(ctx, padding.left, padding.top, plotW, plotH, xRange, yRange, xTicks, yTicks);
        if (xOuterMin <= 0 && xOuterMax >= 0) {
          const zeroX = ((0 - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width;
          ctx.save();
          ctx.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(58, 204, 154, 0.9)' : 'rgba(14, 159, 110, 0.9)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(zeroX, padding.top);
          ctx.lineTo(zeroX, padding.top + plotH);
          ctx.stroke();
          ctx.restore();
        }
        drawAxes(ctx, width, height, padding, xRange, yRange, '频率 (Hz)', chart.drawMeta.yTitle, xTicks, yTicks);
        ctx.save(); ctx.beginPath(); ctx.rect(padding.left, padding.top, plotW, plotH); ctx.clip();
        spectrumEntries.forEach(({ index, spectrumSlice, ampMax }) => {
          if (!spectrumSlice.length) return;
          const activeYRange = chart.viewMode === 'manual'
            ? (chart.alignScale
                ? yRange
                : (() => {
                    const bindingState = chart.bindingViewY?.[keys[index]] || {};
                    const autoRange = chart.drawMeta.perKeyAutoRange?.[keys[index]] || { min: 0, max: ampMax, range: Math.max(1e-9, ampMax) };
                    const baseMax = Number.isFinite(bindingState.baseMax) ? bindingState.baseMax : autoRange.max;
                    return getAnchoredPositiveRange(
                      baseMax,
                      bindingState.zoom || 1,
                      1e-6,
                      Number.POSITIVE_INFINITY
                    );
                  })())
            : (chart.alignScale
                ? { min: 0, max: globalAmpMax, range: Math.max(1e-9, globalAmpMax) }
                : (yAxisBindingKey === '__all__'
                    ? { min: 0, max: globalAmpMax, range: Math.max(1e-9, globalAmpMax) }
                    : (chart.drawMeta.perKeyAutoRange?.[keys[index]] || { min: 0, max: ampMax, range: Math.max(1e-9, ampMax) })));
          const color = getChartFieldColor(chart, keys[index]);
          const pixelPoints = samplePixelPath(
            spectrumSlice.map((item) => ({
              x: ((item.f - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width,
              y: padding.top + (1 - (item.a - activeYRange.min) / Math.max(1e-9, activeYRange.range)) * plotH,
              a: item.a
            })),
            Math.max(4, Math.floor(plotW * 2))
          );
          ctx.beginPath();
          ctx.lineWidth = 2;
          ctx.strokeStyle = color;
          pixelPoints.forEach((item, itemIndex) => {
            if (itemIndex === 0) ctx.moveTo(item.x, item.y); else ctx.lineTo(item.x, item.y);
          });
          ctx.stroke();

        });
        ctx.restore();
      }

      function drawChart(chart, force = false) {
        const canvas = document.getElementById(`canvas-${chart.id}`);
        if (!canvas) return;
        const wrap = canvas.parentElement;
        const rect = wrap.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const width = Math.max(300, Math.floor(rect.width));
        const height = Math.max(140, Math.floor(rect.height));
        const pixelWidth = Math.max(1, Math.floor(width * dpr));
        const pixelHeight = Math.max(1, Math.floor(height * dpr));
        if (force || canvas.width !== pixelWidth) canvas.width = pixelWidth;
        if (force || canvas.height !== pixelHeight) canvas.height = pixelHeight;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);
        chart.scopeSeries = Object.create(null);
        const sourceSeries = chart.pausedData || state.derived.numericSeries;
        const seriesKeys = chart.bindings.filter((key) => !(chart.hiddenBindings || []).includes(key) && sourceSeries[key]?.length);
        chart.scopeTracks = [];
        chart.scopeInfo = '';
        if (chart.type === 'time') {
          drawTimeChart(ctx, width, height, chart, seriesKeys);
        } else if (chart.type === 'bar') {
          drawBarChart(ctx, width, height, chart, seriesKeys);
          chart.scopeInfo = (chart.pausedData ? '已暂停' : '实时') + ' · 各通道最新值';
        } else {
          drawFftChart(ctx, width, height, chart, seriesKeys);
        }
        drawScopeOverlay(ctx, chart);
        syncScopeReadout(chart);
      }

      function renderDirty() {
        const dirty = state.ui.dirty;
        if (dirty.status) {
          updateSerialStatus();
          dirty.status = false;
        }
        if (dirty.timelineSelect) {
          renderTimelineSelect();
          dirty.timelineSelect = false;
        }
        if (dirty.stats) {
          renderStats();
          dirty.stats = false;
        }
        if (dirty.timelineBar) {
          renderTimelineBar();
          dirty.timelineBar = false;
        }
        if (dirty.derived) {
          deriveData();
          renderDerivedViews();
          dirty.derived = false;
        }
        if (dirty.monitor) {
          renderMonitor();
          dirty.monitor = false;
        }
        if (dirty.extensionButtons) {
          renderExtensionButtons();
          dirty.extensionButtons = false;
        }
        if (dirty.extensionPanel) {
          renderExtensionPanel();
          dirty.extensionPanel = false;
        }
        if (dirty.extensionHeights) {
          syncExtensionTextareaHeights();
          dirty.extensionHeights = false;
        }
        if (dirty.charts) {
          renderCharts();
          dirty.charts = false;
        }
      }

      function scheduleRefresh(nextDirty = null) {
        markUiDirty(nextDirty);
        if (state.ui.pendingRefresh) return;
        state.ui.pendingRefresh = true;
        requestAnimationFrame(() => {
          state.ui.pendingRefresh = false;
          renderDirty();
        });
      }

      function downloadFile(name, blob) {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      }

      function getIndexDownloadUrl() {
        if (window.location.protocol === 'file:' || window.__STANDROBOT_OFFLINE_STANDALONE) return '';
        return new URL('/serial/offline.html', window.location.origin).href;
      }

      function handleVersionHeroAction(event = null) {
        if (isLocalOfflineRuntime()) {
          return;
        }
        downloadLocalIndexHtml(event);
      }

      async function downloadLocalIndexHtml(event = null) {
        event?.preventDefault();
        refs.systemMenu?.classList.remove('open');
        syncOverlayBackdropState();
        toast('开始准备下载', '请在浏览器弹出的另存为窗口中保存离线版。', 'warn', [], { key: 'download-local-index' });
        const url = getIndexDownloadUrl();
        if (!url) {
          toast('下载失败', '离线页面无法重新获取 index.html。', 'error', [], { key: 'download-local-index' });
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
          toast('下载已触发', '请在另存为窗口中确认保存。', 'success', [], { key: 'download-local-index' });
        } catch (error) {
          console.warn('download index failed', url, error);
          toast('下载失败', '当前站点没有返回 index.html，请稍后重试。', 'error', [], { key: 'download-local-index' });
        }
      }

      function createDerivedRuntimeSeed(mode = state.parserMode, sourceKind = 'timeline') {
        return {
          viewSignature: '',
          parserSignature: getParserSignature(),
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
          binaryRemainders: { rx: [], tx: [] }
        };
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
              bytes: Array.from(chunk.bytes || [])
            };
          })
        };
      }

      function buildUserConfigExportPayload() {
        const timestamp = nowPreciseMs();
        return {
          type: 'SerialWebUserConfig',
          version: 1,
          exportedAt: timestamp,
          exportedAtText: formatReadableTimestamp(timestamp),
          userConfig: buildLocalPrefsSnapshot()
        };
      }

      function encodeTimelineBin(payload) {
        const metadata = {
          type: payload.type,
          version: payload.version,
          name: payload.name,
          createdAt: payload.createdAt,
          createdAtText: formatReadableTimestamp(payload.createdAt),
          textEncoding: payload.textEncoding || state.settings.textEncoding,
          startUnixUs: payload.startUnixUs,
          durationUs: payload.durationUs,
          graphConfig: payload.graphConfig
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

      function parseTimelineBin(buffer) {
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
          chunks
        };
      }

      function parseTimelineCsv(text) {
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
              bytes: safeHexBytes(hex)
            };
          })
        };
      }

      function parseTimelineTxt(text) {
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
              bytes: safeHexBytes(hex)
            };
          })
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
            id: uid('raw'),
            timestamp: normalizeTimestampMs(startTs + relativeMs),
            relativeMs,
            direction: chunk.direction === 'tx' ? 'tx' : 'rx',
            type: chunk.direction === 'tx' ? 'tx' : 'rx',
            bytes,
            metadata: {}
          };
        });
        const lastChunkRelativeMs = rawChunks.length ? (rawChunks[rawChunks.length - 1].relativeMs || 0) : 0;
        const durationMs = Math.max(1, payloadDurationMs, lastChunkRelativeMs);
        const endTs = startTs + durationMs;
        const timeline = {
          id: uid('timeline'),
          name: String(payload.name || `Imported Timeline ${state.timelines.length + 1}`),
          createdAt: Number(payload.createdAt) || nowPreciseMs(),
          startTs,
          endTs,
          durationMs,
          rawChunks,
          graphConfig: payload.graphConfig
        };
        prepareTimelineIndexes(timeline);
        return timeline;
      }

      function exportTimeline(format, timelineOverride = null) {
        const timeline = timelineOverride || getActiveTimeline();
        if (!timeline) {
          toast('无法导出', '请先选择一条已归档的时间线。', 'warn');
          return;
        }
        const payload = buildTimelineExportPayload(timeline);
        const safeName = sanitizeFileStem(payload.name, 'timeline');
        if (format === 'bin') {
          downloadFile(`${safeName}.bin`, encodeTimelineBin(payload));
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
            'relative_us,direction,hex'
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
            '#DATA'
          ];
          payload.chunks.forEach((chunk) => lines.push(`${chunk.relativeUs} ${chunk.direction} ${bytesToCompactHex(chunk.bytes)}`));
          downloadFile(`${safeName}.txt`, new Blob([lines.join('\n')], { type: 'text/plain' }));
        } else {
          toast('无法导出', '时间线仅支持 BIN / TXT / CSV。', 'warn');
          return;
        }
        toast('导出完成', `${timeline.name} 已导出为 ${format.toUpperCase()}。`, 'success');
      }

      function buildDerivedExportRuntimeForTimeline(timeline) {
        const userConfig = timeline?.graphConfig?.userConfig || {};
        const parserConfig = userConfig.parser || {};
        const parserMode = ['robot', 'binary', 'text'].includes(parserConfig.mode) ? parserConfig.mode : 'text';
        const runtime = createDerivedRuntimeSeed(parserMode, 'timeline');
        if (parserMode === 'robot') {
          (timeline.rawChunks || []).forEach((chunk) => processDerivedRobotChunk(runtime, chunk));
        } else if (parserMode === 'text') {
          const textRule = normalizeTextRule(parserConfig.text?.rule || '');
          expandTextSamplesFromRawChunks(timeline.rawChunks || []).forEach((sample) => {
            processDerivedTextSample(runtime, sample, textRule);
          });
        } else {
          const binarySchema = Array.isArray(parserConfig.binary?.rows)
            ? parserConfig.binary.rows.map((row) => normalizeBinarySchemaRowFromConfig(row))
            : [];
          (timeline.rawChunks || []).forEach((chunk) => {
            processDerivedBinaryChunk(runtime, chunk, binarySchema);
          });
        }
        return runtime;
      }

      function buildAnalysisExportTable(timeline) {
        const runtime = buildDerivedExportRuntimeForTimeline(timeline);
        const fieldKeys = Array.from(runtime.fieldTypes.entries())
          .filter(([key, type]) => type === 'numeric' && !key.startsWith('raw.'))
          .map(([key]) => key);
        const fieldLabels = fieldKeys.map((key) => getFieldDisplayLabel(key));
        const rows = (runtime.successfulFrames || [])
          .map((frame, index) => ({
            seq: index + 1,
            timeMs: Number(frame.t) || 0,
            values: fieldKeys.map((key) => {
              const rawKey = key.startsWith('parsed.') ? key.slice(7) : key;
              const value = frame.values?.[rawKey];
              return Number.isFinite(Number(value)) ? Number(value) : '';
            })
          }))
          .map((row, index) => ({
            seq: row.seq || (index + 1),
            timeMs: row.timeMs,
            values: row.values
          }));
        return { fieldLabels, rows };
      }

      function exportAnalysisResults(format, timelineOverride = null) {
        const timeline = timelineOverride || getActiveTimeline();
        if (!timeline) {
          toast('无法导出', '请先选择一条已归档的时间线。', 'warn');
          return;
        }
        const table = buildAnalysisExportTable(timeline);
        if (!table.rows.length) {
          toast('无法导出', '当前规则没有生成可导出的数值结果。', 'warn');
          return;
        }
        const safeName = sanitizeFileStem(timeline.name, 'analysis');
        if (format === 'csv') {
          const lines = [
            ['Seq', 'Time(ms)', ...table.fieldLabels].join(','),
            ...table.rows.map((row) => [row.seq, row.timeMs.toFixed(1), ...row.values].join(','))
          ];
          // 加 UTF-8 BOM + charset，避免 Excel 按 GBK 打开导致中文表头/字段名乱码
          downloadFile(`${safeName}.csv`, new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
        } else if (format === 'txt') {
          const lines = [
            ['Seq', 'Time(ms)', ...table.fieldLabels].join('\t'),
            ...table.rows.map((row) => [row.seq, row.timeMs.toFixed(1), ...row.values].join('\t'))
          ];
          downloadFile(`${safeName}.txt`, new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/plain;charset=utf-8' }));
        } else {
          toast('无法导出', '解析结果仅支持 TXT / CSV。', 'warn');
          return;
        }
        toast('导出完成', `${timeline.name} 的解析结果已导出为 ${format.toUpperCase()}。`, 'success');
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
          setActiveTimeline(timeline.id);
          toast('导入完成', `${timeline.name} 已添加到时间线列表。`, 'success');
        } catch (error) {
          console.error(error);
          toast('导入失败', error.message || '无法解析时间线数据。', 'error');
        } finally {
          refs.timelineFileInput.value = '';
        }
      }

      function syncParserInputs() {
        refs.textParseRule.value = state.parser.textRule;
        ensureBinarySchemaRow();
        renderBinarySchemaTable();
        updateParserModeUI();
        renderTextRuleOverlay();
      }

      function normalizeBinarySchemaRowFromConfig(row) {
        return {
          id: uid('schema'),
          kind: row?.kind || 'data',
          value: row?.value || '',
          dataType: row?.dataType || 'int8',
          name: row?.name || (row?.kind === 'checksum' ? 'checksum' : ''),
          nameAuto: row?.kind === 'checksum' ? true : Boolean(row?.nameAuto)
        };
      }

      function snapshotParserGraphState() {
        return {
          mode: state.parserMode,
          robot: { angleUnit: state.parser.robotUnit },
          text: {
            rule: normalizeTextRule(state.parser.textRule || '')
          },
          binary: {
            rows: (state.parser.binarySchema || []).map((row) => ({
              kind: row.kind,
              value: row.value,
              dataType: row.dataType,
              name: row.name,
              nameAuto: Boolean(row.nameAuto)
            }))
          }
        };
      }

      function snapshotChartConfig(chart) {
        return {
          chartType: chart.type,
          title: chart.name,
          panel: {
            configOpen: Boolean(chart.open),
            heightPx: Math.max(140, Number(chart.heightPx) || 220)
          },
          channels: {
            bindings: [...(chart.bindings || [])],
            colors: { ...(chart.bindingColors || {}) },
            robotGroup: chart.robotGroup || '',
            hiddenBindings: [...(chart.hiddenBindings || [])],
            unifyScale: Boolean(chart.alignScale),
            selectedYAxisBinding: String(chart.yAxisBindingKey || '')
          },
          fft: {
            windowSize: chart.fftWindow,
            frameIntervalMs: chart.fftFrameIntervalMs,
            windowFunction: chart.fftWindowFunction,
            removeDc: chart.fftRemoveDc !== false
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
            perChannelY: JSON.parse(JSON.stringify(chart.bindingViewY || {}))
          }
        };
      }

      function hydrateChartFromConfig(rawChart) {
        const nextType = rawChart?.chartType === 'fft' ? 'fft' : rawChart?.chartType === 'bar' ? 'bar' : 'time';
        const base = createChart(nextType);
        base.id = uid('chart');
        base.type = nextType;
        base.name = String(rawChart?.title || base.name);
        base.open = Boolean(rawChart?.panel?.configOpen);
        base.heightPx = Math.max(140, Number(rawChart?.panel?.heightPx) || base.heightPx || 220);
        base.bindings = Array.isArray(rawChart?.channels?.bindings) ? [...rawChart.channels.bindings] : [];
        base.bindingColors = Object.fromEntries(Object.entries(rawChart?.channels?.colors || {}).filter(([, color]) => CHART_COLORS.includes(color)));
        base.robotGroup = ROBOT_CHART_GROUPS.some(([value]) => value === rawChart?.channels?.robotGroup) ? rawChart.channels.robotGroup : '';
        base.alignScale = Boolean(rawChart?.channels?.unifyScale ?? true);
        base.yAxisBindingKey = String(rawChart?.channels?.selectedYAxisBinding || '');
        base.fftWindow = normalizeFftSize(rawChart?.fft?.windowSize ?? base.fftWindow);
        base.fftWindowFunction = rawChart?.fft?.windowFunction === 'rect' ? 'rect' : 'hann';
        base.fftRemoveDc = rawChart?.fft?.removeDc !== false;
        base.timeWindowMs = clamp(Number(rawChart?.waveform?.timeWindowMs) || 10000, 10, 60000);
        base.hiddenBindings = Array.isArray(rawChart?.channels?.hiddenBindings) ? rawChart.channels.hiddenBindings.filter((key) => base.bindings.includes(key)) : [];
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

      function readLocalPrefs() {
        try {
          const raw = localStorage.getItem(LOCAL_PREFS_KEY);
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
          mcpAllowTx: typeof source.mcpAllowTx === 'boolean' ? source.mcpAllowTx : state.settings.mcpAllowTx !== false
        };
      }

      function applyLocalPrefsSnapshot(snapshot) {
        if (!snapshot) return;
        restoringLocalPrefs = true;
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
              charts: Array.isArray(snapshot.charts) ? snapshot.charts : []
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
            id: uid('queue'),
            enabled: item?.enabled !== false,
            payload: normalizePersistedSendContent(item?.payload || '', state.settings.sendMode)
          })).map((item, index) => ({
            ...item,
            payloadRawHex: sanitizeHexInputValue(autoItems[index]?.payloadRawHex || '')
              || (state.settings.sendMode === 'hex' ? sanitizeHexInputValue(item.payload) : textToRawHex(item.payload))
          }));

          const rules = Array.isArray(snapshot.conditionSend?.rules) ? snapshot.conditionSend.rules : [];
          state.conditionSend.enabled = Boolean(snapshot.conditionSend?.enabled);
          state.conditionSend.rules = rules.map((rule) => ({
            id: uid('rule'),
            enabled: rule?.enabled !== false,
            pattern: normalizeSnapshotReceiveContent(rule?.pattern || '', state.settings.rxDisplayMode, receiveContentSchemaVersion),
            response: normalizePersistedSendContent(rule?.response || '', state.settings.sendMode)
          })).map((rule, index) => ({
            ...rule,
            patternRawHex: sanitizeHexInputValue(rules[index]?.patternRawHex || '')
              || (state.settings.rxDisplayMode === 'hex' ? sanitizeHexInputValue(rule.pattern) : textToRawHex(rule.pattern)),
            responseRawHex: sanitizeHexInputValue(rules[index]?.responseRawHex || '')
              || (state.settings.sendMode === 'hex' ? sanitizeHexInputValue(rule.response) : textToRawHex(rule.response))
          }));

          const presets = Array.isArray(snapshot.presetSend?.items) ? snapshot.presetSend.items : [];
          state.presetSend.enabled = Boolean(snapshot.presetSend?.enabled);
          state.presetSend.items = presets.map((item) => ({
            id: uid('queue'),
            enabled: item?.enabled !== false,
            payload: normalizePersistedSendContent(item?.payload || '', state.settings.sendMode),
            expected: normalizeSnapshotReceiveContent(item?.expected || '', state.settings.rxDisplayMode, receiveContentSchemaVersion),
            description: String(item?.description || ''),
            shortcut: String(item?.shortcut || '')
          })).map((item, index) => ({
            ...item,
            payloadRawHex: sanitizeHexInputValue(presets[index]?.payloadRawHex || '')
              || (state.settings.sendMode === 'hex' ? sanitizeHexInputValue(item.payload) : textToRawHex(item.payload)),
            expectedRawHex: sanitizeHexInputValue(presets[index]?.expectedRawHex || '')
              || (state.settings.rxDisplayMode === 'hex' ? sanitizeHexInputValue(item.expected) : textToRawHex(item.expected))
          }));

          state.sendDraft.text = String(snapshot.sendDraft?.text || '');
          state.sendDraft.hex = sanitizeHexInputValue(snapshot.sendDraft?.hex || '');
        } finally {
          restoringLocalPrefs = false;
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
        syncSendInputModeUI();
        syncParserInputs();
        applyTheme();
        applyLayout(false);
        setAdvancedPanel();
        updateSignalControlsUI();
        updateParserModeUI();
        renderExtensionButtons();
        renderSendConfigLists('all');
        syncAutoSendRuntime();
        syncCustomSelects(appEl);
        disableSpellcheck(appEl);
      }

      function applyUserConfigSnapshot(snapshot, options = {}) {
        if (!snapshot || typeof snapshot !== 'object') {
          throw new Error('invalid-config');
        }
        const { persist = true, reconfigureSerial = true } = options;
        stopAutoSendTimer();
        clearPresetExpectations();
        applyLocalPrefsSnapshot(snapshot);
        syncUserConfigControls();
        invalidateDerivedCaches();
        scheduleRefresh();
        if (reconfigureSerial) {
          scheduleSerialOpenOptionsApply('serial-options-apply', { immediate: true });
          applySerialSignalOutputs();
        }
        if (persist) {
          persistLocalPrefsNow();
          if (window.GitpolarAppearance && ['light', 'dark', 'system'].includes(state.theme)) {
            window.GitpolarAppearance.save({ colorMode: state.theme }).catch(() => {});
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
        const defaultSendRaw = textToRawHex('PING');
        const defaultAckRaw = textToRawHex('ACK');
        const defaultOkRaw = textToRawHex('OK');
        const defaultPongRaw = textToRawHex('PONG');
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
            sendExtensionHeight: 0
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
            mcpAllowTx: true
          },
          parser: {
            mode: 'robot',
            robot: { angleUnit: 'deg' },
            text: { rule: '' },
            binary: { rows: [] }
          },
          charts: [],
          modules: {
            autoSendOpen: false,
            conditionSendOpen: false,
            presetSendOpen: false
          },
          autoSend: {
            enabled: false,
            intervalMs: 1000,
            queue: [{ enabled: true, payload: 'PING', payloadRawHex: defaultSendRaw }]
          },
          conditionSend: {
            enabled: false,
            rules: [{ enabled: true, pattern: 'OK', patternRawHex: defaultOkRaw, response: 'ACK', responseRawHex: defaultAckRaw }]
          },
          presetSend: {
            enabled: false,
            items: [{ enabled: true, payload: 'PING', payloadRawHex: defaultSendRaw, expected: 'PONG', expectedRawHex: defaultPongRaw, description: '' }]
          },
          sendDraft: {
            text: '',
            hex: ''
          }
        };
      }

      function buildLocalPrefsSnapshot() {
        captureSettingsInputsFromRefs();
        captureSendContentInputsFromRefs();
        captureReceiveContentInputsFromRefs();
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
            sendExtensionHeight: Math.max(0, Math.round(Number(state.ui.sendExtensionHeightOverride) || 0))
          },
          settings: { ...state.settings },
          parser: snapshotParserGraphState(),
          charts: (state.charts || []).map((chart) => snapshotChartConfig(chart)),
          modules: {
            autoSendOpen: Boolean(state.modules.autoSendOpen),
            conditionSendOpen: Boolean(state.modules.conditionSendOpen),
            presetSendOpen: Boolean(state.modules.presetSendOpen)
          },
          autoSend: {
            enabled: Boolean(state.autoSend.enabled),
            intervalMs: Math.max(100, Number(state.autoSend.intervalMs) || 1000),
            queue: (state.autoSend.queue || []).map((item) => ({
              enabled: item.enabled !== false,
              payload: String(item.payload || ''),
              payloadRawHex: sanitizeHexInputValue(item.payloadRawHex || '')
            }))
          },
          conditionSend: {
            enabled: Boolean(state.conditionSend.enabled),
            rules: (state.conditionSend.rules || []).map((rule) => ({
              enabled: rule.enabled !== false,
              pattern: String(rule.pattern || ''),
              patternRawHex: sanitizeHexInputValue(rule.patternRawHex || ''),
              response: String(rule.response || ''),
              responseRawHex: sanitizeHexInputValue(rule.responseRawHex || '')
            }))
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
              shortcut: String(item.shortcut || '')
            }))
          },
          sendDraft: {
            text: String(state.sendDraft.text || ''),
            hex: sanitizeHexInputValue(state.sendDraft.hex || '')
          }
        };
      }

      function persistLocalPrefsNow() {
        if (restoringLocalPrefs) return;
        if (localPrefsTimerId) {
          clearTimeout(localPrefsTimerId);
          localPrefsTimerId = 0;
        }
        try {
          localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify(buildLocalPrefsSnapshot()));
        } catch (error) {
          console.warn('save local prefs failed', error);
        }
      }

      function scheduleLocalPrefsSave() {
        if (restoringLocalPrefs) return;
        if (localPrefsTimerId) clearTimeout(localPrefsTimerId);
        localPrefsTimerId = window.setTimeout(() => {
          localPrefsTimerId = 0;
          persistLocalPrefsNow();
        }, LOCAL_PREFS_DEBOUNCE_MS);
      }

      function shouldPersistAfterEvent(event) {
        const target = event.target;
        if (!(target instanceof Element)) return false;
        return Boolean(target.closest(
          '#layout-toggle-btn, #serial-mode-btn, #parser-mode-btn, '
          + '.config-panel, .parser-panel, .charts-panel, #send-panel, #chart-list'
        ));
      }

      async function copyUserConfig() {
        const text = JSON.stringify(buildUserConfigExportPayload());
        await navigator.clipboard.writeText(text);
        toast('已复制', '当前配置已写入剪贴板。', 'success');
      }

      async function pasteUserConfig() {
        try {
          const text = await navigator.clipboard.readText();
          const payload = JSON.parse(text);
          applyUserConfigSnapshot(readUserConfigFromPayload(payload));
          toast('已粘贴', '已从剪贴板载入当前配置。', 'success');
        } catch (error) {
          toast('粘贴失败', '剪贴板中未检测到有效的配置。', 'warn');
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
        clearFromStorage(localStorage);
        clearFromStorage(sessionStorage);
      }

      function resetSerialRuntimeStateForDefaults() {
        clearSerialReconfigureTimer();
        stopSerialSignalPolling();
        resetSerialSendQueue();
        resetRxSegmentationState();
        resetReconnectState();
        state.serial.port = null;
        state.serial.portHint = null;
        state.serial.portInfoHint = null;
        state.serial.disconnectedPortRef = null;
        state.serial.reader = null;
        state.serial.writer = null;
        state.serial.connected = false;
        state.serial.keepReading = false;
        state.serial.disconnecting = false;
        state.serial.reconfigureTask = null;
        state.serial.reconfigureQueued = false;
        state.serial.activeOpenSignature = '';
        state.serial.pendingOpenSignature = '';
        state.serial.activeFlowControl = 'none';
        state.serial.connectedAt = 0;
        state.serial.blurReleaseActive = false;
        state.serial.blurReleaseElapsedMs = 0;
        state.serial.reconnectResumeElapsedMs = 0;
        state.serial.rxActiveEvent = null;
        clearSerialPortInfo();
        updateSerialStatus();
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
        resetRealtimeFreezeState(true);
        invalidateDerivedCaches();
      }

      async function resetUserConfigToDefaults() {
        try {
          clearPolarbear_SerialWebStoredUserData();
        } catch (error) {
          console.warn('clear user config failed', error);
        }
        try {
          if (state.serial.connected || state.serial.port || state.serial.reader || state.serial.writer) {
            await disconnectSerial('manual', { awaitCleanup: true });
          }
        } catch (error) {
          console.warn('disconnect before reset failed', error);
        }
        stopAutoSendTimer();
        clearPresetExpectations();
        resetSerialRuntimeStateForDefaults();
        resetRuntimeUserDataForDefaults();
        applyUserConfigSnapshot(buildDefaultUserConfigSnapshot(), { persist: true, reconfigureSerial: false });
        refs.systemMenu?.classList.remove('open');
        syncOverlayBackdropState();
        renderTimelineSelect();
        toast('已还原', '已恢复默认配置，仅保留示例项。', 'success');
      }

      function addRecognizedCharts() {
        const bindings = getChartSelectableFields()
          .map((field) => field.key)
          .filter((key) => key.startsWith('parsed.'));
        if (!bindings.length) return;
        const hasTime = state.charts.some((chart) => chart.type === 'time' && bindings.every((key) => chart.bindings.includes(key)));
        if (!hasTime) {
          const timeChart = createChart('time');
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
        invalidateDerivedCaches();
        syncParserInputs();
        if (addCharts) {
          deriveData();
          addRecognizedCharts();
        }
        if (switchToParser) {
          state.layoutExpanded = true;
          state.ui.compactConfigOpen = false;
          applyLayout(false);
          requestAnimationFrame(() => {
            refs.rightColumn?.scrollTo({ top: 0, behavior: 'smooth' });
          });
        }
        scheduleLocalPrefsSave();
        scheduleRefresh();
      }

      function updateAutoSendSettings(commit = false) {
        const rawValue = String(refs.autoSendInterval.value || '').trim();
        const parsed = Number(rawValue);
        if (!Number.isFinite(parsed) || parsed < 100) {
          if (!commit) return;
        }
        state.autoSend.intervalMs = Math.max(100, Number.isFinite(parsed) ? parsed : state.autoSend.intervalMs || 1000);
        if (commit) {
          refs.autoSendInterval.value = String(state.autoSend.intervalMs);
        }
        syncAutoSendRuntime();
      }

      function startAutoSendTimer() {
        stopAutoSendTimer();
        if (!state.autoSend.enabled) return;
        state.autoSend.timerId = window.setInterval(() => {
          if (!state.serial.connected) return;
          if (state.serial.sendBusy) return;
          const enabledItems = state.autoSend.queue.filter((item) => item.enabled && hasByteBackedValue(item.payload, item.payloadRawHex));
          if (enabledItems.length) {
            const item = enabledItems[state.autoSend.nextIndex % enabledItems.length];
            state.autoSend.nextIndex = (state.autoSend.nextIndex + 1) % enabledItems.length;
            const { payload, sendOptions } = getSendRecordPayloadArgs(item, 'payload', 'payloadRawHex');
            sendPayload(payload, 'auto', sendOptions).then((success) => {
              if (success) pulseMode('auto', 'success');
            });
            return;
          }
        }, state.autoSend.intervalMs);
      }

      function stopAutoSendTimer() {
        if (state.autoSend.timerId) {
          clearInterval(state.autoSend.timerId);
          state.autoSend.timerId = null;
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
          } else if (playerFrame) {
            cancelAnimationFrame(playerFrame);
            playerFrame = null;
          }
        }
        scheduleRefresh();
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
        scheduleRefresh();
        if (state.playback.playing) {
          playerFrame = requestAnimationFrame(runPlaybackFrame);
        }
      }

      function renderExtensionButtons() {
        const autoSteady = isAutoModeConstantLit();
        const modeStates = [
          {
            tile: refs.autoSendTile,
            toggle: refs.toggleAutoSendBtn,
            enable: refs.toggleAutoSendEnableBtn,
            moduleSwitch: refs.autoSendSwitch,
            open: state.modules.autoSendOpen,
            enabled: state.autoSend.enabled,
            suspended: false,
            pulseTone: autoSteady ? '' : getModePulseTone('auto'),
            steady: autoSteady
          },
          {
            tile: refs.conditionSendTile,
            toggle: refs.toggleConditionSendBtn,
            enable: refs.toggleConditionSendEnableBtn,
            moduleSwitch: refs.conditionSendSwitch,
            open: state.modules.conditionSendOpen,
            enabled: state.conditionSend.enabled,
            suspended: false,
            pulseTone: getModePulseTone('condition'),
            steady: false
          },
          {
            tile: refs.presetSendTile,
            toggle: refs.togglePresetSendBtn,
            enable: refs.togglePresetSendEnableBtn,
            moduleSwitch: refs.presetSendSwitch,
            open: state.modules.presetSendOpen,
            enabled: state.presetSend.enabled,
            suspended: false,
            pulseTone: getModePulseTone('preset'),
            steady: false
          }
        ];

        modeStates.forEach((entry) => {
          entry.tile.classList.toggle('is-open', entry.open);
          entry.tile.classList.toggle('is-enabled', entry.enabled);
          entry.tile.classList.toggle('is-suspended', entry.suspended);
          entry.tile.classList.toggle('is-steady-success', !!entry.steady);
          entry.tile.classList.toggle('is-pulse-success', entry.pulseTone === 'success');
          entry.tile.classList.toggle('is-pulse-error', entry.pulseTone === 'error');
          entry.toggle.setAttribute('aria-expanded', String(entry.open));
          if (entry.enable) {
            entry.enable.setAttribute('aria-pressed', String(entry.enabled));
          }
          if (entry.moduleSwitch) {
            entry.moduleSwitch.classList.toggle('is-on', entry.enabled);
            entry.moduleSwitch.setAttribute('aria-pressed', String(entry.enabled));
          }
        });
      }

      function findChartFromEvent(target) {
        const panel = target.closest('[data-chart-id]');
        if (!panel) return null;
        return state.charts.find((item) => item.id === panel.dataset.chartId) || null;
      }

      function getChartInteractionContext(event) {
        const target = event?.target;
        if (!(target instanceof Element)) return null;
        if (
          target.closest('.chart-axis-binding-picker')
          || target.closest('[data-chart-view-chip]')
          || target.closest('.chart-toolbar')
          || target.closest('.chart-config')
        ) return null;
        const panel = target.closest('[data-chart-id]');
        if (!panel) return null;
        const resizeHandle = target.closest('[data-chart-panel-resize]');
        const wrap = panel.querySelector('.chart-canvas-wrap');
        if (!resizeHandle && !target.closest('.chart-canvas-wrap')) return null;
        if (!wrap) return null;
        const canvas = wrap.querySelector('canvas');
        if (!canvas) return null;
        const chart = findChartFromEvent(panel);
        if (!chart || !chart.drawMeta) return null;
        const surface = resizeHandle ? panel : wrap;
        const rect = surface.getBoundingClientRect();
        const x = clamp(event.clientX - rect.left, 0, rect.width);
        const y = clamp(event.clientY - rect.top, 0, rect.height);
        return {
          panel,
          surface,
          wrap,
          canvas,
          chart,
          rect,
          x,
          y,
          meta: chart.drawMeta,
          presetZone: resizeHandle ? (resizeHandle.dataset.chartPanelResize === 'top' ? 'resize-top' : 'resize-bottom') : null
        };
      }

      function getChartDragZone(meta, x, y) {
        if (x >= meta.left && x <= meta.right && y >= meta.top && y <= meta.bottom) return 'plot';
        if (x >= meta.left && x <= meta.right && y >= meta.bottom && y <= meta.bottom + (meta.xAxisZoneHeight || 42)) return 'x-axis';
        if (x >= Math.max(0, meta.left - (meta.yAxisZoneWidth || 54)) && x < meta.left && y >= meta.top && y <= meta.bottom) return 'y-axis';
        return null;
      }

      function getChartCursor(zone) {
        if (zone === 'resize-top' || zone === 'resize-bottom') return 'ns-resize';
        if (zone === 'x-axis') return 'ew-resize';
        if (zone === 'y-axis') return 'ns-resize';
        if (zone === 'plot') return 'grab';
        return 'default';
      }

      function clearChartAxisHover() {
        refs.chartList?.querySelectorAll('.chart-panel.axis-hover-x, .chart-panel.axis-hover-y').forEach((panel) => {
          panel.classList.remove('axis-hover-x', 'axis-hover-y');
        });
      }

      function setChartAxisHover(chart, zone) {
        clearChartAxisHover();
        if (!chart) return;
        const panel = refs.chartList?.querySelector(`[data-chart-id="${chart.id}"]`);
        if (!panel) return;
        if (zone === 'x-axis') panel.classList.add('axis-hover-x');
        if (zone === 'y-axis') panel.classList.add('axis-hover-y');
      }

      function applyChartDrag(chart, drag, nextClientX, nextClientY) {
        const meta = drag.meta;
        const dx = nextClientX - drag.startClientX;
        const dy = nextClientY - drag.startClientY;
        const isFft = chart.type === 'fft';
        if (drag.zone === 'resize-top' || drag.zone === 'resize-bottom') {
          const delta = drag.zone === 'resize-top' ? -dy : dy;
          chart.heightPx = Math.max(140, (drag.startHeight || chart.heightPx || 220) + delta);
          syncChartCanvasHeightUi(chart);
          drawChart(chart);
          return;
        }
        const xRange = drag.startXRange;
        const yRange = drag.startYRange;
        const xDataShift = (dx / Math.max(1, meta.plotW)) * xRange.range;
        const yDataShift = (dy / Math.max(1, meta.plotH)) * yRange.range;
        const controlsAllChannels = drag.yBindingKey === '__all__' && !chart.alignScale;
        const yBindingState = !chart.alignScale && drag.yBindingKey
          ? (!controlsAllChannels
              ? (chart.bindingViewY?.[drag.yBindingKey] || (chart.bindingViewY[drag.yBindingKey] = { zoom: 1, offset: 0, baseMin: drag.baseYMin, baseMax: drag.baseYMax }))
              : null)
          : null;
        setChartManualView(chart);
        if (drag.zone === 'plot') {
          if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.5) chart.viewFollowLatestX = false;
          const xBaseRange = Math.max(1e-9, drag.baseXMax - drag.baseXMin);
          const nextXCenter = drag.startXCenter - xDataShift;
          chart.viewOffsetX = (nextXCenter - ((drag.baseXMin + drag.baseXMax) * 0.5)) / xBaseRange;
          if (!isFft) {
            const yBaseRange = Math.max(1e-9, drag.baseYMax - drag.baseYMin);
            const nextYCenter = drag.startYCenter + yDataShift;
            if (controlsAllChannels) {
              (chart.bindings || []).forEach((key) => {
                const bindingState = chart.bindingViewY?.[key] || (chart.bindingViewY[key] = { zoom: 1, offset: 0, baseMin: drag.baseYMin, baseMax: drag.baseYMax });
                const startBindingState = drag.startBindingViewY?.[key] || { zoom: 1, offset: 0 };
                const offsetDelta = getBindingDragOffsetDelta(startBindingState, dy, meta.plotH);
                bindingState.offset = (startBindingState.offset || 0) + offsetDelta;
              });
            } else if (yBindingState) {
              yBindingState.offset = (nextYCenter - ((drag.baseYMin + drag.baseYMax) * 0.5)) / yBaseRange;
            } else {
              chart.viewOffsetY = (nextYCenter - ((drag.baseYMin + drag.baseYMax) * 0.5)) / yBaseRange;
            }
          }
        }
        if (drag.zone === 'x-axis') {
          chart.viewFollowLatestX = false;
          chart.viewZoomX = clamp(drag.startZoomX * Math.exp(dx / 160), CHART_ZOOM_MIN, CHART_ZOOM_MAX);
        }
        if (drag.zone === 'y-axis') {
          if (controlsAllChannels) {
            (chart.bindings || []).forEach((key) => {
              const bindingState = chart.bindingViewY?.[key] || (chart.bindingViewY[key] = { zoom: 1, offset: 0, baseMin: drag.baseYMin, baseMax: drag.baseYMax });
              bindingState.zoom = Math.max(1e-6, (drag.startBindingViewY?.[key]?.zoom || 1) * Math.exp(-dy / 160));
              if (isFft) bindingState.offset = 0;
            });
          } else if (yBindingState) {
            yBindingState.zoom = Math.max(1e-6, drag.startZoomY * Math.exp(-dy / 160));
            if (isFft) yBindingState.offset = 0;
          } else {
            chart.viewZoomY = Math.max(1e-6, drag.startZoomY * Math.exp(-dy / 160));
            if (isFft) chart.viewOffsetY = 0;
          }
        }
        syncChartViewUi(chart);
        drawChart(chart);
      }

      function handleChartPointerDown(event) {
        const info = getChartInteractionContext(event);
        if (!info) return;
        const zone = info.presetZone || getChartDragZone(info.meta, info.x, info.y);
        if (!zone) return;
        event.preventDefault();
        const chart = info.chart;
        if (chart.cursorMode && zone === 'plot') {
          const x = info.meta.xRange.min + ((info.x - info.meta.left) / info.meta.plotW) * info.meta.xRange.range + (info.meta.anchorTime || 0);
          const readings = getScopeReadings(chart, x);
          const reading = chart.scopeCursors.length === 1 ? readings.find((item) => item.key === chart.scopeCursors[0].key) : readings[0];
          if (reading) { if (chart.scopeCursors.length >= 2) chart.scopeCursors = []; chart.scopeCursors.push(reading); }
          scheduleChartPaint(); return;
        }
        if (state.ui.chartPickerOpenId === chart.id) {
          state.ui.chartPickerOpenId = '';
          syncChartViewUi(chart);
        }
        const selectedBindingAutoRange = !chart.alignScale && info.meta.yBindingKey && info.meta.yBindingKey !== '__all__'
          ? (info.meta.perKeyAutoRange?.[info.meta.yBindingKey] || null)
          : null;
        state.ui.chartDrag = {
          chartId: chart.id,
          zone,
          surface: info.surface,
          wrap: info.wrap,
          canvas: info.canvas,
          meta: info.meta,
          startClientX: event.clientX,
          startClientY: event.clientY,
          startXRange: { ...info.meta.xRange },
          startYRange: { ...info.meta.yRange },
          startXCenter: info.meta.xRange.min + info.meta.xRange.range * 0.5,
          startYCenter: info.meta.yRange.min + info.meta.yRange.range * 0.5,
          startZoomX: chart.viewZoomX || 1,
          startZoomY: !chart.alignScale && info.meta.yBindingKey && info.meta.yBindingKey !== '__all__'
            ? (chart.bindingViewY?.[info.meta.yBindingKey]?.zoom || 1)
            : (chart.viewZoomY || 1),
          startHeight: Math.max(140, Number(chart.heightPx) || info.rect.height || 220),
          baseXMin: info.meta.xClampMin,
          baseXMax: info.meta.xClampMax,
          baseYMin: chart.type === 'fft'
            ? 0
            : (selectedBindingAutoRange
            ? selectedBindingAutoRange.min
            : (info.meta.controlsAllChannels
            ? (Number.isFinite(info.meta.yRange?.min) ? info.meta.yRange.min : info.meta.yClampMin)
            : info.meta.yClampMin)),
          baseYMax: selectedBindingAutoRange
            ? selectedBindingAutoRange.max
            : (info.meta.controlsAllChannels
            ? (Number.isFinite(info.meta.yRange?.max) ? info.meta.yRange.max : info.meta.yClampMax)
            : info.meta.yClampMax),
          yBindingKey: info.meta.yBindingKey || '',
          startBindingViewY: Object.fromEntries((chart.bindings || []).map((key) => [
            key,
            {
              zoom: chart.bindingViewY?.[key]?.zoom || 1,
              offset: chart.bindingViewY?.[key]?.offset || 0,
              baseMin: chart.bindingViewY?.[key]?.baseMin ?? null,
              baseMax: chart.bindingViewY?.[key]?.baseMax ?? null
            }
          ]))
        };
        setChartAxisHover(chart, zone);
        info.surface.style.cursor = zone === 'plot' ? 'grabbing' : getChartCursor(zone);
      }

      function handleChartPointerMove(event) {
        const drag = state.ui.chartDrag;
        if (drag) {
        const chart = state.charts.find((item) => item.id === drag.chartId);
          if (!chart) return;
          applyChartDrag(chart, drag, event.clientX, event.clientY);
          return;
        }
        const info = getChartInteractionContext(event);
        if (!info) {
          state.charts.forEach((chart) => { if (chart.scopeHover) { chart.scopeHover = null; scheduleChartPaint(); } });
          clearChartAxisHover();
          return;
        }
        updateScopePointer(info);
        const zone = info.presetZone || getChartDragZone(info.meta, info.x, info.y);
        setChartAxisHover(info.chart, zone);
        info.surface.style.cursor = getChartCursor(zone);
      }

      function handleChartPointerUp() {
        if (!state.ui.chartDrag) return;
        const drag = state.ui.chartDrag;
        drag.surface.style.cursor = '';
        state.ui.chartDrag = null;
        clearChartAxisHover();
        scheduleLocalPrefsSave();
      }

      function handleChartWheel(event) {
        if (event.target.closest?.('.chart-axis-binding-picker')) {
          event.stopPropagation();
          return;
        }
        const info = getChartInteractionContext(event);
        if (!info) return;
        event.preventDefault();
        const chart = info.chart;
        const isFft = chart.type === 'fft';
        if (state.ui.chartPickerOpenId === chart.id) {
          state.ui.chartPickerOpenId = '';
          syncChartViewUi(chart);
        }
        const zone = getChartDragZone(info.meta, info.x, info.y);
        const factor = Math.exp(-clamp(event.deltaY, -120, 120) * 0.002);
        const controlsAllChannels = info.meta.yBindingKey === '__all__' && !chart.alignScale;
        const yBindingState = !chart.alignScale && info.meta.yBindingKey
          ? (!controlsAllChannels
              ? (chart.bindingViewY?.[info.meta.yBindingKey] || (chart.bindingViewY[info.meta.yBindingKey] = { zoom: 1, offset: 0, baseMin: info.meta.yClampMin, baseMax: info.meta.yClampMax }))
              : null)
          : null;
        setChartManualView(chart);
        if (zone === 'plot' || zone === 'x-axis') {
          chart.viewFollowLatestX = false;
          const ratio = clamp((info.x - info.meta.left) / info.meta.plotW, 0, 1);
          const anchor = info.meta.xRange.min + ratio * info.meta.xRange.range;
          chart.viewZoomX = clamp(chart.viewZoomX * factor, CHART_ZOOM_MIN, CHART_ZOOM_MAX);
          const baseMin = chart.viewBaseXMin, baseMax = chart.viewBaseXMax;
          const span = Math.max(1e-9, baseMax - baseMin);
          const nextRange = span / chart.viewZoomX;
          chart.viewOffsetX = (anchor + (0.5 - ratio) * nextRange - (baseMin + baseMax) * 0.5) / span;
        }
        if (zone === 'plot' || zone === 'y-axis') {
          if (controlsAllChannels) {
            (chart.bindings || []).forEach((key) => {
              const bindingState = chart.bindingViewY?.[key] || (chart.bindingViewY[key] = { zoom: 1, offset: 0, baseMin: info.meta.yClampMin, baseMax: info.meta.yClampMax });
              bindingState.zoom = Math.max(1e-6, (bindingState.zoom || 1) * factor);
              if (isFft) bindingState.offset = 0;
            });
          } else if (yBindingState) {
            yBindingState.zoom = Math.max(1e-6, (yBindingState.zoom || 1) * factor);
            if (isFft) yBindingState.offset = 0;
          } else {
            chart.viewZoomY = Math.max(1e-6, chart.viewZoomY * factor);
            if (isFft) chart.viewOffsetY = 0;
          }
        }
        syncChartViewUi(chart);
        drawChart(chart);
        scheduleLocalPrefsSave();
      }

      function handleChartClick(event) {
        const chart = findChartFromEvent(event.target);
        if (!chart) return;
        const colorOption = event.target.closest('[data-chart-color]');
        if (colorOption) {
          const key = colorOption.dataset.chartColorKey;
          const color = colorOption.dataset.chartColor;
          if (chart.bindings.includes(key) && CHART_COLORS.includes(color)) {
            chart.bindingColors[key] = color;
            scheduleChartPaint(true);
          }
          return;
        }
        const channel = event.target.closest('[data-scope-channel]');
        if (channel) {
          const key = channel.dataset.scopeChannel;
          chart.hiddenBindings = (chart.hiddenBindings || []).includes(key) ? chart.hiddenBindings.filter((item) => item !== key) : [...(chart.hiddenBindings || []), key];
          chart.scopeCursors = [];
          scheduleChartPaint(); return;
        }
        if (event.target.closest('[data-scope-pause]')) { setScopePaused(chart, !chart.pausedData); scheduleChartPaint(); return; }
        if (event.target.closest('[data-scope-cursor]')) {
          chart.cursorMode = !chart.cursorMode;
          if (chart.cursorMode && !chart.pausedData) setScopePaused(chart, true);
          chart.scopeCursors = []; scheduleChartPaint(); return;
        }
        const bindingOption = event.target.closest('[data-chart-y-binding-option]');
        if (bindingOption) {
          chart.yAxisBindingKey = bindingOption.dataset.chartYBindingOption || '';
          ensureChartYAxisBinding(chart);
          state.ui.chartPickerOpenId = '';
          syncChartViewUi(chart);
          drawChart(chart);
          return;
        }
        if (event.target.closest('[data-chart-view-chip]')) {
          if (canOpenChartViewPicker(chart)) {
            state.ui.chartPickerOpenId = state.ui.chartPickerOpenId === chart.id ? '' : chart.id;
            syncChartViewUi(chart);
          }
          return;
        }
        if (event.target.closest('[data-chart-move-up]')) {
          const index = state.charts.findIndex((item) => item.id === chart.id);
          if (index > 0) {
            state.charts.splice(index - 1, 0, state.charts.splice(index, 1)[0]);
            renderCharts(true);
          }
          return;
        }
        if (event.target.closest('[data-chart-move-down]')) {
          const index = state.charts.findIndex((item) => item.id === chart.id);
          if (index >= 0 && index < state.charts.length - 1) {
            state.charts.splice(index + 1, 0, state.charts.splice(index, 1)[0]);
            renderCharts(true);
          }
          return;
        }
        if (event.target.closest('[data-chart-toggle]')) {
          chart.open = !chart.open;
          const panel = refs.chartList?.querySelector(`[data-chart-id="${chart.id}"]`);
          if (panel) {
            panel.classList.toggle('is-open', chart.open);
            const config = panel.querySelector('.chart-config');
            if (config) config.classList.toggle('open', chart.open);
          }
          if (chart.open) refreshChartChannelLists();
          state.ui.chartRenderSignature = getChartRenderSignature();
          return;
        }
        if (event.target.closest('[data-chart-auto]')) {
          applyChartAutoPreset(chart);
          if (state.ui.chartPickerOpenId === chart.id) state.ui.chartPickerOpenId = '';
          syncChartViewUi(chart);
          drawChart(chart);
          return;
        }
        if (event.target.closest('[data-chart-remove]')) {
          if (state.ui.chartPickerOpenId === chart.id) state.ui.chartPickerOpenId = '';
          state.charts = state.charts.filter((item) => item.id !== chart.id);
          renderCharts(true);
        }
      }

      function handleChartInput(event) {
        const chart = findChartFromEvent(event.target);
        if (!chart) return;
        if (
          event.type === 'input'
          && (
            event.target.hasAttribute('data-chart-align-scale')
            || event.target.hasAttribute('data-scope-channel-select')
            || event.target.hasAttribute('data-chart-binding')
          )
        ) {
          return;
        }
        let needsRebuild = false;
        if (event.target.hasAttribute('data-chart-title')) chart.name = event.target.value;
        if (event.target.hasAttribute('data-chart-robot-group') && event.type === 'change') {
          const group = event.target.value;
          chart.robotGroup = group;
          chart.bindings = getChartSelectableFields(chart.type).filter((field) => group === 'all' || field.key.startsWith('parsed.' + group + '.')).map((field) => field.key);
          chart.hiddenBindings = [];
          setScopePaused(chart, false);
          needsRebuild = true;
        }
        if (event.target.hasAttribute('data-scope-channel-select')) {
          if (event.target.disabled) return;
          const key = event.target.dataset.scopeChannelSelect;
          if (event.target.checked) {
            if (!chart.bindings.includes(key)) chart.bindings.push(key);
            chart.hiddenBindings = (chart.hiddenBindings || []).filter((item) => item !== key);
          } else if (!(chart.hiddenBindings || []).includes(key)) {
            chart.hiddenBindings = [...(chart.hiddenBindings || []), key];
          }
          chart.scopeCursors = [];
          ensureChartYAxisBinding(chart);
          scheduleChartPaint();
          return;
        }
        if (event.target.hasAttribute('data-chart-binding')) {
          if (event.target.disabled) return;
          const key = event.target.dataset.chartBinding;
          if (event.target.checked) {
            chart.hiddenBindings = (chart.hiddenBindings || []).filter((item) => item !== key);
            if (!chart.bindings.includes(key)) chart.bindings.push(key);
          } else {
            chart.bindings = chart.bindings.filter((item) => item !== key);
          }
          ensureChartYAxisBinding(chart);
          if (state.ui.chartPickerOpenId === chart.id && !canSelectChartYAxisBinding(chart)) {
            state.ui.chartPickerOpenId = '';
          }
          needsRebuild = true;
        }
        if (event.target.hasAttribute('data-chart-height')) {
          chart.heightPx = Math.max(140, Number(event.target.value) || chart.heightPx || 220);
          needsRebuild = true;
        }
        if (event.target.hasAttribute('data-chart-align-scale')) {
          chart.alignScale = Boolean(event.target.checked);
          if (chart.alignScale) {
            chart.bindingViewY = {};
          } else {
            ensureChartYAxisBinding(chart);
          }
          if (canOpenChartViewPicker(chart)) {
            state.ui.chartPickerOpenId = chart.id;
          } else if (state.ui.chartPickerOpenId === chart.id) {
            state.ui.chartPickerOpenId = '';
          }
          state.ui.chartRenderSignature = getChartRenderSignature();
          syncChartViewUi(chart);
          drawChart(chart);
          return;
        }
        if (event.target.hasAttribute('data-chart-y-binding')) {
          chart.yAxisBindingKey = event.target.value;
          ensureChartYAxisBinding(chart);
        }
        if (event.target.hasAttribute('data-chart-fft-window')) chart.fftWindow = normalizeFftSize(event.target.value);
        if (event.target.hasAttribute('data-scope-fft-function')) chart.fftWindowFunction = event.target.value;
        if (event.target.hasAttribute('data-scope-remove-dc')) chart.fftRemoveDc = event.target.checked;
        if (event.target.hasAttribute('data-scope-time-window')) { chart.timeWindowMs = clamp(Number(event.target.value) * 1000 || 10000, 10, 60000); resetChartView(chart); }
        if (event.target.hasAttribute('data-chart-fft-frame-interval')) { chart.fftFrameIntervalMs = Number(event.target.value) > 0 ? event.target.value : ''; chart.fftCache = {}; chart.scopeCursors = []; resetChartView(chart); }
        if (needsRebuild) {
          renderCharts(true);
          return;
        }
        syncChartViewUi(chart);
        syncChartCanvasHeightUi(chart);
        drawChart(chart);
      }

      function handleAutoQueueInput(event) {
        const itemEl = event.target.closest('[data-queue-id]');
        if (!itemEl) return;
        const item = state.autoSend.queue.find((entry) => entry.id === itemEl.dataset.queueId);
        if (!item) return;
        if (event.target.hasAttribute('data-queue-enable')) item.enabled = event.target.checked;
        if (event.target.hasAttribute('data-queue-payload')) {
          item.payload = normalizeSendContentInputValue(event.target);
          item.payloadRawHex = state.settings.sendMode === 'hex'
            ? sanitizeHexInputValue(event.target.dataset.rawHex || event.target.value)
            : getTextInputRawHex(event.target);
        }
      }

      function handleAutoQueueClick(event) {
        const itemEl = event.target.closest('[data-queue-id]');
        if (!itemEl || !event.target.hasAttribute('data-remove-queue')) return;
        if (state.autoSend.queue.length <= 1) {
          const item = state.autoSend.queue[0];
          if (item) {
            item.enabled = true;
            item.payload = '';
            item.payloadRawHex = '';
          }
          renderSendConfigLists('auto');
          updateAutoSendSettings();
          return;
        }
        state.autoSend.queue = state.autoSend.queue.filter((entry) => entry.id !== itemEl.dataset.queueId);
        renderSendConfigLists('auto');
        updateAutoSendSettings();
      }

      function handleConditionRuleInput(event) {
        const itemEl = event.target.closest('[data-rule-id]');
        if (!itemEl) return;
        const rule = state.conditionSend.rules.find((entry) => entry.id === itemEl.dataset.ruleId);
        if (!rule) return;
        if (event.target.hasAttribute('data-rule-enable')) rule.enabled = event.target.checked;
        if (event.target.hasAttribute('data-rule-pattern')) {
          rule.pattern = normalizeReceiveContentInputValue(event.target);
          rule.patternRawHex = state.settings.rxDisplayMode === 'hex'
            ? sanitizeHexInputValue(event.target.dataset.rawHex || event.target.value)
            : getTextInputRawHex(event.target);
        }
        if (event.target.hasAttribute('data-rule-response')) {
          rule.response = normalizeSendContentInputValue(event.target);
          rule.responseRawHex = state.settings.sendMode === 'hex'
            ? sanitizeHexInputValue(event.target.dataset.rawHex || event.target.value)
            : getTextInputRawHex(event.target);
          if (event.target.tagName === 'TEXTAREA') {
            autosizeExtensionTextarea(event.target);
          }
        }
      }

      function handleConditionRuleClick(event) {
        const itemEl = event.target.closest('[data-rule-id]');
        if (!itemEl || !event.target.hasAttribute('data-remove-rule')) return;
        if (state.conditionSend.rules.length <= 1) {
          const rule = state.conditionSend.rules[0];
          if (rule) {
            rule.enabled = true;
            rule.pattern = '';
            rule.patternRawHex = '';
            rule.response = '';
            rule.responseRawHex = '';
          }
          renderSendConfigLists('condition');
          return;
        }
        state.conditionSend.rules = state.conditionSend.rules.filter((entry) => entry.id !== itemEl.dataset.ruleId);
        renderSendConfigLists('condition');
      }

      function handlePresetItemInput(event) {
        const itemEl = event.target.closest('[data-preset-id]');
        if (!itemEl) return;
        const item = state.presetSend.items.find((entry) => entry.id === itemEl.dataset.presetId);
        if (!item) return;
        if (event.target.hasAttribute('data-preset-payload')) {
          item.payload = normalizeSendContentInputValue(event.target);
          item.payloadRawHex = state.settings.sendMode === 'hex'
            ? sanitizeHexInputValue(event.target.dataset.rawHex || event.target.value)
            : getTextInputRawHex(event.target);
        }
        if (event.target.hasAttribute('data-preset-expected')) {
          item.expected = normalizeReceiveContentInputValue(event.target);
          item.expectedRawHex = state.settings.rxDisplayMode === 'hex'
            ? sanitizeHexInputValue(event.target.dataset.rawHex || event.target.value)
            : getTextInputRawHex(event.target);
        }
        if (event.target.hasAttribute('data-preset-description')) item.description = event.target.value;
        if (event.target.hasAttribute('data-preset-shortcut')) {
          var val = (event.target.value || '').trim();
          item.shortcut = val.length > 0 ? val[0].toUpperCase() : '';
          event.target.value = item.shortcut;
          if (!state.presetSend.enabled) {
            state.presetSend.enabled = true;
            scheduleLocalPrefsSave();
            scheduleRefresh();
          }
        }
      }

      function handlePresetItemClick(event) {
        const itemEl = event.target.closest('[data-preset-id]');
        if (!itemEl) return;
        const item = state.presetSend.items.find((entry) => entry.id === itemEl.dataset.presetId);
        if (!item) return;
        if (event.target.hasAttribute('data-remove-preset')) {
          clearPresetExpectations(item.id, 'error');
          state.presetSend.items = state.presetSend.items.filter((entry) => entry.id !== item.id);
          ensurePresetSendItem();
          renderSendConfigLists('preset');
          return;
        }
        if (event.target.hasAttribute('data-send-preset')) {
          if (!hasByteBackedValue(item.payload, item.payloadRawHex)) return;
          const hasExpectation = hasByteBackedValue(item.expected, item.expectedRawHex);
          const description = getPresetDescription(item);
          let txEvent = null;
          let txRawChunk = null;
          let expectationRegistered = false;
          const { payload, sendOptions } = getSendRecordPayloadArgs(item, 'payload', 'payloadRawHex');
          sendPayload(payload, 'preset', sendOptions, {
            presetSend: true,
            presetDescription: description,
            presetStatus: hasExpectation ? 'waiting' : 'sent',
            presetHasExpectation: hasExpectation,
            onCapturedEvent: (event, rawChunk) => {
              txEvent = event;
              txRawChunk = rawChunk;
              if (hasExpectation) {
                registerPresetExpectation(item, txEvent, txRawChunk);
                expectationRegistered = true;
              }
            }
          }).then((success) => {
            if (!success) return;
            if (!expectationRegistered) {
              registerPresetExpectation(item, txEvent, txRawChunk);
            }
          });
        }
      }

      function attachEventListeners() {
        refs.themeOpts.forEach(function(opt) {
          opt.addEventListener('click', function() {
            handleThemeChange(opt.dataset.theme);
          });
        });
        refs.systemMenuBtn.addEventListener('click', () => toggleMenu(refs.systemMenu));
        refs.downloadLocalLink?.addEventListener('click', downloadLocalIndexHtml);
        refs.downloadLocalLinkHero?.addEventListener('click', handleVersionHeroAction);
        refs.versionInfoBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          openVersionModal();
        });
        refs.versionModalClose?.addEventListener('click', closeVersionModal);
        refs.versionModalBackdrop?.addEventListener('click', (event) => {
          if (event.target === refs.versionModalBackdrop) closeVersionModal();
        });
        document.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') closeVersionModal();
          if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
            var tag = event.target?.tagName || '';
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            if (event.target?.isContentEditable) return;
            var key = event.key.toUpperCase();
            var shortcuts = state.presetSend.items.filter(function(item) {
              return item.shortcut && item.shortcut.toUpperCase() === key;
            });
            if (!state.presetSend.enabled) return;
            if (shortcuts.length === 1) {
              var item = shortcuts[0];
              if (hasByteBackedValue(item.payload, item.payloadRawHex)) {
                event.preventDefault();
                if (document.activeElement && typeof document.activeElement.blur === 'function') {
                  document.activeElement.blur();
                }
                var hasExp = hasByteBackedValue(item.expected, item.expectedRawHex);
                var desc = getPresetDescription(item);
                var txPayload = null;
                var sendOpts = null;
                var txEvt = null;
                var txRaw = null;
                var expRegd = false;
                var p = getSendRecordPayloadArgs(item, 'payload', 'payloadRawHex');
                txPayload = p.payload;
                sendOpts = p.sendOptions;
                sendPayload(txPayload, 'preset', sendOpts, {
                  presetSend: true,
                  presetDescription: desc,
                  presetStatus: hasExp ? 'waiting' : 'sent',
                  presetHasExpectation: hasExp,
                  onCapturedEvent: function(evt, raw) {
                    txEvt = evt;
                    txRaw = raw;
                    if (hasExp) {
                      registerPresetExpectation(item, txEvt, txRaw);
                      expRegd = true;
                    }
                  }
                }).then(function(success) {
                  if (!success) return;
                  if (!expRegd) {
                    registerPresetExpectation(item, txEvt, txRaw);
                  }
                });
              }
            }
          }
        });
        document.addEventListener('click', closeMenus);
        document.addEventListener('pointerdown', beginReorderDrag);
        document.addEventListener('pointermove', updateReorderDrag);
        document.addEventListener('pointerup', finishReorderDrag);
        document.addEventListener('pointercancel', finishReorderDrag);

        refs.connectBtn.addEventListener('click', () => {
          if (!state.serial.supported && !window.isSecureContext && window.location.protocol === 'http:' && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname)) {
            if (typeof window.__standrobotOpenCertSetup === 'function') {
              window.__standrobotOpenCertSetup(true);
            } else {
              window.location.assign(`https://${window.location.hostname}${window.location.pathname}${window.location.search}${window.location.hash}`);
            }
            return;
          }
          if (state.serial.disconnecting) {
            return;
          }
          if (!state.serial.connected && state.serial.reconnectPhase === 'trying') {
            cancelReconnectState({ clearPortHint: true, keepReleaseState: false });
          }
          if (state.serial.connected) {
            disconnectSerial('manual');
            return;
          }
          connectSerial('manual');
        });
        refs.autoReconnect.addEventListener('change', () => {
          state.settings.autoReconnect = refs.autoReconnect.checked;
          if (!state.settings.autoReconnect && !state.serial.connected && state.serial.reconnectPhase === 'trying') {
            cancelReconnectState({ keepReleaseState: Boolean(state.serial.blurReleaseActive) });
          }
        });
        refs.baudRate.addEventListener('input', () => {
          scheduleSerialOpenOptionsApply('baud-rate-input');
        });
        refs.baudRate.addEventListener('change', () => {
          scheduleSerialOpenOptionsApply('baud-rate-change', { immediate: true });
        });
        refs.baudRate.addEventListener('blur', () => {
          scheduleSerialOpenOptionsApply('baud-rate-blur', { immediate: true });
        });
        refs.baudRatePresetBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          toggleBaudRateMenu();
        });
        refs.baudRatePresetMenu.addEventListener('click', (event) => {
          const option = event.target.closest('[data-baud-value]');
          if (!option) return;
          refs.baudRate.value = option.dataset.baudValue;
          scheduleSerialOpenOptionsApply('baud-rate-preset', { immediate: true });
          closeBaudRateMenu();
        });
        [refs.dataBits, refs.stopBits, refs.parity].forEach((select) => {
          select.addEventListener('change', () => {
            scheduleSerialOpenOptionsApply('serial-framing-change', { immediate: true });
          });
        });
        refs.flowControl.addEventListener('change', () => {
          scheduleSerialOpenOptionsApply('flow-control-apply', { immediate: true });
        });
        refs.onlyUsbCom?.addEventListener('change', () => {
          state.settings.onlyUsbCom = Boolean(refs.onlyUsbCom.checked);
          scheduleLocalPrefsSave();
        });
        refs.releaseOnBlur.addEventListener('change', () => {
          state.settings.releaseSignalsOnBlur = refs.releaseOnBlur.checked;
          if (refs.releaseOnBlur.checked) {
            state.settings.autoReconnect = true;
            refs.autoReconnect.checked = true;
          }
          updateSignalControlsUI();
          updateSerialStatus();
          applySerialSignalOutputs();
        });
        refs.signalDtr.addEventListener('change', () => {
          state.settings.signalDtr = refs.signalDtr.checked;
          updateSignalControlsUI();
          applySerialSignalOutputs();
        });
        refs.signalRts.addEventListener('change', () => {
          state.settings.signalRts = refs.signalRts.checked;
          updateSignalControlsUI();
          applySerialSignalOutputs();
        });
        refs.signalBreak.addEventListener('change', () => {
          state.settings.signalBreak = refs.signalBreak.checked;
          updateSignalControlsUI();
          applySerialSignalOutputs();
        });
        refs.rxDisplayMode.addEventListener('change', () => {
          switchReceiveDisplayMode(refs.rxDisplayMode.checked ? 'hex' : 'text');
        });
        refs.textEncoding.addEventListener('change', () => {
          state.settings.textEncoding = refs.textEncoding.value;
          reapplyLiveTextEncoding();
        });
        refs.appendTimestamp.addEventListener('change', () => { state.settings.appendTimestamp = refs.appendTimestamp.checked; scheduleRefresh(); });
        refs.sendMode.addEventListener('change', () => {
          switchSendDisplayMode(refs.sendMode.checked ? 'hex' : 'ascii');
        });
        refs.newlineMode.addEventListener('change', () => { state.settings.newlineMode = refs.newlineMode.value; });
        refs.appendNewline.addEventListener('change', () => { state.settings.appendNewline = refs.appendNewline.checked; });
        refs.layoutToggleBtn.addEventListener('click', toggleLayoutMode);
        refs.serialModeBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          if (state.layoutExpanded) toggleLayoutMode();
        });
        refs.parserModeBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          if (!state.layoutExpanded) toggleLayoutMode();
        });
        refs.mobileConfigBackdrop.addEventListener('click', () => {
          closeTimelinePicker();
          setCompactConfigOpen(false);
        });
        window.addEventListener('resize', () => {
          syncCompactLayoutState();
          updateSendExtensionHeight();
          requestAnimationFrame(() => renderCharts(true));
          scheduleRefresh({ derived: true });
          requestAnimationFrame(refreshParserResultsExpansionAvailability);
          renderTerminalJumpButton();
          syncOpenCustomSelectMenus();
          positionActiveChartBindingPicker();
        });
        document.addEventListener('scroll', (event) => {
          if (event.target instanceof Element && event.target.closest('.chart-axis-binding-picker')) {
            return;
          }
          syncOpenCustomSelectMenus();
          positionActiveChartBindingPicker();
        }, true);
        window.addEventListener('blur', async () => {
          state.ui.windowFocused = false;
          if (state.settings.releaseSignalsOnBlur && state.serial.connected) {
            await disconnectForBlurRelease();
            return;
          }
          if (state.settings.releaseSignalsOnBlur && !state.serial.connected && state.serial.reconnectPhase === 'trying') {
            enterBlurReconnectWait(state.serial.blurReleaseElapsedMs);
            return;
          }
          updateSerialStatus();
          applySerialSignalOutputs();
        });
        window.addEventListener('focus', async () => {
          state.ui.windowFocused = true;
          if (state.serial.blurReleaseActive && !state.serial.connected) {
            scheduleReconnect('blur-release');
            return;
          }
          updateSerialStatus();
          applySerialSignalOutputs();
        });
        document.addEventListener('visibilitychange', async () => {
          state.ui.windowFocused = document.visibilityState === 'visible' && document.hasFocus();
          if (document.visibilityState === 'hidden') {
            if (state.settings.releaseSignalsOnBlur && state.serial.connected) {
              await disconnectForBlurRelease();
              return;
            }
            if (state.settings.releaseSignalsOnBlur && !state.serial.connected && state.serial.reconnectPhase === 'trying') {
              enterBlurReconnectWait(state.serial.blurReleaseElapsedMs);
              return;
            }
          } else if (document.visibilityState === 'visible' && state.serial.blurReleaseActive && state.ui.windowFocused) {
            scheduleReconnect('blur-release');
            return;
          }
          updateSerialStatus();
          applySerialSignalOutputs();
        });

        refs.stopRecordBtn.addEventListener('click', toggleRecording);
        refs.statusPill?.addEventListener('click', (event) => {
          if (event.target.closest('#logo-mode-switch')) return;
          toggleSidebarCollapse();
        });
        refs.statusPill?.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggleSidebarCollapse();
        });
        refs.timelinePickerBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          toggleTimelinePicker();
        });
        refs.timelineRibbonShell?.addEventListener('mouseleave', () => {
          clearRealtimeFreezeHover(true);
        });
        refs.timelineFreezeBtn?.addEventListener('mouseenter', () => {
          if (isRealtimeFreezeAvailable()) {
            setRealtimeFreezeHover(true);
          }
        });
        refs.timelineFreezeBtn?.addEventListener('mouseleave', () => {
          clearRealtimeFreezeHover(true);
        });
        refs.timelineFreezeBtn?.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          toggleRealtimeFreezeLock();
        });
        refs.timelineRibbonShell.addEventListener('click', (event) => {
          if (event.target.closest('#stop-record-btn')) return;
          if (event.target.closest('#timeline-slider')) return;
          if (event.target.closest('#timeline-picker-btn')) return;
          if (event.target.closest('#timeline-freeze-btn')) return;
          if (event.target.closest('#timeline-picker-panel')) return;
          if (getActiveTimeline() && !state.playback.playing && hasTerminalTextSelection()) return;
          if (refs.timelineRibbonShell.classList.contains('picker-open')) {
            closeTimelinePicker();
          } else {
            toggleTimelinePicker();
          }
        });
        refs.timelineSelect.addEventListener('change', (event) => setActiveTimeline(event.target.value));
        refs.timelinePickerPanel.addEventListener('click', (event) => {
          const importButton = event.target.closest('[data-import-timeline]');
          if (importButton) {
            state.ui.timelineExportOpenId = null;
            renderTimelineSelect();
            refs.timelineFileInput.click();
            return;
          }
          const analysisFormatButton = event.target.closest('[data-analysis-format]');
          if (analysisFormatButton) {
            const timeline = state.timelines.find((entry) => entry.id === analysisFormatButton.dataset.analysisFor);
            state.ui.timelineExportOpenId = null;
            renderTimelineSelect();
            exportAnalysisResults(analysisFormatButton.dataset.analysisFormat, timeline || null);
            return;
          }
          const exportFormatButton = event.target.closest('[data-export-format]');
          if (exportFormatButton) {
            const timeline = state.timelines.find((entry) => entry.id === exportFormatButton.dataset.exportFor);
            state.ui.timelineExportOpenId = null;
            renderTimelineSelect();
            exportTimeline(exportFormatButton.dataset.exportFormat, timeline || null);
            return;
          }
          const exportToggleButton = event.target.closest('[data-export-toggle]');
          if (exportToggleButton) {
            event.stopPropagation();
            const timelineId = exportToggleButton.dataset.exportToggle;
            const openKey = `${timelineId}:${exportToggleButton.dataset.exportKind || 'timeline'}`;
            state.ui.timelineExportOpenId = state.ui.timelineExportOpenId === openKey ? null : openKey;
            renderTimelineSelect();
            return;
          }
          const pickButton = event.target.closest('[data-timeline-pick]');
          if (!pickButton) return;
          const nextId = pickButton.dataset.timelinePick;
          if (nextId === state.activeTimelineId) {
            closeTimelinePicker();
            return;
          }
          setActiveTimeline(nextId);
        });
        refs.timelineSlider.addEventListener('input', (event) => {
          const timeline = getActiveTimeline();
          if (!timeline) return;
          state.playback.playing = false;
          state.playback.positionMs = timeline.durationMs * (Number(event.target.value) / 1000);
          scheduleRefresh();
        });
        refs.timelineFileInput.addEventListener('change', (event) => importTimelineFromFile(event.target.files?.[0]));

        refs.protocolMode.addEventListener('change', () => {
          state.parserMode = refs.protocolMode.value;
          state.charts.forEach((chart) => { chart.bindings = []; });
          invalidateDerivedCaches();
          updateParserModeUI();
          scheduleLocalPrefsSave();
          scheduleRefresh();
        });
        refs.robotAngleUnit.addEventListener('change', () => {
          state.parser.robotUnit = refs.robotAngleUnit.value;
          scheduleLocalPrefsSave();
          scheduleRefresh({ derived: true });
        });
        document.querySelectorAll('[data-parser-mode]').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.parserMode = btn.dataset.parserMode;
            invalidateDerivedCaches();
            updateParserModeUI();
            scheduleRefresh();
          });
        });
        refs.textParseRule.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter') return;
          // 输入法确认候选词的 Enter 要放行，否则中文输入会被卡住
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
        });
        refs.textParseRule.addEventListener('input', () => {
          const el = refs.textParseRule;
          const rawValue = el.value;
          const cleanedValue = normalizeTextRule(rawValue);
          if (cleanedValue !== rawValue) {
            // 按删掉的换行数前移光标，避免粘贴后光标跳到行尾
            const caret = el.selectionStart ?? cleanedValue.length;
            const removedBefore = (rawValue.slice(0, caret).match(/[\r\n]/g) || []).length;
            el.value = cleanedValue;
            const nextCaret = Math.max(0, caret - removedBefore);
            try { el.setSelectionRange(nextCaret, nextCaret); } catch (error) { /* 忽略 */ }
          }
          state.parser.textRule = cleanedValue;
          invalidateDerivedCaches();
          renderTextRuleOverlay();
          scheduleRefresh();
        });
        refs.textParseRule.addEventListener('scroll', renderTextRuleOverlay);
        refs.applyRecommendedRuleBtn.addEventListener('mouseenter', () => {
          if (!state.derived.recommendedRule) return;
          state.ui.textRuleGhostVisible = true;
          renderTextRuleOverlay();
        });
        refs.applyRecommendedRuleBtn.addEventListener('mouseleave', () => {
          if (!state.ui.textRuleGhostVisible) return;
          state.ui.textRuleGhostVisible = false;
          renderTextRuleOverlay();
        });
        refs.applyRecommendedRuleBtn.addEventListener('focus', () => {
          if (!state.derived.recommendedRule) return;
          state.ui.textRuleGhostVisible = true;
          renderTextRuleOverlay();
        });
        refs.applyRecommendedRuleBtn.addEventListener('blur', () => {
          if (!state.ui.textRuleGhostVisible) return;
          state.ui.textRuleGhostVisible = false;
          renderTextRuleOverlay();
        });
        refs.addBinaryRowBtn.addEventListener('click', () => {
          state.parser.binarySchema.push(createBinarySchemaRow('data'));
          scheduleBinarySchemaReparse(true);
        });
        refs.binarySchemaList.addEventListener('input', (event) => {
          const rowEl = event.target.closest('[data-binary-row-id]');
          if (!rowEl) return;
          const row = state.parser.binarySchema.find((entry) => entry.id === rowEl.dataset.binaryRowId);
          if (!row) return;
          if (event.target.matches('[data-binary-value]')) {
            row.value = event.target.value;
          } else if (event.target.matches('[data-binary-name]')) {
            row.name = event.target.value;
            row.nameAuto = !String(row.name || '').trim();
          }
          scheduleBinarySchemaReparse(false);
        });
        refs.binarySchemaList.addEventListener('change', (event) => {
          const rowEl = event.target.closest('[data-binary-row-id]');
          if (!rowEl) return;
          const row = state.parser.binarySchema.find((entry) => entry.id === rowEl.dataset.binaryRowId);
          if (!row) return;
          if (event.target.matches('[data-binary-kind]')) {
            row.kind = event.target.value;
            if (row.kind === 'checksum') {
              row.name = 'checksum';
              row.nameAuto = true;
            } else if (row.kind !== 'data') {
              row.value = row.value || '';
            } else if (row.nameAuto || !String(row.name || '').trim()) {
              updateBinaryRowAutoName(row);
            }
            scheduleBinarySchemaReparse(true);
            return;
          }
          if (event.target.matches('[data-binary-type]')) {
            row.dataType = event.target.value;
            if (row.nameAuto || !String(row.name || '').trim()) {
              updateBinaryRowAutoName(row, rowEl);
            }
            scheduleBinarySchemaReparse(false);
          }
        });
        refs.binarySchemaList.addEventListener('click', (event) => {
          const removeBtn = event.target.closest('[data-remove-binary-row]');
          if (!removeBtn) return;
          const rowEl = event.target.closest('[data-binary-row-id]');
          if (!rowEl) return;
          state.parser.binarySchema = state.parser.binarySchema.filter((entry) => entry.id !== rowEl.dataset.binaryRowId);
          ensureBinarySchemaRow();
          scheduleBinarySchemaReparse(true);
        });
        refs.copyUserConfigBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          copyUserConfig().catch((error) => toast('复制失败', error.message || '当前无法访问剪贴板。', 'warn'));
        });
        refs.pasteUserConfigBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          setPendingUserConfigAction('paste');
        });
        refs.resetUserConfigBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          setPendingUserConfigAction('reset');
        });
        refs.cancelUserConfigBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          setPendingUserConfigAction('');
        });
        refs.confirmUserConfigBtn?.addEventListener('click', (event) => {
          event.stopPropagation();
          const action = state.ui.pendingConfigAction;
          setPendingUserConfigAction('');
          if (action === 'paste') {
            pasteUserConfig();
            return;
          }
          if (action === 'reset') {
            resetUserConfigToDefaults().catch((error) => {
              console.warn('reset user config failed', error);
              toast('还原失败', error.message || '无法恢复默认配置。', 'error');
            });
          }
        });
        refs.applyRecommendedRuleBtn.addEventListener('click', applyRecommendedRule);
        refs.toggleParserResultsBtn?.addEventListener('click', () => {
          refreshParserResultsExpansionAvailability();
          if (!state.ui.parserResultsCanExpand) return;
          state.ui.parserResultsExpanded = !state.ui.parserResultsExpanded;
          syncParserResultsExpandedUI();
          scheduleLocalPrefsSave();
        });

        refs.addTimeChartBtn.addEventListener('click', () => {
          state.charts.push(createChart('time'));
          renderCharts(true);
        });
        refs.addFftChartBtn.addEventListener('click', () => {
          state.charts.push(createChart('fft'));
          renderCharts(true);
        });
        refs.addBarChartBtn.addEventListener('click', () => {
          state.charts.push(createChart('bar'));
          renderCharts(true);
        });
        refs.clearChartsBtn.addEventListener('click', () => {
          clearRealtimeHistoryData();
        });
        refs.chartList.addEventListener('toggle', (event) => {
          if (!(event.target instanceof Element) || !event.target.matches('[data-scope-channel-panel]')) return;
          const chart = findChartFromEvent(event.target);
          if (chart) chart.channelPickerOpen = event.target.open;
        }, true);
        refs.chartList.addEventListener('input', (event) => {
          handleChartInput(event);
          scheduleLocalPrefsSave();
        });
        refs.chartList.addEventListener('click', (event) => {
          if (event.target.closest('.chart-toolbar') || event.target.closest('.chart-order-tools') || event.target.closest('.chart-axis-binding-picker')) {
            event.stopPropagation();
          }
          handleChartClick(event);
          scheduleLocalPrefsSave();
        });
        refs.chartList.addEventListener('change', (event) => {
          handleChartInput(event);
          scheduleLocalPrefsSave();
        });
        refs.chartList.addEventListener('mouseover', (event) => {
          const panel = event.target.closest?.('[data-chart-id]');
          if (!panel) return;
          if (event.target.closest('[data-chart-remove]') || event.target.closest('.chart-order-tools')) {
            panel.classList.add('order-tools-open');
          }
        });
        refs.chartList.addEventListener('mouseout', (event) => {
          const panel = event.target.closest?.('[data-chart-id]');
          if (!panel) return;
          const next = event.relatedTarget;
          const nextIsElement = next instanceof Element;
          const nextInsidePanel = nextIsElement && next.closest?.('[data-chart-id]') === panel;
          const nextOverRegion = nextIsElement
            && Boolean(next.closest?.('[data-chart-remove]') || next.closest?.('.chart-order-tools'));
          const nextWithinBand = nextIsElement && isPointerInsideChartOrderRegion(panel, event.clientX, event.clientY);
          // 指针离开了本图框（含移出窗口、移到别的图框）：无条件收起
          if (!nextInsidePanel) {
            panel.classList.remove('order-tools-open');
            return;
          }
          // 指针仍在本图框内：只停在“关闭”/排序按钮或其过渡带时才保持展开
          if (panel.classList.contains('order-tools-open')
            && !nextOverRegion
            && !nextWithinBand) {
            panel.classList.remove('order-tools-open');
          }
        });
        refs.chartList.addEventListener('mousedown', (event) => {
          if (event.target.closest('.chart-toolbar') || event.target.closest('.chart-order-tools') || event.target.closest('.chart-axis-binding-picker')) {
            event.stopPropagation();
            return;
          }
          handleChartPointerDown(event);
        });
        refs.chartList.addEventListener('mousemove', handleChartPointerMove);
        refs.chartList.addEventListener('wheel', handleChartWheel, { passive: false });
        refs.chartList.addEventListener('scroll', positionActiveChartBindingPicker, { passive: true });
        window.addEventListener('mousemove', handleChartPointerMove);
        window.addEventListener('mouseup', handleChartPointerUp);
        refs.rightColumn?.addEventListener('scroll', () => {
          positionActiveChartBindingPicker();
        }, { passive: true });

        refs.clearLiveLogBtn.addEventListener('click', () => {
          clearRealtimeHistoryData();
        });
        refs.terminalJumpBtn.addEventListener('click', () => {
          forceTerminalToLatest();
        });
        refs.terminal.addEventListener('scroll', renderTerminalJumpButton);
        refs.sendResizeHandle?.addEventListener('pointerdown', beginSendExtensionResize);
        window.addEventListener('pointermove', updateSendExtensionResize);
        window.addEventListener('pointerup', endSendExtensionResize);
        window.addEventListener('pointercancel', endSendExtensionResize);
        refs.sendResizeHandle?.addEventListener('lostpointercapture', (event) => {
          if (state.ui.sendExtensionResize?.pointerId === event.pointerId) {
            state.ui.sendExtensionResize = null;
            appEl.classList.remove('send-extension-resizing');
            scheduleLocalPrefsSave();
          }
        });

        refs.sendNowBtn.addEventListener('click', async () => {
          captureSendDraftFromInput();
          const displayValue = state.settings.sendMode === 'hex'
            ? formatHexInputDisplay(state.sendDraft.hex)
            : refs.sendInput.value;
          if (!hasByteBackedValue(displayValue, state.sendDraft.hex)) return;
          const { payload, sendOptions } = getSendPayloadArgs(displayValue, state.sendDraft.hex);
          const success = await sendPayload(payload, 'manual', sendOptions);
          if (success) {
            syncSendInputModeUI();
          }
        });
        refs.sendInput.addEventListener('input', () => {
          normalizeSendInputValue();
        });

        refs.toggleAutoSendBtn.addEventListener('click', () => {
          toggleSendModule('auto');
        });
        refs.toggleAutoSendEnableBtn.addEventListener('click', () => {
          toggleSendModeEnabled('auto');
        });
        refs.autoSendSwitch.addEventListener('click', () => {
          toggleSendModeEnabled('auto');
        });
        refs.toggleConditionSendBtn.addEventListener('click', () => {
          toggleSendModule('condition');
        });
        refs.toggleConditionSendEnableBtn.addEventListener('click', () => {
          toggleSendModeEnabled('condition');
        });
        refs.conditionSendSwitch.addEventListener('click', () => {
          toggleSendModeEnabled('condition');
        });
        refs.togglePresetSendBtn.addEventListener('click', () => {
          toggleSendModule('preset');
        });
        if (refs.togglePresetSendEnableBtn) {
          refs.togglePresetSendEnableBtn.addEventListener('click', () => {
            toggleSendModeEnabled('preset');
          });
        }
        if (refs.presetSendSwitch) {
          refs.presetSendSwitch.addEventListener('click', () => {
            toggleSendModeEnabled('preset');
          });
        }

        refs.autoSendInterval.addEventListener('input', () => {
          updateAutoSendSettings(false);
        });
        refs.autoSendInterval.addEventListener('blur', () => {
          updateAutoSendSettings(true);
        });
        refs.addAutoItemBtn.addEventListener('click', () => {
          state.autoSend.queue.push({ id: uid('queue'), enabled: true, payload: '' });
          renderSendConfigLists('auto');
        });
        refs.autoSendQueue.addEventListener('input', handleAutoQueueInput);
        refs.autoSendQueue.addEventListener('change', handleAutoQueueInput);
        refs.autoSendQueue.addEventListener('click', handleAutoQueueClick);

        refs.addConditionRuleBtn.addEventListener('click', () => {
          state.conditionSend.rules.push({ id: uid('rule'), enabled: true, pattern: '', response: '' });
          renderSendConfigLists('condition');
        });
        refs.conditionRuleList.addEventListener('input', handleConditionRuleInput);
        refs.conditionRuleList.addEventListener('change', handleConditionRuleInput);
        refs.conditionRuleList.addEventListener('click', handleConditionRuleClick);

        refs.addPresetItemBtn.addEventListener('click', () => {
          state.presetSend.items.push({ id: uid('queue'), enabled: true, payload: '', expected: '', description: '', shortcut: '' });
          renderSendConfigLists('preset');
        });
        refs.presetSendList.addEventListener('input', handlePresetItemInput);
        refs.presetSendList.addEventListener('change', handlePresetItemInput);
        refs.presetSendList.addEventListener('click', handlePresetItemClick);
        refs.presetSendList.addEventListener('focusin', (event) => {
          if (event.target.hasAttribute('data-preset-shortcut')) {
            setTimeout(function() { event.target.select(); }, 0);
          }
        });

        ['input', 'change', 'click'].forEach((type) => {
          document.addEventListener(type, (event) => {
            if (shouldPersistAfterEvent(event)) {
              scheduleLocalPrefsSave();
            }
          });
        });

        if (navigator.serial?.addEventListener) {
          navigator.serial.addEventListener('disconnect', async (event) => {
            const port = event?.target || event?.port || null;
            if (port && state.serial.portHint && port === state.serial.portHint) {
              state.serial.reconnectCandidate = null;
            }
            if (state.serial.connected) {
              await disconnectSerial('lost');
            }
          });
          navigator.serial.addEventListener('connect', (event) => {
            const port = event?.target || event?.port || null;
            if (port) {
              state.serial.reconnectCandidate = port;
              if (!state.serial.portInfoHint) cachePortInfoHint(port);
            }
            if (!state.serial.connected && (state.serial.portHint || state.serial.reconnectCandidate) && !state.serial.blurReleaseActive) {
              state.serial.reconnectPending = true;
              scheduleReconnect('auto');
            }
          });
        }
      }

      function initializeDefaults() {
        localStorage.removeItem('wsl-layout');
        const savedPrefs = readLocalPrefs();
        applyLocalPrefsSnapshot(savedPrefs);
        if (window.GitpolarAppearance?.current?.colorMode) {
          state.theme = window.GitpolarAppearance.current.colorMode;
        }
        // Open the adapted application on its IMU workspace, including users upgrading from the generic tool.
        if (savedPrefs?.robotWorkspaceVersion !== 1) {
          state.parserMode = 'robot';
          state.layoutExpanded = true;
          invalidateDerivedCaches();
        }
        if (!state.charts.length) {
          const chart = createChart('time');
          if (state.parserMode === 'robot') chart.name = '自定义调试数据';
          state.charts.push(chart);
        }
        if (refs.version) refs.version.textContent = `v${VERSION}`;
        state.settings.newlineMode = ['r', 'n', 'rn'].includes(state.settings.newlineMode) ? state.settings.newlineMode : 'rn';
        refs.baudRate.value = state.settings.baudRate;
        refs.dataBits.value = String(state.settings.dataBits);
        refs.stopBits.value = String(state.settings.stopBits);
        refs.parity.value = state.settings.parity;
        if (refs.onlyUsbCom) refs.onlyUsbCom.checked = state.settings.onlyUsbCom !== false;
        refs.releaseOnBlur.checked = state.settings.releaseSignalsOnBlur;
        refs.flowControl.checked = state.settings.flowControl === 'hardware';
        refs.autoReconnect.checked = state.settings.autoReconnect;
        refs.signalDtr.checked = state.settings.signalDtr;
        refs.signalRts.checked = state.settings.signalRts;
        refs.signalBreak.checked = state.settings.signalBreak;
        refs.rxDisplayMode.checked = state.settings.rxDisplayMode === 'hex';
        refs.textEncoding.value = state.settings.textEncoding;
        refs.appendTimestamp.checked = state.settings.appendTimestamp;
        refs.sendMode.checked = state.settings.sendMode === 'hex';
        syncSendInputModeUI();
        refs.newlineMode.value = state.settings.newlineMode;
        refs.appendNewline.checked = state.settings.appendNewline;
        refs.autoSendInterval.value = String(state.autoSend.intervalMs);
        refs.textParseRule.value = state.parser.textRule;
        ensureBinarySchemaRow();
        renderBinarySchemaTable();
        refs.stopRecordBtn.textContent = 'REC';
        refs.stopRecordBtn.title = '开始录制';

        if (state.autoSend.queue.length === 0) {
          state.autoSend.queue.push({ id: uid('queue'), enabled: true, payload: getDefaultSendContent('PING') });
        }
        if (state.conditionSend.rules.length === 0) {
          state.conditionSend.rules.push({ id: uid('rule'), enabled: true, pattern: getDefaultReceiveContent('OK'), response: getDefaultSendContent('ACK') });
        }
        if (state.presetSend.items.length === 0) {
          state.presetSend.items.push({ id: uid('queue'), enabled: true, payload: getDefaultSendContent('PING'), expected: getDefaultReceiveContent('PONG'), description: '' });
        }
        state.ui.windowFocused = document.visibilityState === 'visible' && document.hasFocus();
        syncVersionDisplay();
        syncUserConfigMenuUi();
        applyTheme();
        applyLayout(false);
        setAdvancedPanel();
        updateSignalControlsUI();
        updateParserModeUI();
        renderExtensionButtons();
        ensureUiClockTimer();
        renderSendConfigLists('all');
        markUiDirty();
        renderDirty();
        syncAutoSendRuntime();
        syncCustomSelects(appEl);
        disableSpellcheck(appEl);
        addInitialWebSerialStatusLog();
        requestAnimationFrame(() => {
          appEl.classList.remove(
            'send-extension-restoring',
            'send-auto-restoring',
            'send-condition-restoring',
            'send-preset-restoring'
          );
        });
        requestAnimationFrame(() => requestAnimationFrame(forceTerminalToLatest));
      }

      const mcpBridge = {
        ready: false,
        sessionId: 'srw-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36),
        syncedEventIds: new Set(),
        completedCommands: [],
        pendingClear: false,
        inFlight: false,
        queuedImmediate: false,
        debounceTimer: 0,
        heartbeatTimer: 0,
        lastConnState: null,
      };

      function formatBytesToHex(bytes, maxBytes = 256) {
        if (!bytes || !bytes.length) return '';
        const slice = bytes.length > maxBytes ? bytes.slice(0, maxBytes) : bytes;
        const out = [];
        for (let i = 0; i < slice.length; i += 1) {
          out.push((slice[i] & 0xff).toString(16).toUpperCase().padStart(2, '0'));
        }
        return out.join(' ');
      }

      function buildMcpTelemetrySnapshot() {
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
            imu: robot.imu ? {
              deviceTimestamp: robot.imu.deviceTimestamp,
              values: { ...(robot.imu.values || {}) },
            } : null,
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

      function collectUnsyncedMcpLines() {
        const live = state.session.liveEvents || [];
        const activeEvt = state.serial.rxActiveEvent;
        const activeIdSet = new Set(live.map((e) => e.id));
        for (const id of [...mcpBridge.syncedEventIds]) {
          if (!activeIdSet.has(id)) mcpBridge.syncedEventIds.delete(id);
        }
        const batch = [];
        for (let i = 0; i < live.length; i += 1) {
          const evt = live[i];
          if (!evt || evt === activeEvt || mcpBridge.syncedEventIds.has(evt.id)) continue;
          const dir = evt.direction === 'tx' ? 'tx' : (evt.direction === 'rx' ? 'rx' : 'sys');
          mcpBridge.syncedEventIds.add(evt.id);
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

      function notifyMcpBridgeHistoryCleared() {
        mcpBridge.syncedEventIds.clear();
        mcpBridge.pendingClear = true;
        scheduleMcpBridgeSync(80);
      }

      function scheduleMcpBridgeSync(delayMs = 280) {
        if (!mcpBridge.ready) return;
        if (mcpBridge.debounceTimer) clearTimeout(mcpBridge.debounceTimer);
        mcpBridge.debounceTimer = window.setTimeout(() => {
          mcpBridge.debounceTimer = 0;
          flushMcpBridgeSync();
        }, Math.max(20, delayMs));
      }

      async function executeMcpSerialCommands(commands) {
        if (!Array.isArray(commands) || !commands.length) return;
        for (const cmd of commands) {
          if (!cmd || !cmd.id) continue;
          if (!state.settings.mcpShare || !state.settings.mcpAllowTx) {
            mcpBridge.completedCommands.push({ id: cmd.id, ok: false, error: '网页端已关闭「允许 MCP 发送」。' });
            continue;
          }
          if (!state.serial.connected || !state.serial.writer) {
            mcpBridge.completedCommands.push({ id: cmd.id, ok: false, error: '网页串口当前未连接设备。' });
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
            const built = buildPayloadFrame(String(cmd.data ?? ''), sendOpts);
            sentBytes = built.bytes?.length || 0;
            const ok = await sendPayload(String(cmd.data ?? ''), 'mcp', sendOpts, { mcpCommandId: cmd.id });
            if (ok) {
              addSystemLog(`[MCP] AI 已向串口发送 ${sentBytes} B（${sendOpts.sendMode.toUpperCase()}）`, 'meta');
              mcpBridge.completedCommands.push({ id: cmd.id, ok: true, sentBytes });
            } else {
              mcpBridge.completedCommands.push({ id: cmd.id, ok: false, error: '串口写入未完成。' });
            }
          } catch (err) {
            mcpBridge.completedCommands.push({ id: cmd.id, ok: false, error: err?.message || '串口发送格式错误。' });
          }
        }
        scheduleMcpBridgeSync(40);
      }

      async function flushMcpBridgeSync() {
        if (!mcpBridge.ready) return;
        if (mcpBridge.inFlight) {
          mcpBridge.queuedImmediate = true;
          return;
        }
        mcpBridge.inFlight = true;
        try {
          if (state.settings.mcpShare === false) {
            mcpBridge.completedCommands = [];
            await fetch('/api/serial/bridge/sync', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionId: mcpBridge.sessionId, enabled: false }),
            }).catch(() => {});
            return;
          }
          const { lines, partialRx } = collectUnsyncedMcpLines();
          const completed = mcpBridge.completedCommands.splice(0, mcpBridge.completedCommands.length);
          const clearLines = mcpBridge.pendingClear;
          mcpBridge.pendingClear = false;
          const payload = {
            sessionId: mcpBridge.sessionId,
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
            telemetry: buildMcpTelemetrySnapshot(),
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
              setTimeout(() => executeMcpSerialCommands(data.pendingCommands), 0);
            }
          }
        } catch {}
        finally {
          mcpBridge.inFlight = false;
          if (mcpBridge.queuedImmediate) {
            mcpBridge.queuedImmediate = false;
            scheduleMcpBridgeSync(60);
          }
        }
      }

      function refreshMcpBridgeTimer() {
        if (mcpBridge.heartbeatTimer) {
          clearInterval(mcpBridge.heartbeatTimer);
          mcpBridge.heartbeatTimer = 0;
        }
        if (!mcpBridge.ready || state.settings.mcpShare === false) return;
        const intervalMs = state.serial.connected ? 1000 : 12000;
        mcpBridge.lastConnState = Boolean(state.serial.connected);
        mcpBridge.heartbeatTimer = window.setInterval(() => {
          if (Boolean(state.serial.connected) !== mcpBridge.lastConnState) {
            refreshMcpBridgeTimer();
          }
          if (!state.serial.connected && document.visibilityState === 'hidden') return;
          flushMcpBridgeSync();
        }, intervalMs);
      }

      function initMcpBridgeForAuthenticatedUser() {
        if (mcpBridge.ready) return;
        mcpBridge.ready = true;
        refs.mcpBridgeShare?.addEventListener('change', () => {
          state.settings.mcpShare = Boolean(refs.mcpBridgeShare.checked);
          if (refs.mcpBridgeAllowTx) refs.mcpBridgeAllowTx.disabled = !state.settings.mcpShare;
          scheduleLocalPrefsSave();
          refreshMcpBridgeTimer();
          flushMcpBridgeSync();
        });
        refs.mcpBridgeAllowTx?.addEventListener('change', () => {
          state.settings.mcpAllowTx = Boolean(refs.mcpBridgeAllowTx.checked);
          scheduleLocalPrefsSave();
          flushMcpBridgeSync();
        });
        refreshMcpBridgeTimer();
        flushMcpBridgeSync();
      }

      window.addEventListener('beforeunload', () => {
        if (mcpBridge.ready) {
          try {
            fetch('/api/serial/bridge/close', {
              method: 'POST',
              credentials: 'same-origin',
              keepalive: true,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionId: mcpBridge.sessionId }),
            }).catch(() => {});
          } catch {}
        }
        persistLocalPrefsNow();
        stopAutoSendTimer();
        if (state.serial.connected) {
          disconnectSerial('manual');
        }
      });

      initializeDefaults();
      attachEventListeners();

      window.addEventListener('gitpolar:appearance', (event) => {
        const nextMode = event?.detail?.colorMode;
        if (nextMode && ['light', 'dark', 'system'].includes(nextMode) && nextMode !== state.theme) {
          handleThemeChange(nextMode, true);
        }
      });

      const httpsBanner = document.getElementById('serial-https-banner');
      const httpsLink = document.getElementById('serial-https-link');
      const certDialog = document.getElementById('serial-cert-dialog');
      const certStatusBox = document.getElementById('serial-cert-status');
      const certStatusText = document.getElementById('serial-cert-status-text');
      const certDownloadBtn = document.getElementById('cert-download-btn');
      const certCopyPsBtn = document.getElementById('cert-copy-ps-btn');
      const certCloseBtn = document.getElementById('serial-cert-close');
      const certBannerBtn = document.getElementById('serial-open-cert-guide');
      const AUTO_CERT_DL_KEY = 'standrobot:ca-auto-dl-v2';

      const triggerCertInstallerDownload = () => {
        const link = document.createElement('a');
        link.href = '/serial/install-lan-ca.cmd';
        link.download = '安装standrobot串口证书.cmd';
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        setTimeout(() => link.remove(), 1000);
      };

      if (window.location.protocol === 'https:') {
        const curParams = new URLSearchParams(window.location.search);
        if (curParams.get('fromHttp') === '1') {
          try { sessionStorage.setItem('gitpolar:serial-from-http', '1'); } catch {}
          curParams.delete('fromHttp');
          const cleanSearch = curParams.toString();
          const cleanUrl = window.location.pathname + (cleanSearch ? '?' + cleanSearch : '') + window.location.hash;
          try { window.history.replaceState(null, '', cleanUrl); } catch {}
        }
        document.addEventListener('click', (e) => {
          if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          let cameFromHttp = false;
          try { cameFromHttp = sessionStorage.getItem('gitpolar:serial-from-http') === '1'; } catch {}
          if (!cameFromHttp) return;
          const a = e.target.closest('.gp-global a[href], #gp-navigation a[href], #gp-account a[href]');
          if (!a) return;
          const rawHref = a.getAttribute('href') || '';
          if (!rawHref.startsWith('/') || rawHref.startsWith('//') || /^\/serial(?:\/|$)/.test(rawHref)) return;
          e.preventDefault();
          window.location.assign(`http://${window.location.hostname}${rawHref}`);
        });
      }

      if (httpsBanner && httpsLink && !window.isSecureContext && window.location.protocol === 'http:' &&
          !['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname)) {
        const targetObj = new URL(`https://${window.location.hostname}${window.location.pathname}${window.location.search}${window.location.hash}`);
        targetObj.searchParams.set('fromHttp', '1');
        const targetUrl = targetObj.href;
        const probeUrl = `https://${window.location.hostname}/api/health`;
        httpsLink.href = targetUrl;
        let probing = false;
        const probeHttpsReady = async () => {
          if (probing) return false;
          probing = true;
          try {
            const res = await fetch(probeUrl, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
            if (res.ok) {
              if (certStatusBox) certStatusBox.classList.add('is-ready');
              if (certStatusText) certStatusText.textContent = '证书已信任生效，正在自动进入 HTTPS 串口工作台…';
              window.location.replace(targetUrl);
              return true;
            }
          } catch {}
          probing = false;
          return false;
        };

        window.__standrobotOpenCertSetup = async (downloadNow = false) => {
          if (await probeHttpsReady()) return;
          if (downloadNow) triggerCertInstallerDownload();
          if (certDialog && !certDialog.open) {
            try { certDialog.showModal(); } catch { certDialog.setAttribute('open', ''); }
          }
        };

        certBannerBtn?.addEventListener('click', (e) => {
          e.preventDefault();
          window.__standrobotOpenCertSetup(true);
        });
        certCloseBtn?.addEventListener('click', () => {
          certDialog?.close?.();
        });
        certDialog?.addEventListener('click', (e) => {
          if (e.target === certDialog) certDialog.close();
        });
        certCopyPsBtn?.addEventListener('click', async () => {
          const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm http://${window.location.host}/serial/install-lan-ca.ps1 | iex"`;
          try {
            await navigator.clipboard.writeText(cmd);
            toast('已复制一键安装命令', '', 'success');
          } catch {
            window.prompt('复制以下一键安装命令（按 Win + R 粘贴回车运行）：', cmd);
          }
        });

        probeHttpsReady().then((upgraded) => {
          if (upgraded) return;
          httpsBanner.hidden = false;
          // Open guided certificate dialog without auto-triggering a .cmd download (avoids Edge SmartScreen warnings)
          if (certDialog && !certDialog.open) {
            try { certDialog.showModal(); } catch {}
          }
          const timer = setInterval(async () => {
            if (document.visibilityState === 'visible' && await probeHttpsReady()) {
              clearInterval(timer);
            }
          }, 1800);
          window.addEventListener('focus', () => { probeHttpsReady(); });
        });
      }

      if (window.location.protocol !== 'file:' && !window.__STANDROBOT_OFFLINE_STANDALONE) {
        fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!data) return;
            if (!data.user) {
              window.location.replace('/login/?returnTo=' + encodeURIComponent(window.location.pathname + window.location.search));
              return;
            }
            if (data.user.personalOnly) {
              const teamNotice = document.getElementById('serial-team-notice');
              if (teamNotice) teamNotice.hidden = false;
              if (refs.connectBtn) refs.connectBtn.disabled = true;
              if (refs.mcpBridgeField) refs.mcpBridgeField.hidden = true;
              return;
            }
            initMcpBridgeForAuthenticatedUser();
            tryInitialSerialConnectPrompt();
          })
          .catch(() => {
            tryInitialSerialConnectPrompt();
          });
      } else {
        tryInitialSerialConnectPrompt();
      }
    })();