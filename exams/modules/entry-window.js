import { isAndroidApp } from '../../ui/core/android-bridge.js';
import { currentServerNowMs, esc, toast } from './state.js';

export function isExamAndroidApp(win = globalThis.window, nav = globalThis.navigator) {
  return isAndroidApp(win, nav);
}

export function resolveExamEntryState(exam, nowMs = currentServerNowMs()) {
  if (!exam?.hasEntryWindow || !exam.entryStartAt || !exam.entryEndAt) return 'unlimited';
  const startMs = Date.parse(exam.entryStartAt);
  const endMs = Date.parse(exam.entryEndAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 'unlimited';
  if (nowMs < startMs) return 'upcoming';
  if (nowMs >= endMs) return 'closed';
  return 'open';
}

export function toLocalDatetimeInputValue(msOrIso) {
  const ms = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function suggestedEntrySpanMinutes(meta) {
  const written = Math.max(1, Number(meta?.writtenDurationMin) || 60);
  const practical = meta?.hasPractical ? Math.max(0, Number(meta?.practicalDurationMin) || 90) : 0;
  return written + practical + 30;
}

export function defaultEntryWindowLocalPair(meta) {
  const tenMin = 10 * 60_000;
  const startMs = Math.ceil((currentServerNowMs() + 2 * 60_000) / tenMin) * tenMin;
  const endMs = startMs + suggestedEntrySpanMinutes(meta) * 60_000;
  return {
    startLocal: toLocalDatetimeInputValue(startMs),
    endLocal: toLocalDatetimeInputValue(endMs),
  };
}

export function renderEntryWindowFieldsHtml({ prefix, unlimited = false, startLocal = '', endLocal = '' }) {
  if (isExamAndroidApp()) {
    return `
      <div class="exam-entry-app-note" data-entry-app-gated="1">
        <strong>App 端暂未同步准入时间发布</strong>
        <span>当前在 Gitpolar Android 客户端内发布考试默认按「不限准入时间」处理；如需限定具体日期与准入/硬截止收卷时间段，请在电脑浏览器网页端操作。</span>
      </div>
    `;
  }
  return `
    <div class="exam-entry-window-box" id="${esc(prefix)}-box">
      <div class="exam-entry-window-head">
        <div>
          <strong>准入与强制收卷时间段</strong>
          <div class="exam-muted" style="font-size:12px">选择具体日期与起止时刻；到达结束时刻后将对所有未交卷考生强制收卷</div>
        </div>
        <label class="exam-check">
          <input type="checkbox" id="${esc(prefix)}-unlimited" name="unlimitedEntryTime" ${unlimited ? 'checked' : ''}>
          <span>不限准入时间</span>
        </label>
      </div>
      <div class="exam-entry-window-inputs" id="${esc(prefix)}-inputs" ${unlimited ? 'hidden' : ''}>
        <div class="exam-field">
          <label for="${esc(prefix)}-start">准入开始时间（最早可开考）</label>
          <input type="datetime-local" class="exam-input" id="${esc(prefix)}-start" name="entryStartLocal" value="${esc(startLocal)}" ${unlimited ? 'disabled' : 'required'}>
        </div>
        <div class="exam-field">
          <label for="${esc(prefix)}-end">准入结束时间（入场截止 & 硬截止交卷）</label>
          <input type="datetime-local" class="exam-input" id="${esc(prefix)}-end" name="entryEndLocal" value="${esc(endLocal)}" ${unlimited ? 'disabled' : 'required'}>
        </div>
      </div>
    </div>
  `;
}

export function bindEntryWindowFields(root, { prefix, getSpanMinutes }) {
  if (isExamAndroidApp()) return { updateSuggestedSpan() {} };
  const unlimEl = root.querySelector(`#${prefix}-unlimited`);
  const inputsWrap = root.querySelector(`#${prefix}-inputs`);
  const startEl = root.querySelector(`#${prefix}-start`);
  const endEl = root.querySelector(`#${prefix}-end`);
  let endManuallyEdited = false;

  const syncUnlimited = () => {
    const unlim = Boolean(unlimEl?.checked);
    if (inputsWrap) inputsWrap.hidden = unlim;
    if (startEl) {
      startEl.disabled = unlim;
      startEl.required = !unlim;
    }
    if (endEl) {
      endEl.disabled = unlim;
      endEl.required = !unlim;
    }
  };
  unlimEl?.addEventListener('change', syncUnlimited);
  endEl?.addEventListener('input', () => { endManuallyEdited = true; });
  startEl?.addEventListener('change', () => {
    const sMs = Date.parse(startEl.value);
    const eMs = Date.parse(endEl?.value || '');
    if (!Number.isFinite(sMs)) return;
    if (!endManuallyEdited || !Number.isFinite(eMs) || eMs <= sMs) {
      const spanMin = Math.max(15, Number(getSpanMinutes?.()) || 120);
      if (endEl) endEl.value = toLocalDatetimeInputValue(sMs + spanMin * 60_000);
    }
  });
  syncUnlimited();
  return {
    updateSuggestedSpan() {
      if (endManuallyEdited || !startEl || !endEl) return;
      const sMs = Date.parse(startEl.value);
      if (!Number.isFinite(sMs)) return;
      const spanMin = Math.max(15, Number(getSpanMinutes?.()) || 120);
      endEl.value = toLocalDatetimeInputValue(sMs + spanMin * 60_000);
    },
  };
}

export function collectEntryWindowPayload(root, prefix) {
  if (isExamAndroidApp()) {
    return { ok: true, data: { unlimitedEntryTime: true, entryStartAt: null, entryEndAt: null } };
  }
  const unlimEl = root.querySelector(`#${prefix}-unlimited`);
  if (unlimEl?.checked) {
    return { ok: true, data: { unlimitedEntryTime: true, entryStartAt: null, entryEndAt: null } };
  }
  const startVal = String(root.querySelector(`#${prefix}-start`)?.value || '').trim();
  const endVal = String(root.querySelector(`#${prefix}-end`)?.value || '').trim();
  if (!startVal || !endVal) {
    toast('请选择准入开始与结束时间，或勾选「不限准入时间」');
    return { ok: false };
  }
  const startMs = Date.parse(startVal);
  const endMs = Date.parse(endVal);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    toast('准入时间格式无效，请重新选择');
    return { ok: false };
  }
  if (endMs <= startMs) {
    toast('准入结束时间必须晚于准入开始时间');
    root.querySelector(`#${prefix}-end`)?.focus();
    return { ok: false };
  }
  if (endMs - startMs < 60_000) {
    toast('准入时间段至少需要 1 分钟');
    return { ok: false };
  }
  return {
    ok: true,
    data: {
      unlimitedEntryTime: false,
      entryStartAt: new Date(startMs).toISOString(),
      entryEndAt: new Date(endMs).toISOString(),
    },
  };
}
