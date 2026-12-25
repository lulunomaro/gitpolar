import { writeClipboardText } from '../../ui/core/clipboard.js';
import {
  bindEntryWindowFields,
  collectEntryWindowPayload,
  defaultEntryWindowLocalPair,
  isExamAndroidApp,
  renderEntryWindowFieldsHtml,
  suggestedEntrySpanMinutes,
  toLocalDatetimeInputValue,
} from './entry-window.js';
import {
  disarmWrittenGuard,
  disposeActiveEditor,
  stopRoomTimers,
} from './room-runtime.js';
import {
  api,
  cloneData,
  closeModal,
  esc,
  getAppEl,
  getModalSessionToken,
  getScaffoldTools,
  icon,
  isModalOpen,
  nav,
  openConfirmModal,
  openModal,
  QUESTION_TYPE_LABELS,
  state,
  toast,
} from './state.js';
import {
  computeStageDir,
  confirmDeletePaper,
  mountWorkspaceShell,
  renderStageSkeleton,
  runSafeNav,
  setStageContent,
} from './workspace-shell.js';

export function builderRenderSignature(center, builder) {
  try {
    return JSON.stringify({
      selectedPaperId: center?.selectedPaperId || '',
      papers: (center?.papers || []).map((p) => [p.id, p.title, p.updatedAt, p.writtenCount, p.practicalCount, p.publishedCount]),
      paper: builder?.paper || null,
      questions: builder?.questions || [],
    });
  } catch {
    return '';
  }
}

export async function openBuilder(selectedPaperId = '', { legacyExamFallback = false, forceRender = false } = {}) {
  const app = getAppEl();
  const seq = ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  const switchingTab = state.view !== 'builder';
  const prevSelectedId = state.authorCenter?.selectedPaperId || state.builder?.paper?.id || '';
  state.stageDir = switchingTab ? computeStageDir('author') : 'fade';
  state.view = 'builder';
  const targetHash = selectedPaperId ? `#/paper/${encodeURIComponent(selectedPaperId)}` : '#/author';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
  const hasCachedAuthorPerm = Boolean(state.shellPermissions?.canAccessAuthor ?? state.shellPermissions?.canManageAny);
  const canPaintCached = Boolean(
    hasCachedAuthorPerm
    && state.authorCenter
    && (!selectedPaperId || state.builder?.paper?.id === selectedPaperId),
  );
  let paintedCachedSig = '';
  if (switchingTab) {
    if (canPaintCached) {
      state.builderFormDirty = false;
      renderBuilder(true);
      paintedCachedSig = builderRenderSignature(state.authorCenter, state.builder);
    } else if (hasCachedAuthorPerm) {
      const stage = mountWorkspaceShell('author', state.shellPermissions, '');
      setStageContent(stage, renderStageSkeleton('panel'), true);
    } else if (app) {
      app.innerHTML = renderStageSkeleton('panel');
    }
  }
  try {
    const center = await api('/author-center');
    if (seq !== state.navSeq) return;
    state.authorCenter = center;
    state.shellPermissions = center.permissions;
    const papers = center.papers || [];
    let chosenId = selectedPaperId;
    if (chosenId && !papers.some((p) => p.id === chosenId)) {
      let check = null;
      try {
        check = await api(`/papers/${encodeURIComponent(chosenId)}`);
      } catch (paperErr) {
        if (seq !== state.navSeq) return;
        if (legacyExamFallback && paperErr.status === 404) {
          // Support legacy #/manage/:examId deep links by resolving the published exam's source paper.
          const legacyExam = await api(`/${encodeURIComponent(chosenId)}?manage=1`).catch(() => null);
          if (seq !== state.navSeq) return;
          if (legacyExam?.exam?.hasSourcePaper && legacyExam.exam.paperId) {
            return openBuilder(legacyExam.exam.paperId);
          }
          if (legacyExam?.exam?.canManage) {
            const stage = mountWorkspaceShell('author', center.permissions, '');
            setStageContent(stage, `
              <div class="exam-empty">
                <p><strong>考试「${esc(legacyExam.exam.title)}」尚未关联试卷库模板</strong></p>
                <p class="exam-muted">已发布考试与「编写试题」试卷库已独立隔离。你可以将本场考试的试题快照另存为新试卷进行编辑，或返回「考试发布」大厅。</p>
                <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
                  <button type="button" class="exam-btn exam-btn-primary" id="legacy-save-as-paper">另存为试卷并编辑</button>
                  <button type="button" class="exam-btn" id="legacy-back-lobby">返回「考试发布」</button>
                </div>
              </div>
            `, true);
            stage.querySelector('#legacy-back-lobby')?.addEventListener('click', () => nav.openLobby());
            stage.querySelector('#legacy-save-as-paper')?.addEventListener('click', async (ev) => {
              const b = ev.currentTarget;
              b.disabled = true;
              try {
                const res = await api(`/${encodeURIComponent(legacyExam.exam.id)}/save-as-paper`, { method: 'POST', data: {} });
                toast(`已保存为试卷「${res.paper.title}」`);
                await openBuilder(res.paper.id);
              } catch (saveErr) {
                toast(saveErr.message);
                b.disabled = false;
              }
            });
            return;
          }
        }
        if (paperErr.status === 404) {
          toast('原试卷不存在或已被删除，已切换至试卷库。');
          chosenId = '';
        } else {
          throw paperErr;
        }
      }
      if (seq !== state.navSeq) return;
      if (check) {
        if (!check?.paper?.canManage || !Array.isArray(check?.questions)) {
          const err = new Error('只有管理员或本组组长可以编辑该试卷。');
          err.status = 403;
          throw err;
        }
        state.authorCenter.selectedPaperId = chosenId;
        state.builder = check;
      }
    }
    if (!chosenId || !state.builder || state.authorCenter.selectedPaperId !== chosenId) {
      if (!chosenId) {
        chosenId = (prevSelectedId && papers.some((p) => p.id === prevSelectedId))
          ? prevSelectedId
          : (papers[0]?.id || '');
      }
      state.authorCenter.selectedPaperId = chosenId;
      if (chosenId) {
        const data = await api(`/papers/${encodeURIComponent(chosenId)}`);
        if (seq !== state.navSeq) return;
        if (!data?.paper?.canManage || !Array.isArray(data?.questions)) {
          const err = new Error('只有管理员或本组组长可以编辑该试卷。');
          err.status = 403;
          throw err;
        }
        state.builder = data;
        if (selectedPaperId && selectedPaperId !== chosenId) {
          history.replaceState(null, '', `#/paper/${encodeURIComponent(chosenId)}`);
        }
      } else {
        if (location.hash !== '#/author') history.replaceState(null, '', '#/author');
        state.builder = null;
      }
    }
    const switchedPaper = !switchingTab && Boolean(selectedPaperId && prevSelectedId && selectedPaperId !== prevSelectedId);
    if (canPaintCached && switchingTab && !forceRender) {
      const freshSig = builderRenderSignature(state.authorCenter, state.builder);
      const userBusyInBuilder = isModalOpen() || Boolean(state.builderFormDirty);
      if (freshSig === paintedCachedSig || userBusyInBuilder) {
        const shell = app?.querySelector('[data-exam-shell]');
        if (shell && center.permissions) {
          const ap = Number(center.permissions.approvalPendingCount ?? center.permissions.pendingApprovalTotal ?? 0);
          const gp = Number(center.permissions.gradingPendingCount ?? center.permissions.openGradingTasksCount ?? 0);
          const apBadge = shell.querySelector('[data-tab-counter="approval"]');
          if (apBadge) {
            apBadge.hidden = !(ap > 0);
            if (ap > 0) { apBadge.textContent = String(ap); apBadge.className = 'exam-nav-counter is-alert'; }
          }
          const gpBadge = shell.querySelector('[data-tab-counter="grading"]');
          if (gpBadge) {
            gpBadge.hidden = !(gp > 0);
            if (gp > 0) { gpBadge.textContent = String(gp); gpBadge.className = 'exam-nav-counter is-accent'; }
          }
        }
        return;
      }
    }
    renderBuilder(!canPaintCached || switchedPaper);
  } catch (err) {
    if (seq !== state.navSeq) return;
    if (err.status === 403) {
      state.authorCenter = null;
      state.builder = null;
      if (app) {
        app.innerHTML = `
          <div class="exam-empty">
            <p><strong>无权进入编写试题</strong></p>
            <p class="exam-muted">${esc(err.message || '只有管理员或本组组长可以编写与编辑试卷。')}</p>
            <button type="button" class="exam-btn exam-btn-primary" id="exam-denied-back">返回在线考试</button>
          </div>
        `;
        app.querySelector('#exam-denied-back')?.addEventListener('click', () => runSafeNav(() => nav.openLobby(), 'publish'));
      }
      return;
    }
    if (canPaintCached && switchingTab) {
      toast(err.message || '刷新试卷数据失败，当前显示本地缓存内容');
      return;
    }
    throw err;
  }
}

export function renderBuilder(animate = true) {
  const app = getAppEl();
  if (!app) return;
  const { parseScaffold } = getScaffoldTools();
  const center = state.authorCenter;
  const papers = center?.papers || [];
  const b = state.builder;
  const perms = center?.permissions || state.shellPermissions;

  if (!papers.length || !b?.paper) {
    const actionsHtml = `
      <button type="button" class="exam-btn exam-btn-sm" data-open-import>${icon('upload')}JSON 导入试卷</button>
      <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-open-create>${icon('plus')}新建试卷</button>
    `;
    const stage = mountWorkspaceShell('author', perms, actionsHtml);
    setStageContent(stage, `
      <div class="exam-empty">
        <p><strong>暂无可编写的试卷</strong></p>
        <p class="exam-muted">试卷库与「考试发布」完全独立。先新建一份试卷或导入 JSON 试卷，即可在此添加笔试题、C/Python 编程题与实机文件题，随时发布为一场或多场考试。</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          <button type="button" class="exam-btn exam-btn-primary" data-open-create>${icon('plus')}新建第一份试卷</button>
          <button type="button" class="exam-btn" data-open-import>${icon('upload')}JSON 导入试卷</button>
        </div>
      </div>
    `, animate);
    app.querySelectorAll('[data-open-create]').forEach((btn) => { btn.onclick = () => showCreatePaperModal(); });
    app.querySelectorAll('[data-open-import]').forEach((btn) => { btn.onclick = () => showImportPaperModal(); });
    return;
  }

  const { paper, questions } = b;
  const writtenQs = questions.filter((q) => q.section === 'written');
  const practicalQs = questions.filter((q) => q.section === 'practical');
  const tracks = center?.tracks || state.lobby?.tracks || [];
  const teams = center?.teams || state.lobby?.teams || [];
  const publishedExams = Array.isArray(paper.publishedExams) ? paper.publishedExams : [];

  const renderSectionPanel = (section, label, desc, list) => `
    <div class="exam-panel">
      <div class="exam-panel-head">
        <div>
          <strong>${label}</strong>
          <div class="exam-muted">${desc} · 共 ${list.length} 题 / ${list.reduce((s, q) => s + q.points, 0)} 分</div>
        </div>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-add-question="${section}">${icon('plus')}添加题目</button>
      </div>
      <div class="exam-panel-body">
        ${list.length ? `
          <div class="exam-builder-q-list">
            ${list.map((q, idx) => `
              <div class="exam-builder-q exam-stagger-item" style="--ex-idx:${idx}">
                <div class="exam-builder-q-head">
                  <div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
                      <span class="exam-badge">#${idx + 1}</span>
                      <span class="exam-badge tone-blue">${esc(QUESTION_TYPE_LABELS[q.type] || q.type)}</span>
                      <span class="exam-badge tone-purple">${q.points} 分</span>
                      ${q.type === 'code' ? `<span class="exam-badge">测试点 ${(q.config?.testCases || []).length}</span>` : ''}
                      ${q.type === 'code' ? (() => {
                        const cInfo = parseScaffold(q.config?.starterCode?.c || '');
                        const pyInfo = parseScaffold(q.config?.starterCode?.python || '');
                        const slots = cInfo.slotCount + pyInfo.slotCount;
                        return slots > 0 ? `<span class="exam-badge tone-amber">🔒 冻结框架 · ${slots} 空</span>` : '';
                      })() : ''}
                      ${q.type === 'file_upload' ? (() => {
                        const rawExts = q.config?.allowedExtensions;
                        const extList = Array.isArray(rawExts)
                          ? rawExts
                          : (typeof rawExts === 'string' ? rawExts.split(/[\s,，;；]+/).filter(Boolean) : []);
                        return `<span class="exam-badge">${esc(extList.slice(0, 4).join(' '))}…</span>`;
                      })() : ''}
                    </div>
                    <strong>${esc(q.title)}</strong>
                  </div>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    <button type="button" class="exam-btn exam-btn-sm" data-move-q="${esc(q.id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="exam-btn exam-btn-sm" data-move-q="${esc(q.id)}" data-dir="1" ${idx === list.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="exam-btn exam-btn-sm" data-edit-q="${esc(q.id)}">编辑</button>
                    <button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-del-q="${esc(q.id)}">删除</button>
                  </div>
                </div>
                ${q.prompt ? `<div class="exam-muted" style="white-space:pre-wrap;max-height:70px;overflow:hidden">${esc(q.prompt)}</div>` : ''}
                ${q.assets?.length ? `<div class="exam-muted" style="font-size:12px">参考附件：${q.assets.map((a) => esc(a.name)).join('、')}</div>` : ''}
              </div>
            `).join('')}
          </div>
        ` : `<p class="exam-muted">暂未添加题目，点击右上角「添加题目」或通过 JSON 导入。</p>`}
      </div>
    </div>
  `;

  const actionsHtml = `
    <button type="button" class="exam-btn exam-btn-sm" data-open-import>${icon('upload')}导入 JSON</button>
    <button type="button" class="exam-btn exam-btn-sm" id="exam-export-json">${icon('download')}导出 JSON</button>
    <button type="button" class="exam-btn exam-btn-sm" id="exam-save-draft">保存试卷</button>
    <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" data-open-create>${icon('plus')}新建试卷</button>
  `;

  const stage = mountWorkspaceShell('author', perms, actionsHtml);
  const stageHtml = `
    <div class="exam-selector-bar" role="group" aria-label="选择要编写试题的试卷">
      <span class="exam-selector-label">选择试卷</span>
      ${papers.map((p) => {
        const selected = p.id === paper.id;
        const qTotal = Number(p.writtenCount || 0) + Number(p.practicalCount || 0);
        return `
          <button type="button" class="exam-selector-btn" data-switch-author-paper="${esc(p.id)}" aria-pressed="${String(selected)}">
            <span>${esc(p.title)}</span>
            <span class="exam-badge tone-purple">${esc(p.trackLabel)}</span>
            <span class="exam-badge">${qTotal} 题</span>
            ${p.publishedCount > 0 ? `<span class="exam-badge tone-green">已发 ${p.publishedCount} 场</span>` : ''}
          </button>
        `;
      }).join('')}
    </div>

    <div class="exam-panel" style="margin-bottom:20px">
      <div class="exam-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('sliders')}试卷基础与防切屏配置</strong>
          <span class="exam-badge tone-purple">${esc(paper.trackLabel)}</span>
          <span class="exam-badge">共 ${questions.length} 题 · 满分 ${paper.totalPoints} 分</span>
          ${publishedExams.length > 0
            ? `<span class="exam-badge tone-green">已发布 ${publishedExams.length} 场考试</span>`
            : `<span class="exam-badge">未发布考试</span>`}
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="exam-btn exam-btn-sm exam-btn-danger" id="exam-delete-exam">${icon('trash')}删除试卷</button>
          <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-save-meta">发布考试</button>
        </div>
      </div>
      <form class="exam-panel-body" id="exam-meta-form">
        <div class="exam-form-grid">
          <div class="exam-field" style="grid-column:span 2">
            <label>试卷名称</label>
            <input class="exam-input" name="title" value="${esc(paper.title)}" required maxlength="160">
          </div>
          <div class="exam-field">
            <label>考核方向 / 组别</label>
            <select class="exam-select" name="track">
              ${tracks.map((t) => `<option value="${esc(t.id)}" ${paper.track === t.id ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>绑定组织分组（选填）</label>
            <select class="exam-select" name="teamId">
              <option value="">不限定组织分组</option>
              ${teams.map((t) => `<option value="${esc(t.id)}" ${paper.teamId === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>参考范围</label>
            <select class="exam-select" name="scope">
              <option value="all" ${paper.scope === 'all' ? 'selected' : ''}>全队/招新已登录成员均可参加</option>
              <option value="team_only" ${paper.scope === 'team_only' ? 'selected' : ''}>仅限所绑分组内成员</option>
            </select>
          </div>
          <div class="exam-field">
            <label>笔试限时（分钟）</label>
            <input class="exam-input" type="number" name="writtenDurationMin" min="1" max="480" value="${paper.writtenDurationMin}">
          </div>
          <div class="exam-field">
            <label>实机限时（分钟）</label>
            <input class="exam-input" type="number" name="practicalDurationMin" min="1" max="720" value="${paper.practicalDurationMin || 90}">
          </div>
          <div class="exam-field">
            <label>笔试切屏上限（1 = 切屏即结束交卷）</label>
            <input class="exam-input" type="number" name="maxViolations" min="1" max="10" value="${paper.maxViolations}">
          </div>
        </div>
        <div class="exam-field">
          <label>试卷简介与注意事项</label>
          <textarea class="exam-textarea" name="description" style="min-height:76px">${esc(paper.description)}</textarea>
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center">
          <label class="exam-check"><input type="checkbox" name="hasPractical" ${paper.hasPractical ? 'checked' : ''}>开启第二阶段「实机部分」（冻结笔试并开放切屏与文件提交）</label>
          <label class="exam-check"><input type="checkbox" name="showAnswerAfterGrade" ${paper.showAnswerAfterGrade ? 'checked' : ''}>阅卷完成后向考生公开参考答案与解析</label>
          <span class="exam-muted" style="font-size:12px">🔒 成绩与排名仅管理员与本组组长可见，不会向参考人展示</span>
        </div>
        ${publishedExams.length > 0 ? `
          <div class="exam-handoff-banner" style="margin-top:4px;margin-bottom:0">
            <span>已基于本试卷发布 <strong>${publishedExams.length}</strong> 场独立考试（${publishedExams.slice(0, 3).map((ex) => `「${esc(ex.title)}」`).join('、')}${publishedExams.length > 3 ? ' 等' : ''}）。修改或删除本试卷不会影响已发布考试，删除已发布考试也不会影响本试卷。</span>
            <button type="button" class="exam-btn exam-btn-sm" id="paper-goto-lobby">前往「考试发布」查看 →</button>
          </div>
        ` : ''}
      </form>
    </div>

    <div class="exam-split">
      ${renderSectionPanel('written', '第一阶段：笔试题目（禁切屏）', '支持单选/多选/判断/填空/简答/在线编程(C&Python)', writtenQs)}
      ${renderSectionPanel('practical', '第二阶段：实机题目（允许切屏）', '支持实机文件交付(.c/.py/.sldprt/.epro/.zip等)、在线编程与简答', practicalQs)}
    </div>
  `;
  setStageContent(stage, stageHtml, animate);
  state.builderFormDirty = false;
  const metaFormEl = stage.querySelector('#exam-meta-form');
  if (metaFormEl) {
    metaFormEl.addEventListener('input', () => { state.builderFormDirty = true; });
    metaFormEl.addEventListener('change', () => { state.builderFormDirty = true; });
  }

  app.querySelector('[data-open-create]')?.addEventListener('click', () => showCreatePaperModal());
  app.querySelector('[data-open-import]')?.addEventListener('click', () => showImportPaperModal());
  stage.querySelector('#paper-goto-lobby')?.addEventListener('click', () => runSafeNav(() => nav.openLobby(), 'publish'));

  stage.querySelectorAll('[data-switch-author-paper]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.switchAuthorPaper !== paper.id) {
        runSafeNav(() => openBuilder(btn.dataset.switchAuthorPaper, { forceRender: true }), 'author');
      }
    };
  });

  app.querySelector('#exam-export-json')?.addEventListener('click', async () => {
    try {
      const exported = await api(`/papers/${encodeURIComponent(paper.id)}/export`);
      const text = JSON.stringify(exported, null, 2);
      openModal({
        title: `导出试卷 JSON · ${paper.title}`,
        allowBackdropClose: true,
        bodyHtml: `<textarea class="exam-textarea code-font" style="min-height:360px" readonly>${esc(text)}</textarea>`,
        footerHtml: `<button type="button" class="exam-btn exam-btn-primary" id="exam-copy-export">复制 JSON</button>`,
        onMount(root) {
          root.querySelector('#exam-copy-export')?.addEventListener('click', async () => {
            const copied = await writeClipboardText(text, { host: root });
            toast(copied ? '已复制试卷 JSON' : '复制失败，请手动全选复制');
          });
        },
      });
    } catch (err) {
      toast(err.message);
    }
  });

  const collectMetaPayload = () => {
    const form = stage.querySelector('#exam-meta-form');
    if (!form || !form.reportValidity()) return null;
    const fd = new FormData(form);
    return {
      title: fd.get('title'),
      track: fd.get('track'),
      teamId: fd.get('teamId'),
      scope: fd.get('scope'),
      description: fd.get('description'),
      writtenDurationMin: Number(fd.get('writtenDurationMin')),
      practicalDurationMin: Number(fd.get('practicalDurationMin')),
      maxViolations: Number(fd.get('maxViolations')),
      hasPractical: form.querySelector('[name="hasPractical"]').checked,
      showScoreAfterSubmit: false,
      showAnswerAfterGrade: form.querySelector('[name="showAnswerAfterGrade"]').checked,
    };
  };

  app.querySelector('#exam-save-draft')?.addEventListener('click', async (e) => {
    const payload = collectMetaPayload();
    if (!payload) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api(`/papers/${encodeURIComponent(paper.id)}`, { method: 'PATCH', data: payload });
      toast('试卷配置已保存');
      await openBuilder(paper.id);
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  stage.querySelector('#exam-save-meta')?.addEventListener('click', () => {
    const payload = collectMetaPayload();
    if (!payload) return;
    if (!questions.length) {
      toast('请至少添加一道题目后再发布考试。');
      return;
    }
    if (!payload.hasPractical && writtenQs.length === 0) {
      toast('已关闭第二阶段「实机部分」，请至少添加一道笔试题目后再发布考试。');
      return;
    }
    showPublishPaperConfirmModal(paper, payload, questions.length);
  });

  stage.querySelector('#exam-delete-exam')?.addEventListener('click', () => {
    confirmDeletePaper(paper, () => openBuilder());
  });

  stage.querySelectorAll('[data-add-question]').forEach((btn) => {
    btn.onclick = () => showQuestionEditorModal(paper, btn.dataset.addQuestion, null);
  });
  stage.querySelectorAll('[data-edit-q]').forEach((btn) => {
    const q = questions.find((item) => item.id === btn.dataset.editQ);
    btn.onclick = () => q && showQuestionEditorModal(paper, q.section, q);
  });
  stage.querySelectorAll('[data-del-q]').forEach((btn) => {
    const q = questions.find((item) => item.id === btn.dataset.delQ);
    btn.onclick = () => q && openConfirmModal({
      title: `删除题目「${q.title}」？`,
      messageHtml: '<p>删除后该题目及其附件将从试卷库移除（不影响已发布的考试场次）。</p>',
      confirmText: '确认删除',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        await api(`/papers/${encodeURIComponent(paper.id)}/questions/${encodeURIComponent(q.id)}`, { method: 'DELETE' });
        toast('题目已删除');
        await openBuilder(paper.id);
      },
    });
  });
  stage.querySelectorAll('[data-move-q]').forEach((btn) => {
    btn.onclick = async () => {
      const qid = btn.dataset.moveQ;
      const dir = Number(btn.dataset.dir);
      const target = questions.find((q) => q.id === qid);
      if (!target) return;
      const list = questions.filter((q) => q.section === target.section).map((q) => q.id);
      const idx = list.indexOf(qid);
      const nextIdx = idx + dir;
      if (nextIdx < 0 || nextIdx >= list.length) return;
      [list[idx], list[nextIdx]] = [list[nextIdx], list[idx]];
      await api(`/papers/${encodeURIComponent(paper.id)}/questions/reorder`, {
        method: 'POST',
        data: { section: target.section, questionIds: list },
      });
      await openBuilder(paper.id);
    };
  });
}

export function showPublishPaperConfirmModal(paper, paperMeta, questionCount) {
  const tracks = state.authorCenter?.tracks || state.lobby?.tracks || [];
  const trackLabel = tracks.find((t) => t.id === paperMeta.track)?.label || paper.trackLabel || '全部';
  const defaultWin = defaultEntryWindowLocalPair(paperMeta);
  openModal({
    title: '发布为一场独立考试',
    bodyHtml: `
      <form id="paper-publish-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-field">
          <label>考试场次名称（可保留默认或按批次/补考自定义）</label>
          <input class="exam-input" name="examTitle" value="${esc(paperMeta.title)}" required maxlength="160">
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <span class="exam-badge tone-purple">${esc(trackLabel)}</span>
          <span class="exam-badge">共 ${questionCount} 题 · 满分 ${paper.totalPoints} 分</span>
          <span class="exam-badge tone-amber">笔试 ${paperMeta.writtenDurationMin} 分钟</span>
          ${paperMeta.hasPractical ? `<span class="exam-badge tone-green">实机 ${paperMeta.practicalDurationMin} 分钟</span>` : '<span class="exam-badge">纯笔试</span>'}
        </div>
        ${renderEntryWindowFieldsHtml({
          prefix: 'paper-pub-entry',
          unlimited: false,
          startLocal: defaultWin.startLocal,
          endLocal: defaultWin.endLocal,
        })}
        <div class="exam-handoff-banner" style="margin-bottom:0">
          <span>将先保存当前试卷配置，再<strong>复制一份独立试题快照</strong>发布到「考试发布」供考生参加。后续删除该场考试<strong>不会删除「编写试题」中的源试卷</strong>，修改源试卷也不会影响已发布场次。</span>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="paper-publish-confirm">${icon('play')}确认发布考试</button>
    `,
    onMount(root) {
      bindEntryWindowFields(root, {
        prefix: 'paper-pub-entry',
        getSpanMinutes: () => suggestedEntrySpanMinutes(paperMeta),
      });
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#paper-publish-confirm')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#paper-publish-form');
        if (!form.reportValidity()) return;
        const entryCheck = collectEntryWindowPayload(root, 'paper-pub-entry');
        if (!entryCheck.ok) return;
        const examTitle = String(new FormData(form).get('examTitle') || '').trim();
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api(`/papers/${encodeURIComponent(paper.id)}/publish`, {
            method: 'POST',
            data: {
              savePaperFirst: true,
              paperMeta,
              examTitle,
              ...entryCheck.data,
            },
          });
          state.lobby = null;
          state.authorCenter = null;
          closeModal();
          toast(`考试「${res.exam.title}」已发布！（源试卷仍保留在「编写试题」中）`, 4200);
          await nav.openLobby();
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

export async function showPublishFromPaperModal() {
  openModal({
    title: '从试卷库发布考试',
    bodyHtml: '<p class="exam-loading" role="status">正在加载试卷库…</p>',
    footerHtml: '<button type="button" class="exam-btn" data-modal-cancel>取消</button>',
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
    },
  });
  const loadToken = getModalSessionToken();
  let papers = [];
  try {
    const res = await api('/papers');
    if (loadToken !== getModalSessionToken()) return;
    papers = res.papers || [];
  } catch (err) {
    if (loadToken !== getModalSessionToken()) return;
    closeModal();
    toast(err.message);
    return;
  }

  if (!papers.length) {
    openModal({
      title: '从试卷库发布考试',
      bodyHtml: `
        <div class="exam-empty" style="padding:20px 8px">
          <p><strong>试卷库中暂无可用试卷</strong></p>
          <p class="exam-muted">请先前往「编写试题」创建或导入一份试卷，完成后即可随时从这里发布一场或多场考试。</p>
        </div>
      `,
      footerHtml: `
        <button type="button" class="exam-btn" data-modal-cancel>关闭</button>
        <button type="button" class="exam-btn exam-btn-primary" id="publish-go-author">${icon('pencil')}前往「编写试题」</button>
      `,
      onMount(root) {
        root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
        root.querySelector('#publish-go-author')?.addEventListener('click', () => {
          closeModal();
          void openBuilder();
        });
      },
    });
    return;
  }

  const isPublishable = (p) => {
    const w = Number(p.writtenCount || 0);
    const pr = Number(p.practicalCount || 0);
    return p.hasPractical ? (w + pr) > 0 : w > 0;
  };
  const firstPublishable = papers.find(isPublishable) || papers[0];
  const defaultWin = defaultEntryWindowLocalPair(firstPublishable);
  openModal({
    title: '从试卷库发布考试',
    bodyHtml: `
      <form id="lobby-publish-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-field">
          <label>选择试卷模板</label>
          <select class="exam-select" name="paperId" id="lobby-publish-paper-select">
            ${papers.map((p) => {
              const qCnt = Number(p.writtenCount || 0) + Number(p.practicalCount || 0);
              return `<option value="${esc(p.id)}" ${p.id === firstPublishable.id ? 'selected' : ''}>${esc(p.title)}（${esc(p.trackLabel)} · ${qCnt} 题 / ${p.totalPoints} 分${p.publishedCount > 0 ? ` · 已发 ${p.publishedCount} 场` : ''}）</option>`;
            }).join('')}
          </select>
        </div>
        <div class="exam-field">
          <label>本场考试名称</label>
          <input class="exam-input" name="title" id="lobby-publish-title-input" value="${esc(firstPublishable.title)}" required maxlength="160">
        </div>
        <div id="lobby-publish-paper-preview" style="display:flex;gap:6px;flex-wrap:wrap"></div>
        ${renderEntryWindowFieldsHtml({
          prefix: 'lobby-pub-entry',
          unlimited: false,
          startLocal: defaultWin.startLocal,
          endLocal: defaultWin.endLocal,
        })}
        <div class="exam-handoff-banner" style="margin-bottom:0">
          <span>发布时将复制该试卷的<strong>独立试题快照</strong>；后续删除本场考试不会影响试卷库里的原卷，同一份试卷也可以重复发布多场。</span>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn" id="lobby-publish-edit-paper">${icon('pencil')}去编写试题</button>
      <button type="button" class="exam-btn exam-btn-primary" id="lobby-publish-submit">${icon('play')}确认发布考试</button>
    `,
    onMount(root) {
      const sel = root.querySelector('#lobby-publish-paper-select');
      const titleInput = root.querySelector('#lobby-publish-title-input');
      const preview = root.querySelector('#lobby-publish-paper-preview');
      const submitBtn = root.querySelector('#lobby-publish-submit');
      let publishing = false;
      const getChosenPaper = () => papers.find((p) => p.id === sel.value) || papers[0];
      const entryCtrl = bindEntryWindowFields(root, {
        prefix: 'lobby-pub-entry',
        getSpanMinutes: () => suggestedEntrySpanMinutes(getChosenPaper()),
      });

      const syncPreview = (syncTitle = false) => {
        const chosen = getChosenPaper();
        if (!chosen) return;
        if (syncTitle && !publishing) {
          titleInput.value = chosen.title;
          entryCtrl.updateSuggestedSpan();
        }
        const canPub = isPublishable(chosen);
        const qCnt = Number(chosen.writtenCount || 0) + Number(chosen.practicalCount || 0);
        preview.innerHTML = `
          <span class="exam-badge tone-purple">${esc(chosen.trackLabel)}</span>
          <span class="exam-badge tone-amber">笔试 ${chosen.writtenCount} 题 / ${chosen.writtenDurationMin} 分钟</span>
          ${chosen.hasPractical ? `<span class="exam-badge tone-green">实机 ${chosen.practicalCount} 题 / ${chosen.practicalDurationMin} 分钟</span>` : '<span class="exam-badge">纯笔试</span>'}
          <span class="exam-badge">满分 ${chosen.totalPoints} 分</span>
          ${!canPub ? `<span class="exam-badge tone-red">${qCnt === 0 ? '该试卷暂无题目，请先添加题目' : '纯笔试模式下需至少包含 1 道笔试题'}</span>` : ''}
        `;
        submitBtn.disabled = publishing || !canPub;
      };
      syncPreview(false);
      sel.onchange = () => syncPreview(true);

      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#lobby-publish-edit-paper')?.addEventListener('click', () => {
        const pid = sel.value;
        closeModal();
        void openBuilder(pid);
      });
      submitBtn.addEventListener('click', async () => {
        if (publishing) return;
        const form = root.querySelector('#lobby-publish-form');
        if (!form.reportValidity()) return;
        const entryCheck = collectEntryWindowPayload(root, 'lobby-pub-entry');
        if (!entryCheck.ok) return;
        const pid = sel.value;
        const title = titleInput.value.trim();
        publishing = true;
        sel.disabled = true;
        titleInput.disabled = true;
        submitBtn.disabled = true;
        try {
          const res = await api(`/papers/${encodeURIComponent(pid)}/publish`, {
            method: 'POST',
            data: { title, ...entryCheck.data },
          });
          state.lobby = null;
          state.authorCenter = null;
          closeModal();
          toast(`已发布考试「${res.exam.title}」`, 4000);
          await nav.openLobby();
        } catch (err) {
          toast(err.message);
          publishing = false;
          sel.disabled = false;
          titleInput.disabled = false;
          syncPreview(false);
        }
      });
    },
  });
}

export function showEditExamEntryWindowModal(exam) {
  if (isExamAndroidApp()) {
    toast('App 端暂未同步准入时间配置，请使用电脑浏览器操作');
    return;
  }
  const hasWin = Boolean(exam.hasEntryWindow && exam.entryStartAt && exam.entryEndAt);
  const fallbackWin = defaultEntryWindowLocalPair(exam);
  const startLocal = hasWin ? toLocalDatetimeInputValue(exam.entryStartAt) : fallbackWin.startLocal;
  const endLocal = hasWin ? toLocalDatetimeInputValue(exam.entryEndAt) : fallbackWin.endLocal;
  openModal({
    title: `设置准入时间 · ${exam.title}`,
    bodyHtml: `
      <form id="exam-edit-entry-form" style="display:flex;flex-direction:column;gap:12px">
        ${renderEntryWindowFieldsHtml({
          prefix: 'edit-exam-entry',
          unlimited: !hasWin,
          startLocal,
          endLocal,
        })}
        <div class="exam-handoff-banner" style="margin-bottom:0">
          <span>保存后立即生效：未入场考生须在准入时段内点击「开始考试」；正在作答的考生若超过新的准入结束时间将被立即强制自动交卷。</span>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-edit-entry-save">保存准入时间</button>
    `,
    onMount(root) {
      bindEntryWindowFields(root, {
        prefix: 'edit-exam-entry',
        getSpanMinutes: () => suggestedEntrySpanMinutes(exam),
      });
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-edit-entry-save')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#exam-edit-entry-form');
        if (!form.reportValidity()) return;
        const entryCheck = collectEntryWindowPayload(root, 'edit-exam-entry');
        if (!entryCheck.ok) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/${encodeURIComponent(exam.id)}`, {
            method: 'PATCH',
            data: entryCheck.data,
          });
          state.lobby = null;
          closeModal();
          toast(entryCheck.data.unlimitedEntryTime ? '已更新为「不限准入时间」' : '已更新考试准入与强制收卷时间段');
          await nav.openLobby();
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

export function showCreatePaperModal() {
  const tracks = state.authorCenter?.tracks || state.lobby?.tracks || [];
  const teams = state.authorCenter?.teams || state.lobby?.teams || [];
  openModal({
    title: '新建试卷',
    bodyHtml: `
      <form id="exam-create-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-field">
          <label>试卷名称</label>
          <input class="exam-input" name="title" required maxlength="160" placeholder="例如：2027 赛季电控组招新试卷">
        </div>
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>考核方向</label>
            <select class="exam-select" name="track">
              ${tracks.map((t) => `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>绑定分组（可选）</label>
            <select class="exam-select" name="teamId">
              <option value="">自动匹配 / 全队</option>
              ${teams.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>笔试限时（分钟）</label>
            <input class="exam-input" type="number" name="writtenDurationMin" min="1" max="480" value="45">
          </div>
          <div class="exam-field">
            <label>实机限时（分钟）</label>
            <input class="exam-input" type="number" name="practicalDurationMin" min="1" max="720" value="90">
          </div>
        </div>
        <div class="exam-field">
          <label>试卷说明</label>
          <textarea class="exam-textarea" name="description" style="min-height:80px" placeholder="简述笔试范围、实机要求与提交文件规范…"></textarea>
        </div>
        <label class="exam-check"><input type="checkbox" name="hasPractical" checked>包含实机阶段（笔试完成后冻结笔试并解除切屏，支持提交 .c / .py / .sldprt 等文件）</label>
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-create-submit">创建并开始编题</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-create-submit')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const form = root.querySelector('#exam-create-form');
        if (!form.reportValidity()) return;
        const fd = new FormData(form);
        btn.disabled = true;
        try {
          const res = await api('/papers', {
            method: 'POST',
            data: {
              title: fd.get('title'),
              track: fd.get('track'),
              teamId: fd.get('teamId'),
              description: fd.get('description'),
              writtenDurationMin: Number(fd.get('writtenDurationMin')),
              practicalDurationMin: Number(fd.get('practicalDurationMin')),
              hasPractical: form.querySelector('[name="hasPractical"]').checked,
              maxViolations: 1,
            },
          });
          closeModal();
          toast('试卷已创建到试卷库，可以开始添加笔试与实机题目');
          await openBuilder(res.paper.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

export function showImportPaperModal() {
  const sampleJson = JSON.stringify({
    title: '电控组能力测试（示例）',
    description: '第一阶段为闭卷防切屏笔试（含 C 语言在线编程）；完成后冻结笔试进入实机阶段，允许切屏并提交工程文件。',
    track: 'embedded',
    status: 'draft',
    writtenDurationMin: 45,
    hasPractical: true,
    practicalDurationMin: 90,
    maxViolations: 1,
    questions: [
      {
        section: 'written',
        type: 'single_choice',
        title: 'STM32 CAN 总线标准帧 ID 位宽',
        prompt: '在标准 CAN 2.0A 协议中，标准数据帧的仲裁场标识符（ID）长度是多少位？',
        points: 10,
        config: {
          options: [
            { id: 'A', text: '8 位' },
            { id: 'B', text: '11 位' },
            { id: 'C', text: '16 位' },
            { id: 'D', text: '29 位' },
          ],
          correctAnswer: 'B',
          explanation: 'CAN 2.0A 标准帧 ID 为 11 位，CAN 2.0B 扩展帧 ID 为 29 位。',
        },
      },
      {
        section: 'written',
        type: 'code',
        title: 'C 语言：限幅滤波函数实现',
        prompt: '读入三个整数 x, lo, hi（保证 lo <= hi），输出将 x 限幅到 [lo, hi] 区间后的结果。',
        points: 30,
        config: {
          allowedLanguages: ['c', 'python'],
          timeLimitMs: 2000,
          testCases: [
            { label: '样例1', input: '120 -100 100\n', expectedOutput: '100\n', score: 10, hidden: false },
            { label: '隐藏下限', input: '-250 -100 100\n', expectedOutput: '-100\n', score: 10, hidden: true },
            { label: '隐藏区间内', input: '35 -100 100\n', expectedOutput: '35\n', score: 10, hidden: true },
          ],
        },
      },
      {
        section: 'practical',
        type: 'file_upload',
        title: '实机交付：提交本地工程或源码文件',
        prompt: '请在本地完成电机控制程序并上传 .c / .h / .py 或工程压缩包 .zip。',
        points: 60,
        config: {
          preset: 'embedded',
          maxFiles: 10,
          maxFileMb: 100,
        },
      },
    ],
  }, null, 2);

  openModal({
    title: 'JSON 一键导入整套试卷',
    bodyHtml: `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="exam-muted">粘贴符合结构的试卷 JSON，一键创建含笔试、编程测试点与实机文件题的完整考试。</span>
        <button type="button" class="exam-btn exam-btn-sm" id="exam-fill-json-sample">填入示例模板</button>
      </div>
      <textarea id="exam-import-json-input" class="exam-textarea code-font" style="min-height:340px" placeholder="粘贴试卷 JSON…"></textarea>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-import-submit">导入并编辑</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-fill-json-sample')?.addEventListener('click', () => {
        root.querySelector('#exam-import-json-input').value = sampleJson;
      });
      root.querySelector('#exam-import-submit')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        let parsed;
        try {
          parsed = JSON.parse(root.querySelector('#exam-import-json-input').value);
        } catch {
          toast('JSON 格式有误，请检查括号与逗号。');
          return;
        }
        btn.disabled = true;
        try {
          const res = await api('/papers/import', { method: 'POST', data: parsed });
          closeModal();
          toast(`成功导入试卷「${res.paper.title}」（共 ${res.questions.length} 题），编辑确认后可随时发布考试`);
          await openBuilder(res.paper.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

export function showQuestionEditorModal(exam, section, existingQ) {
  const { parseScaffold } = getScaffoldTools();
  const presets = state.authorCenter?.filePresets || state.lobby?.filePresets || {};
  const availableTypes = section === 'written'
    ? ['single_choice', 'multiple_choice', 'true_false', 'fill_blank', 'short_answer', 'code']
    : ['file_upload', 'code', 'short_answer'];
  if (existingQ?.type && QUESTION_TYPE_LABELS[existingQ.type] && !availableTypes.includes(existingQ.type)) {
    availableTypes.push(existingQ.type);
  }
  let curType = existingQ?.type || availableTypes[0];
  let cfg = cloneData(existingQ?.config || {}, {});

  const renderConfigFields = (type) => {
    if (type === 'single_choice' || type === 'multiple_choice') {
      const opts = Array.isArray(cfg.options) && cfg.options.length ? cfg.options : [
        { id: 'A', text: '' }, { id: 'B', text: '' }, { id: 'C', text: '' }, { id: 'D', text: '' },
      ];
      const ansVal = type === 'single_choice'
        ? String(cfg.correctAnswer || 'A')
        : (Array.isArray(cfg.correctAnswers) ? cfg.correctAnswers.join(',') : 'A,B');
      return `
        <div class="exam-field">
          <label>选项列表（每行一项，按 A / B / C / D 顺序）</label>
          <textarea class="exam-textarea" name="optionsLines" style="min-height:110px" placeholder="选项 A 内容&#10;选项 B 内容&#10;选项 C 内容&#10;选项 D 内容">${esc(opts.map((o) => o.text).join('\n'))}</textarea>
        </div>
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>${type === 'single_choice' ? '正确答案（例如 B）' : '正确答案（逗号分隔，例如 A,C）'}</label>
            <input class="exam-input" name="correctChoice" value="${esc(ansVal)}">
          </div>
          ${type === 'multiple_choice' ? `<label class="exam-check" style="align-self:end"><input type="checkbox" name="partialCredit" ${cfg.partialCredit ? 'checked' : ''}>漏选得一半分</label>` : ''}
        </div>
        <div class="exam-field"><label>题目解析（选填）</label><input class="exam-input" name="explanation" value="${esc(cfg.explanation || '')}"></div>
      `;
    }
    if (type === 'true_false') {
      return `
        <div class="exam-field">
          <label>正确答案</label>
          <select class="exam-select" name="tfCorrect">
            <option value="true" ${cfg.correctAnswer !== false ? 'selected' : ''}>正确（对）</option>
            <option value="false" ${cfg.correctAnswer === false ? 'selected' : ''}>错误（错）</option>
          </select>
        </div>
        <div class="exam-field"><label>题目解析（选填）</label><input class="exam-input" name="explanation" value="${esc(cfg.explanation || '')}"></div>
      `;
    }
    if (type === 'fill_blank') {
      const blanks = Array.isArray(cfg.blanks) && cfg.blanks.length ? cfg.blanks : [{ label: '空 1', answers: [''] }];
      const lines = blanks.map((b) => (b.answers || []).join(' | ')).join('\n');
      return `
        <div class="exam-field">
          <label>填空参考答案（每行代表一个空；同一空多个可接受答案用 | 分隔）</label>
          <textarea class="exam-textarea" name="blanksLines" style="min-height:90px" placeholder="例如：&#10;115200&#10;SPI | I2C">${esc(lines)}</textarea>
        </div>
        <label class="exam-check"><input type="checkbox" name="caseSensitive" ${cfg.caseSensitive ? 'checked' : ''}>区分大小写</label>
      `;
    }
    if (type === 'short_answer') {
      return `
        <div class="exam-field"><label>参考答案（仅阅卷人可见，或在公布答案后展示）</label><textarea class="exam-textarea" name="referenceAnswer" style="min-height:85px">${esc(cfg.referenceAnswer || '')}</textarea></div>
        <div class="exam-field"><label>评分要点 / 细则</label><input class="exam-input" name="gradingRubric" value="${esc(cfg.gradingRubric || '')}"></div>
      `;
    }
    if (type === 'code') {
      const langs = new Set(cfg.allowedLanguages || ['c', 'python']);
      const casesJson = JSON.stringify(cfg.testCases || [
        { label: '样例 1', input: '1 2\n', expectedOutput: '3\n', score: 10, hidden: false },
      ], null, 2);
      const starterCVal = typeof cfg.starterCode?.c === 'string' ? cfg.starterCode.c : '';
      const starterPyVal = typeof cfg.starterCode?.python === 'string' ? cfg.starterCode.python : '';
      const cParsed = parseScaffold(starterCVal);
      const pyParsed = parseScaffold(starterPyVal);
      return `
        <div style="display:flex;gap:16px;flex-wrap:wrap">
          <label class="exam-check"><input type="checkbox" name="langC" ${langs.has('c') ? 'checked' : ''}>允许 C 语言 (gcc)</label>
          <label class="exam-check"><input type="checkbox" name="langPy" ${langs.has('python') ? 'checked' : ''}>允许 Python 3</label>
        </div>
        <div class="exam-form-grid">
          <div class="exam-field"><label>时间限制 (ms)</label><input class="exam-input" type="number" name="timeLimitMs" min="200" max="10000" value="${cfg.timeLimitMs || 2000}"></div>
          <div class="exam-field"><label>内存限制 (MiB)</label><input class="exam-input" type="number" name="memoryLimitMb" min="64" max="1024" value="${cfg.memoryLimitMb || 256}"></div>
        </div>
        <div class="exam-scaffold-tip">
          <strong>冻结框架语法（选填，留空则考生自由编写）：</strong>
          在模板中插入 <code>/*[[*//*]]*/</code> 作为行内可填空隙，或使用 <code>// === EDIT START ===</code> 与 <code>// === EDIT END ===</code>（Python 用 <code># === EDIT START ===</code>）框出多行可编辑区；标记之外的全部框架代码将对考生<strong>只读冻结</strong>且服务端强校验。
        </div>
        <div class="exam-field">
          <div class="exam-scaffold-label-row">
            <label>C 语言代码框架 / 模板</label>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <span class="exam-badge ${cParsed.hasLocks ? 'tone-amber' : ''}" id="exam-scaffold-stat-c">${cParsed.hasLocks ? `🔒 已冻结框架 · ${cParsed.slotCount} 处空隙` : '自由编写模式'}</span>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterC" data-slot-kind="inline">+ 插入行内空隙</button>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterC" data-slot-kind="block-c">+ 插入多行编辑区</button>
            </div>
          </div>
          <textarea class="exam-textarea code-font" name="starterC" style="min-height:130px" placeholder="留空表示空白编辑器；填入完整框架并用 /*[[*//*]]*/ 标记可填空隙…">${esc(starterCVal)}</textarea>
        </div>
        <div class="exam-field">
          <div class="exam-scaffold-label-row">
            <label>Python 代码框架 / 模板</label>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <span class="exam-badge ${pyParsed.hasLocks ? 'tone-amber' : ''}" id="exam-scaffold-stat-py">${pyParsed.hasLocks ? `🔒 已冻结框架 · ${pyParsed.slotCount} 处空隙` : '自由编写模式'}</span>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterPy" data-slot-kind="inline">+ 插入行内空隙</button>
              <button type="button" class="exam-btn exam-btn-xs" data-insert-slot="starterPy" data-slot-kind="block-py">+ 插入多行编辑区</button>
            </div>
          </div>
          <textarea class="exam-textarea code-font" name="starterPy" style="min-height:95px" placeholder="留空表示空白编辑器；可使用 # === EDIT START === / # === EDIT END === 框出可编辑区…">${esc(starterPyVal)}</textarea>
        </div>
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>示例输入（选填，留空默认取第 1 个公开测试点）</label>
            <textarea class="exam-textarea code-font" name="sampleInput" style="min-height:70px">${esc(cfg.sampleInput ?? '')}</textarea>
          </div>
          <div class="exam-field">
            <label>示例输出（选填，留空默认取第 1 个公开测试点）</label>
            <textarea class="exam-textarea code-font" name="sampleOutput" style="min-height:70px">${esc(cfg.sampleOutput ?? '')}</textarea>
          </div>
        </div>
        <div class="exam-field">
          <label>测试用例 JSON 数组（hidden: true 表示隐藏测试点，不向考生暴露数据）</label>
          <textarea class="exam-textarea code-font" name="testCasesJson" style="min-height:140px">${esc(casesJson)}</textarea>
        </div>
        <div class="exam-field">
          <label>参考答案（选填，仅阅卷人可见或在公布答案后展示）</label>
          <textarea class="exam-textarea code-font" name="codeReferenceAnswer" style="min-height:90px">${esc(cfg.referenceAnswer || '')}</textarea>
        </div>
        <div class="exam-field">
          <label>评分要点 / 细则（选填，仅阅卷人可见）</label>
          <input class="exam-input" name="codeGradingRubric" value="${esc(cfg.gradingRubric || '')}">
        </div>
      `;
    }
    if (type === 'file_upload') {
      const presetKey = cfg.preset || (presets[exam.track] ? exam.track : 'all');
      const rawAllowed = cfg.allowedExtensions;
      const extList = Array.isArray(rawAllowed)
        ? rawAllowed
        : (typeof rawAllowed === 'string' && rawAllowed.trim()
          ? rawAllowed.split(/[\s,，;；]+/).filter(Boolean)
          : (presets[presetKey]?.extensions || []));
      const extStr = extList.join(', ');
      return `
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>文件类型预设（可一键切换全队各组格式）</label>
            <select class="exam-select" name="filePreset" id="exam-q-file-preset">
              ${Object.entries(presets).map(([k, p]) => `<option value="${esc(k)}" ${presetKey === k ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field"><label>最多文件数</label><input class="exam-input" type="number" name="maxFiles" min="1" max="20" value="${cfg.maxFiles || 10}"></div>
          <div class="exam-field"><label>单文件上限 (MiB)</label><input class="exam-input" type="number" name="maxFileMb" min="1" max="100" value="${cfg.maxFileMb || 100}"></div>
        </div>
        <div class="exam-field">
          <label>允许的扩展名（逗号或空格分隔）</label>
          <input class="exam-input" name="allowedExtensions" id="exam-q-allowed-ext" value="${esc(extStr)}">
        </div>
        <div class="exam-field"><label>评分细则（仅阅卷人可见）</label><textarea class="exam-textarea" name="gradingRubric" style="min-height:70px">${esc(cfg.gradingRubric || '')}</textarea></div>
      `;
    }
    return '';
  };

  openModal({
    title: `${existingQ ? '编辑' : '添加'}${section === 'practical' ? '实机' : '笔试'}题目`,
    bodyHtml: `
      <form id="exam-q-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="exam-form-grid">
          <div class="exam-field">
            <label>题型</label>
            <select class="exam-select" name="type" id="exam-q-type-select">
              ${availableTypes.map((t) => `<option value="${t}" ${curType === t ? 'selected' : ''}>${QUESTION_TYPE_LABELS[t]}</option>`).join('')}
            </select>
          </div>
          <div class="exam-field">
            <label>分值</label>
            <input class="exam-input" type="number" name="points" min="0" max="1000" step="0.5" value="${existingQ?.points ?? 10}">
          </div>
        </div>
        <div class="exam-field">
          <label>题目标题</label>
          <input class="exam-input" name="title" required maxlength="200" value="${esc(existingQ?.title || '')}" placeholder="例如：实现增量式 PID 控制器">
        </div>
        <div class="exam-field">
          <label>题干描述（支持换行，清晰描述输入输出格式或实机交付要求）</label>
          <textarea class="exam-textarea" name="prompt" style="min-height:110px">${esc(existingQ?.prompt || '')}</textarea>
        </div>
        <div id="exam-q-cfg-host" style="display:flex;flex-direction:column;gap:12px">${renderConfigFields(curType)}</div>
        ${existingQ ? `
          <div class="exam-field" style="border-top:1px solid var(--ex-line-soft);padding-top:12px">
            <label>题目参考附件（例如：机械三视图 PDF、电控工程模板 ZIP）</label>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <input type="file" id="exam-q-asset-input">
              <button type="button" class="exam-btn exam-btn-sm" id="exam-q-asset-upload">上传参考附件</button>
            </div>
            <div id="exam-q-assets-wrap" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
              ${(existingQ.assets || []).map((a) => `
                <span class="exam-badge">${esc(a.name)} <button type="button" data-del-asset="${esc(a.id)}" style="border:0;background:none;cursor:pointer;color:var(--ex-red)">×</button></span>
              `).join('')}
            </div>
          </div>
        ` : '<span class="exam-muted">提示：保存题目后即可为其上传题目参考素材附件（如三视图图纸、框架压缩包）。</span>'}
      </form>
    `,
    footerHtml: `
      <button type="button" class="exam-btn" data-modal-cancel>取消</button>
      <button type="button" class="exam-btn exam-btn-primary" id="exam-q-save">保存题目</button>
    `,
    onMount(root) {
      const bindPresetSync = () => {
        const presetSel = root.querySelector('#exam-q-file-preset');
        const extInput = root.querySelector('#exam-q-allowed-ext');
        if (presetSel && extInput) {
          presetSel.onchange = () => {
            const p = presets[presetSel.value];
            if (p) extInput.value = p.extensions.join(', ');
          };
        }
        const updateScaffoldBadge = (fieldName, badgeId) => {
          const ta = root.querySelector(`[name="${fieldName}"]`);
          const badge = root.querySelector(`#${badgeId}`);
          if (!ta || !badge) return;
          const info = parseScaffold(ta.value);
          badge.classList.toggle('tone-amber', info.hasLocks);
          badge.textContent = info.hasLocks ? `🔒 已冻结框架 · ${info.slotCount} 处空隙` : '自由编写模式';
        };
        root.querySelector('[name="starterC"]')?.addEventListener('input', () => updateScaffoldBadge('starterC', 'exam-scaffold-stat-c'));
        root.querySelector('[name="starterPy"]')?.addEventListener('input', () => updateScaffoldBadge('starterPy', 'exam-scaffold-stat-py'));
        root.querySelectorAll('[data-insert-slot]').forEach((btn) => {
          btn.onclick = () => {
            const targetName = btn.dataset.insertSlot;
            const kind = btn.dataset.slotKind;
            const ta = root.querySelector(`[name="${targetName}"]`);
            if (!ta) return;
            const start = ta.selectionStart ?? ta.value.length;
            const end = ta.selectionEnd ?? ta.value.length;
            const selected = ta.value.slice(start, end);
            let snippet = `/*[[*/${selected}/*]]*/`;
            let caret = start + 6 + selected.length;
            if (kind === 'block-c' || kind === 'block-py') {
              const prefix = kind === 'block-py' ? '#' : '//';
              const needLeadNl = start > 0 && ta.value[start - 1] !== '\n';
              const needTrailNl = end < ta.value.length && ta.value[end] !== '\n';
              const body = `${prefix} === EDIT START ===\n${selected}\n${prefix} === EDIT END ===`;
              snippet = `${needLeadNl ? '\n' : ''}${body}${needTrailNl ? '\n' : ''}`;
              caret = start + (needLeadNl ? 1 : 0) + `${prefix} === EDIT START ===\n`.length + selected.length;
            }
            ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
            ta.focus();
            ta.setSelectionRange(caret, caret);
            updateScaffoldBadge(targetName, targetName === 'starterC' ? 'exam-scaffold-stat-c' : 'exam-scaffold-stat-py');
          };
        });
      };
      bindPresetSync();

      root.querySelector('[data-modal-cancel]')?.addEventListener('click', closeModal);
      root.querySelector('#exam-q-type-select')?.addEventListener('change', (e) => {
        curType = e.target.value;
        cfg = {};
        root.querySelector('#exam-q-cfg-host').innerHTML = renderConfigFields(curType);
        bindPresetSync();
      });

      if (existingQ) {
        let currentAssets = Array.isArray(existingQ.assets) ? [...existingQ.assets] : [];
        const renderModalAssets = () => {
          const wrap = root.querySelector('#exam-q-assets-wrap');
          if (!wrap) return;
          wrap.innerHTML = currentAssets.map((a) => `
            <span class="exam-badge">${esc(a.name)} <button type="button" data-del-asset="${esc(a.id)}" style="border:0;background:none;cursor:pointer;color:var(--ex-red)">×</button></span>
          `).join('');
          wrap.querySelectorAll('[data-del-asset]').forEach((delBtn) => {
            delBtn.onclick = async () => {
              const aid = delBtn.dataset.delAsset;
              delBtn.disabled = true;
              try {
                await api(`/papers/${encodeURIComponent(exam.id)}/questions/${encodeURIComponent(existingQ.id)}/assets/${encodeURIComponent(aid)}`, { method: 'DELETE' });
                currentAssets = currentAssets.filter((a) => a.id !== aid);
                existingQ.assets = [...currentAssets];
                renderModalAssets();
                renderBuilder(false);
                toast('附件已删除');
              } catch (err) {
                toast(err.message);
                delBtn.disabled = false;
              }
            };
          });
        };
        renderModalAssets();

        root.querySelector('#exam-q-asset-upload')?.addEventListener('click', async (ev) => {
          const uploadBtn = ev.currentTarget;
          const fileInput = root.querySelector('#exam-q-asset-input');
          const file = fileInput?.files?.[0];
          if (!file) return toast('请先选择文件');
          uploadBtn.disabled = true;
          try {
            const fd = new FormData();
            fd.append('file', file, file.name);
            const res = await fetch(`/api/exams/papers/${encodeURIComponent(exam.id)}/questions/${encodeURIComponent(existingQ.id)}/assets`, {
              method: 'POST',
              credentials: 'same-origin',
              body: fd,
            });
            const data = await res.json();
            if (!res.ok) return toast(data.error || '上传失败');
            if (data.asset) {
              currentAssets.push(data.asset);
              existingQ.assets = [...currentAssets];
            }
            if (fileInput) fileInput.value = '';
            renderModalAssets();
            renderBuilder(false);
            toast('附件已上传');
          } catch (err) {
            toast(err.message || '上传失败');
          } finally {
            uploadBtn.disabled = false;
          }
        });
      }

      root.querySelector('#exam-q-save')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const form = root.querySelector('#exam-q-form');
        if (!form.reportValidity()) return;
        const fd = new FormData(form);
        const type = fd.get('type');
        let nextConfig = {};
        if (type === 'single_choice' || type === 'multiple_choice') {
          const lines = String(fd.get('optionsLines') || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const prevOpts = Array.isArray(cfg.options) ? cfg.options : [];
          const options = lines.map((text, i) => ({ id: String(prevOpts[i]?.id || String.fromCharCode(65 + i)).trim(), text }));
          const preserveCaseChoice = options.some((o) => o.id !== o.id.toUpperCase());
          if (type === 'single_choice') {
            const rawAns = String(fd.get('correctChoice') || options[0]?.id || 'A').trim();
            nextConfig = { options, correctAnswer: preserveCaseChoice ? rawAns : rawAns.toUpperCase(), explanation: fd.get('explanation') || '' };
          } else {
            nextConfig = {
              options,
              correctAnswers: String(fd.get('correctChoice') || '').split(/[\s,，]+/).map((s) => (preserveCaseChoice ? s.trim() : s.trim().toUpperCase())).filter(Boolean),
              partialCredit: Boolean(form.querySelector('[name="partialCredit"]')?.checked),
              explanation: fd.get('explanation') || '',
            };
          }
        } else if (type === 'true_false') {
          nextConfig = { correctAnswer: fd.get('tfCorrect') === 'true', explanation: fd.get('explanation') || '' };
        } else if (type === 'fill_blank') {
          const lines = String(fd.get('blanksLines') || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          nextConfig = {
            blanks: lines.map((line, i) => ({ label: `空 ${i + 1}`, answers: line.split('|').map((v) => v.trim()).filter(Boolean) })),
            caseSensitive: Boolean(form.querySelector('[name="caseSensitive"]')?.checked),
          };
        } else if (type === 'short_answer') {
          nextConfig = { referenceAnswer: fd.get('referenceAnswer') || '', gradingRubric: fd.get('gradingRubric') || '' };
        } else if (type === 'code') {
          const allowedLanguages = [];
          if (form.querySelector('[name="langC"]')?.checked) allowedLanguages.push('c');
          if (form.querySelector('[name="langPy"]')?.checked) allowedLanguages.push('python');
          if (!allowedLanguages.length) return toast('请至少勾选一种允许的编程语言。');
          let testCases = [];
          try {
            testCases = JSON.parse(String(fd.get('testCasesJson') || '[]'));
            if (!Array.isArray(testCases)) throw new Error();
          } catch {
            return toast('测试用例 JSON 格式错误，必须是数组。');
          }
          const sampleInputRaw = String(fd.get('sampleInput') ?? '');
          const sampleOutputRaw = String(fd.get('sampleOutput') ?? '');
          nextConfig = {
            allowedLanguages,
            timeLimitMs: Number(fd.get('timeLimitMs') || 2000),
            memoryLimitMb: Number(fd.get('memoryLimitMb') || 256),
            starterCode: { c: String(fd.get('starterC') ?? ''), python: String(fd.get('starterPy') ?? '') },
            ...(sampleInputRaw ? { sampleInput: sampleInputRaw } : {}),
            ...(sampleOutputRaw ? { sampleOutput: sampleOutputRaw } : {}),
            referenceAnswer: String(fd.get('codeReferenceAnswer') ?? cfg.referenceAnswer ?? ''),
            gradingRubric: String(fd.get('codeGradingRubric') ?? cfg.gradingRubric ?? ''),
            testCases,
          };
        } else if (type === 'file_upload') {
          nextConfig = {
            preset: fd.get('filePreset') || 'all',
            allowedExtensions: String(fd.get('allowedExtensions') || ''),
            maxFiles: Number(fd.get('maxFiles') || 10),
            maxFileMb: Number(fd.get('maxFileMb') || 100),
            gradingRubric: fd.get('gradingRubric') || '',
          };
        }

        btn.disabled = true;
        try {
          const payload = {
            section,
            type,
            title: fd.get('title'),
            prompt: fd.get('prompt'),
            points: Number(fd.get('points')),
            config: nextConfig,
          };
          if (existingQ) {
            await api(`/papers/${encodeURIComponent(exam.id)}/questions/${encodeURIComponent(existingQ.id)}`, { method: 'PATCH', data: payload });
          } else {
            await api(`/papers/${encodeURIComponent(exam.id)}/questions`, { method: 'POST', data: payload });
          }
          closeModal();
          toast('题目已保存');
          await openBuilder(exam.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}
