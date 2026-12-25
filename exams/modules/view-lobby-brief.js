import { isExamAndroidApp, resolveExamEntryState } from './entry-window.js';
import {
  applyRoomPayload,
  armWrittenGuard,
  disarmWrittenGuard,
  disposeActiveEditor,
  markAssetDownloadGrace,
  startBriefGateTimer,
  startRoomTimers,
  stopBriefGateTimer,
  stopRoomTimers,
} from './room-runtime.js';
import {
  api,
  ATTEMPT_STATUS_META,
  currentServerNowMs,
  esc,
  EXAM_STATUS_META,
  formatDurationClock,
  formatEntryWindowRange,
  formatMinuteDateTime,
  getAppEl,
  icon,
  nav,
  state,
  syncClockOffset,
  toast,
} from './state.js';
import {
  computeStageDir,
  confirmDeleteExam,
  mountWorkspaceShell,
  renderStageSkeleton,
  setStageContent,
} from './workspace-shell.js';

export async function openLobby() {
  const app = getAppEl();
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.stageDir = computeStageDir('publish');
  state.view = 'lobby';
  state.room = null;
  state.needsFullscreenGate = false;
  if (location.hash && location.hash !== '#/lobby') {
    history.replaceState(null, '', '#/lobby');
  }
  const hadCache = Boolean(state.lobby);
  if (hadCache) {
    renderLobby(true);
  } else if (state.shellPermissions) {
    const stage = mountWorkspaceShell('publish', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('cards'), true);
  } else if (app) {
    app.innerHTML = renderStageSkeleton('cards');
  }
  const fresh = await api('');
  if (seq !== state.navSeq) return;
  if (fresh.serverNow) syncClockOffset(fresh.serverNow);
  state.lobby = fresh;
  state.shellPermissions = fresh.permissions;
  renderLobby(!hadCache);
}

export async function openBrief(examId) {
  const app = getAppEl();
  ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'brief';
  history.replaceState(null, '', `#/exam/${encodeURIComponent(examId)}`);
  if (app) app.innerHTML = '<p class="exam-loading" role="status">正在加载考前须知…</p>';
  const res = await api(`/${encodeURIComponent(examId)}`);
  if (res.serverNow) syncClockOffset(res.serverNow);
  state.briefExam = res.exam;
  if (res.exam.myAttempt && ['practical', 'submitted', 'terminated_violation'].includes(res.exam.myAttempt.status)) {
    if (isExamAndroidApp() && res.exam.hasEntryWindow && res.exam.myAttempt.status === 'practical') {
      nav.render();
      return;
    }
    return nav.openAttempt(res.exam.myAttempt.id);
  }
  nav.render();
}

export async function startAndEnterExam(examId) {
  ++state.navSeq;
  disarmWrittenGuard();
  let fsOk = true;
  let enteredFsHere = false;
  const hasWritten = (state.briefExam?.writtenCount ?? 1) > 0;
  if (hasWritten && !document.fullscreenElement && document.documentElement.requestFullscreen) {
    try {
      await document.documentElement.requestFullscreen();
      enteredFsHere = true;
    } catch {
      fsOk = false;
    }
  }
  let payload;
  try {
    payload = await api(`/${encodeURIComponent(examId)}/start`, { method: 'POST', data: {} });
  } catch (err) {
    if (enteredFsHere && document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    throw err;
  }
  state.view = 'room';
  history.replaceState(null, '', `#/attempt/${encodeURIComponent(payload.attempt.id)}`);
  applyRoomPayload(payload);
  state.needsFullscreenGate = payload.attempt.status === 'written' && !fsOk && !document.fullscreenElement;
  nav.render();
  startRoomTimers();
  if (payload.attempt.status === 'written' && !state.needsFullscreenGate) {
    armWrittenGuard(500);
  } else {
    disarmWrittenGuard();
  }
}

export function renderLobby(animate = true) {
  const app = getAppEl();
  const data = state.lobby;
  if (!data || !app) return;
  const runner = data.runner;
  const tracks = data.tracks || [];
  const exams = (data.exams || []).filter((e) => state.trackFilter === 'all' || e.track === state.trackFilter);
  const canCreate = Boolean(data.permissions?.canCreate);
  const inAndroidApp = isExamAndroidApp();

  const cReady = Boolean(runner?.languages?.c?.available);
  const pyReady = Boolean(runner?.languages?.python?.available);

  const actionsHtml = canCreate ? `
    <button type="button" class="exam-btn exam-btn-primary" data-open-publish-exam>${icon('plus')}发布考试</button>
  ` : '';

  const stage = mountWorkspaceShell('publish', data.permissions, actionsHtml);
  const stageHtml = `
    <div class="exam-runtime-strip">
      <div class="exam-runtime-items">
        <strong>编译评测环境</strong>
        <span class="exam-badge ${cReady ? 'tone-green' : 'tone-red'}">${cReady ? `${icon('check')}C 语言就绪` : `${icon('x')}未检测到 gcc`}</span>
        <span class="exam-badge ${pyReady ? 'tone-green' : 'tone-red'}">${pyReady ? `${icon('check')}Python 3 就绪` : `${icon('x')}未检测到 Python`}</span>
        ${runner?.isolation ? `<span class="exam-badge">沙箱：${esc(runner.isolation)}</span>` : ''}
      </div>
      <span class="exam-muted">实机提交支持 .c / .h / .py / .sldprt / .sldasm / .slddrw / .step / .epro / .pdf / .zip 等</span>
    </div>

    <div class="exam-filter-bar" role="group" aria-label="按组别筛选">
      ${tracks.map((t) => `
        <button type="button" class="exam-pill" data-track-filter="${esc(t.id)}" aria-pressed="${String(state.trackFilter === t.id)}">${esc(t.label)}</button>
      `).join('')}
    </div>

    ${exams.length ? `
      <section class="exam-grid">
        ${exams.map((exam, idx) => {
          const stMeta = EXAM_STATUS_META[exam.status] || { label: exam.status, tone: 'muted' };
          const att = exam.myAttempt;
          const attMeta = att ? (ATTEMPT_STATUS_META[att.status] || { label: att.status, tone: 'muted' }) : null;
          const entryState = resolveExamEntryState(exam);
          const appRestricted = inAndroidApp && exam.hasEntryWindow;
          let entryBadgeHtml = '<span class="exam-badge">不限准入时间</span>';
          if (exam.hasEntryWindow) {
            const stateTag = entryState === 'upcoming'
              ? '<span class="exam-badge tone-amber">未到准入时间</span>'
              : entryState === 'closed'
                ? '<span class="exam-badge tone-red">准入已截止</span>'
                : '<span class="exam-badge tone-green">准入开放中</span>';
            entryBadgeHtml = `${stateTag}<span class="exam-badge tone-blue" title="到达结束时刻将立即强制交卷">准入：${esc(formatEntryWindowRange(exam.entryStartAt, exam.entryEndAt))}</span>`;
          }
          let primaryBtn = '';
          if (appRestricted && (!att || ['written', 'practical'].includes(att.status))) {
            primaryBtn = `<button type="button" class="exam-btn" disabled title="App 端暂未同步准入时间考场，请前往电脑浏览器网页端参加">请前往网页端参加（App 暂未同步）</button>`;
          } else if (!att && exam.canTake) {
            if (entryState === 'closed') {
              primaryBtn = `<button type="button" class="exam-btn" disabled>准入时间已结束</button>`;
            } else if (entryState === 'upcoming') {
              primaryBtn = `<button type="button" class="exam-btn" data-enter-exam="${esc(exam.id)}">查看须知（未到准入时间）</button>`;
            } else {
              primaryBtn = `<button type="button" class="exam-btn exam-btn-primary" data-enter-exam="${esc(exam.id)}">${icon('play')}进入考场</button>`;
            }
          } else if (att?.status === 'written') {
            primaryBtn = `<button type="button" class="exam-btn exam-btn-primary" data-resume-attempt="${esc(att.id)}">继续笔试</button>`;
          } else if (att?.status === 'practical') {
            primaryBtn = `<button type="button" class="exam-btn exam-btn-primary" data-resume-attempt="${esc(att.id)}">继续实机提交</button>`;
          } else if (att) {
            primaryBtn = `<button type="button" class="exam-btn exam-btn-blue" data-resume-attempt="${esc(att.id)}">查看答卷</button>`;
          }
          return `
            <article class="exam-card exam-stagger-item" style="--ex-idx:${idx}">
              <div class="exam-card-head">
                <div>
                  <div class="exam-card-title">${esc(exam.title)}</div>
                  <div class="exam-muted">出题人：${esc(exam.creatorName)} · 共 ${exam.totalPoints} 分</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <span class="exam-badge tone-purple">${esc(exam.trackLabel)}</span>
                  ${exam.canManage ? `<span class="exam-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>` : ''}
                </div>
              </div>
              ${exam.description ? `<p class="exam-card-desc">${esc(exam.description)}</p>` : ''}
              <div class="exam-card-meta">
                <span class="exam-badge tone-amber">笔试 ${exam.writtenCount} 题 / ${exam.writtenDurationMin} 分钟（切屏交卷）</span>
                ${exam.hasPractical ? `<span class="exam-badge tone-green">实机 ${exam.practicalCount} 题 / ${exam.practicalDurationMin} 分钟（可切屏）</span>` : '<span class="exam-badge">纯笔试</span>'}
                ${exam.scope === 'team_only' ? '<span class="exam-badge">仅限本组</span>' : ''}
              </div>
              <div class="exam-card-meta">
                ${entryBadgeHtml}
              </div>
              <div class="exam-card-status">
                ${att ? `
                  <span class="exam-badge tone-${attMeta.tone}">${esc(attMeta.label)}</span>
                  <span class="exam-muted">${att.status === 'written' ? '笔试作答中' : att.status === 'practical' ? '实机阶段进行中' : '答卷已封存（成绩不向考生展示）'}</span>
                ` : `<span class="exam-muted">${exam.hasEntryWindow ? (entryState === 'upcoming' ? `将于 ${esc(formatMinuteDateTime(exam.entryStartAt))} 开放入场` : entryState === 'closed' ? '本场准入与考试已截止' : `准入截止 ${esc(formatMinuteDateTime(exam.entryEndAt))}（到点强制收卷）`) : '尚未参加本场考试'}</span>`}
              </div>
              ${exam.canManage && exam.stats ? `
                <div class="exam-muted" style="font-size:12px">
                  参考 ${exam.stats.total} 人 · 已交卷 ${exam.stats.submitted + exam.stats.violated} · 待审批 <strong style="color:var(--ex-amber)">${exam.stats.pendingApproval || 0}</strong> · 已审批 ${exam.stats.approved || 0} · 待阅卷 ${exam.stats.ungraded}
                </div>
              ` : ''}
              <div class="exam-card-actions">
                ${primaryBtn}
                ${exam.canManage ? `
                  ${!inAndroidApp ? `<button type="button" class="exam-btn exam-btn-sm" data-edit-entry-window="${esc(exam.id)}">准入时间</button>` : ''}
                  ${exam.hasSourcePaper
                    ? `<button type="button" class="exam-btn exam-btn-sm" data-open-paper="${esc(exam.paperId)}">${icon('pencil')}编辑源试卷</button>`
                    : `<button type="button" class="exam-btn exam-btn-sm" data-save-as-paper="${esc(exam.id)}">${icon('download')}存为试卷</button>`}
                  <button type="button" class="exam-btn exam-btn-sm exam-btn-danger exam-card-delete-btn" data-delete-exam="${esc(exam.id)}">${icon('trash')}删除考试</button>
                ` : ''}
              </div>
            </article>
          `;
        }).join('')}
      </section>
    ` : `
      <div class="exam-empty">
        <p>当前筛选下暂无已发布的考试。</p>
        ${canCreate ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
            <button type="button" class="exam-btn exam-btn-primary" data-open-publish-exam>${icon('plus')}从试卷库发布考试</button>
            <button type="button" class="exam-btn" data-go-author>${icon('pencil')}去「编写试题」出题</button>
          </div>
        ` : ''}
      </div>
    `}
  `;
  setStageContent(stage, stageHtml, animate);

  app.querySelectorAll('[data-open-publish-exam]').forEach((btn) => {
    btn.onclick = () => nav.showPublishFromPaperModal();
  });
  stage.querySelectorAll('[data-go-author]').forEach((btn) => {
    btn.onclick = () => nav.openBuilder();
  });
  stage.querySelectorAll('[data-track-filter]').forEach((btn) => {
    btn.onclick = () => {
      if (state.trackFilter === btn.dataset.trackFilter) return;
      state.trackFilter = btn.dataset.trackFilter;
      state.stageDir = 'fade';
      renderLobby(true);
    };
  });
  stage.querySelectorAll('[data-enter-exam]').forEach((btn) => {
    btn.onclick = () => openBrief(btn.dataset.enterExam);
  });
  stage.querySelectorAll('[data-resume-attempt]').forEach((btn) => {
    btn.onclick = () => nav.openAttempt(btn.dataset.resumeAttempt);
  });
  stage.querySelectorAll('[data-open-paper]').forEach((btn) => {
    btn.onclick = () => nav.openBuilder(btn.dataset.openPaper);
  });
  stage.querySelectorAll('[data-save-as-paper]').forEach((btn) => {
    btn.onclick = async () => {
      const targetId = btn.dataset.saveAsPaper;
      btn.disabled = true;
      try {
        const res = await api(`/${encodeURIComponent(targetId)}/save-as-paper`, { method: 'POST', data: {} });
        toast(`已将试题快照保存到「编写试题」：${res.paper.title}`);
        await nav.openBuilder(res.paper.id);
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  });
  stage.querySelectorAll('[data-delete-exam]').forEach((btn) => {
    btn.onclick = () => {
      const target = exams.find((item) => item.id === btn.dataset.deleteExam);
      if (target) confirmDeleteExam(target, () => openLobby());
    };
  });
  stage.querySelectorAll('[data-edit-entry-window]').forEach((btn) => {
    btn.onclick = () => {
      const target = exams.find((item) => item.id === btn.dataset.editEntryWindow);
      if (target) nav.showEditExamEntryWindowModal(target);
    };
  });
}

export function renderBrief() {
  const app = getAppEl();
  stopBriefGateTimer();
  const exam = state.briefExam;
  if (!exam) return openLobby();
  if (!app) return;
  const hasAttempt = Boolean(exam.myAttempt);
  const appRestricted = isExamAndroidApp() && exam.hasEntryWindow;
  const defaultStartLabel = `${icon('play')}${exam.writtenCount > 0 ? '进入全屏并开始笔试' : '直接开始实机考试'}`;

  const computeStartBtnState = () => {
    if (appRestricted) {
      return { disabled: true, html: '请前往电脑网页端参加（App 暂未同步准入时间）' };
    }
    if (hasAttempt) {
      return { disabled: false, html: defaultStartLabel };
    }
    const entryState = resolveExamEntryState(exam);
    if (entryState === 'upcoming') {
      const remainMs = Math.max(0, Date.parse(exam.entryStartAt) - currentServerNowMs());
      return {
        disabled: true,
        html: `未到准入时间（距开放 ${formatDurationClock(remainMs)}）`,
      };
    }
    if (entryState === 'closed') {
      return { disabled: true, html: '准入时间已结束，无法开始考试' };
    }
    return { disabled: false, html: defaultStartLabel };
  };
  const initialBtn = computeStartBtnState();

  app.innerHTML = `
    <div class="exam-brief-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <button type="button" class="exam-btn exam-btn-sm" data-back-lobby>${icon('arrow-left')}返回考试大厅</button>
        <span class="exam-badge tone-purple">${esc(exam.trackLabel)}</span>
      </div>
      <div>
        <h1 style="font-size:24px;margin-bottom:6px">${esc(exam.title)}</h1>
        ${exam.description ? `<p class="exam-muted" style="white-space:pre-wrap">${esc(exam.description)}</p>` : ''}
      </div>

      ${exam.hasEntryWindow ? `
        <div class="exam-handoff-banner ${resolveExamEntryState(exam) === 'open' ? 'tone-green' : 'tone-amber'}" style="margin-bottom:0">
          <div>
            <strong>准入与强制收卷时间段：${esc(formatEntryWindowRange(exam.entryStartAt, exam.entryEndAt))}</strong>
            <div class="exam-muted" style="margin-top:3px">考生仅可在该时间段内点击「开始考试」入场；到达 <strong>${esc(formatMinuteDateTime(exam.entryEndAt))}</strong> 时，系统将对所有未交卷考生（含笔试与实机阶段）执行硬截止强制收卷。</div>
          </div>
        </div>
      ` : ''}

      <div class="exam-brief-stages">
        <div class="exam-stage-box">
          <strong>第一阶段：笔试部分（严格防切屏）</strong>
          <div class="exam-muted">共 ${exam.writtenCount} 题 · ${exam.writtenPoints} 分 · 限时 ${exam.writtenDurationMin} 分钟</div>
          <p class="exam-muted">需在全屏模式下完成；包含选择/判断/填空/简答以及 C / Python 在线编程题，支持页内编译运行与测试点评测。</p>
        </div>
        ${exam.hasPractical ? `
          <div class="exam-stage-box">
            <strong>第二阶段：实机部分（允许切屏 · 笔试已冻结）</strong>
            <div class="exam-muted">共 ${exam.practicalCount} 题 · ${exam.practicalPoints} 分 · 限时 ${exam.practicalDurationMin} 分钟</div>
            <p class="exam-muted">确认提交笔试后，笔试题目永久冻结不可修改；随后自动解除切屏监控并退出全屏，可切换至 SolidWorks / Keil / 嘉立创 EDA / 本地 IDE 完成后上传文件并最终交卷。</p>
          </div>
        ` : ''}
      </div>

      <div class="exam-rules-box">
        <strong>考场纪律与防切屏说明（请务必仔细阅读）</strong>
        <ul>
          <li>点击下方开始按钮后将自动进入<strong>全屏考试模式</strong>，开考前请先关闭聊天弹窗、系统通知与勿扰外软件。</li>
          <li><strong>笔试阶段禁止任何切屏行为</strong>：切换标签页、Alt+Tab 切换应用、窗口失焦、退出全屏（Esc / F11）或刷新关闭页面，达到 <strong>${exam.maxViolations} 次</strong>将<strong>立即强制结束整场考试并自动交卷</strong>（无法进入实机阶段）。</li>
          ${exam.hasPractical ? '<li><strong>笔试完成后</strong>请点击页面右上角「完成笔试，进入实机」：笔试答卷将被服务端冻结，随后即可正常切屏完成实机并上传 .c / .py / .sldprt 等文件，全部完成后再点击「确认最终交卷」。</li>' : ''}
          ${exam.hasEntryWindow ? `<li><strong>准入与硬截止时间约束</strong>：本场考试将于 <strong>${esc(formatMinuteDateTime(exam.entryEndAt))}</strong> 统一强制收卷，若剩余窗口不足单阶段标称时长，倒计时自动以该硬截止时刻为准。</li>` : ''}
        </ul>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap">
        <button type="button" class="exam-btn" data-back-lobby>暂不开始</button>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-start-now" ${initialBtn.disabled ? 'disabled' : ''}>
          ${initialBtn.html}
        </button>
      </div>
    </div>
  `;

  app.querySelectorAll('[data-back-lobby]').forEach((btn) => {
    btn.onclick = () => openLobby();
  });
  app.querySelectorAll('[data-exam-asset]').forEach((link) => {
    link.addEventListener('click', () => {
      markAssetDownloadGrace(2500);
    });
  });
  const startBtn = app.querySelector('#exam-start-now');
  let starting = false;
  if (exam.hasEntryWindow && !appRestricted && !hasAttempt && startBtn) {
    startBriefGateTimer(() => {
      if (state.view !== 'brief' || starting || !startBtn.isConnected) {
        stopBriefGateTimer();
        return;
      }
      const next = computeStartBtnState();
      startBtn.disabled = next.disabled;
      startBtn.innerHTML = next.html;
    }, 1000);
  }
  startBtn?.addEventListener('click', async (e) => {
    if (starting) return;
    starting = true;
    e.currentTarget.disabled = true;
    try {
      await startAndEnterExam(exam.id);
    } catch (err) {
      starting = false;
      toast(err.message || '无法开始考试');
      const next = computeStartBtnState();
      e.currentTarget.disabled = next.disabled;
      e.currentTarget.innerHTML = next.html;
    }
  });
}
