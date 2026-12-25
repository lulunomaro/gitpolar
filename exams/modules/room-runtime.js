import { createScope } from '../../ui/core/lifecycle.js';
import { createAntiSwitchGuard, GUARD_STATES } from './guard-fsm.js';
import {
  api,
  cloneData,
  formatDurationClock,
  getClockOffsetMs,
  getScaffoldTools,
  nav,
  state,
  syncClockOffset,
  toast,
} from './state.js';

let monacoModPromise = null;
let activeEditor = null;
let roomTimerScope = null;
let saveTimerScope = null;
let briefGateScope = null;
const saveCancelMap = new Map();
let writtenGuard = null;

export function collectSectionDrafts(section) {
  if (!state.room) return {};
  const questions = section === 'practical' ? state.room.practicalQuestions : state.room.writtenQuestions;
  const out = {};
  for (const q of questions || []) {
    if (state.drafts[q.id] !== undefined) {
      out[q.id] = state.drafts[q.id];
    }
  }
  return out;
}

function sendBeaconViolation(reason) {
  if (state.room?.attempt?.status !== 'written') return;
  const attemptId = state.room.attempt.id;
  // Keep beacon/keepalive body tiny (< 64 KiB Fetch keepalive limit) so termination never gets dropped.
  const tinyPayload = JSON.stringify({
    reason,
    detail: `浏览器触发 ${reason}`,
  });
  const url = `/api/exams/attempts/${encodeURIComponent(attemptId)}/violation`;
  let sent = false;
  try {
    sent = Boolean(navigator.sendBeacon?.(url, new Blob([tinyPayload], { type: 'text/plain' })));
  } catch {
    sent = false;
  }
  if (!sent) {
    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: tinyPayload,
    }).catch(() => {});
  }
}

async function handleWrittenViolation({ reason, detail }) {
  if (state.room?.attempt?.status !== 'written') {
    return { ignored: true, rearm: false };
  }
  const attemptId = state.room.attempt.id;
  const drafts = collectSectionDrafts('written');

  try {
    // Use normal POST (no 64 KiB keepalive cap) so large written drafts save cleanly before termination.
    const res = await api(`/attempts/${encodeURIComponent(attemptId)}/violation`, {
      method: 'POST',
      data: { reason, detail, drafts },
    });
    if (res.terminated && res.payload) {
      document.exitFullscreen?.().catch(() => {});
      applyRoomPayload(res.payload);
      nav.render();
      toast('检测到切屏或退出全屏，笔试已强制结束并自动交卷。', 6000);
      return { terminated: true, violationCount: res.violationCount };
    }
    if (!res.ignored && !res.terminated) {
      toast(`警告：已记录第 ${res.violationCount} 次切屏（达到 ${state.room.exam.maxViolations} 次将立即强制交卷）`, 5000);
      state.room.attempt.violationCount = res.violationCount;
      state.needsFullscreenGate = !document.fullscreenElement;
      nav.render();
      return {
        terminated: false,
        ignored: false,
        violationCount: res.violationCount,
        needsFullscreenGate: state.needsFullscreenGate,
        rearm: !state.needsFullscreenGate,
      };
    }
    return {
      ignored: Boolean(res.ignored),
      terminated: Boolean(res.terminated),
      violationCount: res.violationCount,
      rearm: !res.terminated,
    };
  } catch (err) {
    // Fallback tiny keepalive violation signal if the full request failed.
    await fetch(`/api/exams/attempts/${encodeURIComponent(attemptId)}/violation`, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason, detail }),
    }).catch(() => {});
    toast(err.message || '切屏上报失败');
    await nav.openAttempt(attemptId);
    return { ignored: true, rearm: false };
  }
}

function getWrittenGuard() {
  if (!writtenGuard) {
    writtenGuard = createAntiSwitchGuard({
      settleMs: 450,
      graceMs: () => Number(state.room?.exam?.graceMs || 0),
      maxViolations: () => Number(state.room?.exam?.maxViolations || 1),
      canArm: () => state.view === 'room' && state.room?.attempt?.status === 'written' && !state.needsFullscreenGate,
      onViolation: handleWrittenViolation,
      onPageLeave: ({ reason }) => sendBeaconViolation(reason),
      onBlockedShortcut: () => toast('笔试阶段禁止打开开发者工具或查看源码。'),
    });
  }
  return writtenGuard;
}

export function armWrittenGuard(settleMs = 450) {
  return getWrittenGuard().arm({ settleMs });
}

export function disarmWrittenGuard() {
  writtenGuard?.disarm();
}

export function disposeWrittenGuard() {
  writtenGuard?.dispose();
}

export function markAssetDownloadGrace(durationMs = 2500) {
  return Boolean(writtenGuard?.markAssetDownloadGrace(durationMs));
}

export function isWrittenGuardArmed() {
  return Boolean(writtenGuard?.isArmed);
}

export function getWrittenGuardState() {
  return writtenGuard ? writtenGuard.getState() : GUARD_STATES.IDLE;
}

export function stopBriefGateTimer() {
  if (briefGateScope) {
    briefGateScope.dispose();
    briefGateScope = null;
  }
}

export function startBriefGateTimer(fn, intervalMs = 1000) {
  stopBriefGateTimer();
  briefGateScope = createScope();
  return briefGateScope.setInterval(fn, intervalMs);
}

export function stopRoomTimers() {
  if (roomTimerScope) {
    roomTimerScope.dispose();
    roomTimerScope = null;
  }
  if (saveTimerScope) {
    saveTimerScope.dispose();
    saveTimerScope = null;
  }
  saveCancelMap.clear();
  stopBriefGateTimer();
}

export function loadMonacoModule() {
  monacoModPromise ??= import('../editor.js').catch((err) => {
    monacoModPromise = null;
    throw err;
  });
  return monacoModPromise;
}

export function getActiveEditor() {
  return activeEditor;
}

export function setActiveEditor(editor) {
  activeEditor = editor;
}

export function disposeActiveEditor() {
  if (activeEditor) {
    try {
      activeEditor.dispose();
    } catch {}
    activeEditor = null;
  }
}

export function applyRoomPayload(payload) {
  const { extractDisplayAndRanges } = getScaffoldTools();
  const switchedAttempt = state.lastAttemptId !== payload.attempt.id;
  if (switchedAttempt) {
    state.lastAttemptId = payload.attempt.id;
    state.drafts = {};
    state.codeBuffers = {};
    state.codeStdin = {};
    state.lastCompileResult = {};
    state.lastRunResult = {};
    state.lastCodeAction = {};
    state.saveStatus = '';
  }
  state.room = payload;
  syncClockOffset(payload.serverNow);
  const isEnded = ['submitted', 'terminated_violation'].includes(payload.attempt.status);
  const prevDrafts = switchedAttempt ? {} : state.drafts;
  state.drafts = {};
  for (const [qid, a] of Object.entries(payload.answers || {})) {
    state.drafts[qid] = cloneData(a.answer || {}, {});
  }
  const allQs = [...(payload.writtenQuestions || []), ...(payload.practicalQuestions || [])];
  for (const q of allQs) {
    if (!state.drafts[q.id] && prevDrafts[q.id] && !isEnded) {
      state.drafts[q.id] = prevDrafts[q.id];
    }
    if (q.type === 'code') {
      const langs = q.config?.allowedLanguages || ['c', 'python'];
      const cur = state.drafts[q.id];
      if (cur && typeof cur.code === 'string') {
        const lang = cur.language && langs.includes(cur.language) ? cur.language : langs[0];
        const template = q.config?.starterCode?.[lang] || '';
        const qFrozen = isEnded || (q.section === 'written' && payload.attempt.writtenFrozen);
        const extracted = extractDisplayAndRanges(template, cur.code, { allowLegacyFallback: qFrozen });
        state.drafts[q.id] = { language: lang, code: extracted.text };
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [lang]: extracted.text };
      }
      if (state.codeStdin[q.id] === undefined) {
        state.codeStdin[q.id] = q.config?.sampleInput ?? q.config?.publicTestCases?.[0]?.input ?? '';
      }
    }
  }
  if (payload.attempt.status === 'practical') {
    state.roomTab = payload.practicalQuestions?.length ? 'practical' : 'written';
  } else if (payload.attempt.status === 'written') {
    state.roomTab = 'written';
  } else {
    if (!['written', 'practical'].includes(state.roomTab)) state.roomTab = 'written';
    if (state.roomTab === 'practical' && !payload.practicalQuestions?.length) state.roomTab = 'written';
  }
  const activeList = state.roomTab === 'practical' ? payload.practicalQuestions : payload.writtenQuestions;
  if (!activeList?.some((q) => q.id === state.currentQId)) {
    state.currentQId = activeList?.[0]?.id || payload.writtenQuestions?.[0]?.id || payload.practicalQuestions?.[0]?.id || '';
  }
}

export function startRoomTimers() {
  stopRoomTimers();
  const attempt = state.room?.attempt;
  if (!attempt || !['written', 'practical'].includes(attempt.status)) return;

  roomTimerScope = createScope();

  const updateClock = () => {
    const el = document.querySelector('#exam-countdown');
    if (!el || !state.room) return;
    const deadlineIso = state.room.attempt.status === 'written'
      ? state.room.attempt.writtenDeadlineAt
      : state.room.attempt.practicalDeadlineAt;
    if (!deadlineIso) {
      el.textContent = '--:--';
      return;
    }
    const serverNowMs = Date.now() + getClockOffsetMs();
    const remainMs = Date.parse(deadlineIso) - serverNowMs;
    el.textContent = formatDurationClock(remainMs);
    el.classList.toggle('warn', remainMs <= 5 * 60_000 && remainMs > 60_000);
    el.classList.toggle('danger', remainMs <= 60_000);
    if (remainMs <= 0) {
      stopRoomTimers();
      disarmWrittenGuard();
      void nav.openAttempt(state.room.attempt.id);
    }
  };
  updateClock();
  roomTimerScope.setInterval(updateClock, 1000);

  roomTimerScope.setInterval(async () => {
    if (state.view !== 'room' || !state.room) return;
    try {
      const hb = await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/heartbeat`, { method: 'POST', data: {} });
      syncClockOffset(hb.serverNow);
      if (hb.writtenDeadlineAt !== undefined) state.room.attempt.writtenDeadlineAt = hb.writtenDeadlineAt;
      if (hb.practicalDeadlineAt !== undefined) state.room.attempt.practicalDeadlineAt = hb.practicalDeadlineAt;
      if (hb.hardDeadlineAt !== undefined && state.room.exam) {
        state.room.exam.entryEndAt = hb.hardDeadlineAt;
        state.room.exam.hasEntryWindow = Boolean(state.room.exam.entryStartAt && hb.hardDeadlineAt);
      }
      if (hb.status !== state.room.attempt.status) {
        disarmWrittenGuard();
        await nav.openAttempt(state.room.attempt.id);
      }
    } catch {
      // Ignore transient heartbeat errors.
    }
  }, 20_000);
}

export function scheduleSaveAnswer(questionId, answerObj) {
  state.drafts[questionId] = answerObj;
  const statusEl = typeof document !== 'undefined' ? document.querySelector('#exam-save-status') : null;
  if (statusEl) statusEl.textContent = '正在保存…';
  saveCancelMap.get(questionId)?.();
  if (!saveTimerScope || saveTimerScope.disposed) {
    saveTimerScope = createScope();
  }
  const cancel = saveTimerScope.setTimeout(async () => {
    saveCancelMap.delete(questionId);
    if (!state.room) return;
    try {
      await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/answers/${encodeURIComponent(questionId)}`, {
        method: 'PUT',
        data: { answer: answerObj },
      });
      const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      state.saveStatus = `已自动保存 ${stamp}`;
      const el = typeof document !== 'undefined' ? document.querySelector('#exam-save-status') : null;
      if (el) el.textContent = state.saveStatus;
      updateNavButtonsAnsweredState();
    } catch (err) {
      if (err.status === 409) {
        toast(err.message);
        await nav.openAttempt(state.room.attempt.id);
      } else {
        toast('自动保存失败：' + err.message);
      }
    }
  }, 600);
  saveCancelMap.set(questionId, cancel);
}

export function isQuestionAnswered(q) {
  const ans = state.drafts[q.id];
  if (q.type === 'file_upload') {
    const files = (state.room?.files || []).filter((f) => f.questionId === q.id);
    return files.length > 0;
  }
  if (!ans) return false;
  if (q.type === 'single_choice') return Boolean(ans.selected);
  if (q.type === 'multiple_choice') return Array.isArray(ans.selected) && ans.selected.length > 0;
  if (q.type === 'true_false') return ans.selected === true || ans.selected === false;
  if (q.type === 'fill_blank') return Array.isArray(ans.blanks) && ans.blanks.some((v) => String(v || '').trim().length > 0);
  if (q.type === 'short_answer') return Boolean(String(ans.text || '').trim());
  if (q.type === 'code') {
    const langs = q.config?.allowedLanguages || ['c', 'python'];
    const curLang = langs.includes(ans.language) ? ans.language : langs[0];
    const template = q.config?.starterCode?.[curLang] || '';
    return getScaffoldTools().isScaffoldCodeAnswered(template, ans.code || '');
  }
  return false;
}

export function updateNavButtonsAnsweredState() {
  if (!state.room || typeof document === 'undefined') return;
  const list = state.roomTab === 'practical' ? state.room.practicalQuestions : state.room.writtenQuestions;
  for (const q of list || []) {
    const btn = document.querySelector(`[data-q-jump="${q.id}"]`);
    if (btn) btn.classList.toggle('answered', isQuestionAnswered(q));
  }
}
