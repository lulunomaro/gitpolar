import { writeClipboardText } from '../../ui/core/clipboard.js';
import {
  HW_STATUS_META,
  api,
  beginRoute,
  closeModal,
  defaultDueDateYmd,
  esc,
  formatAllowedFormatsSummary,
  formatBytes,
  getAppRoot,
  getModalRoot,
  icon,
  nav,
  openConfirmModal,
  openModal,
  splitIsoToShanghaiDateTime,
  state,
  syncHash,
  toast,
  uploadWithProgress,
} from './state.js';
import {
  bindTrackTeamSync,
  computeStageDir,
  findTeamIdForTrack,
  getGroupLabel,
  getManagedTrackOptions,
  mountTargetMemberPicker,
  mountWorkspaceShell,
  renderStageSkeleton,
  renderTargetPickerBoxHtml,
  resolveGroupList,
  setStageContent,
  shouldShowGroupBar,
} from './workspace-shell.js';

export async function openPublish(selectedHomeworkId = '', { groupKey = null, animate = true } = {}) {
  const seq = beginRoute();
  const prevView = state.view;
  state.stageDir = computeStageDir('publish');
  state.view = 'publish';
  if (groupKey !== null) state.publishGroupFilter = groupKey;
  const initialHash = selectedHomeworkId ? `#/publish/${encodeURIComponent(selectedHomeworkId)}` : '#/publish';
  syncHash(initialHash);

  if (state.shellPermissions && prevView !== 'publish') {
    const stage = mountWorkspaceShell('publish', state.shellPermissions, '');
    setStageContent(stage, renderStageSkeleton('table'), false);
  }
  try {
    const center = await api('/publish-center');
    if (seq !== state.navSeq) return;
    state.publishCenter = center;
    const managed = center.managedHomeworks || [];
    if (selectedHomeworkId) {
      const target = managed.find((h) => h.id === selectedHomeworkId);
      if (target && state.publishGroupFilter !== 'all' && target.track !== state.publishGroupFilter) {
        state.publishGroupFilter = target.track || 'all';
      }
    }
    const filtered = state.publishGroupFilter === 'all'
      ? managed
      : managed.filter((h) => h.track === state.publishGroupFilter);
    const pickId = (selectedHomeworkId && filtered.some((h) => h.id === selectedHomeworkId))
      ? selectedHomeworkId
      : (filtered[0]?.id || '');
    const finalHash = pickId ? `#/publish/${encodeURIComponent(pickId)}` : '#/publish';
    syncHash(finalHash);
    if (pickId) {
      const detail = await api(`/${encodeURIComponent(pickId)}`);
      if (seq !== state.navSeq) return;
      state.publishDetail = detail;
    } else {
      state.publishDetail = null;
    }
    renderPublish(animate);
  } catch (err) {
    if (seq !== state.navSeq) return;
    toast(err.message);
    await nav.openLobby();
  }
}

export function renderPublish(animate = true) {
  const app = getAppRoot();
  const center = state.publishCenter;
  if (!center) return openPublish();
  if (!app) return;
  const managed = center.managedHomeworks || [];
  const activeGroup = state.publishGroupFilter || 'all';
  const groupTabs = resolveGroupList(center.tracks || [], managed);
  const filteredManaged = activeGroup === 'all'
    ? managed
    : managed.filter((h) => h.track === activeGroup);
  const detail = state.publishDetail && filteredManaged.some((h) => h.id === state.publishDetail.homework?.id)
    ? state.publishDetail
    : null;
  const groupLabel = getGroupLabel(center.tracks || [], activeGroup);
  const showGroupBar = shouldShowGroupBar(center.permissions, groupTabs);
  const groupBarHtml = showGroupBar ? `
    <div class="hw-filter-bar" style="margin-bottom:12px" role="group" aria-label="按组别筛选管理的作业">
      ${groupTabs.map((t) => `
        <button type="button" class="hw-pill" data-pub-group="${esc(t.id)}" aria-pressed="${String(activeGroup === t.id)}">
          <span>${esc(t.label)}</span>
          ${t.count > 0 ? `<span class="hw-pill-count">${t.count}</span>` : ''}
        </button>
      `).join('')}
    </div>
  ` : '';

  const actionsHtml = `
    <button type="button" class="hw-btn hw-btn-sm" data-open-import>${icon('upload')}导入 JSON</button>
    ${detail?.homework ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-export-json">${icon('download')}导出 JSON</button>` : ''}
    <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" data-open-create>${icon('plus')}新建作业</button>
  `;
  const stage = mountWorkspaceShell('publish', center.permissions, actionsHtml);
  if (!stage) return;

  if (!managed.length || !filteredManaged.length || !detail?.homework) {
    const emptyTitle = activeGroup === 'all' ? '暂无已创建的作业' : `${groupLabel}暂无已创建的作业`;
    const emptyDesc = activeGroup === 'all'
      ? '组长和管理员可按组别新建作业、上传任务书资料、配置截止时间与文件交付项，保存草稿或一键发布给本组成员。'
      : `当前选中的是「${groupLabel}」，各组作业相互独立。你可以直接为${groupLabel}新建作业，或切换上方组别查看其他组。`;
    const createBtnLabel = activeGroup === 'all' ? '新建第一份作业' : `新建${groupLabel}作业`;
    setStageContent(stage, `
      ${groupBarHtml}
      <div class="hw-empty">
        <p><strong>${esc(emptyTitle)}</strong></p>
        <p class="hw-muted">${esc(emptyDesc)}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          <button type="button" class="hw-btn hw-btn-primary" data-open-create>${icon('plus')}${esc(createBtnLabel)}</button>
          <button type="button" class="hw-btn" data-open-import>${icon('upload')}JSON 导入作业</button>
        </div>
      </div>
    `, animate);
    app.querySelectorAll('[data-open-create]').forEach((b) => {
      b.onclick = () => showCreateHomeworkModal(center, { preferredTrack: activeGroup });
    });
    app.querySelectorAll('[data-open-import]').forEach((b) => { b.onclick = () => showImportHomeworkModal(center); });
    stage.querySelectorAll('[data-pub-group]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.pubGroup !== activeGroup) void openPublish('', { groupKey: b.dataset.pubGroup, animate: false });
      };
    });
    return;
  }

  const { homework: hw, homeworkAssets = [], questions = [] } = detail;
  const stMeta = HW_STATUS_META[hw.status] || { label: hw.status, tone: 'muted' };
  const dueParts = splitIsoToShanghaiDateTime(hw.dueAt);
  const { tracks: editableTracks, teams: editableTeams } = getManagedTrackOptions(center.tracks || [], center.teams || [], center.permissions);
  const assignableMembers = center.assignableMembers || detail.assignableMembers || state.lobby?.assignableMembers || [];
  const currentTargetMode = hw.targetMode === 'selected'
    ? 'selected'
    : (hw.scope === 'team_only' && hw.teamId ? 'group' : 'all');
  const audienceBadgeHtml = hw.targetMode === 'selected'
    ? `<span class="hw-badge tone-blue" title="${esc((hw.targetMembers || []).map((m) => m.name).join('、'))}">指定 ${hw.targetCount} 位组员</span>`
    : (hw.scope === 'team_only' ? '<span class="hw-badge">本组全员</span>' : '<span class="hw-badge">全队通用</span>');
  const fn = hw.feishuNotify || null;
  let feishuBadgeHtml = '';
  if (hw.status !== 'draft' && fn) {
    if (!fn.configured) {
      feishuBadgeHtml = '<span class="hw-badge">飞书通知未配置（仅站内）</span>';
    } else if (fn.total > 0) {
      const parts = [`已发 ${fn.sent}`];
      if (fn.pending + fn.sending > 0) parts.push(`待发 ${fn.pending + fn.sending}`);
      if (fn.failed > 0) parts.push(`失败 ${fn.failed}`);
      const tone = fn.failed > 0 ? 'red' : (fn.pending + fn.sending > 0 ? 'amber' : 'green');
      feishuBadgeHtml = `<span class="hw-badge tone-${tone}" title="${esc(fn.lastError || '')}">飞书通知：${parts.join(' · ')}</span>`;
    }
  }

  const stageHtml = `
    ${groupBarHtml}

    <div class="hw-selector-bar" role="group" aria-label="选择要编辑或发布的作业">
      <span class="hw-selector-label">选择作业</span>
      ${filteredManaged.map((h) => {
        const sm = HW_STATUS_META[h.status] || { label: h.status, tone: 'muted' };
        return `
          <button type="button" class="hw-selector-btn" data-switch-pub="${esc(h.id)}" aria-pressed="${String(h.id === hw.id)}">
            <span>${esc(h.title)}</span>
            <span class="hw-badge tone-purple">${esc(h.trackLabel)}</span>
            <span class="hw-badge tone-${sm.tone}">${esc(sm.label)}</span>
          </button>
        `;
      }).join('')}
    </div>

    <div class="hw-panel">
      <div class="hw-panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong>${icon('sliders')}作业配置与发布控制</strong>
          <span class="hw-badge tone-purple">${esc(hw.trackLabel)}</span>
          <span class="hw-badge tone-${stMeta.tone}">${esc(stMeta.label)}</span>
          ${audienceBadgeHtml}
          <span class="hw-badge">共 ${questions.length} 项 · 满分 ${hw.totalPoints} 分</span>
          ${feishuBadgeHtml}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="hw-btn hw-btn-sm" id="hw-save-meta">保存配置</button>
          ${hw.status === 'draft' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-btn-publish">${icon('play')}发布作业</button>` : ''}
          ${hw.status === 'published' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-blue" id="hw-btn-remind">${icon('bell')}飞书提醒未交</button>` : ''}
          ${fn && fn.failed > 0 ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-btn-feishu-retry">重试飞书通知 (${fn.failed})</button>` : ''}
          ${hw.status === 'published' ? `<button type="button" class="hw-btn hw-btn-sm" id="hw-btn-close">关闭提交</button>` : ''}
          ${hw.status === 'closed' ? `<button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-btn-reopen">重新开放</button>` : ''}
          <button type="button" class="hw-btn hw-btn-sm" id="hw-btn-dup">复制副本</button>
          <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" id="hw-btn-del">${icon('trash')}删除</button>
        </div>
      </div>
      <form class="hw-panel-body" id="hw-meta-form">
        <div class="hw-form-grid">
          <div class="hw-field" style="grid-column:span 2">
            <label>作业名称</label>
            <input class="hw-input" name="title" value="${esc(hw.title)}" required maxlength="160">
          </div>
          <div class="hw-field">
            <label>所属组别</label>
            <select class="hw-select" name="track">
              ${editableTracks.map((t) => `<option value="${esc(t.id)}" ${hw.track === t.id ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>绑定组织分组</label>
            <select class="hw-select" name="teamId">
              ${center.permissions?.canManageAll ? '<option value="">全队通用（不限定组）</option>' : ''}
              ${editableTeams.map((t) => `<option value="${esc(t.id)}" ${hw.teamId === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>发放对象</label>
            <select class="hw-select" name="targetMode">
              <option value="group" ${currentTargetMode === 'group' ? 'selected' : ''}>本组全部成员</option>
              <option value="selected" ${currentTargetMode === 'selected' ? 'selected' : ''}>自定义指定组员</option>
              <option value="all" ${currentTargetMode === 'all' ? 'selected' : ''}>全队所有成员</option>
            </select>
          </div>
          <div class="hw-field">
            <label>截止日期（留空表示不限时）</label>
            <input class="hw-input" type="date" name="dueDate" value="${esc(dueParts.date)}">
          </div>
          <div class="hw-field">
            <label>截止时间</label>
            <input class="hw-input" type="time" name="dueTime" value="${esc(dueParts.time)}">
          </div>
        </div>
        ${renderTargetPickerBoxHtml()}
        <div class="hw-field">
          <label>作业要求与说明</label>
          <textarea class="hw-textarea" name="description" style="min-height:84px" placeholder="说明本次作业目标、交付规范、验收标准等…">${esc(hw.description)}</textarea>
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center">
          <label class="hw-check"><input type="checkbox" name="allowLate" ${hw.allowLate ? 'checked' : ''}>允许逾期补交（标记为逾期）</label>
          <label class="hw-check"><input type="checkbox" name="allowResubmit" ${hw.allowResubmit ? 'checked' : ''}>允许审批前撤回 / 驳回后修改重交</label>
          <label class="hw-check"><input type="checkbox" name="showScoreAfterGrade" ${hw.showScoreAfterGrade ? 'checked' : ''}>批改完成后向提交者公开分数与评语</label>
        </div>

        <div style="border-top:1px solid var(--hw-line-soft);padding-top:12px;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <strong class="hw-ref-heading">${icon('file')}<span>作业参考资料附件（任务书 / 模板工程 / 图纸）</span></strong>
            <label class="hw-btn hw-btn-sm">
              ${icon('upload')}上传参考资料
              <input type="file" id="hw-asset-input" hidden>
            </label>
          </div>
          ${homeworkAssets.length ? `
            <div class="hw-file-list">
              ${homeworkAssets.map((a) => `
                <div class="hw-file-row">
                  <span><strong>${esc(a.name)}</strong> <span class="hw-muted">(${formatBytes(a.sizeBytes)})</span></span>
                  <div style="display:flex;gap:6px">
                    <a class="hw-btn hw-btn-sm" href="${esc(a.url)}" download>下载</a>
                    <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-hw-asset="${esc(a.id)}">删除</button>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : '<span class="hw-muted">暂无作业级参考资料，可上传 PDF 任务书、参考模型或示例文件。</span>'}
        </div>
      </form>
    </div>

    <div class="hw-panel">
      <div class="hw-panel-head">
        <div>
          <strong>文件交付项配置（${questions.length} 项 / 共 ${hw.totalPoints} 分）</strong>
          <div class="hw-muted">支持提交图片、视频、SolidWorks / CAD、C / C++、Python、文档与压缩包等各类文件，可拆分为多个独立评分交付项</div>
        </div>
        <button type="button" class="hw-btn hw-btn-sm hw-btn-primary" id="hw-add-question">${icon('plus')}添加文件交付项</button>
      </div>
      <div class="hw-panel-body">
        ${questions.length ? `
          <div class="hw-q-list">
            ${questions.map((q, idx) => `
              <div class="hw-q-item">
                <div class="hw-q-item-head">
                  <div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px">
                      <span class="hw-badge">#${idx + 1}</span>
                      <span class="hw-badge tone-blue">文件提交</span>
                      <span class="hw-badge tone-purple">${q.points} 分</span>
                      ${q.required ? '<span class="hw-badge">必交</span>' : '<span class="hw-badge">选交</span>'}
                      <span class="hw-badge">最多 ${q.config?.maxFiles || 10} 个文件 · 不限大小</span>
                    </div>
                    <strong>${esc(q.title)}</strong>
                  </div>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    <button type="button" class="hw-btn hw-btn-sm" data-move-q="${esc(q.id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="hw-btn hw-btn-sm" data-move-q="${esc(q.id)}" data-dir="1" ${idx === questions.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="hw-btn hw-btn-sm" data-edit-q="${esc(q.id)}">编辑</button>
                    <button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-q="${esc(q.id)}">删除</button>
                  </div>
                </div>
                <div class="hw-muted" style="font-size:12px">允许格式：${esc(formatAllowedFormatsSummary(q.config))}</div>
                ${q.prompt ? `<div class="hw-muted" style="white-space:pre-wrap;max-height:72px;overflow:hidden">${esc(q.prompt)}</div>` : ''}
                ${q.assets?.length ? `<div class="hw-muted" style="font-size:12px">参考附件：${q.assets.map((a) => esc(a.name)).join('、')}</div>` : ''}
              </div>
            `).join('')}
          </div>
        ` : '<p class="hw-muted">尚未配置文件交付项，点击右上角「添加文件交付项」后即可发布。</p>'}
      </div>
    </div>
  `;

  setStageContent(stage, stageHtml, animate);

  app.querySelectorAll('[data-open-create]').forEach((b) => {
    b.onclick = () => showCreateHomeworkModal(center, { preferredTrack: activeGroup });
  });
  app.querySelectorAll('[data-open-import]').forEach((b) => { b.onclick = () => showImportHomeworkModal(center); });
  stage.querySelectorAll('[data-pub-group]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.pubGroup !== activeGroup) void openPublish('', { groupKey: b.dataset.pubGroup, animate: false });
    };
  });
  stage.querySelectorAll('[data-switch-pub]').forEach((b) => {
    b.onclick = () => { if (b.dataset.switchPub !== hw.id) void openPublish(b.dataset.switchPub, { animate: false }); };
  });
  const metaForm = stage.querySelector('#hw-meta-form');
  const targetPicker = mountTargetMemberPicker(metaForm, {
    members: assignableMembers,
    teams: editableTeams,
    initialSelectedIds: hw.targetUserIds || [],
  });
  bindTrackTeamSync(metaForm, editableTeams, { syncScope: false, onChange: () => targetPicker.refresh() });

  app.querySelector('#hw-export-json')?.addEventListener('click', async () => {
    try {
      const exported = await api(`/${encodeURIComponent(hw.id)}/export`);
      const text = JSON.stringify(exported, null, 2);
      openModal({
        title: `导出作业 JSON · ${hw.title}`,
        allowBackdropClose: true,
        bodyHtml: `<textarea class="hw-textarea code-font" style="min-height:360px" readonly>${esc(text)}</textarea>`,
        footerHtml: `<button type="button" class="hw-btn hw-btn-primary" id="hw-copy-json">复制 JSON</button>`,
        onMount(root) {
          root.querySelector('#hw-copy-json')?.addEventListener('click', async () => {
            await writeClipboardText(text, { host: root });
            toast('已复制作业 JSON');
          });
        },
      });
    } catch (err) { toast(err.message); }
  });

  const collectMeta = () => {
    const form = stage.querySelector('#hw-meta-form');
    if (!form || !form.reportValidity()) return null;
    if (!targetPicker.validate()) return null;
    const fd = new FormData(form);
    const targetVal = targetPicker.getValue();
    return {
      title: String(fd.get('title') || '').trim(),
      track: String(fd.get('track') || 'all'),
      teamId: String(fd.get('teamId') || ''),
      scope: targetVal.scope,
      targetMode: targetVal.targetMode,
      targetUserIds: targetVal.targetUserIds,
      dueDate: String(fd.get('dueDate') || '').trim(),
      dueTime: String(fd.get('dueTime') || '23:59').trim(),
      description: String(fd.get('description') || ''),
      allowLate: form.querySelector('[name="allowLate"]').checked,
      allowResubmit: form.querySelector('[name="allowResubmit"]').checked,
      showScoreAfterGrade: form.querySelector('[name="showScoreAfterGrade"]').checked,
    };
  };

  stage.querySelector('#hw-save-meta')?.addEventListener('click', async (e) => {
    const payload = collectMeta();
    if (!payload) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const saved = await api(`/${encodeURIComponent(hw.id)}`, { method: 'PATCH', data: payload });
      toast(saved.addedNotifyCount > 0 ? `作业配置已保存，已通知新增的 ${saved.addedNotifyCount} 位成员` : '作业配置已保存');
      await openPublish(hw.id);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });

  stage.querySelector('#hw-btn-publish')?.addEventListener('click', async () => {
    const payload = collectMeta();
    if (!payload) return;
    if (!questions.length) { toast('请先添加至少一个文件交付项再发布。'); return; }
    const audienceSummary = targetPicker.describeAudience();
    const notifyLabel = payload.targetMode === 'selected'
      ? `同时向已选 ${payload.targetUserIds.length} 位组员发送「新作业发布」通知（站内 + 飞书）`
      : '同时向接收成员发送「新作业发布」通知（站内 + 飞书）';
    openConfirmModal({
      title: `发布作业「${payload.title}」？`,
      messageHtml: `
        <p style="margin-bottom:8px">接收对象：<strong>${esc(audienceSummary)}</strong></p>
        <p style="margin-bottom:10px" class="hw-muted">发布后仅接收对象可在「作业」大厅看到并提交本次作业。</p>
        <label class="hw-check"><input type="checkbox" id="hw-pub-notify" checked>${esc(notifyLabel)}</label>
      `,
      confirmText: '确认发布',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        const notifyMembers = Boolean(getModalRoot()?.querySelector('#hw-pub-notify')?.checked);
        await api(`/${encodeURIComponent(hw.id)}`, { method: 'PATCH', data: payload });
        await api(`/${encodeURIComponent(hw.id)}/status`, { method: 'POST', data: { status: 'published', notifyMembers } });
        toast(notifyMembers ? `作业「${payload.title}」已发布，已触发站内与飞书通知！` : `作业「${payload.title}」已发布！`);
        await openPublish(hw.id);
      },
    });
  });

  stage.querySelector('#hw-btn-remind')?.addEventListener('click', () => {
    const missingCnt = Number(hw.stats?.missingCount ?? 0);
    const scopeHint = hw.targetMode === 'selected' ? '指定接收名单中' : '本组';
    openConfirmModal({
      title: '向未提交成员发送飞书提醒？',
      messageHtml: `<p>将向${scopeHint}尚未提交「<strong>${esc(hw.title)}</strong>」的成员${missingCnt > 0 ? `（当前约 ${missingCnt} 人）` : ''}发送飞书卡片提醒与站内通知，已提交的成员不会被重复打扰。</p>`,
      confirmText: '发送提醒',
      confirmClass: 'hw-btn-primary',
      async onConfirm() {
        const res = await api(`/${encodeURIComponent(hw.id)}/feishu-remind`, { method: 'POST', data: {} });
        if (!res.missingCount) {
          toast('应交成员均已提交，无需发送提醒。');
        } else if (res.feishuNotify?.configured) {
          toast(`已向 ${res.missingCount} 位未提交成员发送站内与飞书提醒！`);
        } else {
          toast(`已向 ${res.missingCount} 位未提交成员发送站内提醒（服务器暂未配置飞书机器人凭据）。`);
        }
        await openPublish(hw.id);
      },
    });
  });

  stage.querySelector('#hw-btn-feishu-retry')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api(`/${encodeURIComponent(hw.id)}/feishu-retry`, { method: 'POST', data: {} });
      toast(`重试完成：已发 ${res.feishuNotify?.sent ?? 0}，失败 ${res.feishuNotify?.failed ?? 0}`);
      await openPublish(hw.id);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });

  stage.querySelector('#hw-btn-close')?.addEventListener('click', () => {
    openConfirmModal({
      title: `关闭作业「${hw.title}」？`,
      messageHtml: '<p>关闭后成员将无法新提交或修改草稿，已提交的作业仍可继续审批、批改与统计。</p>',
      confirmText: '确认关闭',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(hw.id)}/status`, { method: 'POST', data: { status: 'closed' } });
        toast('作业已关闭');
        await openPublish(hw.id);
      },
    });
  });

  stage.querySelector('#hw-btn-reopen')?.addEventListener('click', async () => {
    try {
      await api(`/${encodeURIComponent(hw.id)}/status`, { method: 'POST', data: { status: 'published', notifyMembers: false } });
      toast('作业已重新开放');
      await openPublish(hw.id);
    } catch (err) { toast(err.message); }
  });

  stage.querySelector('#hw-btn-dup')?.addEventListener('click', async () => {
    try {
      const res = await api(`/${encodeURIComponent(hw.id)}/duplicate`, { method: 'POST', data: {} });
      toast(`已复制草稿：${res.homework.title}`);
      await openPublish(res.homework.id);
    } catch (err) { toast(err.message); }
  });

  stage.querySelector('#hw-btn-del')?.addEventListener('click', () => {
    confirmDeleteHomework(hw, () => openPublish('', { groupKey: activeGroup }));
  });

  stage.querySelector('#hw-asset-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      await uploadWithProgress(`/api/homework/${encodeURIComponent(hw.id)}/assets`, fd);
      toast(`已上传参考资料 ${file.name}`);
      await openPublish(hw.id);
    } catch (err) { toast(err.message); }
  });

  stage.querySelectorAll('[data-del-hw-asset]').forEach((b) => {
    b.onclick = async () => {
      try {
        await api(`/${encodeURIComponent(hw.id)}/assets/${encodeURIComponent(b.dataset.delHwAsset)}`, { method: 'DELETE' });
        toast('已删除参考资料');
        await openPublish(hw.id);
      } catch (err) { toast(err.message); }
    };
  });

  stage.querySelector('#hw-add-question')?.addEventListener('click', () => showQuestionEditorModal(hw, null));
  stage.querySelectorAll('[data-edit-q]').forEach((b) => {
    const q = questions.find((x) => x.id === b.dataset.editQ);
    b.onclick = () => q && showQuestionEditorModal(hw, q);
  });
  stage.querySelectorAll('[data-del-q]').forEach((b) => {
    const q = questions.find((x) => x.id === b.dataset.delQ);
    b.onclick = () => q && openConfirmModal({
      title: `删除文件交付项「${q.title}」？`,
      messageHtml: '<p>删除后该交付项及对应参考附件将移除，并同步清理未完成的批改项。</p>',
      confirmText: '确认删除',
      confirmClass: 'hw-btn-danger',
      async onConfirm() {
        await api(`/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(q.id)}`, { method: 'DELETE' });
        toast('交付项已删除');
        await openPublish(hw.id);
      },
    });
  });
  stage.querySelectorAll('[data-move-q]').forEach((b) => {
    b.onclick = async () => {
      const qid = b.dataset.moveQ;
      const dir = Number(b.dataset.dir);
      const ids = questions.map((q) => q.id);
      const idx = ids.indexOf(qid);
      const next = idx + dir;
      if (next < 0 || next >= ids.length) return;
      [ids[idx], ids[next]] = [ids[next], ids[idx]];
      await api(`/${encodeURIComponent(hw.id)}/questions/reorder`, { method: 'POST', data: { questionIds: ids } });
      await openPublish(hw.id);
    };
  });
}

export function confirmDeleteHomework(hw, onDeleted) {
  openConfirmModal({
    title: `删除作业「${hw.title}」？`,
    messageHtml: '<p>删除后将清除该作业的全部交付项、提交记录、附件以及关联的批改任务单，且不可恢复。</p>',
    confirmText: '确认删除',
    confirmClass: 'hw-btn-danger',
    async onConfirm() {
      await api(`/${encodeURIComponent(hw.id)}`, { method: 'DELETE' });
      toast(`已删除作业「${hw.title}」`);
      await onDeleted?.();
    },
  });
}

export function showCreateHomeworkModal(ctx, { preferredTrack = '' } = {}) {
  const { tracks, teams } = getManagedTrackOptions(ctx.tracks || [], ctx.teams || [], ctx.permissions || {});
  const presets = ctx.filePresets || state.publishCenter?.filePresets || state.lobby?.filePresets || {};
  const assignableMembers = ctx.assignableMembers || state.publishCenter?.assignableMembers || state.lobby?.assignableMembers || [];
  const presetEntries = Object.entries(presets);
  const concreteTracks = tracks.filter((t) => t.id !== 'all');
  const requestedTrack = preferredTrack && preferredTrack !== 'all' && tracks.some((t) => t.id === preferredTrack)
    ? preferredTrack
    : '';
  const defaultTrack = requestedTrack || concreteTracks[0]?.id || tracks[0]?.id || 'embedded';
  const defaultTeam = defaultTrack === 'all'
    ? ''
    : (findTeamIdForTrack(defaultTrack, teams) || teams[0]?.id || '');
  const defaultTargetMode = defaultTeam ? 'group' : 'all';
  const defaultDue = defaultDueDateYmd(7);

  openModal({
    title: '新建 / 发布作业',
    bodyHtml: `
      <form id="hw-create-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="hw-field">
          <label>作业名称</label>
          <input class="hw-input" name="title" required maxlength="160" placeholder="例如：第 1 周结构建模 / 电控源码与实测视频作业">
        </div>
        <div class="hw-form-grid">
          <div class="hw-field">
            <label>所属组别</label>
            <select class="hw-select" name="track">
              ${tracks.map((t) => `<option value="${esc(t.id)}" ${t.id === defaultTrack ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>绑定组织分组</label>
            <select class="hw-select" name="teamId">
              ${ctx.permissions?.canManageAll ? '<option value="">全队通用（不限定组）</option>' : ''}
              ${teams.map((t) => `<option value="${esc(t.id)}" ${t.id === defaultTeam ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field">
            <label>发放对象</label>
            <select class="hw-select" name="targetMode">
              <option value="group" ${defaultTargetMode === 'group' ? 'selected' : ''}>本组全部成员</option>
              <option value="selected">自定义指定组员</option>
              <option value="all" ${defaultTargetMode === 'all' ? 'selected' : ''}>全队所有成员</option>
            </select>
          </div>
          <div class="hw-field">
            <label>允许提交文件格式</label>
            <select class="hw-select" name="filePreset">
              ${presetEntries.length
                ? presetEntries.map(([k, p]) => `<option value="${esc(k)}" ${k === 'all' ? 'selected' : ''}>${esc(p.label)}</option>`).join('')
                : '<option value="all" selected>全部常用文件（图片 / 视频 / SW / C / Python / 硬件 / 文档 / 压缩包）</option><option value="any">不限文件格式</option>'}
            </select>
          </div>
          <div class="hw-field">
            <label>截止日期（选填）</label>
            <input class="hw-input" type="date" name="dueDate" value="${esc(defaultDue)}">
          </div>
          <div class="hw-field">
            <label>截止时间</label>
            <input class="hw-input" type="time" name="dueTime" value="23:59">
          </div>
        </div>
        ${renderTargetPickerBoxHtml()}
        <div class="hw-field">
          <label>作业要求与说明</label>
          <textarea class="hw-textarea" name="description" placeholder="说明本次作业目标、需提交的文件（如图片、演示视频、SolidWorks 模型、.c / .py 源码等）与验收标准…"></textarea>
        </div>
        <div style="display:flex;gap:16px;flex-wrap:wrap">
          <label class="hw-check"><input type="checkbox" name="allowLate" checked>允许逾期补交</label>
          <label class="hw-check"><input type="checkbox" name="publishNow">创建后立即发布并通知接收成员（站内 + 飞书）</label>
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-create-submit">创建作业</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', () => closeModal());
      const createForm = root.querySelector('#hw-create-form');
      const targetPicker = mountTargetMemberPicker(createForm, {
        members: assignableMembers,
        teams,
        initialSelectedIds: [],
      });
      bindTrackTeamSync(createForm, teams, { syncScope: true, onChange: () => targetPicker.refresh() });
      root.querySelector('#hw-create-submit')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#hw-create-form');
        if (!form.reportValidity()) return;
        if (!targetPicker.validate()) return;
        const fd = new FormData(form);
        const targetVal = targetPicker.getValue();
        const publishNow = form.querySelector('[name="publishNow"]').checked;
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api('', {
            method: 'POST',
            data: {
              title: String(fd.get('title') || '').trim(),
              track: String(fd.get('track') || 'all'),
              teamId: String(fd.get('teamId') || ''),
              scope: targetVal.scope,
              targetMode: targetVal.targetMode,
              targetUserIds: targetVal.targetUserIds,
              filePreset: String(fd.get('filePreset') || 'all'),
              dueDate: String(fd.get('dueDate') || '').trim(),
              dueTime: String(fd.get('dueTime') || '23:59').trim(),
              description: String(fd.get('description') || ''),
              allowLate: form.querySelector('[name="allowLate"]').checked,
              status: publishNow ? 'published' : 'draft',
              notifyMembers: publishNow,
            },
          });
          closeModal();
          toast(publishNow ? `作业「${res.homework.title}」已发布！` : `已创建草稿「${res.homework.title}」`);
          await openPublish(res.homework.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

export function showImportHomeworkModal() {
  const sampleJson = JSON.stringify({
    title: '电控组第 1 周基础训练作业',
    description: '请提交工程源码文件与实测演示视频/截图。',
    track: 'embedded',
    scope: 'team_only',
    allowLate: true,
    questions: [
      {
        type: 'file_upload',
        title: 'C / Python 源码与工程文件',
        prompt: '请上传 .c / .h / .py 源码文件或完整工程压缩包。',
        points: 60,
        config: { preset: 'all', maxFiles: 10, gradingRubric: '代码结构规范 30 分，功能完整 30 分。' },
      },
      {
        type: 'file_upload',
        title: '实测图片与演示视频',
        prompt: '请上传示波器截图与实物运行演示视频（MP4/MOV）。',
        points: 40,
        config: { preset: 'media', maxFiles: 5, gradingRubric: '实测现象清晰、验收通过 40 分。' },
      },
    ],
  }, null, 2);

  openModal({
    title: 'JSON 导入作业',
    wide: true,
    bodyHtml: `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="hw-muted">粘贴完整作业 JSON，导入后默认保存为草稿，可在「发布」页继续调整并发布。</span>
        <button type="button" class="hw-btn hw-btn-sm" id="hw-fill-sample">填入示例模板</button>
      </div>
      <textarea class="hw-textarea code-font" id="hw-import-json" style="min-height:320px" placeholder="粘贴作业 JSON…"></textarea>
    `,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-import-ok">确认导入</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', () => closeModal());
      root.querySelector('#hw-fill-sample')?.addEventListener('click', () => {
        root.querySelector('#hw-import-json').value = sampleJson;
      });
      root.querySelector('#hw-import-ok')?.addEventListener('click', async (e) => {
        const raw = root.querySelector('#hw-import-json').value.trim();
        let parsed;
        try { parsed = JSON.parse(raw); } catch { toast('JSON 格式无效，请检查语法。'); return; }
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api('/import', { method: 'POST', data: parsed });
          closeModal();
          toast(`已导入作业：${res.homework.title}`);
          await openPublish(res.homework.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}

export function showQuestionEditorModal(hw, existingQ) {
  const presets = state.publishCenter?.filePresets || state.lobby?.filePresets || {};
  const cfg = existingQ?.config || {};
  const presetKey = presets[cfg.preset] ? cfg.preset : 'all';
  const presetExts = Array.isArray(presets[presetKey]?.extensions) ? presets[presetKey].extensions : [];
  const cfgExts = Array.isArray(cfg.allowedExtensions) ? cfg.allowedExtensions : [];
  const isCustomExts = existingQ
    && cfgExts.length > 0
    && (cfgExts.length !== presetExts.length || cfgExts.some((e, i) => e !== presetExts[i]));

  openModal({
    title: existingQ ? `编辑文件交付项 · ${existingQ.title}` : '添加文件交付项',
    wide: true,
    bodyHtml: `
      <form id="hw-q-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="hw-form-grid">
          <div class="hw-field" style="grid-column:span 2">
            <label>交付项名称</label>
            <input class="hw-input" name="title" required maxlength="200" value="${esc(existingQ?.title || '')}" placeholder="例如：SolidWorks 装配体模型 / C 与 Python 源码 / 演示视频与截图">
          </div>
          <div class="hw-field">
            <label>分值</label>
            <input class="hw-input" type="number" name="points" min="0" max="1000" step="0.5" value="${existingQ?.points ?? 100}">
          </div>
        </div>
        <div class="hw-field">
          <label>提交要求与详细说明</label>
          <textarea class="hw-textarea" name="prompt" style="min-height:88px" placeholder="说明需提交哪些文件（如图片、视频、SW 工程图、.c / .py 源码等）、命名规范及验收要点…">${esc(existingQ?.prompt || '')}</textarea>
        </div>
        <div class="hw-form-grid">
          <div class="hw-field" style="grid-column:span 2">
            <label>允许文件格式预设</label>
            <select class="hw-select" name="preset">
              ${Object.entries(presets).map(([k, p]) => `<option value="${esc(k)}" ${presetKey === k ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </div>
          <div class="hw-field"><label>最多文件数</label><input class="hw-input" type="number" name="maxFiles" min="1" max="20" value="${cfg.maxFiles || 10}"></div>
        </div>
        <div class="hw-field">
          <label>自定义允许扩展名（选填，留空则自动使用上方预设；空格或逗号分隔，如 .png .mp4 .sldprt .sldasm .c .h .py）</label>
          <input class="hw-input" name="allowedExtensions" value="${esc(isCustomExts ? cfgExts.join(' ') : '')}" placeholder="留空使用所选预设">
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap">
          <label class="hw-check"><input type="checkbox" name="required" ${existingQ?.required !== false ? 'checked' : ''}>必交项</label>
          <label class="hw-check"><input type="checkbox" name="requireNote" ${cfg.requireNote ? 'checked' : ''}>要求填写提交说明 / 备注</label>
        </div>
        <div class="hw-field">
          <label>评分标准（供批改人参考）</label>
          <textarea class="hw-textarea" name="gradingRubric" style="min-height:64px">${esc(cfg.gradingRubric || '')}</textarea>
        </div>
        ${existingQ ? `
          <div style="border-top:1px solid var(--hw-line-soft);padding-top:10px;display:flex;flex-direction:column;gap:6px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong style="font-size:12.5px">本交付项参考附件</strong>
              <label class="hw-btn hw-btn-sm">${icon('upload')}上传附件<input type="file" id="hw-q-asset-input" hidden></label>
            </div>
            <div id="hw-q-asset-list">
              ${(existingQ.assets || []).length ? existingQ.assets.map((a) => `
                <div class="hw-file-row"><span>${esc(a.name)} (${formatBytes(a.sizeBytes)})</span><button type="button" class="hw-btn hw-btn-sm hw-btn-danger" data-del-q-asset="${esc(a.id)}">删除</button></div>
              `).join('') : '<span class="hw-muted">暂无附件</span>'}
            </div>
          </div>
        ` : ''}
      </form>
    `,
    footerHtml: `
      <button type="button" class="hw-btn" data-modal-cancel>取消</button>
      <button type="button" class="hw-btn hw-btn-primary" id="hw-q-save">保存交付项</button>
    `,
    onMount(root) {
      root.querySelector('[data-modal-cancel]')?.addEventListener('click', () => closeModal());
      if (existingQ) {
        root.querySelector('#hw-q-asset-input')?.addEventListener('change', async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const fd = new FormData();
          fd.append('file', file);
          try {
            await uploadWithProgress(`/api/homework/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(existingQ.id)}/assets`, fd);
            toast(`已上传附件 ${file.name}`);
            closeModal();
            await openPublish(hw.id);
          } catch (err) { toast(err.message); }
        });
        root.querySelectorAll('[data-del-q-asset]').forEach((b) => {
          b.onclick = async () => {
            await api(`/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(existingQ.id)}/assets/${encodeURIComponent(b.dataset.delQAsset)}`, { method: 'DELETE' });
            toast('已删除参考附件');
            closeModal();
            await openPublish(hw.id);
          };
        });
      }
      root.querySelector('#hw-q-save')?.addEventListener('click', async (e) => {
        const form = root.querySelector('#hw-q-form');
        if (!form.reportValidity()) return;
        const fd = new FormData(form);
        const customExtStr = String(fd.get('allowedExtensions') || '').trim();
        const config = {
          preset: String(fd.get('preset') || 'all'),
          allowedExtensions: customExtStr || undefined,
          maxFiles: Number(fd.get('maxFiles') || 10),
          requireNote: Boolean(form.querySelector('[name="requireNote"]')?.checked),
          gradingRubric: String(fd.get('gradingRubric') || ''),
        };

        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const payload = {
            type: 'file_upload',
            title: String(fd.get('title') || '').trim(),
            prompt: String(fd.get('prompt') || ''),
            points: Number(fd.get('points') || 0),
            required: Boolean(form.querySelector('[name="required"]')?.checked),
            config,
          };
          if (existingQ) {
            await api(`/${encodeURIComponent(hw.id)}/questions/${encodeURIComponent(existingQ.id)}`, { method: 'PATCH', data: payload });
            toast('交付项已更新');
          } else {
            await api(`/${encodeURIComponent(hw.id)}/questions`, { method: 'POST', data: payload });
            toast('已添加文件交付项');
          }
          closeModal();
          await openPublish(hw.id);
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      });
    },
  });
}
