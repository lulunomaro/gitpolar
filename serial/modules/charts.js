/**
 * Time-domain oscilloscope, Radix-2 FFT spectrum analyzer, bar chart,
 * axis drag/zoom/wheel interaction, cursor readouts, and channel management.
 */

import {
  CHART_COLORS,
  CHART_COLOR_NAMES,
  CHART_ZOOM_MAX,
  CHART_ZOOM_MIN,
  ROBOT_IMU_LABELS,
} from './constants.js';
import { clamp, escapeHtml } from './encoding.js';
import { getRobotChartGroupHint, renderRobotChartGroups } from './parsers/robot-protocol.js';

export function reverseBits(value, bitCount) {
  let result = 0;
  for (let i = 0; i < bitCount; i += 1) {
    result = (result << 1) | ((value >> i) & 1);
  }
  return result;
}

export function nextPowerOfTwo(value) {
  let size = 1;
  const target = Math.max(2, Math.floor(value));
  while (size < target) size <<= 1;
  return size;
}

export function normalizeFftSize(value) {
  return nextPowerOfTwo(clamp(Number(value) || 4096, 16, 32768));
}

export function computeSpectrum(samples, sampleRateHz = 1, options = {}) {
  const source = (Array.isArray(samples) ? samples : Array.from(samples || [])).slice(-32768);
  if (source.length < 4 || !(sampleRateHz > 0) || !source.every(Number.isFinite)) return [];
  const n = nextPowerOfTwo(source.length);
  const bits = Math.round(Math.log2(n));
  const real = new Float64Array(n);
  const imag = new Float64Array(n);
  const mean = options.removeDc === false ? 0 : source.reduce((sum, value) => sum + value, 0) / source.length;
  let windowGain = 0;

  for (let i = 0; i < source.length; i += 1) {
    const windowFactor = options.windowFunction === 'rect'
      ? 1
      : 0.5 * (1 - Math.cos((2 * Math.PI * i) / source.length));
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

export function clampChartViewValue(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return clamp(numeric, min, max);
}

export function getViewRange(
  baseMin,
  baseMax,
  zoom,
  offset,
  clampMin = null,
  clampMax = null,
  zoomMin = CHART_ZOOM_MIN,
  zoomMax = CHART_ZOOM_MAX,
) {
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
    range: visibleRange,
  };
}

export function getAnchoredPositiveRange(baseMax, zoom, zoomMin = CHART_ZOOM_MIN, zoomMax = CHART_ZOOM_MAX) {
  const safeBaseMax = Math.max(1e-6, Number.isFinite(baseMax) ? baseMax : 1);
  const safeZoom = clampChartViewValue(zoom, zoomMin, zoomMax, 1);
  const visibleMax = Math.max(1e-6, safeBaseMax / safeZoom);
  return {
    min: 0,
    max: visibleMax,
    range: visibleMax,
  };
}

export function formatAxisValue(value) {
  if (!Number.isFinite(value)) return '-';
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toFixed(0);
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 10) return value.toFixed(2);
  if (abs >= 1) return value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

export function formatRelativeSeconds(value, anchorMs) {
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

export function getNiceTickStep(range, maxTicks) {
  const rough = Math.max(1e-9, range) / Math.max(2, maxTicks);
  const power = 10 ** Math.floor(Math.log10(rough));
  const normalized = rough / power;
  if (normalized <= 1) return power;
  if (normalized <= 2) return 2 * power;
  if (normalized <= 5) return 5 * power;
  return 10 * power;
}

export function buildAxisTicks(min, max, pixelSpan, targetPx = 72) {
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

export function sliceSeriesWithNeighbors(points, getX, min, max) {
  if (!Array.isArray(points) || !points.length) return [];
  let left = 0;
  let right = points.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (getX(points[mid]) < min) left = mid + 1;
    else right = mid;
  }
  const start = Math.max(0, left - 1);
  right = points.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (getX(points[mid]) <= max) left = mid + 1;
    else right = mid;
  }
  return points.slice(start, Math.min(points.length, left + 1));
}

export function formatScopeTimeTick(value, spanMs) {
  const digits = clamp(Math.ceil(-Math.log10(Math.max(1e-9, spanMs / 10000))) + 1, 0, 6);
  const seconds = value / 1000;
  return `${Number(seconds.toFixed(digits)).toString()}s`;
}

export function getSeriesExtents(points, getValue) {
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    const value = getValue(point);
    if (Number.isFinite(value)) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return { min, max };
}

export function nearestScopePoint(points, x, getX) {
  if (!points.length) return null;
  let left = 0;
  let right = points.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (getX(points[mid]) < x) left = mid + 1;
    else right = mid;
  }
  const after = points[Math.min(left, points.length - 1)];
  const before = points[Math.max(0, left - 1)];
  return Math.abs(getX(before) - x) <= Math.abs(getX(after) - x) ? before : after;
}

export function samplePixelPath(points, maxPoints) {
  if (!Array.isArray(points)) return [];
  const limit = Math.max(2, Math.floor(maxPoints));
  if (points.length <= limit) return points;
  if (limit < 4) return [points[0], points[points.length - 1]];
  const firstX = points[0].x;
  const span = Math.max(1e-9, points[points.length - 1].x - firstX);
  const bins = new Array(Math.max(1, Math.floor(limit / 4)));
  points.forEach((point, index) => {
    const i = Math.min(bins.length - 1, Math.max(0, Math.floor(((point.x - firstX) / span) * bins.length)));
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
    items.forEach((item) => {
      if (item.index !== lastIndex) result.push(item.point);
      lastIndex = item.index;
    });
  });
  return result;
}

export function extendPixelPathAcrossFrame(pixelPoints, plotLeft, plotRight, frameMin, frameMax) {
  if (!Array.isArray(pixelPoints) || pixelPoints.length < 2) return pixelPoints || [];
  const next = pixelPoints.map((point) => ({ ...point }));
  const first = next[0];
  const second = next[1];
  if (first.x < frameMin && second.x > first.x) {
    const t = clamp((frameMin - first.x) / Math.max(1e-9, second.x - first.x), 0, 1);
    next[0] = {
      ...first,
      x: frameMin,
      y: first.y + ((second.y - first.y) * t),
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
      y: prev.y + ((last.y - prev.y) * t),
    };
  } else if (last.x > frameMax) {
    next[lastIndex].x = frameMax;
  }
  return next;
}

export function createChartsController(ctx) {
  const { state, refs, appEl, doc, win, scope } = ctx;
  let paintFrameId = 0;

  scope.add(() => {
    if (paintFrameId) {
      win.cancelAnimationFrame(paintFrameId);
      paintFrameId = 0;
    }
    state.ui.chartPaintPending = false;
  });

  function createChart(type) {
    const normalizedType = type === 'fft' ? 'fft' : type === 'bar' ? 'bar' : 'time';
    const chartTitle = normalizedType === 'time'
      ? `时域图 ${ctx.counters.chart}`
      : normalizedType === 'fft'
        ? `频域图 ${ctx.counters.chart}`
        : `柱状图 ${ctx.counters.chart}`;
    return {
      id: ctx.uid('chart'),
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
      viewBaseYMax: null,
    };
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
      'raw.any.sum': '原始字节和',
    };
    if (rawLabels[key]) return rawLabels[key];
    if (key.startsWith('parsed.')) {
      return key.slice(7);
    }
    return key;
  }

  function getChartSelectableFields(forType) {
    return state.derived.availableFields.filter((field) => {
      if (field.type !== 'numeric') return false;
      if (!field.key.startsWith('parsed.')) return false;
      if (state.parserMode === 'robot' && !field.key.startsWith('parsed.debug.')) return false;
      if (forType === 'fft') {
        const configured = state.derived.configuredFields || [];
        if (configured.some((f) => f.key === field.key)) return true;
        const stable = state.derived.stableNameFields || [];
        if (stable.indexOf(field.key) !== -1) return true;
        return false;
      }
      return true;
    });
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

  function canSelectChartYAxisBinding(chart) {
    return Boolean(
      chart
      && (chart.type === 'time' || chart.type === 'fft')
      && !chart.alignScale
      && Array.isArray(chart.bindings)
      && chart.bindings.length > 1,
    );
  }

  function canOpenChartViewPicker(chart) {
    return Boolean(
      chart
      && (chart.type === 'time' || chart.type === 'fft')
      && Array.isArray(chart.bindings)
      && chart.bindings.length > 1,
    );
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
        baseMax: null,
      };
    }
    return chart.yAxisBindingKey;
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

  function normalizeChartBindings(chart, selectableFields) {
    if (state.parserMode === 'robot') chart.bindings = chart.bindings.filter((key) => key.startsWith('parsed.debug.'));
    const fields = selectableFields || getChartSelectableFields(chart && chart.type);
    const available = Array.isArray(fields) ? fields : [];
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

  function applyChartAutoPreset(chart) {
    resetChartView(chart);
    syncChartViewUi(chart);
  }

  function setScopePaused(chart, paused) {
    chart.pausedData = paused
      ? Object.fromEntries(chart.bindings.map((key) => [key, (state.derived.numericSeries[key] || []).slice()]))
      : null;
    chart.scopeHover = null;
    chart.scopeCursors = [];
    if (!paused) {
      chart.cursorMode = false;
      resetChartView(chart);
    }
  }

  function syncRobotChartBindings() {
    if (state.parserMode !== 'robot') return;
    let changed = false;
    state.charts.forEach((chart) => {
      if (chart.robotGroup !== 'debug') {
        chart.robotGroup = 'debug';
        setScopePaused(chart, false);
        changed = true;
      }
      if (chart.name === 'IMU 欧拉角 · rad') {
        chart.name = '自定义调试数据';
        changed = true;
      }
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
      ctx.markUiDirty({ charts: true });
    }
  }

  function refreshChartChannelLists() {
    if (state.parserMode === 'robot') {
      syncRobotChartBindings();
      refs.chartList?.querySelectorAll('[data-chart-robot-hint]').forEach((hint) => {
        const chart = state.charts.find((item) => item.id === hint.closest('[data-chart-id]').dataset.chartId);
        if (chart) hint.textContent = getRobotChartGroupHint(chart, state);
      });
      return;
    }
    const allNumeric = state.derived.availableFields.filter((f) => f.type === 'numeric' && f.key.startsWith('parsed.'));
    const configuredMap = {};
    (state.derived.configuredFields || []).forEach((f) => { configuredMap[f.key] = true; });
    (state.derived.stableNameFields || []).forEach((k) => { configuredMap[k] = true; });
    const allMap = {};
    allNumeric.forEach((f) => { allMap[f.key] = f; });
    refs.chartList?.querySelectorAll('[data-chart-id]').forEach((panel) => {
      const list = panel.querySelector('.scope-channel-list');
      if (!list) return;
      const chartId = panel.dataset.chartId;
      const chart = state.charts.find((c) => c.id === chartId);
      if (!chart) return;
      const isFft = chart.type === 'fft';
      const showFields = allNumeric;
      const bound = chart.bindings || [];
      const existingLabels = list.querySelectorAll('label');
      const seenKeys = {};
      existingLabels.forEach((label) => {
        const input = label.querySelector('input[data-chart-binding]');
        if (!input) return;
        const key = input.dataset.chartBinding;
        seenKeys[key] = true;
        if (allMap[key]) {
          const canSelect = !isFft || configuredMap[key];
          input.checked = bound.includes(key) && canSelect;
          input.disabled = !canSelect;
          label.style.opacity = canSelect ? '' : '0.45';
          label.style.cursor = canSelect ? '' : 'not-allowed';
        } else {
          label.remove();
        }
      });
      if (showFields.length) {
        const oldPlaceholder = list.querySelector('.panel-subtitle');
        if (oldPlaceholder) oldPlaceholder.remove();
      }
      showFields.forEach((field) => {
        if (seenKeys[field.key]) return;
        const canSelect = !isFft || configuredMap[field.key];
        const checked = (bound.includes(field.key) && canSelect) ? ' checked' : '';
        const disabled = canSelect ? '' : ' disabled';
        const style = canSelect ? '' : ' style="opacity:0.45;cursor:not-allowed"';
        const html = `<label${style}><span>${escapeHtml(getFieldDisplayLabel(field.key))}</span><input type="checkbox" data-chart-binding="${escapeHtml(field.key)}"${checked}${disabled}></label>`;
        list.insertAdjacentHTML('beforeend', html);
      });
      if (!showFields.length) {
        list.innerHTML = '<span class="panel-subtitle">暂无数值通道</span>';
      }
    });
  }

  function renderChartPanel(chart) {
    const fieldItems = normalizeChartBindings(chart);
    const yAxisBindingKey = ensureChartYAxisBinding(chart);
    const configuredMap = {};
    if (chart.type === 'fft') {
      (state.derived.configuredFields || []).forEach((f) => { configuredMap[f.key] = true; });
      (state.derived.stableNameFields || []).forEach((k) => { configuredMap[k] = true; });
    }
    const channelList = (chart.type === 'fft'
      ? state.derived.availableFields.filter((f) => f.type === 'numeric' && f.key.startsWith('parsed.'))
      : fieldItems
    ).filter((field) => state.parserMode !== 'robot' || field.key.startsWith('parsed.debug.')).map((field) => {
      const canSelect = chart.type !== 'fft' || configuredMap[field.key];
      const checked = chart.bindings.includes(field.key) && canSelect && !(chart.hiddenBindings || []).includes(field.key) ? ' checked' : '';
      const disabled = canSelect ? '' : ' disabled';
      const style = canSelect ? '' : ' style="opacity:0.45;cursor:not-allowed"';
      const attribute = state.parserMode === 'robot' ? 'data-scope-channel-select' : 'data-chart-binding';
      return `<label${style}><span>${escapeHtml(getFieldDisplayLabel(field.key))}</span><input type="checkbox" ${attribute}="${escapeHtml(field.key)}"${checked}${disabled}></label>`;
    }).join('') || '<span class="panel-subtitle">暂无数值通道</span>';
    const dataSelector = `<section class="scope-data-selector" aria-label="绘图数据与通道选择">
      <div class="scope-data-row ${state.parserMode === 'robot' ? 'has-packets' : ''}">
        ${state.parserMode === 'robot' ? `<div class="scope-packet-field"><label>数据包</label>${renderRobotChartGroups(chart, state)}</div>` : ''}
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
      </div>`,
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
    const scopeTiming = chart.type === 'bar'
      ? ''
      : `<div class="chart-config-pair">
          <div class="chart-config-field"><label>采样周期 Δt (ms)</label><input type="number" data-chart-fft-frame-interval value="${escapeHtml(chart.fftFrameIntervalMs)}" min="0.001" step="any" placeholder="自动 · 接收时间估计"></div>
          ${chart.type === 'time' ? `<div class="chart-config-field"><label>显示时长 (s)</label><input type="number" data-scope-time-window value="${chart.timeWindowMs / 1000}" min="0.01" max="60" step="any"></div>` : ''}
        </div>`;
    const timeConfig = chart.type === 'time'
      ? `<div class="chart-config-section">${scopeTiming}</div>`
      : `<div class="chart-config-section">
          <div class="chart-config-pair">
            <div class="chart-config-field">
              <label>FFT 采样点数</label>
              <select data-chart-fft-window>${[16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768].map((n) => `<option value="${n}"${normalizeFftSize(chart.fftWindow) === n ? ' selected' : ''}>${n}</option>`).join('')}</select>
            </div>
            <div class="chart-config-field">
              <label>窗函数</label><select data-scope-fft-function><option value="hann" ${chart.fftWindowFunction !== 'rect' ? 'selected' : ''}>Hann · 抑制泄漏</option><option value="rect" ${chart.fftWindowFunction === 'rect' ? 'selected' : ''}>矩形 · 整周期信号</option></select>
            </div>
          </div>
          <label class="toggle-row"><span>去直流（减去均值）</span><input type="checkbox" data-scope-remove-dc ${chart.fftRemoveDc !== false ? 'checked' : ''}></label>
          ${scopeTiming}
        </div>`;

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
      '.chart-axis-binding-picker',
    ];
    const snapshot = { listTop: list.scrollTop || 0, panels: [] };
    list.querySelectorAll('[data-chart-id]').forEach((panel) => {
      const panelState = { id: panel.dataset.chartId, items: [] };
      scrollSelectors.forEach((selector, selectorIndex) => {
        panel.querySelectorAll(selector).forEach((node, index) => {
          if (node.scrollHeight > node.clientHeight + 1 && node.scrollTop > 0) {
            panelState.items.push({ selectorIndex, index, top: node.scrollTop });
          }
        });
      });
      if (panelState.items.length) snapshot.panels.push(panelState);
    });
    return snapshot;
  }

  function restoreChartScrollState(scrollState) {
    const list = refs.chartList;
    if (!list || !scrollState) return;
    const scrollSelectors = [
      '.scope-channel-picker[open] .scope-channel-list',
      '.chart-axis-binding-picker',
    ];
    if (scrollState.listTop > 0) {
      list.scrollTop = Math.min(scrollState.listTop, Math.max(0, list.scrollHeight - list.clientHeight));
    }
    (scrollState.panels || []).forEach((panelState) => {
      const escapedId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(panelState.id) : panelState.id;
      const panel = list.querySelector(`[data-chart-id="${escapedId}"]`);
      if (!panel) return;
      panelState.items.forEach((item) => {
        const node = panel.querySelectorAll(scrollSelectors[item.selectorIndex])[item.index];
        if (!node) return;
        node.scrollTop = Math.min(item.top, Math.max(0, node.scrollHeight - node.clientHeight));
      });
    });
  }

  function scheduleChartPaint(force = false) {
    state.ui.chartPaintForce = state.ui.chartPaintForce || force;
    if (state.ui.chartPaintPending || scope.disposed) return;
    state.ui.chartPaintPending = true;
    paintFrameId = win.requestAnimationFrame(() => {
      paintFrameId = 0;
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

  function renderCharts(force = false) {
    syncRobotChartBindings();
    if (force || !refs.chartList.dataset.rendered) {
      refs.chartList.querySelectorAll('[data-scope-channel-panel]').forEach((picker) => {
        const chart = state.charts.find((item) => item.id === picker.closest('[data-chart-id]').dataset.chartId);
        if (chart) chart.channelPickerOpen = picker.open;
      });
      const scrollState = captureChartScrollState();
      ctx.ui.disposeCustomSelects(refs.chartList);
      refs.chartList.innerHTML = state.charts.length
        ? state.charts.map((chart) => renderChartPanel(chart)).join('')
        : '<div class="panel-subtitle">暂无图表</div>';
      refs.chartList.dataset.rendered = 'true';
      ctx.ui.syncCustomSelects(refs.chartList);
      restoreChartScrollState(scrollState);
    }
    scheduleChartPaint(force);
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
    const viewportW = Math.max(1, win.innerWidth || doc.documentElement.clientWidth || 1);
    const viewportH = Math.max(1, win.innerHeight || doc.documentElement.clientHeight || 1);
    const chipRect = chip.getBoundingClientRect();
    const previousScrollTop = picker.scrollTop || 0;

    const pickerWidth = Math.min(
      Math.max(188, Math.ceil(picker.getBoundingClientRect().width || picker.offsetWidth || 188)),
      Math.max(80, viewportW - margin * 2),
    );
    const naturalHeight = Math.min(
      Math.max(48, Math.ceil(picker.scrollHeight || picker.offsetHeight || 48)),
      Math.max(48, viewportH - margin * 2),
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

  function getScopeSeries(chart, key, tailCount = 0) {
    if (chart.scopeSeries?.[key]) return chart.scopeSeries[key];
    const source = chart.pausedData ? (chart.pausedData[key] || []) : (state.derived.numericSeries[key] || []);
    const points = tailCount > 0 ? source.slice(-tailCount) : source;
    const interval = Number(chart.fftFrameIntervalMs);
    const series = Number.isFinite(interval) && interval > 0
      ? points.map((point, index) => ({ ...point, t: (point.i ?? index) * interval, source: point }))
      : points;
    if (chart.scopeSeries) chart.scopeSeries[key] = series;
    return series;
  }

  function getScopeReadings(chart, x) {
    return (chart.scopeTracks || []).map((track) => {
      const point = nearestScopePoint(track.points, x, track.getX);
      return point ? { key: track.key, x: track.getX(point), value: track.getY(point) } : null;
    }).filter(Boolean);
  }

  function updateScopePointer(info) {
    const chart = info.chart;
    const meta = info.meta;
    if (chart.type === 'bar') return;
    const inside = info.x >= meta.left && info.x <= meta.right && info.y >= meta.top && info.y <= meta.bottom;
    chart.scopeHover = inside
      ? { x: meta.xRange.min + ((info.x - meta.left) / meta.plotW) * meta.xRange.range + (meta.anchorTime || 0), y: info.y }
      : null;
    scheduleChartPaint();
  }

  function drawScopeOverlay(ctx2d, chart) {
    const meta = chart.drawMeta;
    if (!meta || chart.type === 'bar') return;
    const markers = (chart.scopeCursors || []).map((cursor, index) => ({ ...cursor, label: index ? 'B' : 'A' }));
    if (chart.scopeHover) markers.push({ ...chart.scopeHover, label: '' });
    ctx2d.save();
    ctx2d.beginPath();
    ctx2d.rect(meta.left, meta.top, meta.plotW, meta.plotH);
    ctx2d.clip();
    ctx2d.font = '11px sans-serif';
    markers.forEach((marker) => {
      const x = meta.left + ((marker.x - (meta.anchorTime || 0) - meta.xRange.min) / meta.xRange.range) * meta.plotW;
      if (x < meta.left || x > meta.right) return;
      ctx2d.strokeStyle = marker.label ? '#e9a23b' : (appEl.classList.contains('theme-dark') ? '#b9c5df' : '#65718a');
      ctx2d.fillStyle = ctx2d.strokeStyle;
      ctx2d.lineWidth = 1;
      ctx2d.setLineDash([4, 4]);
      ctx2d.beginPath();
      ctx2d.moveTo(x, meta.top);
      ctx2d.lineTo(x, meta.bottom);
      ctx2d.stroke();
      if (marker.label) {
        ctx2d.fillText(marker.label, x + 5, meta.top + 14);
      } else if (Number.isFinite(marker.y)) {
        ctx2d.beginPath();
        ctx2d.moveTo(meta.left, marker.y);
        ctx2d.lineTo(meta.right, marker.y);
        ctx2d.stroke();
      }
    });
    ctx2d.restore();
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
    if (channelSummary) {
      channelSummary.textContent = `选择通道 · ${channelInputs.filter((input) => input.checked && !input.disabled).length}/${channelInputs.length}`;
    }
    const pause = panel.querySelector('[data-scope-pause]');
    pause.textContent = chart.pausedData ? '继续' : '暂停';
    pause.setAttribute('aria-pressed', String(Boolean(chart.pausedData)));
    const cursor = panel.querySelector('[data-scope-cursor]');
    cursor.classList.toggle('is-active', Boolean(chart.cursorMode));
    cursor.setAttribute('aria-pressed', String(Boolean(chart.cursorMode)));
    panel.querySelector('[data-scope-info]').textContent = chart.scopeInfo || '等待数据';
    const readout = panel.querySelector('[data-scope-readout]');
    const a = chart.scopeCursors?.[0];
    const b = chart.scopeCursors?.[1];
    if (a && b) {
      const dx = Math.abs(b.x - a.x);
      const dy = b.value - a.value;
      readout.textContent = chart.type === 'fft'
        ? `Δf ${formatAxisValue(dx)} Hz · ΔA ${formatAxisValue(dy)} · ${getFieldDisplayLabel(a.key)}`
        : `Δt ${formatAxisValue(dx)} ms · ΔY ${formatAxisValue(dy)}${dx > 0 ? ` · 1/Δt ${formatAxisValue(1000 / dx)} Hz` : ''} · ${getFieldDisplayLabel(a.key)}`;
    } else if (chart.scopeHover) {
      const coordinate = chart.scopeHover.x - (chart.drawMeta?.anchorTime || 0);
      readout.textContent = `${chart.type === 'fft' ? 'f ' : 't '}${formatAxisValue(coordinate)} ${chart.type === 'fft' ? 'Hz' : 'ms'}`;
    } else {
      readout.textContent = '';
    }
    const readings = chart.scopeHover ? getScopeReadings(chart, chart.scopeHover.x) : [];
    const legend = panel.querySelector('[data-scope-legend]');
    const signature = JSON.stringify(chart.bindings);
    const colorPicker = panel.querySelector('[data-chart-colors]');
    if (colorPicker.dataset.bindings !== signature) {
      colorPicker.innerHTML = chart.bindings.map((key) =>
        `<div class="chart-color-row"><span>${escapeHtml(getFieldDisplayLabel(key))}</span><div class="chart-color-options" role="group" aria-label="${escapeHtml(getFieldDisplayLabel(key))}曲线颜色">${CHART_COLORS.map((color, index) => `<button type="button" class="chart-color-swatch" data-chart-color-key="${escapeHtml(key)}" data-chart-color="${color}" style="--swatch-color:${color}" title="${CHART_COLOR_NAMES[index]}" aria-label="${CHART_COLOR_NAMES[index]}" aria-pressed="false"></button>`).join('')}</div></div>`
      ).join('') || '<span class="panel-subtitle">请先选择通道</span>';
      colorPicker.dataset.bindings = signature;
    }
    colorPicker.querySelectorAll('[data-chart-color]').forEach((button) => {
      button.setAttribute('aria-pressed', String(getChartFieldColor(chart, button.dataset.chartColorKey) === button.dataset.chartColor));
    });
    if (legend.dataset.bindings !== signature) {
      legend.innerHTML = chart.bindings.map((key) =>
        `<button class="scope-channel" type="button" data-scope-channel="${escapeHtml(key)}" style="--scope-color:${getFieldColor(key)}"><i></i><span>${escapeHtml(getFieldDisplayLabel(key))}</span><b data-scope-value>—</b></button>`
      ).join('');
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
      button.title = chart.type === 'fft' && track?.peak
        ? `峰值 ${formatAxisValue(track.peak.f)} Hz · 幅值 ${formatAxisValue(track.peak.a)}`
        : getFieldDisplayLabel(key);
    });
  }

  function drawGrid(ctx2d, left, top, plotW, plotH, xRange, yRange, xTicks, yTicks) {
    ctx2d.save();
    ctx2d.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(143,168,184,0.15)' : 'rgba(25,48,72,0.08)';
    ctx2d.lineWidth = 1;
    yTicks.forEach((tick) => {
      const y = top + (1 - ((tick - yRange.min) / Math.max(1e-9, yRange.range))) * plotH;
      ctx2d.beginPath();
      ctx2d.moveTo(left, y);
      ctx2d.lineTo(left + plotW, y);
      ctx2d.stroke();
    });
    xTicks.forEach((tick) => {
      const x = left + ((tick - xRange.min) / Math.max(1e-9, xRange.range)) * plotW;
      ctx2d.beginPath();
      ctx2d.moveTo(x, top);
      ctx2d.lineTo(x, top + plotH);
      ctx2d.stroke();
    });
    ctx2d.restore();
  }

  function drawAxes(ctx2d, width, height, padding, xRange, yRange, xTitle, yTitle, xTicks, yTicks, formatX = formatAxisValue, formatY = formatAxisValue) {
    const left = padding.left;
    const top = padding.top;
    const plotW = width - padding.left - padding.right;
    const plotH = height - padding.top - padding.bottom;
    const right = left + plotW;
    const bottom = top + plotH;
    ctx2d.save();
    ctx2d.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(210,228,236,0.22)' : 'rgba(25,48,72,0.16)';
    ctx2d.fillStyle = appEl.classList.contains('theme-dark') ? 'rgba(220,235,242,0.72)' : 'rgba(18,36,54,0.66)';
    ctx2d.lineWidth = 1;
    ctx2d.font = '11px "Segoe UI", "PingFang SC", sans-serif';
    ctx2d.beginPath();
    ctx2d.moveTo(left, top);
    ctx2d.lineTo(left, bottom);
    ctx2d.lineTo(right, bottom);
    ctx2d.stroke();
    xTicks.forEach((xValue) => {
      const x = left + ((xValue - xRange.min) / Math.max(1e-9, xRange.range)) * plotW;
      ctx2d.textAlign = 'center';
      ctx2d.textBaseline = 'top';
      ctx2d.fillText(formatX(xValue), x, bottom + 6);
    });
    yTicks.forEach((yValue) => {
      const y = bottom - ((yValue - yRange.min) / Math.max(1e-9, yRange.range)) * plotH;
      ctx2d.textAlign = 'right';
      ctx2d.textBaseline = 'middle';
      ctx2d.fillText(formatY(yValue), left - 8, y);
    });
    ctx2d.textAlign = 'center';
    ctx2d.textBaseline = 'bottom';
    ctx2d.fillText(xTitle, left + plotW * 0.5, height - 7);
    ctx2d.save();
    ctx2d.translate(12, top + plotH * 0.5);
    ctx2d.rotate(-Math.PI / 2);
    ctx2d.textAlign = 'center';
    ctx2d.textBaseline = 'middle';
    ctx2d.fillText(yTitle, 0, 0);
    ctx2d.restore();
    ctx2d.restore();
  }

  function drawTimeChart(ctx2d, width, height, chart, keys) {
    const padding = { top: 10, right: 14, bottom: 36, left: 58 };
    const plotW = width - padding.left - padding.right;
    const plotH = height - padding.top - padding.bottom;
    const seriesList = keys.map((key) => getScopeSeries(chart, key));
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
    const manualBaseXMin = Number.isFinite(chart.viewBaseXMin) ? chart.viewBaseXMin : baseTimeMin;
    const manualBaseXMax = Number.isFinite(chart.viewBaseXMax) ? chart.viewBaseXMax : baseTimeMax;
    const xRange = chart.viewMode === 'manual'
      ? getViewRange(manualBaseXMin, manualBaseXMax, chart.viewZoomX, chart.viewOffsetX)
      : { min: baseTimeMin, max: baseTimeMax, range: autoRangeMs };
    chart.scopeInfo = `${chart.pausedData ? '已暂停' : chart.viewFollowLatestX ? '实时跟随' : '历史查看'} · 视窗 ${formatAxisValue(xRange.range / 1000)} s · ${Number(chart.fftFrameIntervalMs) > 0 ? `固定 Δt ${chart.fftFrameIntervalMs} ms` : '接收时间轴'}`;
    const xOuterMin = xRange.min - ((padding.left / Math.max(1e-9, plotW)) * xRange.range);
    const xOuterMax = xRange.max + ((padding.right / Math.max(1e-9, plotW)) * xRange.range);
    const visibleData = keys.map((key, index) => ({
      key,
      points: sliceSeriesWithNeighbors(
        seriesList[index],
        (item) => item.t - maxTime,
        xOuterMin,
        xOuterMax,
      ).map((item) => ({ relT: item.t - maxTime, v: item.v })),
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
    const margin = (maxV - minV) * 0.08;
    minV -= margin;
    maxV += margin;
    const perKeyAutoRange = {};
    visibleData.forEach((entry) => {
      const extent = getSeriesExtents(entry.points, (point) => point.v);
      let localMin = extent.min;
      let localMax = extent.max;
      if (!Number.isFinite(localMin) || !Number.isFinite(localMax) || localMin === localMax) {
        localMin = (Number.isFinite(localMin) ? localMin : 0) - 1;
        localMax = (Number.isFinite(localMax) ? localMax : 0) + 1;
      }
      const localMargin = (localMax - localMin) * 0.08;
      perKeyAutoRange[entry.key] = {
        min: localMin - localMargin,
        max: localMax + localMargin,
        range: Math.max(1e-9, (localMax - localMin) + localMargin * 2),
      };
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
    const bindingView = yAxisBindingKey
      ? (chart.bindingViewY?.[yAxisBindingKey] || { zoom: 1, offset: 0, baseMin: null, baseMax: null })
      : null;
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
          Number.POSITIVE_INFINITY,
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
      perKeyAutoRange,
    };
    drawGrid(ctx2d, padding.left, padding.top, plotW, plotH, xRange, yRange, xTicks, yTicks);
    if (xOuterMin <= 0 && xOuterMax >= 0) {
      const zeroX = ((0 - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width;
      ctx2d.save();
      ctx2d.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(58, 204, 154, 0.9)' : 'rgba(14, 159, 110, 0.9)';
      ctx2d.lineWidth = 1.5;
      ctx2d.beginPath();
      ctx2d.moveTo(zeroX, padding.top);
      ctx2d.lineTo(zeroX, padding.top + plotH);
      ctx2d.stroke();
      ctx2d.restore();
    }
    drawAxes(
      ctx2d,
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
      formatAxisValue,
    );
    ctx2d.save();
    ctx2d.beginPath();
    ctx2d.rect(padding.left, padding.top, plotW, plotH);
    ctx2d.clip();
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
                Number.POSITIVE_INFINITY,
              );
            })()
          : (perKeyAutoRange[entry.key] || { min: localMin, max: localMax, range: Math.max(1e-9, localMax - localMin) }));
      const color = getChartFieldColor(chart, entry.key);
      chart.scopeTracks.push({ key: entry.key, points: seriesList[index], getX: (p) => p.t, getY: (p) => p.v });
      const reducedPixelPoints = samplePixelPath(
        entry.points.map((point) => ({
          x: ((point.relT - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width,
          y: padding.top + (1 - (point.v - activeYRange.min) / Math.max(1e-9, activeYRange.range)) * plotH,
        })),
        Math.max(2, Math.floor(width * 1.5)),
      );
      const pixelPoints = extendPixelPathAcrossFrame(reducedPixelPoints, 0, width, 0, width);
      ctx2d.beginPath();
      ctx2d.lineWidth = 2;
      ctx2d.strokeStyle = color;
      pixelPoints.forEach((point, pointIndex) => {
        if (pointIndex === 0) ctx2d.moveTo(point.x, point.y);
        else ctx2d.lineTo(point.x, point.y);
      });
      ctx2d.stroke();
    });
    ctx2d.restore();
  }

  function getFftCacheEntry(chart, key, points, windowSize, sampleRateHz) {
    if (!chart.fftCache || typeof chart.fftCache !== 'object') chart.fftCache = {};
    const relevant = points.slice(-normalizeFftSize(windowSize));
    if (relevant.length < 4) return { spectrum: [], sampleCount: relevant.length };
    const head = relevant[0].source || relevant[0];
    const tail = relevant[relevant.length - 1].source || relevant[relevant.length - 1];
    const cacheKey = [windowSize, sampleRateHz, relevant.length, chart.fftWindowFunction, chart.fftRemoveDc !== false].join('|');
    const cached = chart.fftCache[key];
    if (cached?.cacheKey === cacheKey && cached.head === head && cached.tail === tail) return cached;
    const spectrum = computeSpectrum(relevant.map((item) => item.v), sampleRateHz, {
      windowFunction: chart.fftWindowFunction,
      removeDc: chart.fftRemoveDc,
    });
    const entry = { spectrum, cacheKey, head, tail, sampleCount: relevant.length, fftSize: nextPowerOfTwo(relevant.length) };
    chart.fftCache[key] = entry;
    return entry;
  }

  function drawBarChart(ctx2d, width, height, chart) {
    const padding = { top: 8, right: 12, bottom: 40, left: 46 };
    const plotW = width - padding.left - padding.right;
    const plotH = height - padding.top - padding.bottom;
    const bindKeys = Array.isArray(chart.bindings) ? chart.bindings : [];
    const barCount = Math.max(1, bindKeys.length);
    const latestValues = [];
    bindKeys.forEach((key) => {
      const series = getScopeSeries(chart, key, 1);
      let value = 0;
      const color = getChartFieldColor(chart, key);
      if (Array.isArray(series) && series.length) {
        const last = series[series.length - 1];
        if (last && Number.isFinite(last.v)) value = last.v;
      }
      latestValues.push({ key, value, color });
    });
    const autoMax = Math.max(1, ...latestValues.map((d) => d.value));
    const yMin = 0;
    const autoMaxPadded = autoMax + autoMax * 0.15;
    let yRangeObj;
    if (chart.viewMode === 'manual') {
      const manualYMin = 0;
      const manualYMax = Number.isFinite(chart.viewBaseYMax) ? chart.viewBaseYMax : autoMaxPadded;
      const manualZoom = Math.max(0.01, Number(chart.viewZoomY) || 1);
      const manualOffset = Number(chart.viewOffsetY) || 0;
      let center = (manualYMin + manualYMax) / 2;
      const halfRange = ((manualYMax - manualYMin) / 2) / Math.max(1e-9, manualZoom);
      center -= manualOffset * (manualYMax - manualYMin);
      let rangeMin = Math.max(0, center - halfRange);
      let rangeMax = center + halfRange;
      if (!Number.isFinite(rangeMin) || !Number.isFinite(rangeMax) || rangeMin >= rangeMax) {
        rangeMin = 0;
        rangeMax = autoMaxPadded;
      }
      yRangeObj = { min: rangeMin, max: rangeMax, range: rangeMax - rangeMin };
    } else {
      yRangeObj = { min: yMin, max: autoMaxPadded, range: autoMaxPadded - yMin };
    }
    const segW = plotW / barCount;
    const barWidth = Math.max(8, Math.min(60, segW * 0.55));
    const xRangeObj = { min: 0, max: barCount, range: barCount };
    const xTicks = latestValues.map((d, i) => i + 0.5);
    const yTicks = buildAxisTicks(yRangeObj.min, yRangeObj.max, plotH, 28);
    drawGrid(ctx2d, padding.left, padding.top, plotW, plotH, xRangeObj, yRangeObj, xTicks, yTicks);
    drawAxes(
      ctx2d,
      width,
      height,
      padding,
      xRangeObj,
      yRangeObj,
      '通道',
      '幅值',
      xTicks,
      yTicks,
      (v) => {
        const idx = Math.round(v) - 1;
        return (idx >= 0 && idx < latestValues.length) ? getFieldDisplayLabel(latestValues[idx].key) : '';
      },
      formatAxisValue,
    );
    latestValues.forEach((d, i) => {
      if (d.value <= 0) return;
      const centerX = padding.left + (i + 0.5) * segW;
      const barLeft = centerX - barWidth / 2;
      const barBottom = padding.top + plotH;
      const barTop = barBottom - (d.value / Math.max(1e-9, yRangeObj.range)) * plotH;
      const barHeight = Math.max(0, barBottom - barTop);
      if (barHeight < 1) return;
      ctx2d.save();
      ctx2d.fillStyle = d.color;
      ctx2d.shadowColor = 'rgba(0,0,0,0.12)';
      ctx2d.shadowBlur = 4;
      ctx2d.shadowOffsetY = 2;
      ctx2d.beginPath();
      ctx2d.roundRect(barLeft, barTop, barWidth, barHeight, [4, 4, 0, 0]);
      ctx2d.fill();
      ctx2d.restore();
      ctx2d.save();
      ctx2d.fillStyle = appEl.classList.contains('theme-dark') ? '#f0f6fc' : '#1f2328';
      ctx2d.font = 'bold 11px "Segoe UI", "PingFang SC", sans-serif';
      ctx2d.textAlign = 'center';
      ctx2d.textBaseline = 'bottom';
      ctx2d.fillText(formatAxisValue(d.value), centerX, barTop - 4);
      ctx2d.restore();
    });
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
      xRange: xRangeObj,
      yRange: yRangeObj,
    };
  }

  function drawFftChart(ctx2d, width, height, chart, keys) {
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
        batched: !(frameIntervalHint > 0) && points.some((point, i) => i > 0 && point.t <= points[i - 1].t),
      });
    });
    chart.scopeTracks = spectrumEntries.map((entry) => {
      let peak = null;
      for (const point of entry.spectrum) if (!peak || point.a > peak.a) peak = point;
      return { key: entry.key, points: entry.spectrum, getX: (p) => p.f, getY: (p) => p.a, peak };
    });
    const primary = spectrumEntries.find((entry) => entry.spectrum.length);
    const peak = chart.scopeTracks.reduce((best, track) => (track.peak && (!best || track.peak.a > best.peak.a) ? track.peak : best), null);
    chart.scopeInfo = primary
      ? `Fs ${formatAxisValue(primary.sampleRateHz)} Hz · N ${primary.sampleCount}/${windowSize} · FFT ${primary.fftSize} · Δf ${formatAxisValue(primary.sampleRateHz / primary.fftSize)} Hz${peak ? ` · 峰值 ${formatAxisValue(peak.f)} Hz / ${formatAxisValue(peak.a)}` : ''}${primary.sampleCount < windowSize ? ' · 采样积累中' : ''}${primary.batched ? ' · 检测到批量接收，请设置 Δt' : frameIntervalHint > 0 ? ' · 固定 Δt' : ' · 采样率为接收时间估计'}`
      : spectrumEntries.some((entry) => entry.timingUnknown)
        ? '无法推断采样率，请在设置中填写采样周期 Δt'
        : '等待至少 4 个采样点';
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
        xOuterMax,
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
          Number.POSITIVE_INFINITY,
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
      perKeyAutoRange: Object.fromEntries(spectrumEntries.map(({ key, ampMax }) => [key, { min: 0, max: ampMax, range: Math.max(1e-9, ampMax) }])),
    };
    drawGrid(ctx2d, padding.left, padding.top, plotW, plotH, xRange, yRange, xTicks, yTicks);
    if (xOuterMin <= 0 && xOuterMax >= 0) {
      const zeroX = ((0 - xOuterMin) / Math.max(1e-9, xOuterMax - xOuterMin)) * width;
      ctx2d.save();
      ctx2d.strokeStyle = appEl.classList.contains('theme-dark') ? 'rgba(58, 204, 154, 0.9)' : 'rgba(14, 159, 110, 0.9)';
      ctx2d.lineWidth = 1.5;
      ctx2d.beginPath();
      ctx2d.moveTo(zeroX, padding.top);
      ctx2d.lineTo(zeroX, padding.top + plotH);
      ctx2d.stroke();
      ctx2d.restore();
    }
    drawAxes(ctx2d, width, height, padding, xRange, yRange, '频率 (Hz)', chart.drawMeta.yTitle, xTicks, yTicks);
    ctx2d.save();
    ctx2d.beginPath();
    ctx2d.rect(padding.left, padding.top, plotW, plotH);
    ctx2d.clip();
    spectrumEntries.forEach(({ index, spectrumSlice, ampMax }) => {
      if (!spectrumSlice.length) return;
      const activeYRange = chart.viewMode === 'manual'
        ? (chart.alignScale
            ? yRange
            : (() => {
                const bindingState = chart.bindingViewY?.[keys[index]] || {};
                const autoRange = chart.drawMeta.perKeyAutoRange?.[keys[index]] || { min: 0, max: ampMax, range: Math.max(1e-9, ampMax) };
                const baseMax = Number.isFinite(bindingState.baseMax) ? bindingState.baseMax : autoRange.max;
                return getAnchoredPositiveRange(baseMax, bindingState.zoom || 1, 1e-6, Number.POSITIVE_INFINITY);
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
          a: item.a,
        })),
        Math.max(4, Math.floor(plotW * 2)),
      );
      ctx2d.beginPath();
      ctx2d.lineWidth = 2;
      ctx2d.strokeStyle = color;
      pixelPoints.forEach((item, itemIndex) => {
        if (itemIndex === 0) ctx2d.moveTo(item.x, item.y);
        else ctx2d.lineTo(item.x, item.y);
      });
      ctx2d.stroke();
    });
    ctx2d.restore();
  }

  function drawChart(chart, force = false) {
    const canvas = doc.getElementById(`canvas-${chart.id}`);
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const rect = wrap.getBoundingClientRect();
    const dpr = win.devicePixelRatio || 1;
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(140, Math.floor(rect.height));
    const pixelWidth = Math.max(1, Math.floor(width * dpr));
    const pixelHeight = Math.max(1, Math.floor(height * dpr));
    if (force || canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (force || canvas.height !== pixelHeight) canvas.height = pixelHeight;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ctx2d = canvas.getContext('2d');
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx2d.clearRect(0, 0, width, height);
    chart.scopeSeries = Object.create(null);
    const sourceSeries = chart.pausedData || state.derived.numericSeries;
    const seriesKeys = chart.bindings.filter((key) => !(chart.hiddenBindings || []).includes(key) && sourceSeries[key]?.length);
    chart.scopeTracks = [];
    chart.scopeInfo = '';
    if (chart.type === 'time') {
      drawTimeChart(ctx2d, width, height, chart, seriesKeys);
    } else if (chart.type === 'bar') {
      drawBarChart(ctx2d, width, height, chart, seriesKeys);
      chart.scopeInfo = `${chart.pausedData ? '已暂停' : '实时'} · 各通道最新值`;
    } else {
      drawFftChart(ctx2d, width, height, chart, seriesKeys);
    }
    drawScopeOverlay(ctx2d, chart);
    syncScopeReadout(chart);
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
      presetZone: resizeHandle ? (resizeHandle.dataset.chartPanelResize === 'top' ? 'resize-top' : 'resize-bottom') : null,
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
      const reading = chart.scopeCursors.length === 1
        ? readings.find((item) => item.key === chart.scopeCursors[0].key)
        : readings[0];
      if (reading) {
        if (chart.scopeCursors.length >= 2) chart.scopeCursors = [];
        chart.scopeCursors.push(reading);
      }
      scheduleChartPaint();
      return;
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
          baseMax: chart.bindingViewY?.[key]?.baseMax ?? null,
        },
      ])),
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
      state.charts.forEach((chart) => {
        if (chart.scopeHover) {
          chart.scopeHover = null;
          scheduleChartPaint();
        }
      });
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
    ctx.storage.scheduleLocalPrefsSave();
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
      const baseMin = chart.viewBaseXMin;
      const baseMax = chart.viewBaseXMax;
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
    ctx.storage.scheduleLocalPrefsSave();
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
      chart.hiddenBindings = (chart.hiddenBindings || []).includes(key)
        ? chart.hiddenBindings.filter((item) => item !== key)
        : [...(chart.hiddenBindings || []), key];
      chart.scopeCursors = [];
      scheduleChartPaint();
      return;
    }
    if (event.target.closest('[data-scope-pause]')) {
      setScopePaused(chart, !chart.pausedData);
      scheduleChartPaint();
      return;
    }
    if (event.target.closest('[data-scope-cursor]')) {
      chart.cursorMode = !chart.cursorMode;
      if (chart.cursorMode && !chart.pausedData) setScopePaused(chart, true);
      chart.scopeCursors = [];
      scheduleChartPaint();
      return;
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
      chart.bindings = getChartSelectableFields(chart.type)
        .filter((field) => group === 'all' || field.key.startsWith(`parsed.${group}.`))
        .map((field) => field.key);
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
    if (event.target.hasAttribute('data-scope-time-window')) {
      chart.timeWindowMs = clamp(Number(event.target.value) * 1000 || 10000, 10, 60000);
      resetChartView(chart);
    }
    if (event.target.hasAttribute('data-chart-fft-frame-interval')) {
      chart.fftFrameIntervalMs = Number(event.target.value) > 0 ? event.target.value : '';
      chart.fftCache = {};
      chart.scopeCursors = [];
      resetChartView(chart);
    }
    if (needsRebuild) {
      renderCharts(true);
      return;
    }
    syncChartViewUi(chart);
    syncChartCanvasHeightUi(chart);
    drawChart(chart);
  }

  return {
    createChart,
    applyChartAutoPreset,
    getFieldDisplayLabel,
    getFieldColor,
    getChartFieldColor,
    getResultCardColor,
    ensureChartYAxisBinding,
    canSelectChartYAxisBinding,
    canOpenChartViewPicker,
    getChartViewChipLabel,
    getBindingDragOffsetDelta,
    syncChartCanvasHeightUi,
    getChartFrameIntervalMs,
    getChartSelectableFields,
    normalizeChartBindings,
    getChartRenderSignature,
    syncRobotChartBindings,
    refreshChartChannelLists,
    renderChartPanel,
    captureChartScrollState,
    restoreChartScrollState,
    renderCharts,
    scheduleChartPaint,
    isPointerInsideChartOrderRegion,
    positionChartBindingPicker,
    positionActiveChartBindingPicker,
    syncChartViewUi,
    setChartManualView,
    resetChartView,
    setScopePaused,
    getScopeReadings,
    updateScopePointer,
    drawScopeOverlay,
    syncScopeReadout,
    drawChart,
    findChartFromEvent,
    getChartInteractionContext,
    getChartDragZone,
    getChartCursor,
    clearChartAxisHover,
    setChartAxisHover,
    applyChartDrag,
    handleChartPointerDown,
    handleChartPointerMove,
    handleChartPointerUp,
    handleChartWheel,
    handleChartClick,
    handleChartInput,
  };
}
