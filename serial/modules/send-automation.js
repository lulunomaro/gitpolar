/**
 * Send automation: ASCII/HEX draft & field mode conversion, periodic auto-send queue,
 * conditional trigger rules, preset send items with expectation matching,
 * drag-to-reorder lists, extension drawer sizing, and pulse feedback.
 */

import {
  MODE_PULSE_MS,
  PRESET_EXPECTATION_TIMEOUT_MS,
  RECEIVE_CONTENT_SCHEMA_VERSION,
  SEND_EXTENSION_DEFAULT_HEIGHT,
  SEND_EXTENSION_MIN_HEIGHT,
  SEND_MONITOR_MIN_HEIGHT,
} from './constants.js';
import {
  bytesContainSequence,
  bytesToHex,
  clamp,
  countHexCharsBefore,
  decodeBytes,
  encodeText,
  escapeHtml,
  formatHexInputDisplay,
  getDisplayCaretFromRawIndex,
  looksLikeHexDisplayValue,
  parseHexString,
  parseReceiveHexBytes,
  preservedRawHexAttrs,
  rawHexToTextWithEncoding,
  sanitizeHexInputValue,
  textToRawHexWithEncoding,
} from './encoding.js';

export function createSendAutomationController(ctx) {
  const { state, refs, appEl, doc, win, scope } = ctx;
  let activeReorderDrag = null;

  function textToRawHex(text) {
    return textToRawHexWithEncoding(text, state.settings.textEncoding);
  }

  function rawHexToText(raw) {
    return rawHexToTextWithEncoding(raw, state.settings.textEncoding);
  }

  function getSendInputPlaceholder() {
    return state.settings.sendMode === 'hex'
      ? '输入原始十六进制内容'
      : '输入发送内容';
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
          displayTextOverride: String(displayValue || ''),
        },
      };
    }
    return {
      payload: String(displayValue || ''),
      sendOptions,
    };
  }

  function getSendRecordPayloadArgs(record, valueKey = 'payload', rawKey = 'payloadRawHex', sendOptions = state.settings) {
    const displayValue = String(record?.[valueKey] || '');
    const raw = sanitizeHexInputValue(record?.[rawKey] || '')
      || (sendOptions.sendMode === 'hex' ? sanitizeHexInputValue(displayValue) : '');
    return getSendPayloadArgs(displayValue, raw, sendOptions);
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
    } catch {
      return '';
    }
  }

  function normalizeSendContentForMode(value, mode = state.settings.sendMode) {
    return mode === 'hex'
      ? formatHexInputDisplay(sanitizeHexInputValue(value))
      : String(value || '');
  }

  function normalizePersistedSendContent(value, mode = state.settings.sendMode) {
    const text = String(value || '');
    if (mode !== 'hex') return text;
    if (looksLikeHexDisplayValue(text)) {
      try {
        return bytesToHex(parseHexString(text));
      } catch {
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
        : text,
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
      } catch {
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
        : text,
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
    const normalizedNext = nextMode === 'hex' ? 'hex' : 'text';
    const previousMode = state.settings.rxDisplayMode === 'hex' ? 'hex' : 'text';
    if (previousMode === normalizedNext) return;
    captureReceiveContentInputsFromRefs(previousMode);
    state.conditionSend.rules.forEach((rule) => {
      convertFieldForMode(rule, 'pattern', 'patternRawHex', previousMode, normalizedNext);
    });
    state.presetSend.items.forEach((item) => {
      convertFieldForMode(item, 'expected', 'expectedRawHex', previousMode, normalizedNext);
    });
    state.settings.rxDisplayMode = normalizedNext;
    renderSendConfigLists('condition');
    renderSendConfigLists('preset');
    ctx.storage.scheduleLocalPrefsSave();
    ctx.scheduleRefresh({ monitor: true, extensionPanel: true });
  }

  function syncSendInputModeUI() {
    refs.sendInput.placeholder = getSendInputPlaceholder();
    if (state.settings.sendMode === 'hex') {
      const raw = sanitizeHexInputValue(
        state.sendDraft.hex
        || convertSendDisplayValue(state.sendDraft.text, 'ascii', 'hex')
        || refs.sendInput.dataset.rawHex
        || refs.sendInput.value,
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
    ctx.storage.scheduleLocalPrefsSave();
  }

  function captureSettingsInputsFromRefs() {
    if (!refs.baudRate) return;
    const serialOptions = ctx.serial.syncSerialOptionState(ctx.serial.getSerialOpenOptions());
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

  function ensureAutoSendQueueItem() {
    if (state.autoSend.queue.length === 0) {
      state.autoSend.queue.push({ id: ctx.uid('queue'), enabled: true, payload: '' });
    }
  }

  function ensureConditionRuleItem() {
    if (state.conditionSend.rules.length === 0) {
      state.conditionSend.rules.push({ id: ctx.uid('rule'), enabled: true, pattern: '', response: '' });
    }
  }

  function ensurePresetSendItem() {
    if (state.presetSend.items.length === 0) {
      state.presetSend.items.push({
        id: ctx.uid('queue'),
        enabled: true,
        payload: getDefaultSendContent('PING'),
        expected: getDefaultReceiveContent('PONG'),
        description: '',
      });
    }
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
    if (target === 'all' || target === 'auto') renderAutoSendQueue();
    if (target === 'all' || target === 'condition') renderConditionRules();
    if (target === 'all' || target === 'preset') renderPresetSendList();
    ctx.ui.disableSpellcheck(refs.extensionPanel);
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
          ctx.storage.scheduleLocalPrefsSave();
        },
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
        afterMove: () => ctx.storage.scheduleLocalPrefsSave(),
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
        afterMove: () => ctx.storage.scheduleLocalPrefsSave(),
      };
    }
    const binaryRow = handle.closest('[data-binary-row-id]');
    if (binaryRow && refs.binarySchemaList?.contains(binaryRow)) {
      return {
        container: refs.binarySchemaList,
        rowSelector: '[data-binary-row-id]',
        items: state.parser.binarySchema,
        getId: (row) => row.dataset.binaryRowId,
        capture: () => ctx.rx.captureBinarySchemaInputsFromRefs(),
        render: () => ctx.rx.renderBinarySchemaTable(),
        afterMove: () => {
          ctx.invalidateDerivedCaches();
          ctx.storage.scheduleLocalPrefsSave();
          ctx.scheduleRefresh();
        },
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
      win.requestAnimationFrame(() => {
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
      scope.setTimeout(cleanup, 220);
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
    ctx.ui.closeCustomSelectMenus();
    config.capture();
    activeReorderDrag = {
      pointerId: event.pointerId,
      config,
      draggedId,
      moved: false,
    };
    appEl.classList.add('reorder-drag-active');
    markReorderDraggedRow(config, draggedId);
  }

  function updateReorderDrag(event) {
    const drag = activeReorderDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const { config, draggedId } = drag;
    const target = doc.elementFromPoint(event.clientX, event.clientY);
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
      ctx.storage.scheduleLocalPrefsSave();
    }
    activeReorderDrag = null;
  }

  function toggleSendModule(mode) {
    const keyMap = {
      auto: 'autoSendOpen',
      condition: 'conditionSendOpen',
      preset: 'presetSendOpen',
    };
    const targetKey = keyMap[mode];
    if (!targetKey) return;
    const nextOpen = !state.modules[targetKey];
    Object.values(keyMap).forEach((key) => {
      state.modules[key] = false;
    });
    state.modules[targetKey] = nextOpen;
    ctx.storage.scheduleLocalPrefsSave();
    ctx.scheduleRefresh();
  }

  function isAutoModeConstantLit() {
    return state.autoSend.enabled && state.autoSend.intervalMs > 0 && state.autoSend.intervalMs < MODE_PULSE_MS;
  }

  function clearModePulse(mode) {
    const pulse = state.ui.modePulse[mode];
    if (!pulse) return;
    if (pulse.rafId) {
      win.cancelAnimationFrame(pulse.rafId);
      pulse.rafId = 0;
    }
    if (typeof pulse.cancelTimer === 'function') {
      pulse.cancelTimer();
      pulse.cancelTimer = null;
    }
    pulse.until = 0;
    pulse.tone = '';
  }

  function pulseMode(mode, tone = 'success') {
    if (mode === 'auto' && isAutoModeConstantLit()) {
      clearModePulse('auto');
      ctx.scheduleRefresh();
      return;
    }
    const pulse = state.ui.modePulse[mode] || { until: 0, tone: 'success', rafId: 0, cancelTimer: null };
    state.ui.modePulse[mode] = pulse;
    clearModePulse(mode);
    ctx.scheduleRefresh();
    pulse.rafId = win.requestAnimationFrame(() => {
      pulse.rafId = 0;
      pulse.tone = tone;
      pulse.until = Date.now() + MODE_PULSE_MS;
      pulse.cancelTimer = scope.setTimeout(() => {
        pulse.cancelTimer = null;
        ctx.scheduleRefresh();
      }, MODE_PULSE_MS + 40);
      ctx.scheduleRefresh();
    });
  }

  function isModePulsed(mode) {
    return Date.now() < (state.ui.modePulse[mode]?.until || 0);
  }

  function getModePulseTone(mode) {
    if (!isModePulsed(mode)) return '';
    return state.ui.modePulse[mode]?.tone || 'success';
  }

  function getSendExtensionHeightBounds() {
    const monitorBody = refs.sendPanel?.parentElement;
    const modebar = refs.sendPanel?.querySelector('.send-modebar');
    if (!monitorBody || !refs.sendPanel || !refs.sendManualPanel || !modebar) {
      return {
        min: SEND_EXTENSION_MIN_HEIGHT,
        max: SEND_EXTENSION_DEFAULT_HEIGHT,
        auto: SEND_EXTENSION_DEFAULT_HEIGHT,
        measurable: false,
      };
    }
    const bodyHeight = monitorBody.clientHeight || 0;
    if (bodyHeight <= 0 || refs.sendPanel.offsetParent === null) {
      return {
        min: SEND_EXTENSION_MIN_HEIGHT,
        max: Math.max(SEND_EXTENSION_MIN_HEIGHT, Number(state.ui.sendExtensionHeightOverride) || SEND_EXTENSION_DEFAULT_HEIGHT),
        auto: Number(state.ui.sendExtensionHeightOverride) || SEND_EXTENSION_DEFAULT_HEIGHT,
        measurable: false,
      };
    }
    const monitorBodyStyle = win.getComputedStyle(monitorBody);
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
    const cssValue = parseFloat(win.getComputedStyle(refs.sendPanel).getPropertyValue('--send-extension-h'));
    const measured = refs.sendExtensionShell?.offsetHeight || 0;
    return clamp(Number.isFinite(cssValue) && cssValue > 0 ? cssValue : (measured || bounds.auto), bounds.min, bounds.max);
  }

  function updateSendExtensionHeight() {
    const bounds = getSendExtensionHeightBounds();
    const override = Number(state.ui.sendExtensionHeightOverride) || 0;
    if (!bounds.measurable) {
      const preservedHeight = override > 0
        ? override
        : (parseFloat(win.getComputedStyle(refs.sendPanel).getPropertyValue('--send-extension-h')) || bounds.auto);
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
      bounds: getSendExtensionHeightBounds(),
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
    ctx.storage.scheduleLocalPrefsSave();
  }

  function clearPresetExpectationTimeout(entry) {
    if (typeof entry?.cancelTimer === 'function') {
      entry.cancelTimer();
      entry.cancelTimer = null;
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

  function setPresetExpectationLogState(entry, status) {
    if (!entry) return;
    const normalizedStatus = status === 'success' ? 'success' : status === 'error' ? 'error' : 'waiting';
    const metadataPatch = {
      presetSend: true,
      presetDescription: entry.description || entry.name || '预设发送',
      presetStatus: normalizedStatus,
      presetHasExpectation: true,
    };
    if (entry.txEvent) {
      entry.txEvent.metadata = {
        ...(entry.txEvent.metadata || {}),
        ...metadataPatch,
      };
    }
    ctx.rx.mergeRawChunkMetadata(entry.rawChunkIds, metadataPatch);
    ctx.scheduleRefresh({ monitor: true, timelineBar: true });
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
      ...(rawChunk?.id ? [rawChunk.id] : []),
    ];
    const entry = {
      id: ctx.uid('rule'),
      itemId: item.id,
      expected,
      expectedRawHex,
      name: description,
      description,
      txEvent,
      rawChunkIds: [...new Set(rawChunkIds)],
      createdAt: Date.now(),
      cancelTimer: null,
    };
    entry.cancelTimer = scope.setTimeout(() => {
      entry.cancelTimer = null;
      setPresetExpectationLogState(entry, 'error');
      removePresetExpectation(entry);
      pulseMode('preset', 'error');
    }, PRESET_EXPECTATION_TIMEOUT_MS);
    state.presetSend.pendingExpectations.push(entry);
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
    const text = ctx.rx.getEventDisplayText(event);
    if (rawExpectedBytes.length && bytesContainSequence(event.bytes, rawExpectedBytes)) {
      return true;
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
    const text = ctx.rx.getEventDisplayText(event);
    if (rawExpectedBytes.length && bytesContainSequence(event.bytes, rawExpectedBytes)) {
      return true;
    }
    if (!expected) return false;
    return String(text).includes(expected) || String(text).trim() === expected;
  }

  function processConditionRules(event) {
    if (!state.conditionSend.enabled || !state.serial.connected || state.serial.disconnecting) return;
    state.conditionSend.rules.forEach((rule) => {
      if (!rule.enabled || !hasByteBackedValue(rule.pattern, rule.patternRawHex) || !hasByteBackedValue(rule.response, rule.responseRawHex)) return;
      if (matchesConditionRule(event, rule)) {
        const conditionDescription = getConditionRuleDescription(rule);
        event.metadata = {
          ...(event.metadata || {}),
          conditionMatched: true,
          conditionDescription,
        };
        ctx.rx.mergeRawChunkMetadata(event.metadata.rawChunkIds, {
          conditionMatched: true,
          conditionDescription,
        });
        const { payload, sendOptions } = getSendRecordPayloadArgs(rule, 'response', 'responseRawHex');
        ctx.serial.sendPayload(payload, 'condition', sendOptions, {
          conditionSend: true,
          conditionDescription,
        }).then((success) => {
          if (success) pulseMode('condition');
        });
      }
    });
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
    ctx.rx.mergeRawChunkMetadata(event.metadata.rawChunkIds, {
      presetExpectedMatch: event.metadata.presetExpectedMatch,
      presetDescription: event.metadata.presetDescription,
      presetStatus: 'success',
    });
    setPresetExpectationLogState(matched, 'success');
    removePresetExpectation(matched);
    pulseMode('preset', 'success');
  }

  function stopAutoSendTimer() {
    if (typeof state.autoSend.stopTimer === 'function') {
      state.autoSend.stopTimer();
      state.autoSend.stopTimer = null;
    }
  }

  function startAutoSendTimer() {
    stopAutoSendTimer();
    if (!state.autoSend.enabled) return;
    state.autoSend.stopTimer = scope.setInterval(() => {
      if (!state.serial.connected || state.serial.sendBusy) return;
      const enabledItems = state.autoSend.queue.filter((item) => item.enabled && hasByteBackedValue(item.payload, item.payloadRawHex));
      if (enabledItems.length) {
        const item = enabledItems[state.autoSend.nextIndex % enabledItems.length];
        state.autoSend.nextIndex = (state.autoSend.nextIndex + 1) % enabledItems.length;
        const { payload, sendOptions } = getSendRecordPayloadArgs(item, 'payload', 'payloadRawHex');
        ctx.serial.sendPayload(payload, 'auto', sendOptions).then((success) => {
          if (success) pulseMode('auto', 'success');
        });
      }
    }, state.autoSend.intervalMs);
  }

  function syncAutoSendRuntime() {
    ensureAutoSendQueueItem();
    if (state.autoSend.enabled) {
      startAutoSendTimer();
    } else {
      stopAutoSendTimer();
    }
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

  function toggleSendModeEnabled(mode) {
    if (mode === 'auto') {
      state.autoSend.enabled = !state.autoSend.enabled;
      syncAutoSendRuntime();
      ctx.storage.scheduleLocalPrefsSave();
      ctx.scheduleRefresh();
      return;
    }
    if (mode === 'condition') {
      state.conditionSend.enabled = !state.conditionSend.enabled;
      ensureConditionRuleItem();
      ctx.storage.scheduleLocalPrefsSave();
      ctx.scheduleRefresh();
      return;
    }
    if (mode === 'preset') {
      state.presetSend.enabled = !state.presetSend.enabled;
      ensurePresetSendItem();
      ctx.storage.scheduleLocalPrefsSave();
      ctx.scheduleRefresh();
    }
  }

  function autosizeExtensionTextarea(textarea) {
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.max(textarea.scrollHeight, 70)}px`;
  }

  function syncExtensionTextareaHeights() {
    win.requestAnimationFrame(() => {
      doc.querySelectorAll('#extension-panel textarea').forEach((textarea) => {
        autosizeExtensionTextarea(textarea);
      });
    });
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
        steady: autoSteady,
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
        steady: false,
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
        steady: false,
      },
    ];

    modeStates.forEach((entry) => {
      entry.tile.classList.toggle('is-open', entry.open);
      entry.tile.classList.toggle('is-enabled', entry.enabled);
      entry.tile.classList.toggle('is-suspended', entry.suspended);
      entry.tile.classList.toggle('is-steady-success', Boolean(entry.steady));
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

  function triggerPresetItemSend(item) {
    if (!item || !hasByteBackedValue(item.payload, item.payloadRawHex)) return;
    const hasExpectation = hasByteBackedValue(item.expected, item.expectedRawHex);
    const description = getPresetDescription(item);
    let txEvent = null;
    let txRawChunk = null;
    let expectationRegistered = false;
    const { payload, sendOptions } = getSendRecordPayloadArgs(item, 'payload', 'payloadRawHex');
    ctx.serial.sendPayload(payload, 'preset', sendOptions, {
      presetSend: true,
      presetDescription: description,
      presetStatus: hasExpectation ? 'waiting' : 'sent',
      presetHasExpectation: hasExpectation,
      onCapturedEvent: (evt, rawChunk) => {
        txEvent = evt;
        txRawChunk = rawChunk;
        if (hasExpectation) {
          registerPresetExpectation(item, txEvent, txRawChunk);
          expectationRegistered = true;
        }
      },
    }).then((success) => {
      if (!success) return;
      if (!expectationRegistered) {
        registerPresetExpectation(item, txEvent, txRawChunk);
      }
    });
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
      const val = (event.target.value || '').trim();
      item.shortcut = val.length > 0 ? val[0].toUpperCase() : '';
      event.target.value = item.shortcut;
      if (!state.presetSend.enabled) {
        state.presetSend.enabled = true;
        ctx.storage.scheduleLocalPrefsSave();
        ctx.scheduleRefresh();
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
      triggerPresetItemSend(item);
    }
  }

  scope.add(() => {
    stopAutoSendTimer();
    clearPresetExpectations();
    clearModePulse('auto');
    clearModePulse('condition');
    clearModePulse('preset');
  });

  return {
    textToRawHex,
    rawHexToText,
    getSendInputPlaceholder,
    getTextInputRawHex,
    getFieldDisplayForMode,
    getFieldPreservedRawAttrs,
    setFieldFromRawHex,
    convertFieldForMode,
    hasByteBackedValue,
    getSendPayloadArgs,
    getSendRecordPayloadArgs,
    getSendModePlaceholder,
    getSendDisplayBytes,
    formatSendBytesForMode,
    convertSendDisplayValue,
    normalizeSendContentForMode,
    normalizePersistedSendContent,
    normalizeHexInputElement,
    normalizeSendContentInputValue,
    getDefaultSendContent,
    getReceiveModePlaceholder,
    receiveModeToDisplayMode,
    convertReceiveDisplayValue,
    normalizeReceiveContentForMode,
    normalizePersistedReceiveContent,
    normalizeSnapshotReceiveContent,
    normalizeReceiveContentInputValue,
    getDefaultReceiveContent,
    captureReceiveContentInputsFromRefs,
    switchReceiveDisplayMode,
    syncSendInputModeUI,
    normalizeSendInputValue,
    captureSendDraftFromInput,
    captureSendContentInputsFromRefs,
    switchSendDisplayMode,
    captureSettingsInputsFromRefs,
    ensureAutoSendQueueItem,
    ensureConditionRuleItem,
    ensurePresetSendItem,
    renderAutoSendQueue,
    renderConditionRules,
    renderPresetSendList,
    renderSendConfigLists,
    beginReorderDrag,
    updateReorderDrag,
    finishReorderDrag,
    toggleSendModule,
    isAutoModeConstantLit,
    clearModePulse,
    pulseMode,
    isModePulsed,
    getModePulseTone,
    getSendExtensionHeightBounds,
    getCurrentSendExtensionHeight,
    updateSendExtensionHeight,
    isSendExtensionOpen,
    beginSendExtensionResize,
    updateSendExtensionResize,
    endSendExtensionResize,
    clearPresetExpectationTimeout,
    getPresetDescription,
    getConditionRuleDescription,
    setPresetExpectationLogState,
    removePresetExpectation,
    clearPresetExpectations,
    registerPresetExpectation,
    matchesConditionRule,
    matchesPresetExpectation,
    processConditionRules,
    processPresetExpectations,
    stopAutoSendTimer,
    startAutoSendTimer,
    syncAutoSendRuntime,
    updateAutoSendSettings,
    toggleSendModeEnabled,
    autosizeExtensionTextarea,
    syncExtensionTextareaHeights,
    renderExtensionPanel,
    renderExtensionButtons,
    triggerPresetItemSend,
    handleAutoQueueInput,
    handleAutoQueueClick,
    handleConditionRuleInput,
    handleConditionRuleClick,
    handlePresetItemInput,
    handlePresetItemClick,
  };
}
