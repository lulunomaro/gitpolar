import { createScope } from '../../ui/core/lifecycle.js';
import {
  HW_STATUS_META,
  api,
  beginRoute,
  bindFilePreviewEvents,
  cloneData,
  esc,
  formatAllowedFormatsSummary,
  formatBytes,
  formatDateTime,
  formatDueBadge,
  getAppRoot,
  icon,
  nav,
  openConfirmModal,
  renderSubmissionFilesHtml,
  state,
  syncHash,
  toast,
  uploadWithProgress,
} from './state.js';
import {
  computeStageDir,
  mountWorkspaceShell,
  renderStageSkeleton,
  resolveGroupList,
  setStageContent,
} from './workspace-shell.js';

let workScope = createScope();
const pendingSaveCancels = new Map();

export function clearSaveTimers() {
  for (const cancel of pendingSaveCancels.values()) {
    cancel();
  }
  pendingSaveCancels.clear();
  workScope.dispose();
  workScope = createScope();
}

nav.clearSaveTimers = clearSaveTimers;

export async function openLobby() {
  const seq = beginRoute();
  state.stageDir = computeStageDir('list');
  state.view = 'list';
  syncHash('#/list', { allowEmpty: true });
  if (state.shellPermissions) {
    const stage = mountWorkspaceShell('list', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('cards'), false);
  }
  try {
    const data = await api('');
    if (seq !== state.navSeq) return;
    state.lobby = data;
    renderLobby(true);
  } catch (err) {
    if (seq !== state.navSeq) return;
    const app = getAppRoot();
    if (app) app.innerHTML = `<div class="hw-empty"><p>${esc(err.message)}</p></div>`;
  }
}

export function applyWorkPayload(data) {
  state.work = data;
  state.drafts = {};
  state.saveStatus = '';
  for (const q of data.questions || []) {
    const rec = data.answers?.[q.id];
    if (rec?.answer) state.drafts[q.id] = cloneData(rec.answer, {});
  }
  if (!state.currentQId || !(data.questions || []).some((q) => q.id === state.currentQId)) {
    state.currentQId = data.questions?.[0]?.id || '';
  }
}

export async function openWork(homeworkId) {
  const seq = beginRoute();
  state.view = 'work';
  syncHash(`#/work/${encodeURIComponent(homeworkId)}`);
  const app = getAppRoot();
  if (app) app.innerHTML = `<p class="hw-loading" role="status">正在进入作业提交页…</p>`;
  try {
    const data = await api(`/${encodeURIComponent(homeworkId)}/start`, { method: 'POST', data: {} });
    if (seq !== state.navSeq) return;
    applyWorkPayload(data);
    renderWork();
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await openLobby();
  }
}

export function renderLobby(animate = true) {
  const app = getAppRoot();
  const data = state.lobby;
  if (!app || !data) return;
  const allItems = data.homeworks || [];
  const trackTabs = resolveGroupList(data.tracks || [], allItems);
  const canCreate = Boolean(data.permissions?.canCreate);

  const filtered = allItems.filter((hw) => {
    if (state.trackFilter !== 'all' && hw.track !== state.trackFilter) return false;
    const sub = hw.mySubmission;
    if (state.statusFilter === 'todo') return !sub || sub.status === 'draft';
    if (state.statusFilter === 'submitted') return sub?.status === 'submitted' && sub.reviewStatus !== 'rejected' && sub.gradingStatus !== 'graded';
    if (state.statusFilter === 'rejected') return sub?.reviewStatus === 'rejected';
    if (state.statusFilter === 'graded') return sub?.gradingStatus === 'graded';
    return true;
  });

  const actionsHtml = canCreate
    ? `<button type="button" class="hw-btn hw-btn-primary" data-quick-create>${icon('plus')}发布作业</button>`
    : '';
  const stage = mountWorkspaceShell('list', data.permissions, actionsHtml);
  if (!stage) return;

  const stageHtml = `
    <div class="hw-filter-row">
      <div class="hw-filter-bar" role="group" aria-label="按组别筛选作业">
        ${trackTabs.map((t) => `
          <button type="button" class="hw-pill" data-track-filter="${esc(t.id)}" aria-pressed="${String(state.trackFilter === t.id)}">
            <span>${esc(t.label)}</span>
            ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
          </button>
        `).join('')}
      </div>
      <div class="hw-filter-bar" role="group" aria-label="按完成状态筛选">
        ${[
          ['all', '全部'],
          ['todo', '待完成'],
          ['submitted', '已提交'],
          ['rejected', '需修改'],
          ['graded', '已批改'],
        ].map(([k, label]) => `
          <button type="button" class="hw-pill" data-status-filter="${k}" aria-pressed="${String(state.statusFilter === k)}">${label}</button>
        `).join('')}
      </div>
    </div>

    ${filtered.length ? `
      <section class="hw-grid">
        ${filtered.map((hw) => {
          const stMeta = HW_STATUS_META[hw.status] || { label: hw.status, tone: 'muted' };
          const dueMeta = formatDueBadge(hw);
          const sub = hw.mySubmission;
          let statusBlock = '<span class="hw-muted">尚未提交文件</span>';
          let primaryBtn = hw.status === 'published'
            ? `<button type="button" class="hw-btn hw-btn-primary" data-open-work="${esc(hw.id)}">${icon('upload')}去提交作业</button>`
            : `<span class="hw-muted">已关闭</span>`;

          if (sub) {
            if (sub.status === 'draft') {
              statusBlock = `<span class="hw-badge tone-amber">草稿保存中</span><span class="hw-muted">更新于 ${formatDateTime(sub.updatedAt)}</span>`;
              primaryBtn = hw.status === 'published'
                ? `<button type="button" class="hw-btn hw-btn-primary" data-open-work="${esc(hw.id)}">继续提交</button>`
                : `<button type="button" class="hw-btn" data-open-work="${esc(hw.id)}">查看草稿</button>`;
            } else if (sub.reviewStatus === 'rejected') {
              statusBlock = `<span class="hw-badge tone-red">已驳回需修改</span><span class="hw-muted">${esc(sub.reviewNote || '请按组长意见修改后重交')}</span>`;
              primaryBtn = hw.status === 'published' && hw.allowResubmit
                ? `<button type="button" class="hw-btn hw-btn-primary" data-open-work="${esc(hw.id)}">修改并重交</button>`
                : `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看提交</button>`;
            } else if (sub.gradingStatus === 'graded') {
              statusBlock = `
                <span class="hw-badge tone-green">已批改</span>
                ${sub.totalScore !== null ? `<strong style="color:var(--hw-green)">${sub.totalScore} / ${hw.totalPoints} 分</strong>` : '<span class="hw-muted">已完成批改</span>'}
                ${sub.graderComment ? `<span class="hw-muted">评语：${esc(sub.graderComment.slice(0, 42))}</span>` : ''}
              `;
              primaryBtn = `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看批改反馈</button>`;
            } else if (sub.reviewStatus === 'approved') {
              statusBlock = `<span class="hw-badge tone-blue">已审批 · 待批改</span><span class="hw-muted">${sub.isLate ? '逾期补交 · ' : ''}提交于 ${formatDateTime(sub.submittedAt)}</span>`;
              primaryBtn = `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看提交</button>`;
            } else {
              statusBlock = `<span class="hw-badge tone-amber">已提交 · 待审批</span><span class="hw-muted">${sub.isLate ? '逾期补交 · ' : ''}第 ${sub.revision} 次提交</span>`;
              primaryBtn = `<button type="button" class="hw-btn hw-btn-blue" data-open-work="${esc(hw.id)}">查看 / 修改</button>`;
            }
          }

          return `
            <article class="hw-card">
              <div class="hw-card-head">
                <div>
                  <div class="hw-card-title">${esc(hw.title)}</div>
                  <div class="hw-muted">布置人：${esc(hw.creatorName)} · ${hw.questionCount} 项 · 满分 ${hw.totalPoints} 分</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
                  <span class="hw-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>
                </div>
              </div>
              ${hw.description ? `<p class="hw-card-desc">${esc(hw.description)}</p>` : ''}
              <div class="hw-card-meta">
                <span class="hw-badge${dueMeta.tone ? ` tone-${dueMeta.tone}` : ''}">${icon('clock')}${esc(dueMeta.label)}</span>
                ${hw.targetMode === 'selected'
                  ? `<span class="hw-badge tone-blue" title="${esc((hw.targetMembers || []).map((m) => m.name).join('、'))}">${hw.canManage ? `指定 ${hw.targetCount} 人` : '指定作业'}</span>`
                  : (hw.scope === 'team_only' ? '<span class="hw-badge">仅限本组</span>' : '')}
                ${hw.assetCount > 0 ? `<span class="hw-badge tone-blue">${hw.assetCount} 份参考资料</span>` : ''}
              </div>
              <div class="hw-card-status">${statusBlock}</div>
              ${hw.canManage && hw.stats ? `
                <div class="hw-muted" style="font-size:12px">
                  提交 ${hw.stats.submittedCount}/${hw.stats.expectedCount} (${hw.stats.submitRate}%) · 待审 <strong style="color:var(--hw-amber)">${hw.stats.pendingApproval}</strong> · 待批 ${hw.stats.ungradedApproved} · 已批 ${hw.stats.graded}
                </div>
              ` : ''}
              <div class="hw-card-actions">
                ${primaryBtn}
                ${hw.canManage ? `
                  <button type="button" class="hw-btn hw-btn-sm" data-goto-publish="${esc(hw.id)}">${icon('pencil')}编辑</button>
                  <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-hw="${esc(hw.id)}">${icon('trash')}删除</button>
                ` : ''}
              </div>
            </article>
          `;
        }).join('')}
      </section>
    ` : `
      <div class="hw-empty">
        <p><strong>当前筛选下暂无作业</strong></p>
        <p class="hw-muted">${canCreate ? '你可以点击上方「发布作业」为本组布置新作业。' : '组长发布作业后会显示在此处。'}</p>
        ${canCreate ? `<button type="button" class="hw-btn hw-btn-primary" data-quick-create>${icon('plus')}发布新作业</button>` : ''}
      </div>
    `}
  `;

  setStageContent(stage, stageHtml, animate);
  app.querySelectorAll('[data-quick-create]').forEach((b) => {
    b.onclick = () => nav.showCreateHomeworkModal(data, { preferredTrack: state.trackFilter });
  });
  stage.querySelectorAll('[data-track-filter]').forEach((b) => {
    b.onclick = () => { state.trackFilter = b.dataset.trackFilter; renderLobby(false); };
  });
  stage.querySelectorAll('[data-status-filter]').forEach((b) => {
    b.onclick = () => { state.statusFilter = b.dataset.statusFilter; renderLobby(false); };
  });
  stage.querySelectorAll('[data-open-work]').forEach((b) => {
    b.onclick = () => void openWork(b.dataset.openWork);
  });
  stage.querySelectorAll('[data-goto-publish]').forEach((b) => {
    b.onclick = () => void nav.openPublish(b.dataset.gotoPublish);
  });
  stage.querySelectorAll('[data-del-hw]').forEach((b) => {
    const hw = allItems.find((h) => h.id === b.dataset.delHw);
    b.onclick = () => hw && nav.confirmDeleteHomework(hw, () => openLobby());
  });
}

function isWorkQuestionAnswered(q) {
  const ans = state.drafts[q.id];
  const files = state.work?.filesByQuestion?.[q.id] || [];
  return files.length > 0 || Boolean(ans?.text?.trim());
}

function updateWorkNavAnsweredState() {
  const app = getAppRoot();
  if (!app) return;
  for (const q of state.work?.questions || []) {
    const btn = app.querySelector(`[data-work-q="${q.id}"]`);
    if (btn) btn.classList.toggle('is-answered', isWorkQuestionAnswered(q));
  }
}

function scheduleSaveAnswer(questionId, answerObj) {
  state.drafts[questionId] = answerObj;
  if (!state.work?.submission?.canEdit) return;
  const subId = state.work.submission.id;
  const prevCancel = pendingSaveCancels.get(questionId);
  if (prevCancel) prevCancel();
  state.saveStatus = '正在保存说明…';
  const app = getAppRoot();
  const indicator = app?.querySelector('#hw-save-status');
  if (indicator) indicator.textContent = state.saveStatus;

  const cancel = workScope.setTimeout(async () => {
    pendingSaveCancels.delete(questionId);
    try {
      await api(`/submissions/${encodeURIComponent(subId)}/answers/${encodeURIComponent(questionId)}`, {
        method: 'PUT',
        data: { answer: answerObj },
      });
      state.saveStatus = '说明已自动保存';
      const ind = getAppRoot()?.querySelector('#hw-save-status');
      if (ind) ind.textContent = state.saveStatus;
      updateWorkNavAnsweredState();
    } catch (err) {
      state.saveStatus = `保存失败：${err.message}`;
      const ind = getAppRoot()?.querySelector('#hw-save-status');
      if (ind) ind.textContent = state.saveStatus;
    }
  }, 450);
  pendingSaveCancels.set(questionId, cancel);
}

export function renderWork() {
  const app = getAppRoot();
  const data = state.work;
  if (!app || !data) return;
  const { homework: hw, homeworkAssets = [], submission: sub, questions = [], answers = {}, filesByQuestion = {} } = data;
  const canEdit = Boolean(sub.canEdit);
  const dueMeta = formatDueBadge(hw);
  const currentQ = questions.find((q) => q.id === state.currentQId) || questions[0] || null;
  if (currentQ) state.currentQId = currentQ.id;
  const qIndex = currentQ ? questions.findIndex((q) => q.id === currentQ.id) : 0;
  const answeredCount = questions.filter(isWorkQuestionAnswered).length;

  let bannerHtml = '';
  if (sub.reviewStatus === 'rejected') {
    bannerHtml = `
      <div class="hw-banner tone-red">
        <div>
          <strong>作业已被组长驳回：</strong>${esc(sub.reviewNote || '请检查要求并补充文件后重新提交。')}
          ${sub.reviewApproverName ? `<span class="hw-muted">（${esc(sub.reviewApproverName)} · ${formatDateTime(sub.reviewApprovedAt)}）</span>` : ''}
        </div>
      </div>
    `;
  } else if (sub.gradingStatus === 'graded' && sub.revealScore) {
    bannerHtml = `
      <div class="hw-banner tone-green">
        <div>
          <strong>批改已完成！</strong>
          总分 <strong style="font-size:17px">${sub.totalScore} / ${hw.totalPoints}</strong>
          ${sub.graderComment ? `<div style="margin-top:4px"><strong>总评：</strong>${esc(sub.graderComment)}</div>` : ''}
        </div>
      </div>
    `;
  } else if (sub.status === 'submitted' && sub.reviewStatus === 'pending_approval') {
    bannerHtml = `
      <div class="hw-banner tone-amber">
        <span><strong>已提交（第 ${sub.revision} 次）：</strong>提交于 ${formatDateTime(sub.submittedAt)}${sub.isLate ? '（逾期补交）' : ''}，当前等待组长审批。</span>
        ${sub.canWithdraw ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-withdraw-btn">撤回修改</button>` : ''}
      </div>
    `;
  } else if (sub.status === 'submitted' && sub.reviewStatus === 'approved') {
    bannerHtml = `
      <div class="hw-banner tone-blue">
        <span><strong>组长已审批通过：</strong>提交于 ${formatDateTime(sub.submittedAt)}，正在等待批改评分。</span>
      </div>
    `;
  }

  app.innerHTML = `
    <div class="hw-page-head no-tabs">
      <div class="hw-page-title-wrap" style="flex-wrap:wrap">
        <button type="button" class="hw-btn hw-btn-sm" id="hw-back-lobby">${icon('arrow-left')}返回作业</button>
        <h1>${esc(hw.title)}</h1>
        <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
        <span class="hw-badge${dueMeta.tone ? ` tone-${dueMeta.tone}` : ''}">${icon('clock')}${esc(dueMeta.label)}</span>
      </div>
      <div class="hw-page-actions">
        <span class="hw-muted" id="hw-save-status">${esc(state.saveStatus)}</span>
        ${canEdit ? `<button type="button" class="hw-btn hw-btn-primary" id="hw-submit-btn">${icon('check')}${sub.reviewStatus === 'rejected' ? '重新提交作业' : '提交作业'}</button>` : ''}
      </div>
    </div>

    ${bannerHtml}

    ${hw.description || homeworkAssets.length ? `
      <div class="hw-panel">
        <div class="hw-panel-head"><strong>${icon('info')}作业说明与参考资料</strong><span class="hw-muted">共 ${questions.length} 个提交项 · 满分 ${hw.totalPoints} 分 · 已上传 ${sub.totalFileCount || 0} 个文件</span></div>
        <div class="hw-panel-body">
          ${hw.description ? `<div style="white-space:pre-wrap;line-height:1.6">${esc(hw.description)}</div>` : ''}
          ${homeworkAssets.length ? `
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <span class="hw-muted">参考资料：</span>
              ${homeworkAssets.map((a) => `<a class="hw-btn hw-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>`).join('')}
            </div>
          ` : ''}
        </div>
      </div>
    ` : ''}

    ${currentQ ? `
      <div class="hw-work-layout${questions.length <= 1 ? ' single-col' : ''}">
        ${questions.length > 1 ? `
          <aside class="hw-work-sidebar">
            <div class="hw-panel" style="margin-bottom:0">
              <div class="hw-panel-head"><strong>提交项导航</strong><span class="hw-muted">${answeredCount}/${questions.length}</span></div>
              <div class="hw-panel-body">
                <div class="hw-q-nav-grid">
                  ${questions.map((q, i) => `
                    <button type="button" class="hw-q-nav-btn${isWorkQuestionAnswered(q) ? ' is-answered' : ''}${q.id === currentQ.id ? ' is-current' : ''}" data-work-q="${esc(q.id)}">${i + 1}</button>
                  `).join('')}
                </div>
              </div>
            </div>
          </aside>
        ` : ''}
        <section class="hw-panel" style="margin-bottom:0">
          ${renderWorkQuestionHtml(currentQ, qIndex, questions.length, canEdit, answers[currentQ.id], filesByQuestion[currentQ.id] || [], sub.revealScore)}
        </section>
      </div>
    ` : `<div class="hw-empty"><p>该作业暂未配置文件提交项。</p></div>`}
  `;

  app.querySelector('#hw-back-lobby')?.addEventListener('click', () => void openLobby());
  app.querySelector('#hw-withdraw-btn')?.addEventListener('click', async () => {
    try {
      const updated = await api(`/submissions/${encodeURIComponent(sub.id)}/withdraw`, { method: 'POST', data: {} });
      applyWorkPayload(updated);
      toast('已撤回为草稿状态，修改文件后请重新提交');
      renderWork();
    } catch (err) {
      toast(err.message);
    }
  });
  app.querySelector('#hw-submit-btn')?.addEventListener('click', () => {
    const missing = questions.filter((q) => q.required && !isWorkQuestionAnswered(q));
    const totalUploaded = questions.reduce((acc, q) => acc + (filesByQuestion[q.id]?.length || 0), 0);
    const isPast = hw.dueAt && Date.now() > Date.parse(hw.dueAt);
    openConfirmModal({
      title: sub.reviewStatus === 'rejected' ? '确认重新提交作业？' : '确认提交作业？',
      messageHtml: `
        <p>共 ${questions.length} 个交付项，已上传 <strong>${totalUploaded}</strong> 个文件（完成 ${questions.filter(isWorkQuestionAnswered).length}/${questions.length} 项）。</p>
        ${missing.length ? `<p style="color:var(--hw-amber);margin-top:6px">提示：还有 ${missing.length} 项必交内容尚未上传文件或填写说明（${missing.map((q) => esc(q.title)).join('、')}），仍可继续提交。</p>` : ''}
        ${isPast ? `<p style="color:var(--hw-amber);margin-top:6px">当前已超过截止时间，本次提交将标记为「逾期补交」。</p>` : ''}
        <p class="hw-muted" style="margin-top:6px">提交后将通知组长审批，审批通过后进入批改评分。</p>
      `,
      confirmText: '确认提交',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        clearSaveTimers();
        const updated = await api(`/submissions/${encodeURIComponent(sub.id)}/submit`, {
          method: 'POST',
          data: { drafts: state.drafts },
        });
        applyWorkPayload(updated);
        toast(updated?.submission?.reviewStatus === 'approved' ? '作业已提交，并已自动审批通过！' : '作业已提交！等待组长审批');
        renderWork();
      },
    });
  });

  app.querySelectorAll('[data-work-q]').forEach((btn) => {
    btn.onclick = () => {
      state.currentQId = btn.dataset.workQ;
      renderWork();
    };
  });
  if (currentQ) bindWorkQuestionEvents(currentQ, questions, qIndex, canEdit);
}

function renderWorkQuestionHtml(q, idx, total, canEdit, savedRec, qFiles, revealScore) {
  const ans = state.drafts[q.id] || savedRec?.answer || {};
  const disabledAttr = canEdit ? '' : 'disabled';
  const allowedExts = Array.isArray(q.config?.allowedExtensions) ? q.config.allowedExtensions : [];
  const maxFiles = q.config?.maxFiles || 10;
  const acceptAttr = allowedExts.length ? ` accept="${esc(allowedExts.join(','))}"` : '';

  const body = `
    ${canEdit ? `
      <div class="hw-dropzone" id="hw-file-dropzone">
        <p style="margin-bottom:6px"><strong>拖拽文件到此处，或点击选择多个文件上传</strong></p>
        <p class="hw-muted" style="margin-bottom:10px;line-height:1.55">
          最多 ${maxFiles} 个文件，不限文件大小<br>
          支持格式：${esc(formatAllowedFormatsSummary(q.config))}
        </p>
        <label class="hw-btn hw-btn-primary">
          ${icon('upload')}选择文件上传
          <input type="file" id="hw-file-input" multiple${acceptAttr} hidden>
        </label>
        <div id="hw-upload-progress" class="hw-muted" style="margin-top:8px"></div>
      </div>
    ` : ''}
    <div id="hw-file-list">
      ${renderSubmissionFilesHtml(qFiles, { canDelete: canEdit, emptyText: '暂未上传文件。' })}
    </div>
    <div class="hw-field">
      <label>提交说明 / 备注${q.config?.requireNote ? '（必填）' : '（选填）'}</label>
      <textarea class="hw-textarea" id="hw-file-note" placeholder="可补充文件清单、编译/运行环境、模型版本、实测现象或遇到的问题…" ${disabledAttr}>${esc(ans.text || '')}</textarea>
    </div>
  `;

  let feedbackHtml = '';
  if (revealScore && savedRec) {
    const shownScore = savedRec.manualScore ?? 0;
    feedbackHtml += `
      <div class="hw-banner tone-blue" style="margin-bottom:0">
        <div>
          <strong>本项得分：${shownScore} / ${q.points} 分</strong>
          ${savedRec.graderNote ? `<div style="margin-top:4px"><strong>批改评语：</strong>${esc(savedRec.graderNote)}</div>` : ''}
        </div>
      </div>
    `;
  }

  return `
    <div class="hw-panel-head">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        ${total > 1 ? `<span class="hw-badge">#${idx + 1} / ${total}</span>` : ''}
        <span class="hw-badge tone-blue">文件提交</span>
        <span class="hw-badge tone-purple">${q.points} 分</span>
        <strong>${esc(q.title)}</strong>
      </div>
      ${total > 1 ? `
        <div style="display:flex;gap:6px">
          <button type="button" class="hw-btn hw-btn-sm" id="hw-prev-q" ${idx === 0 ? 'disabled' : ''}>上一项</button>
          <button type="button" class="hw-btn hw-btn-sm" id="hw-next-q" ${idx === total - 1 ? 'disabled' : ''}>下一项</button>
        </div>
      ` : ''}
    </div>
    <div class="hw-panel-body">
      ${q.prompt ? `<div style="white-space:pre-wrap;line-height:1.65">${esc(q.prompt)}</div>` : ''}
      ${q.assets?.length ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <span class="hw-muted">参考附件：</span>
          ${q.assets.map((a) => `<a class="hw-btn hw-btn-sm" href="${esc(a.url)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>`).join('')}
        </div>
      ` : ''}
      ${body}
      ${feedbackHtml}
    </div>
  `;
}

function bindWorkQuestionEvents(q, questions, idx, canEdit) {
  const app = getAppRoot();
  if (!app || !state.work?.submission) return;
  const subId = state.work.submission.id;
  app.querySelector('#hw-prev-q')?.addEventListener('click', () => {
    if (idx > 0) { state.currentQId = questions[idx - 1].id; renderWork(); }
  });
  app.querySelector('#hw-next-q')?.addEventListener('click', () => {
    if (idx < questions.length - 1) { state.currentQId = questions[idx + 1].id; renderWork(); }
  });

  bindFilePreviewEvents(app);

  const note = app.querySelector('#hw-file-note');
  if (note && canEdit) note.oninput = () => scheduleSaveAnswer(q.id, { text: note.value });
  const uploadFiles = async (fileList) => {
    const prog = app.querySelector('#hw-upload-progress');
    for (const file of Array.from(fileList || [])) {
      const fd = new FormData();
      fd.append('questionId', q.id);
      fd.append('file', file);
      try {
        if (prog) prog.textContent = `正在上传 ${file.name}…`;
        const res = await uploadWithProgress(`/api/homework/submissions/${encodeURIComponent(subId)}/files`, fd, (pct) => {
          if (prog) prog.textContent = `正在上传 ${file.name} (${pct}%)…`;
        });
        if (!state.work.filesByQuestion[q.id]) state.work.filesByQuestion[q.id] = [];
        state.work.filesByQuestion[q.id].push(res.file);
        state.work.submission.totalFileCount = (state.work.submission.totalFileCount || 0) + 1;
        toast(`已上传 ${file.name}`);
      } catch (err) {
        toast(err.message);
      }
    }
    renderWork();
  };
  const fileInput = app.querySelector('#hw-file-input');
  if (fileInput) fileInput.onchange = () => void uploadFiles(fileInput.files);
  const dz = app.querySelector('#hw-file-dropzone');
  if (dz) {
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('is-dragover'); };
    dz.ondragleave = () => dz.classList.remove('is-dragover');
    dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('is-dragover'); void uploadFiles(e.dataTransfer?.files); };
  }
  app.querySelectorAll('[data-del-sub-file]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/submissions/${encodeURIComponent(subId)}/files/${encodeURIComponent(btn.dataset.delSubFile)}`, { method: 'DELETE' });
        state.work.filesByQuestion[q.id] = (state.work.filesByQuestion[q.id] || []).filter((f) => f.id !== btn.dataset.delSubFile);
        state.work.submission.totalFileCount = Math.max(0, (state.work.submission.totalFileCount || 0) - 1);
        toast('已删除文件');
        renderWork();
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  });
}
