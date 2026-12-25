/**
 * UI controller: theme synchronization, custom Select enhancement, layout management,
 * topbar menus, version modal, timeline picker/stats/bar, monitor terminal rendering,
 * dirty-render dispatcher, default initialization, and scoped event listener wiring.
 */

import {
  DOWNLOAD_HTML_FILENAME,
  MAX_LIVE_EVENT_TOTAL_CHARS,
  VERSION,
} from './constants.js';
import {
  bytesToHex,
  clamp,
  escapeHtml,
  formatDuration,
  formatHexInputDisplay,
  formatStamp,
  formatTimelineClock,
} from './encoding.js';
import { normalizeTextRule } from './parsers/text-parser.js';

export function createUiController(ctx) {
  const { state, refs, appEl, doc, win, scope, browserThemeQuery } = ctx;

  function resolveTheme(theme) {
    if (theme === 'system') return browserThemeQuery.matches ? 'dark' : 'light';
    return theme;
  }

  function applyTheme() {
    const resolved = resolveTheme(state.theme);
    appEl.classList.toggle('theme-dark', resolved === 'dark');
    if (!win.GitpolarAppearance) {
      doc.documentElement.classList.toggle('theme-dark', resolved === 'dark');
    }
    if (refs.themeGroup) {
      refs.themeGroup.classList.remove('pos-light', 'pos-dark');
      if (state.theme === 'light') refs.themeGroup.classList.add('pos-light');
      else if (state.theme === 'dark') refs.themeGroup.classList.add('pos-dark');
      refs.themeOpts.forEach((opt) => {
        opt.classList.toggle('is-active', opt.dataset.theme === state.theme);
      });
    }
  }

  function syncThemeFromBrowser() {
    if (state.theme === 'system') {
      applyTheme();
      ctx.charts.renderCharts();
    }
  }

  function handleThemeChange(theme, fromSite = false) {
    state.theme = theme;
    applyTheme();
    ctx.scheduleRefresh({ derived: true });
    ctx.charts.renderCharts();
    ctx.storage.scheduleLocalPrefsSave();
    if (!fromSite && win.GitpolarAppearance && ['light', 'dark', 'system'].includes(theme)) {
      win.GitpolarAppearance.save({ colorMode: theme }).catch(() => {});
    }
  }

  function toggleTheme() {
    const next = state.theme === 'system' ? 'light' : state.theme === 'light' ? 'dark' : 'system';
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
    doc.querySelectorAll('.custom-select.open').forEach((shell) => {
      if (exceptShell && shell === exceptShell) return;
      shell.classList.remove('open');
      const trigger = shell.querySelector('.custom-select-trigger');
      const menu = shell._customSelectMenu || shell.querySelector('.custom-select-menu');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      if (menu) menu.classList.remove('open');
    });
  }

  function disposeCustomSelects(root = doc) {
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
    const belowSpace = win.innerHeight - rect.bottom - viewportGap;
    const aboveSpace = rect.top - viewportGap;
    const preferTop = belowSpace < 180 && aboveSpace > belowSpace;
    const maxHeight = Math.max(120, Math.min(240, preferTop ? aboveSpace - offset : belowSpace - offset));
    const naturalHeight = menu.scrollHeight || 0;
    const menuHeight = Math.min(naturalHeight || maxHeight, maxHeight);
    const top = preferTop
      ? Math.max(viewportGap, rect.top - offset - menuHeight)
      : Math.min(win.innerHeight - viewportGap - menuHeight, rect.bottom + offset);
    menu.style.left = `${Math.round(rect.left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.width = `${Math.round(rect.width)}px`;
    menu.style.maxHeight = `${Math.round(maxHeight)}px`;
    menu.dataset.placement = preferTop ? 'top' : 'bottom';
  }

  function syncOpenCustomSelectMenus() {
    doc.querySelectorAll('.custom-select.open').forEach((shell) => {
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
    shell.classList.toggle('is-disabled', Boolean(select.disabled));
    trigger.disabled = Boolean(select.disabled);
    label.textContent = labelText;
    trigger.title = labelText;
    menu.innerHTML = '';
    Array.from(select.options).forEach((option, index) => {
      const item = doc.createElement('button');
      item.type = 'button';
      item.className = 'custom-select-option';
      if (option.selected) item.classList.add('active');
      item.disabled = Boolean(option.disabled);
      item.dataset.selectIndex = String(index);
      item.textContent = option.textContent;
      menu.appendChild(item);
    });
  }

  function toggleCustomSelect(shell) {
    const willOpen = !shell.classList.contains('open');
    closeBaudRateMenu();
    closeTimelinePicker();
    doc.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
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
      shell = doc.createElement('div');
      shell.className = 'custom-select';
      select.parentNode.insertBefore(shell, select);
      shell.appendChild(select);

      const trigger = doc.createElement('button');
      trigger.type = 'button';
      trigger.className = 'custom-select-trigger';
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.setAttribute('aria-expanded', 'false');

      const label = doc.createElement('span');
      label.className = 'custom-select-label';

      const caret = doc.createElement('span');
      caret.className = 'custom-select-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.textContent = '▾';

      const menu = doc.createElement('div');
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

  function syncCustomSelects(root = doc) {
    root.querySelectorAll('select').forEach((select) => {
      ensureCustomSelect(select);
    });
    disableSpellcheck(root);
  }

  function isCompactSingleViewport() {
    return win.innerWidth <= 720;
  }

  function closeBaudRateMenu() {
    refs.baudRateAnchor?.classList.remove('open');
    refs.baudRatePresetMenu?.classList.remove('open');
  }

  function toggleBaudRateMenu() {
    const willOpen = !refs.baudRatePresetMenu.classList.contains('open');
    closeTimelinePicker();
    closeCustomSelectMenus();
    doc.querySelectorAll('.floating-menu.open').forEach((menu) => {
      if (menu !== refs.baudRatePresetMenu) menu.classList.remove('open');
    });
    refs.baudRateAnchor.classList.toggle('open', willOpen);
    refs.baudRatePresetMenu.classList.toggle('open', willOpen);
  }

  function syncOverlayBackdropState() {
    const pickerOpen = refs.timelineRibbonShell?.classList.contains('picker-open');
    const systemMenuOpen = refs.systemMenu?.classList.contains('open');
    const showBackdrop = Boolean(state.ui.compactConfigOpen || pickerOpen || systemMenuOpen);
    appEl.classList.toggle('ui-backdrop-open', showBackdrop);
    refs.mobileConfigBackdrop.setAttribute('aria-hidden', showBackdrop ? 'false' : 'true');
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
      win.requestAnimationFrame(() => win.requestAnimationFrame(forceTerminalToLatest));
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
    ctx.storage.scheduleLocalPrefsSave();
  }

  function arrangeWorkspacePanels() {
    const {
      leftColumn,
      rightColumn,
      expandedLeftTop,
      configPanel,
      parserPanel,
      chartsPanel,
      monitorPanel,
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
        { transform: 'scale(1)' },
      ], { duration: 180, easing: 'ease-out' });
    }
    syncCompactLayoutState();
    ctx.charts.renderCharts();
    win.requestAnimationFrame(() => ctx.rx.refreshParserResultsExpansionAvailability());
  }

  function toggleLayoutMode() {
    state.layoutExpanded = !state.layoutExpanded;
    if (!state.ui.compactSingle) {
      state.ui.compactConfigOpen = false;
    }
    applyLayout();
    ctx.scheduleRefresh();
    ctx.storage.scheduleLocalPrefsSave();
  }

  function setAdvancedPanel() {
    refs.advancedPanel.classList.remove('hidden');
  }

  function updateParserModeUI() {
    refs.parserModeSwitch?.classList.toggle('parser-active', state.parserMode === 'binary');
    doc.querySelectorAll('[data-parser-mode]').forEach((btn) => {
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
      ctx.storage.setPendingUserConfigAction('');
    }
    doc.querySelectorAll('.floating-menu.open').forEach((menu) => {
      if (menu !== menuEl) menu.classList.remove('open');
    });
    menuEl.classList.toggle('open', willOpen);
    syncOverlayBackdropState();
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
    doc.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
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
    doc.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
    syncOverlayBackdropState();
    refs.versionModalClose?.focus();
  }

  function closeVersionModal() {
    refs.versionModalBackdrop?.classList.remove('open');
    refs.versionModalBackdrop?.setAttribute('aria-hidden', 'true');
  }

  function isLocalOfflineRuntime() {
    if (win.__STANDROBOT_OFFLINE_STANDALONE) return true;
    const host = win.location.hostname;
    return win.location.protocol === 'file:'
      || host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host === '[::1]';
  }

  function syncVersionHeroAction(localMode) {
    const action = refs.downloadLocalLinkHero;
    if (action) {
      action.textContent = '下载离线版到本地';
      action.setAttribute('href', win.location.protocol === 'file:' ? 'index.html' : '/serial/offline.html');
      action.setAttribute('download', DOWNLOAD_HTML_FILENAME);
      action.removeAttribute('target');
      action.removeAttribute('rel');
    }
    refs.versionHeroActionWrap?.classList.toggle('hidden', localMode);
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
      if (closedChartConfig) ctx.charts.scheduleChartPaint();
    }
    if (!target || (!target.closest('.chart-axis-binding-picker') && !target.closest('[data-chart-view-chip]'))) {
      state.ui.chartPickerOpenId = '';
      state.charts.forEach((chart) => ctx.charts.syncChartViewUi(chart));
    }
    if (target?.closest('.menu-anchor')) return;
    if (target?.closest('#timeline-ribbon-shell')) return;
    if (target?.closest('#baud-rate-anchor')) return;
    if (target?.closest('.custom-select')) return;
    if (!target?.closest('.menu-anchor')) {
      ctx.storage.setPendingUserConfigAction('');
    }
    doc.querySelectorAll('.floating-menu.open').forEach((menu) => menu.classList.remove('open'));
    refs.baudRateAnchor?.classList.remove('open');
    closeCustomSelectMenus();
    closeTimelinePicker();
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
        durationMs: timeline.durationMs,
      })),
    });
    if (refs.timelineSelect.value === value && state.ui.timelinePickerSignature === signature) {
      return;
    }
    state.ui.timelinePickerSignature = signature;
    refs.timelineSelect.innerHTML = '';
    const realtimeOption = doc.createElement('option');
    realtimeOption.value = 'realtime';
    realtimeOption.textContent = '实时模式';
    refs.timelineSelect.appendChild(realtimeOption);
    state.timelines.forEach((timeline) => {
      const option = doc.createElement('option');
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
      `,
    ].join('');
  }

  function renderStats() {
    const timeline = ctx.rx.getActiveTimeline();
    const isRealtime = !timeline;
    const timelineName = isRealtime ? '实时模式' : '回放模式';
    const activeRawChunks = ctx.rx.getActiveRawChunks();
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
    const timeline = ctx.rx.getActiveTimeline();
    const isRealtime = !timeline;
    const freezeAvailable = ctx.rx.isRealtimeFreezeAvailable();
    const isLiveFrozen = freezeAvailable && state.ui.liveFreezeMode !== 'none';
    const total = isRealtime ? Math.max(1, ctx.rx.getActiveRange().durationMs) : Math.max(1, timeline.durationMs);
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
      'conditionDescription',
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

  function isTerminalNearBottom() {
    const distance = refs.terminal.scrollHeight - refs.terminal.scrollTop - refs.terminal.clientHeight;
    return distance <= 20;
  }

  function renderTerminalJumpButton() {
    state.ui.terminalAtBottom = isTerminalNearBottom();
    refs.terminalJumpBtn.classList.toggle('visible', !state.ui.terminalAtBottom);
  }

  function forceTerminalToLatest() {
    state.ui.terminalAtBottom = true;
    refs.terminal.scrollTop = refs.terminal.scrollHeight;
    renderTerminalJumpButton();
  }

  function renderMonitor() {
    if (ctx.rx.shouldPreserveTerminalSelectionForMonitor()) {
      renderTerminalJumpButton();
      return;
    }
    const sourceEvents = ctx.rx.getActiveEvents();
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
          + String(stamp || '').length,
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
        ...(showTimestamps ? [] : ['no-stamp']),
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

  function renderDirty() {
    const dirty = state.ui.dirty;
    if (dirty.status) {
      ctx.serial.updateSerialStatus();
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
      ctx.rx.deriveData();
      ctx.rx.renderDerivedViews();
      dirty.derived = false;
    }
    if (dirty.monitor) {
      renderMonitor();
      dirty.monitor = false;
    }
    if (dirty.extensionButtons) {
      ctx.send.renderExtensionButtons();
      dirty.extensionButtons = false;
    }
    if (dirty.extensionPanel) {
      ctx.send.renderExtensionPanel();
      dirty.extensionPanel = false;
    }
    if (dirty.extensionHeights) {
      ctx.send.syncExtensionTextareaHeights();
      dirty.extensionHeights = false;
    }
    if (dirty.charts) {
      ctx.charts.renderCharts();
      dirty.charts = false;
    }
  }

  function attachEventListeners() {
    if (typeof browserThemeQuery.addEventListener === 'function') {
      scope.on(browserThemeQuery, 'change', syncThemeFromBrowser);
    } else if (typeof browserThemeQuery.addListener === 'function') {
      browserThemeQuery.addListener(syncThemeFromBrowser);
      scope.add(() => browserThemeQuery.removeListener?.(syncThemeFromBrowser));
    }

    scope.on(win, 'gitpolar:appearance', (event) => {
      const nextMode = event?.detail?.colorMode;
      if (nextMode && ['light', 'dark', 'system'].includes(nextMode) && nextMode !== state.theme) {
        handleThemeChange(nextMode, true);
      }
    });

    refs.themeOpts.forEach((opt) => {
      opt.addEventListener('click', () => {
        handleThemeChange(opt.dataset.theme);
      });
    });
    refs.systemMenuBtn.addEventListener('click', () => toggleMenu(refs.systemMenu));
    refs.downloadLocalLink?.addEventListener('click', (event) => ctx.storage.downloadLocalIndexHtml(event));
    refs.downloadLocalLinkHero?.addEventListener('click', (event) => ctx.storage.handleVersionHeroAction(event));
    refs.versionInfoBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      openVersionModal();
    });
    refs.versionModalClose?.addEventListener('click', closeVersionModal);
    refs.versionModalBackdrop?.addEventListener('click', (event) => {
      if (event.target === refs.versionModalBackdrop) closeVersionModal();
    });

    scope.on(doc, 'keydown', (event) => {
      if (event.key === 'Escape') closeVersionModal();
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        const tag = event.target?.tagName || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (event.target?.isContentEditable) return;
        const key = event.key.toUpperCase();
        const shortcuts = state.presetSend.items.filter((item) => item.shortcut && item.shortcut.toUpperCase() === key);
        if (!state.presetSend.enabled) return;
        if (shortcuts.length === 1) {
          const item = shortcuts[0];
          if (ctx.send.hasByteBackedValue(item.payload, item.payloadRawHex)) {
            event.preventDefault();
            if (doc.activeElement && typeof doc.activeElement.blur === 'function') {
              doc.activeElement.blur();
            }
            ctx.send.triggerPresetItemSend(item);
          }
        }
      }
    });

    scope.on(doc, 'click', closeMenus);
    scope.on(doc, 'pointerdown', ctx.send.beginReorderDrag);
    scope.on(doc, 'pointermove', ctx.send.updateReorderDrag);
    scope.on(doc, 'pointerup', ctx.send.finishReorderDrag);
    scope.on(doc, 'pointercancel', ctx.send.finishReorderDrag);

    refs.connectBtn.addEventListener('click', () => {
      if (!state.serial.supported && ctx.online?.onUnsupportedConnect?.()) {
        return;
      }
      if (state.serial.disconnecting) {
        return;
      }
      if (!state.serial.connected && state.serial.reconnectPhase === 'trying') {
        ctx.serial.cancelReconnectState({ clearPortHint: true, keepReleaseState: false });
      }
      if (state.serial.connected) {
        ctx.serial.disconnectSerial('manual');
        return;
      }
      ctx.serial.connectSerial('manual');
    });

    refs.autoReconnect.addEventListener('change', () => {
      state.settings.autoReconnect = refs.autoReconnect.checked;
      if (!state.settings.autoReconnect && !state.serial.connected && state.serial.reconnectPhase === 'trying') {
        ctx.serial.cancelReconnectState({ keepReleaseState: Boolean(state.serial.blurReleaseActive) });
      }
    });
    refs.baudRate.addEventListener('input', () => {
      ctx.serial.scheduleSerialOpenOptionsApply('baud-rate-input');
    });
    refs.baudRate.addEventListener('change', () => {
      ctx.serial.scheduleSerialOpenOptionsApply('baud-rate-change', { immediate: true });
    });
    refs.baudRate.addEventListener('blur', () => {
      ctx.serial.scheduleSerialOpenOptionsApply('baud-rate-blur', { immediate: true });
    });
    refs.baudRatePresetBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleBaudRateMenu();
    });
    refs.baudRatePresetMenu.addEventListener('click', (event) => {
      const option = event.target.closest('[data-baud-value]');
      if (!option) return;
      refs.baudRate.value = option.dataset.baudValue;
      ctx.serial.scheduleSerialOpenOptionsApply('baud-rate-preset', { immediate: true });
      closeBaudRateMenu();
    });
    [refs.dataBits, refs.stopBits, refs.parity].forEach((select) => {
      select.addEventListener('change', () => {
        ctx.serial.scheduleSerialOpenOptionsApply('serial-framing-change', { immediate: true });
      });
    });
    refs.flowControl.addEventListener('change', () => {
      ctx.serial.scheduleSerialOpenOptionsApply('flow-control-apply', { immediate: true });
    });
    refs.onlyUsbCom?.addEventListener('change', () => {
      state.settings.onlyUsbCom = Boolean(refs.onlyUsbCom.checked);
      ctx.storage.scheduleLocalPrefsSave();
    });
    refs.releaseOnBlur.addEventListener('change', () => {
      state.settings.releaseSignalsOnBlur = refs.releaseOnBlur.checked;
      if (refs.releaseOnBlur.checked) {
        state.settings.autoReconnect = true;
        refs.autoReconnect.checked = true;
      }
      ctx.serial.updateSignalControlsUI();
      ctx.serial.updateSerialStatus();
      ctx.serial.applySerialSignalOutputs();
    });
    refs.signalDtr.addEventListener('change', () => {
      state.settings.signalDtr = refs.signalDtr.checked;
      ctx.serial.updateSignalControlsUI();
      ctx.serial.applySerialSignalOutputs();
    });
    refs.signalRts.addEventListener('change', () => {
      state.settings.signalRts = refs.signalRts.checked;
      ctx.serial.updateSignalControlsUI();
      ctx.serial.applySerialSignalOutputs();
    });
    refs.signalBreak.addEventListener('change', () => {
      state.settings.signalBreak = refs.signalBreak.checked;
      ctx.serial.updateSignalControlsUI();
      ctx.serial.applySerialSignalOutputs();
    });
    refs.rxDisplayMode.addEventListener('change', () => {
      ctx.send.switchReceiveDisplayMode(refs.rxDisplayMode.checked ? 'hex' : 'text');
    });
    refs.textEncoding.addEventListener('change', () => {
      state.settings.textEncoding = refs.textEncoding.value;
      ctx.rx.reapplyLiveTextEncoding();
    });
    refs.appendTimestamp.addEventListener('change', () => {
      state.settings.appendTimestamp = refs.appendTimestamp.checked;
      ctx.scheduleRefresh();
    });
    refs.sendMode.addEventListener('change', () => {
      ctx.send.switchSendDisplayMode(refs.sendMode.checked ? 'hex' : 'ascii');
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

    scope.on(win, 'resize', () => {
      syncCompactLayoutState();
      ctx.send.updateSendExtensionHeight();
      win.requestAnimationFrame(() => ctx.charts.renderCharts(true));
      ctx.scheduleRefresh({ derived: true });
      win.requestAnimationFrame(() => ctx.rx.refreshParserResultsExpansionAvailability());
      renderTerminalJumpButton();
      syncOpenCustomSelectMenus();
      ctx.charts.positionActiveChartBindingPicker();
    });
    scope.on(doc, 'scroll', (event) => {
      if (event.target instanceof Element && event.target.closest('.chart-axis-binding-picker')) {
        return;
      }
      syncOpenCustomSelectMenus();
      ctx.charts.positionActiveChartBindingPicker();
    }, true);
    scope.on(win, 'blur', async () => {
      state.ui.windowFocused = false;
      if (state.settings.releaseSignalsOnBlur && state.serial.connected) {
        await ctx.serial.disconnectForBlurRelease();
        return;
      }
      if (state.settings.releaseSignalsOnBlur && !state.serial.connected && state.serial.reconnectPhase === 'trying') {
        ctx.serial.enterBlurReconnectWait(state.serial.blurReleaseElapsedMs);
        return;
      }
      ctx.serial.updateSerialStatus();
      ctx.serial.applySerialSignalOutputs();
    });
    scope.on(win, 'focus', async () => {
      state.ui.windowFocused = true;
      if (state.serial.blurReleaseActive && !state.serial.connected) {
        ctx.serial.scheduleReconnect('blur-release');
        return;
      }
      ctx.serial.updateSerialStatus();
      ctx.serial.applySerialSignalOutputs();
    });
    scope.on(doc, 'visibilitychange', async () => {
      state.ui.windowFocused = doc.visibilityState === 'visible' && doc.hasFocus();
      if (doc.visibilityState === 'hidden') {
        if (state.settings.releaseSignalsOnBlur && state.serial.connected) {
          await ctx.serial.disconnectForBlurRelease();
          return;
        }
        if (state.settings.releaseSignalsOnBlur && !state.serial.connected && state.serial.reconnectPhase === 'trying') {
          ctx.serial.enterBlurReconnectWait(state.serial.blurReleaseElapsedMs);
          return;
        }
      } else if (doc.visibilityState === 'visible' && state.serial.blurReleaseActive && state.ui.windowFocused) {
        ctx.serial.scheduleReconnect('blur-release');
        return;
      }
      ctx.serial.updateSerialStatus();
      ctx.serial.applySerialSignalOutputs();
    });

    refs.stopRecordBtn.addEventListener('click', () => ctx.rx.toggleRecording());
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
      ctx.rx.clearRealtimeFreezeHover(true);
    });
    refs.timelineFreezeBtn?.addEventListener('mouseenter', () => {
      if (ctx.rx.isRealtimeFreezeAvailable()) {
        ctx.rx.setRealtimeFreezeHover(true);
      }
    });
    refs.timelineFreezeBtn?.addEventListener('mouseleave', () => {
      ctx.rx.clearRealtimeFreezeHover(true);
    });
    refs.timelineFreezeBtn?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      ctx.rx.toggleRealtimeFreezeLock();
    });
    refs.timelineRibbonShell.addEventListener('click', (event) => {
      if (event.target.closest('#stop-record-btn')) return;
      if (event.target.closest('#timeline-slider')) return;
      if (event.target.closest('#timeline-picker-btn')) return;
      if (event.target.closest('#timeline-freeze-btn')) return;
      if (event.target.closest('#timeline-picker-panel')) return;
      if (ctx.rx.getActiveTimeline() && !state.playback.playing && ctx.rx.hasTerminalTextSelection()) return;
      if (refs.timelineRibbonShell.classList.contains('picker-open')) {
        closeTimelinePicker();
      } else {
        toggleTimelinePicker();
      }
    });
    refs.timelineSelect.addEventListener('change', (event) => ctx.rx.setActiveTimeline(event.target.value));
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
        ctx.storage.exportAnalysisResults(analysisFormatButton.dataset.analysisFormat, timeline || null);
        return;
      }
      const exportFormatButton = event.target.closest('[data-export-format]');
      if (exportFormatButton) {
        const timeline = state.timelines.find((entry) => entry.id === exportFormatButton.dataset.exportFor);
        state.ui.timelineExportOpenId = null;
        renderTimelineSelect();
        ctx.storage.exportTimeline(exportFormatButton.dataset.exportFormat, timeline || null);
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
      ctx.rx.setActiveTimeline(nextId);
    });
    refs.timelineSlider.addEventListener('input', (event) => {
      const timeline = ctx.rx.getActiveTimeline();
      if (!timeline) return;
      state.playback.playing = false;
      state.playback.positionMs = timeline.durationMs * (Number(event.target.value) / 1000);
      ctx.scheduleRefresh();
    });
    refs.timelineFileInput.addEventListener('change', (event) => ctx.storage.importTimelineFromFile(event.target.files?.[0]));

    refs.protocolMode.addEventListener('change', () => {
      state.parserMode = refs.protocolMode.value;
      state.charts.forEach((chart) => { chart.bindings = []; });
      ctx.invalidateDerivedCaches();
      updateParserModeUI();
      ctx.storage.scheduleLocalPrefsSave();
      ctx.scheduleRefresh();
    });
    refs.robotAngleUnit.addEventListener('change', () => {
      state.parser.robotUnit = refs.robotAngleUnit.value;
      ctx.storage.scheduleLocalPrefsSave();
      ctx.scheduleRefresh({ derived: true });
    });
    doc.querySelectorAll('[data-parser-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.parserMode = btn.dataset.parserMode;
        ctx.invalidateDerivedCaches();
        updateParserModeUI();
        ctx.scheduleRefresh();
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
        try { el.setSelectionRange(nextCaret, nextCaret); } catch {}
      }
      state.parser.textRule = cleanedValue;
      ctx.invalidateDerivedCaches();
      ctx.rx.renderTextRuleOverlay();
      ctx.scheduleRefresh();
    });
    refs.textParseRule.addEventListener('scroll', () => ctx.rx.renderTextRuleOverlay());
    refs.applyRecommendedRuleBtn.addEventListener('mouseenter', () => {
      if (!state.derived.recommendedRule) return;
      state.ui.textRuleGhostVisible = true;
      ctx.rx.renderTextRuleOverlay();
    });
    refs.applyRecommendedRuleBtn.addEventListener('mouseleave', () => {
      if (!state.ui.textRuleGhostVisible) return;
      state.ui.textRuleGhostVisible = false;
      ctx.rx.renderTextRuleOverlay();
    });
    refs.applyRecommendedRuleBtn.addEventListener('focus', () => {
      if (!state.derived.recommendedRule) return;
      state.ui.textRuleGhostVisible = true;
      ctx.rx.renderTextRuleOverlay();
    });
    refs.applyRecommendedRuleBtn.addEventListener('blur', () => {
      if (!state.ui.textRuleGhostVisible) return;
      state.ui.textRuleGhostVisible = false;
      ctx.rx.renderTextRuleOverlay();
    });
    refs.addBinaryRowBtn.addEventListener('click', () => {
      state.parser.binarySchema.push(ctx.rx.createBinarySchemaRow('data'));
      ctx.rx.scheduleBinarySchemaReparse(true);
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
      ctx.rx.scheduleBinarySchemaReparse(false);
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
          ctx.rx.updateBinaryRowAutoName(row);
        }
        ctx.rx.scheduleBinarySchemaReparse(true);
        return;
      }
      if (event.target.matches('[data-binary-type]')) {
        row.dataType = event.target.value;
        if (row.nameAuto || !String(row.name || '').trim()) {
          ctx.rx.updateBinaryRowAutoName(row, rowEl);
        }
        ctx.rx.scheduleBinarySchemaReparse(false);
      }
    });
    refs.binarySchemaList.addEventListener('click', (event) => {
      const removeBtn = event.target.closest('[data-remove-binary-row]');
      if (!removeBtn) return;
      const rowEl = event.target.closest('[data-binary-row-id]');
      if (!rowEl) return;
      state.parser.binarySchema = state.parser.binarySchema.filter((entry) => entry.id !== rowEl.dataset.binaryRowId);
      ctx.rx.ensureBinarySchemaRow();
      ctx.rx.scheduleBinarySchemaReparse(true);
    });
    refs.copyUserConfigBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      ctx.storage.copyUserConfig().catch((error) => ctx.toast('复制失败', error.message || '当前无法访问剪贴板。', 'warn'));
    });
    refs.pasteUserConfigBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      ctx.storage.setPendingUserConfigAction('paste');
    });
    refs.resetUserConfigBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      ctx.storage.setPendingUserConfigAction('reset');
    });
    refs.cancelUserConfigBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      ctx.storage.setPendingUserConfigAction('');
    });
    refs.confirmUserConfigBtn?.addEventListener('click', (event) => {
      event.stopPropagation();
      const action = state.ui.pendingConfigAction;
      ctx.storage.setPendingUserConfigAction('');
      if (action === 'paste') {
        ctx.storage.pasteUserConfig();
        return;
      }
      if (action === 'reset') {
        ctx.storage.resetUserConfigToDefaults().catch((error) => {
          console.warn('reset user config failed', error);
          ctx.toast('还原失败', error.message || '无法恢复默认配置。', 'error');
        });
      }
    });
    refs.applyRecommendedRuleBtn.addEventListener('click', () => ctx.rx.applyRecommendedRule());
    refs.toggleParserResultsBtn?.addEventListener('click', () => {
      ctx.rx.refreshParserResultsExpansionAvailability();
      if (!state.ui.parserResultsCanExpand) return;
      state.ui.parserResultsExpanded = !state.ui.parserResultsExpanded;
      ctx.rx.syncParserResultsExpandedUI();
      ctx.storage.scheduleLocalPrefsSave();
    });

    refs.addTimeChartBtn.addEventListener('click', () => {
      state.charts.push(ctx.charts.createChart('time'));
      ctx.charts.renderCharts(true);
    });
    refs.addFftChartBtn.addEventListener('click', () => {
      state.charts.push(ctx.charts.createChart('fft'));
      ctx.charts.renderCharts(true);
    });
    refs.addBarChartBtn.addEventListener('click', () => {
      state.charts.push(ctx.charts.createChart('bar'));
      ctx.charts.renderCharts(true);
    });
    refs.clearChartsBtn.addEventListener('click', () => {
      ctx.rx.clearRealtimeHistoryData();
    });
    refs.chartList.addEventListener('toggle', (event) => {
      if (!(event.target instanceof Element) || !event.target.matches('[data-scope-channel-panel]')) return;
      const chart = ctx.charts.findChartFromEvent(event.target);
      if (chart) chart.channelPickerOpen = event.target.open;
    }, true);
    refs.chartList.addEventListener('input', (event) => {
      ctx.charts.handleChartInput(event);
      ctx.storage.scheduleLocalPrefsSave();
    });
    refs.chartList.addEventListener('click', (event) => {
      if (event.target.closest('.chart-toolbar') || event.target.closest('.chart-order-tools') || event.target.closest('.chart-axis-binding-picker')) {
        event.stopPropagation();
      }
      ctx.charts.handleChartClick(event);
      ctx.storage.scheduleLocalPrefsSave();
    });
    refs.chartList.addEventListener('change', (event) => {
      ctx.charts.handleChartInput(event);
      ctx.storage.scheduleLocalPrefsSave();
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
      const nextWithinBand = nextIsElement && ctx.charts.isPointerInsideChartOrderRegion(panel, event.clientX, event.clientY);
      // 指针离开了本图框（含移出窗口、移到别的图框）：无条件收起
      if (!nextInsidePanel) {
        panel.classList.remove('order-tools-open');
        return;
      }
      // 指针仍在本图框内：只停在“关闭”/排序按钮或其过渡带时才保持展开
      if (panel.classList.contains('order-tools-open') && !nextOverRegion && !nextWithinBand) {
        panel.classList.remove('order-tools-open');
      }
    });
    refs.chartList.addEventListener('mousedown', (event) => {
      if (event.target.closest('.chart-toolbar') || event.target.closest('.chart-order-tools') || event.target.closest('.chart-axis-binding-picker')) {
        event.stopPropagation();
        return;
      }
      ctx.charts.handleChartPointerDown(event);
    });
    refs.chartList.addEventListener('mousemove', ctx.charts.handleChartPointerMove);
    refs.chartList.addEventListener('wheel', ctx.charts.handleChartWheel, { passive: false });
    refs.chartList.addEventListener('scroll', ctx.charts.positionActiveChartBindingPicker, { passive: true });
    scope.on(win, 'mousemove', ctx.charts.handleChartPointerMove);
    scope.on(win, 'mouseup', ctx.charts.handleChartPointerUp);
    refs.rightColumn?.addEventListener('scroll', () => {
      ctx.charts.positionActiveChartBindingPicker();
    }, { passive: true });

    refs.clearLiveLogBtn.addEventListener('click', () => {
      ctx.rx.clearRealtimeHistoryData();
    });
    refs.terminalJumpBtn.addEventListener('click', () => {
      forceTerminalToLatest();
    });
    refs.terminal.addEventListener('scroll', renderTerminalJumpButton);
    refs.sendResizeHandle?.addEventListener('pointerdown', ctx.send.beginSendExtensionResize);
    scope.on(win, 'pointermove', ctx.send.updateSendExtensionResize);
    scope.on(win, 'pointerup', ctx.send.endSendExtensionResize);
    scope.on(win, 'pointercancel', ctx.send.endSendExtensionResize);
    refs.sendResizeHandle?.addEventListener('lostpointercapture', (event) => {
      if (state.ui.sendExtensionResize?.pointerId === event.pointerId) {
        state.ui.sendExtensionResize = null;
        appEl.classList.remove('send-extension-resizing');
        ctx.storage.scheduleLocalPrefsSave();
      }
    });

    refs.sendNowBtn.addEventListener('click', async () => {
      ctx.send.captureSendDraftFromInput();
      const displayValue = state.settings.sendMode === 'hex'
        ? formatHexInputDisplay(state.sendDraft.hex)
        : refs.sendInput.value;
      if (!ctx.send.hasByteBackedValue(displayValue, state.sendDraft.hex)) return;
      const { payload, sendOptions } = ctx.send.getSendPayloadArgs(displayValue, state.sendDraft.hex);
      const success = await ctx.serial.sendPayload(payload, 'manual', sendOptions);
      if (success) {
        ctx.send.syncSendInputModeUI();
      }
    });
    refs.sendInput.addEventListener('input', () => {
      ctx.send.normalizeSendInputValue();
    });

    refs.toggleAutoSendBtn.addEventListener('click', () => ctx.send.toggleSendModule('auto'));
    refs.toggleAutoSendEnableBtn.addEventListener('click', () => ctx.send.toggleSendModeEnabled('auto'));
    refs.autoSendSwitch.addEventListener('click', () => ctx.send.toggleSendModeEnabled('auto'));
    refs.toggleConditionSendBtn.addEventListener('click', () => ctx.send.toggleSendModule('condition'));
    refs.toggleConditionSendEnableBtn.addEventListener('click', () => ctx.send.toggleSendModeEnabled('condition'));
    refs.conditionSendSwitch.addEventListener('click', () => ctx.send.toggleSendModeEnabled('condition'));
    refs.togglePresetSendBtn.addEventListener('click', () => ctx.send.toggleSendModule('preset'));
    refs.togglePresetSendEnableBtn?.addEventListener('click', () => ctx.send.toggleSendModeEnabled('preset'));
    refs.presetSendSwitch?.addEventListener('click', () => ctx.send.toggleSendModeEnabled('preset'));

    refs.autoSendInterval.addEventListener('input', () => ctx.send.updateAutoSendSettings(false));
    refs.autoSendInterval.addEventListener('blur', () => ctx.send.updateAutoSendSettings(true));
    refs.addAutoItemBtn.addEventListener('click', () => {
      state.autoSend.queue.push({ id: ctx.uid('queue'), enabled: true, payload: '' });
      ctx.send.renderSendConfigLists('auto');
    });
    refs.autoSendQueue.addEventListener('input', ctx.send.handleAutoQueueInput);
    refs.autoSendQueue.addEventListener('change', ctx.send.handleAutoQueueInput);
    refs.autoSendQueue.addEventListener('click', ctx.send.handleAutoQueueClick);

    refs.addConditionRuleBtn.addEventListener('click', () => {
      state.conditionSend.rules.push({ id: ctx.uid('rule'), enabled: true, pattern: '', response: '' });
      ctx.send.renderSendConfigLists('condition');
    });
    refs.conditionRuleList.addEventListener('input', ctx.send.handleConditionRuleInput);
    refs.conditionRuleList.addEventListener('change', ctx.send.handleConditionRuleInput);
    refs.conditionRuleList.addEventListener('click', ctx.send.handleConditionRuleClick);

    refs.addPresetItemBtn.addEventListener('click', () => {
      state.presetSend.items.push({ id: ctx.uid('queue'), enabled: true, payload: '', expected: '', description: '', shortcut: '' });
      ctx.send.renderSendConfigLists('preset');
    });
    refs.presetSendList.addEventListener('input', ctx.send.handlePresetItemInput);
    refs.presetSendList.addEventListener('change', ctx.send.handlePresetItemInput);
    refs.presetSendList.addEventListener('click', ctx.send.handlePresetItemClick);
    refs.presetSendList.addEventListener('focusin', (event) => {
      if (event.target.hasAttribute('data-preset-shortcut')) {
        scope.setTimeout(() => { event.target.select(); }, 0);
      }
    });

    ['input', 'change', 'click'].forEach((type) => {
      scope.on(doc, type, (event) => {
        if (ctx.storage.shouldPersistAfterEvent(event)) {
          ctx.storage.scheduleLocalPrefsSave();
        }
      });
    });

    if (win.navigator.serial?.addEventListener) {
      scope.on(win.navigator.serial, 'disconnect', async (event) => {
        const port = event?.target || event?.port || null;
        if (port && state.serial.portHint && port === state.serial.portHint) {
          state.serial.reconnectCandidate = null;
        }
        if (state.serial.connected) {
          await ctx.serial.disconnectSerial('lost');
        }
      });
      scope.on(win.navigator.serial, 'connect', (event) => {
        const port = event?.target || event?.port || null;
        if (port) {
          state.serial.reconnectCandidate = port;
          if (!state.serial.portInfoHint) ctx.serial.cachePortInfoHint(port);
        }
        if (!state.serial.connected && (state.serial.portHint || state.serial.reconnectCandidate) && !state.serial.blurReleaseActive) {
          state.serial.reconnectPending = true;
          ctx.serial.scheduleReconnect('auto');
        }
      });
    }
  }

  function initializeDefaults() {
    try { win.localStorage.removeItem('wsl-layout'); } catch {}
    const savedPrefs = ctx.storage.readLocalPrefs();
    ctx.storage.applyLocalPrefsSnapshot(savedPrefs);
    if (win.GitpolarAppearance?.current?.colorMode) {
      state.theme = win.GitpolarAppearance.current.colorMode;
    }
    // Open the adapted application on its IMU workspace, including users upgrading from the generic tool.
    if (savedPrefs?.robotWorkspaceVersion !== 1) {
      state.parserMode = 'robot';
      state.layoutExpanded = true;
      ctx.invalidateDerivedCaches();
    }
    if (!state.charts.length) {
      const chart = ctx.charts.createChart('time');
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
    ctx.send.syncSendInputModeUI();
    refs.newlineMode.value = state.settings.newlineMode;
    refs.appendNewline.checked = state.settings.appendNewline;
    refs.autoSendInterval.value = String(state.autoSend.intervalMs);
    refs.textParseRule.value = state.parser.textRule;
    ctx.rx.ensureBinarySchemaRow();
    ctx.rx.renderBinarySchemaTable();
    refs.stopRecordBtn.textContent = 'REC';
    refs.stopRecordBtn.title = '开始录制';

    if (state.autoSend.queue.length === 0) {
      state.autoSend.queue.push({ id: ctx.uid('queue'), enabled: true, payload: ctx.send.getDefaultSendContent('PING') });
    }
    if (state.conditionSend.rules.length === 0) {
      state.conditionSend.rules.push({
        id: ctx.uid('rule'),
        enabled: true,
        pattern: ctx.send.getDefaultReceiveContent('OK'),
        response: ctx.send.getDefaultSendContent('ACK'),
      });
    }
    if (state.presetSend.items.length === 0) {
      state.presetSend.items.push({
        id: ctx.uid('queue'),
        enabled: true,
        payload: ctx.send.getDefaultSendContent('PING'),
        expected: ctx.send.getDefaultReceiveContent('PONG'),
        description: '',
      });
    }
    state.ui.windowFocused = doc.visibilityState === 'visible' && doc.hasFocus();
    syncVersionDisplay();
    ctx.storage.syncUserConfigMenuUi();
    applyTheme();
    applyLayout(false);
    setAdvancedPanel();
    ctx.serial.updateSignalControlsUI();
    updateParserModeUI();
    ctx.send.renderExtensionButtons();
    ctx.ensureUiClockTimer();
    ctx.send.renderSendConfigLists('all');
    ctx.markUiDirty();
    renderDirty();
    ctx.send.syncAutoSendRuntime();
    syncCustomSelects(appEl);
    disableSpellcheck(appEl);
    ctx.rx.addInitialWebSerialStatusLog();
    win.requestAnimationFrame(() => {
      appEl.classList.remove(
        'send-extension-restoring',
        'send-auto-restoring',
        'send-condition-restoring',
        'send-preset-restoring',
      );
    });
    win.requestAnimationFrame(() => win.requestAnimationFrame(forceTerminalToLatest));
  }

  return {
    resolveTheme,
    applyTheme,
    syncThemeFromBrowser,
    handleThemeChange,
    toggleTheme,
    shouldEnhanceSelect,
    closeCustomSelectMenus,
    disposeCustomSelects,
    getCustomSelectMenu,
    positionCustomSelectMenu,
    syncOpenCustomSelectMenus,
    syncCustomSelectShell,
    toggleCustomSelect,
    ensureCustomSelect,
    disableSpellcheck,
    syncCustomSelects,
    isCompactSingleViewport,
    closeBaudRateMenu,
    toggleBaudRateMenu,
    syncOverlayBackdropState,
    syncCompactLayoutState,
    setCompactConfigOpen,
    toggleSidebarCollapse,
    arrangeWorkspacePanels,
    applyLayout,
    toggleLayoutMode,
    setAdvancedPanel,
    updateParserModeUI,
    toggleMenu,
    closeTimelinePicker,
    toggleTimelinePicker,
    openVersionModal,
    closeVersionModal,
    isLocalOfflineRuntime,
    syncVersionHeroAction,
    syncVersionDisplay,
    closeMenus,
    renderTimelineSelect,
    renderStats,
    renderTimelineBar,
    copyMonitorTagMetadata,
    getPresetMonitorStatus,
    getPresetMonitorTag,
    getConditionMonitorTag,
    getMonitorInlineTags,
    isTerminalNearBottom,
    renderTerminalJumpButton,
    forceTerminalToLatest,
    renderMonitor,
    renderDirty,
    attachEventListeners,
    initializeDefaults,
  };
}
