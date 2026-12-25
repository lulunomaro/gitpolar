/**
 * Web Serial connection lifecycle, DTR/RTS/BREAK signal control & polling,
 * serial option reconfiguration debounce, auto-reconnect state machine,
 * blur release, readLoop, and serialized write queue.
 */

import { SERIAL_BUFFER_SIZE, SERIAL_RECONFIGURE_DEBOUNCE_MS } from './constants.js';
import { buildPayloadFrame, formatDuration, nowPreciseMs } from './encoding.js';

export function createWebSerialController(ctx) {
  const { state, refs, doc, win, scope, usbComPortFilters } = ctx;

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

  function getUnifiedConnectionFailureDetail() {
    return '串口可能被占用，请关闭其他串口软件后重试';
  }

  // 首次连接失败多一句浏览器提示：不支持 Web Serial 时现象与「被占用」相同
  function getInitialConnectionFailureDetail() {
    return `${getUnifiedConnectionFailureDetail()}。请确认使用的是 Chrome 或 Edge 浏览器。`;
  }

  function shortConnectHint(action) {
    return `${action} | 串口可能被占用`;
  }

  function showConnectButtonHint(text, kind = 'default', durationMs = 2000) {
    state.ui.connectHintText = text;
    state.ui.connectHintKind = kind;
    state.ui.connectHintUntil = Date.now() + durationMs;
    updateSerialStatus();
    if (typeof state.serial.connectHintCancel === 'function') {
      state.serial.connectHintCancel();
      state.serial.connectHintCancel = null;
    }
    state.serial.connectHintCancel = scope.setTimeout(() => {
      state.serial.connectHintCancel = null;
      if (Date.now() >= state.ui.connectHintUntil) {
        state.ui.connectHintUntil = 0;
        state.ui.connectHintText = '';
        state.ui.connectHintKind = 'default';
        updateSerialStatus();
      }
    }, durationMs + 20);
  }

  function shouldWaitForBlurReconnect() {
    return Boolean(state.settings.releaseSignalsOnBlur)
      && (!state.ui.windowFocused || doc.visibilityState === 'hidden');
  }

  function wakeReconnectLoop() {
    if (state.serial.reconnectWakeResolve) {
      const resolve = state.serial.reconnectWakeResolve;
      state.serial.reconnectWakeResolve = null;
      resolve();
    }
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
      && (!state.ui.windowFocused || doc.visibilityState === 'hidden');
  }

  function getEffectiveSignalOutputs() {
    const releaseActive = isSignalReleaseActive();
    const autoHardwareFlow = isAutoHardwareFlowControlActive();
    return {
      releaseActive,
      autoHardwareFlow,
      dtr: releaseActive ? false : Boolean(state.settings.signalDtr),
      rts: releaseActive ? false : (autoHardwareFlow ? false : Boolean(state.settings.signalRts)),
      break: releaseActive ? false : Boolean(state.settings.signalBreak),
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
      { input: refs.signalBreak, chip: refs.signalBreakChip, value: effective.break, disabled: !state.serial.supported },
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
      { el: refs.signalRiReadout, valueEl: refs.signalRiValue, value: state.serial.signalInputs.ri },
    ];
    inputDefs.forEach(({ el, valueEl, value }) => {
      valueEl.textContent = signalValueLabel(value);
      el.classList.toggle('is-on', value === true);
    });
  }

  function isSerialOptionsApplyReason(reason) {
    return reason === 'serial-options-apply' || reason === 'flow-control-apply';
  }

  function updateSerialStatus() {
    ctx.mcp?.scheduleSync(120);
    refs.serialStatusDot.className = `status-dot ${state.serial.connected ? 'connected' : (state.serial.supported ? 'warn' : 'offline')}`;
    refs.serialStatusText.textContent = state.serial.connected
      ? '串口已连接'
      : (state.serial.supported ? '就绪，等待连接' : '不支持 Web Serial API');
    refs.deviceVid.textContent = state.serial.deviceInfo.vid;
    refs.devicePid.textContent = state.serial.deviceInfo.pid;
    const hintActive = Date.now() < state.ui.connectHintUntil && Boolean(state.ui.connectHintText);
    const releaseActive = Boolean(state.serial.blurReleaseActive);
    const reconnecting = !state.serial.connected && state.serial.reconnectPhase === 'trying';
    const applyingOptions = reconnecting && isSerialOptionsApplyReason(state.serial.reconnectReason);
    refs.connectBtn.classList.toggle('is-disconnect', state.serial.connected && !releaseActive && !hintActive);
    refs.connectBtn.classList.toggle('is-release-hold', releaseActive || reconnecting);
    refs.connectBtn.classList.toggle('is-hint-error', !state.serial.supported || (hintActive && state.ui.connectHintKind === 'error'));
    if (!state.serial.supported) {
      const onlineHint = ctx.online?.getUnsupportedHint?.();
      if (onlineHint) {
        refs.serialStatusText.textContent = onlineHint.statusText;
        refs.connectBtn.textContent = onlineHint.buttonText;
        refs.connectBtn.title = onlineHint.buttonTitle;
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

  async function applySerialSignalOutputs() {
    if (!state.serial.connected || !state.serial.port || typeof state.serial.port.setSignals !== 'function') return;
    try {
      const effective = getEffectiveSignalOutputs();
      const signalPayload = {
        dataTerminalReady: effective.dtr,
        break: effective.break,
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

  function stopSerialSignalPolling() {
    if (typeof state.serial.signalPollStop === 'function') {
      state.serial.signalPollStop();
      state.serial.signalPollStop = null;
    }
  }

  function startSerialSignalPolling() {
    stopSerialSignalPolling();
    if (!state.serial.connected) return;
    refreshSerialSignalInputs();
    state.serial.signalPollStop = scope.setInterval(() => {
      refreshSerialSignalInputs();
    }, 800);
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
      bufferSize: SERIAL_BUFFER_SIZE,
    };
    if (commit) {
      refs.baudRate.value = String(options.baudRate);
      refs.dataBits.value = String(options.dataBits);
      refs.stopBits.value = String(options.stopBits);
      refs.parity.value = options.parity;
      refs.flowControl.checked = options.flowControl === 'hardware';
      ctx.ui.syncCustomSelects(refs.configPanel || doc);
    }
    return options;
  }

  function getSerialOpenOptionsSignature(options = getSerialOpenOptions()) {
    return [
      options.baudRate,
      options.dataBits,
      options.stopBits,
      options.parity,
      options.flowControl,
    ].join('|');
  }

  function syncSerialOptionState(options = getSerialOpenOptions()) {
    state.settings.baudRate = String(options.baudRate);
    state.settings.dataBits = options.dataBits;
    state.settings.stopBits = options.stopBits;
    state.settings.parity = options.parity;
    state.settings.flowControl = options.flowControl;
    return options;
  }

  function clearSerialReconfigureTimer() {
    if (typeof state.serial.reconfigureCancel === 'function') {
      state.serial.reconfigureCancel();
      state.serial.reconfigureCancel = null;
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
          ctx.toast('参数未应用', '当前串口句柄不可用，请重新连接设备。', 'warn');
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
    state.serial.reconfigureCancel = scope.setTimeout(() => {
      state.serial.reconfigureCancel = null;
      applySerialOpenOptionsNow(reason).catch((error) => {
        console.warn('apply serial options failed', error);
      });
    }, SERIAL_RECONFIGURE_DEBOUNCE_MS);
  }

  function cachePortInfoHint(port) {
    const info = port?.getInfo ? port.getInfo() : {};
    state.serial.portInfoHint = {
      usbVendorId: info.usbVendorId || null,
      usbProductId: info.usbProductId || null,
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
      && info.usbProductId === state.serial.portInfoHint.usbProductId,
    );
  }

  function shouldScheduleReconnect(reason = 'auto') {
    if (!state.serial.portHint) return false;
    if (reason === 'blur-release') {
      return Boolean(state.settings.releaseSignalsOnBlur)
        && state.ui.windowFocused
        && doc.visibilityState === 'visible';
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
    wakeReconnectLoop();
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
      clearPortHint = false,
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

  function waitForReconnectWake(delayMs, session) {
    return new Promise((resolve) => {
      if (scope.disposed || state.serial.reconnectSession !== session) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (state.serial.reconnectWakeResolve === wake) {
          state.serial.reconnectWakeResolve = null;
        }
        resolve();
      };
      const cancelTimer = scope.setTimeout(done, delayMs);
      const wake = () => {
        cancelTimer();
        done();
      };
      state.serial.reconnectWakeResolve = wake;
    });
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
      ctx.toast('重连失败', displayDetail, 'error');
      ctx.rx.addSystemLog(`重连失败: ${displayDetail}`, 'error');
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
      const ports = await win.navigator.serial.getPorts();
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
        !scope.disposed
        && state.serial.reconnectWanted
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
        if (scope.disposed || !state.serial.reconnectWanted || state.serial.connected || state.serial.reconnectSession !== session) {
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

  async function releaseSerialResources(resources) {
    const {
      reader = null,
      writer = null,
      port = null,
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
            ctx.rx.queueRxBytes(bytes, timestamp, { source: 'serial-read' });
          } catch (processingError) {
            console.error('queueRxBytes failed', processingError);
            ctx.rx.addSystemLog(`接收数据处理失败: ${processingError?.message || processingError}`, 'error');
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

  async function connectSerial(source = 'manual', preferredPort = null, reconnectSession = 0) {
    if (!state.serial.supported) {
      ctx.toast('不支持 Web Serial API', '请使用桌面 Chrome 或 Edge，并通过 HTTPS 或 localhost 访问。', 'error');
      return false;
    }

    let port = null;
    try {
      const options = getSerialOpenOptions({ commit: true });
      syncSerialOptionState(options);
      port = source === 'manual'
        ? await win.navigator.serial.requestPort(state.settings.onlyUsbCom !== false ? { filters: usbComPortFilters } : {})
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
      ctx.send.syncAutoSendRuntime();
      ctx.rx.addSystemLog(`串口已连接，波特率 ${options.baudRate}。`, 'meta');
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
        ctx.rx.addSystemLog('用户取消了串口选择。', 'meta');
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
        port: state.serial.port,
      };
      if (source === 'reconnect') {
        surfaceReconnectFailure(detail, reconnectFailureKind);
      } else if (source === 'auto-initial') {
        // 加载时自动连接上次授权的设备失败（多半是设备没插）：非用户主动操作，
        // 只记一条日志，不弹错误提示、不改按钮提示
        ctx.rx.addSystemLog('未能自动连接上次使用的串口设备。', 'meta');
        resetReconnectState();
      } else {
        const initialDetail = getInitialConnectionFailureDetail();
        ctx.toast('连接失败', initialDetail, 'error');
        showConnectButtonHint(shortConnectHint('连接失败'), 'error');
        ctx.rx.addSystemLog(`连接失败: ${initialDetail}`, 'error');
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
    ctx.send.clearPresetExpectations(null, 'error');
    resetSerialSendQueue();
    ctx.send.stopAutoSendTimer();
    stopSerialSignalPolling();
    const resources = {
      reader: state.serial.reader,
      writer: state.serial.writer,
      port: state.serial.port,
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
      ctx.rx.addSystemLog('串口已断开。', 'meta');
    } else if (blurRelease || state.serial.blurReleaseActive) {
      ctx.rx.addSystemLog('页面失焦，已释放串口连接。', 'meta');
    } else if (reason === 'lost') {
      ctx.rx.addSystemLog('串口连接已丢失。', 'error');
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

  async function sendPayload(payload, source = 'manual', sendOptions = state.settings, metadataExtra = {}) {
    if (!state.serial.connected || !state.serial.writer) {
      ctx.toast('发送失败', '串口未连接，无法发送当前内容。', 'warn');
      return false;
    }
    try {
      const { bytes, displayText } = buildPayloadFrame(payload, sendOptions, state.settings);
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
          ctx.rx.finalizeRxActiveEvent(timestamp, { processRules: true, syntheticSplit: true });
        }
        const sent = await performSerialWrite(bytes);
        if (!sent) {
          return false;
        }
        const txMetadata = { source, ...metadataFields };
        const rawChunk = ctx.rx.recordRawChunk('tx', bytes, timestamp, txMetadata);
        const event = ctx.rx.captureEvent('tx', bytes, displayText, {
          timestamp,
          metadata: {
            ...txMetadata,
            rawChunkIds: [rawChunk.id],
          },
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
      ctx.toast('发送失败', error.message || '串口写入失败。', 'error');
      ctx.rx.addSystemLog(`发送失败：${error.message || '串口写入失败。'}`, 'error');
      return false;
    }
  }

  async function tryInitialSerialConnectPrompt() {
    if (!state.serial.supported || state.serial.connected) return;
    try {
      const authorizedPorts = await win.navigator.serial.getPorts();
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

  scope.add(() => {
    clearSerialReconfigureTimer();
    stopSerialSignalPolling();
    if (typeof state.serial.connectHintCancel === 'function') {
      state.serial.connectHintCancel();
      state.serial.connectHintCancel = null;
    }
    resetReconnectState(true);
  });

  return {
    getSerialErrorInfo,
    getUnifiedConnectionFailureDetail,
    getInitialConnectionFailureDetail,
    shortConnectHint,
    showConnectButtonHint,
    shouldWaitForBlurReconnect,
    enterBlurReconnectWait,
    resetRxSegmentationState,
    resetSerialSendQueue,
    performSerialWrite,
    signalValueLabel,
    isAutoHardwareFlowControlActive,
    isSignalReleaseActive,
    getEffectiveSignalOutputs,
    updateSignalControlsUI,
    isSerialOptionsApplyReason,
    updateSerialStatus,
    applySerialSignalOutputs,
    refreshSerialSignalInputs,
    startSerialSignalPolling,
    stopSerialSignalPolling,
    normalizeSerialBaudRate,
    normalizeSerialDataBits,
    normalizeSerialStopBits,
    normalizeSerialParity,
    getSerialOpenOptions,
    getSerialOpenOptionsSignature,
    syncSerialOptionState,
    clearSerialReconfigureTimer,
    setSerialOptionsApplyState,
    applySerialOpenOptionsNow,
    scheduleSerialOpenOptionsApply,
    cachePortInfoHint,
    syncSerialPortInfo,
    clearSerialPortInfo,
    portMatchesInfoHint,
    shouldScheduleReconnect,
    resetReconnectState,
    markReconnectPending,
    cancelReconnectState,
    wakeReconnectLoop,
    waitForReconnectWake,
    beginReconnectLoop,
    scheduleReconnect,
    surfaceReconnectFailure,
    attemptReconnectOnce,
    releaseSerialResources,
    cleanupSerialResources,
    connectSerial,
    disconnectSerial,
    disconnectForBlurRelease,
    readLoop,
    sendPayload,
    tryInitialSerialConnectPrompt,
    resetSerialRuntimeStateForDefaults,
  };
}
