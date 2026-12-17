import { $, el, icon, button, media, empty, request } from './ui.js';
import { photoQueue } from './upload-queue.js';

const labels = { open: '待审核', merged: '已合并', closed: '已关闭' };
const stateBadge = (state) => el('span', 'pr-state ' + state, labels[state]);
const localDay = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
// getRandomValues also works on an HTTP LAN origin.
const requestKey = () =>
  [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const marks = (mark) => [`${mark.rating} 星`, ...mark.tags].join(' · ');
export function setupPulls({ api, getRepo, getActivity, afterChange }) {
  const endpoint = api + '/pulls',
    compose = $('compose'),
    review = $('review'),
    form = $('proposal-form'),
    queue = photoQueue(endpoint + '/uploads'),
    submit = $('submit-pr'),
    submitLabel = submit.textContent;
  let draft = null,
    editing = null,
    expected = '',
    busy = false,
    previousPayload = '',
    key = '',
    reviewToken = 0,
    deciding = false,
    tab = 'open';
  const notify = (message, isError = false) => {
    const s = $('compose-status');
    s.textContent = message;
    s.classList.toggle('error', isError);
  };
  compose.addEventListener('cancel', (e) => {
    if (busy) e.preventDefault();
  });
  const draftFields = ['target-activity', 'activity-name', 'activity-date', 'pr-title', 'pr-description'];
  compose.addEventListener('close', () => {
    if (editing) return;
    draft = queue.length ? {
      fields: draftFields.map(id => $(id).value), expected, previousPayload, key, label: submit.textContent,
      status: $('compose-status').textContent, error: $('compose-status').classList.contains('error'),
    } : null;
  });
  review.addEventListener('cancel', (e) => {
    if (deciding) e.preventDefault();
  });
  let reviewClearTimer = null;
  review.addEventListener('close', () => {
    reviewToken++;
    clearTimeout(reviewClearTimer);
    reviewClearTimer = setTimeout(() => { if (!review.open) $('review-content').replaceChildren(); }, 240);
  });
  function addFiles(files) {
    const warning = queue.add(files);
    if (warning) notify(warning, true);
  }
  function activityFields() {
    const isNew = !editing && $('target-activity').value === 'new';
    $('new-fields').hidden = !isNew;
    for (const id of ['activity-name', 'activity-date']) {
      $(id).required = isNew;
      $(id).disabled = !isNew || busy;
    }
  }
  function begin(edits, summary, files) {
    if (compose.open || !getRepo() || getRepo().ref !== 'main') return;
    form.reset();
    submit.textContent = submitLabel;
    editing = edits;
    expected = getRepo().oid;
    previousPayload = '';
    key = '';
    notify('');
    $('compose-title').textContent = edits ? '提交整理合并请求' : '照片投稿';
    $('upload-fields').hidden = !!edits;
    $('target-activity').disabled = !!edits;
    $('edit-summary').hidden = !edits;
    $('edit-summary').textContent = summary;
    const activities = [...getRepo().albums].sort(
      (a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title, 'zh-CN')
    );
    $('target-activity').replaceChildren(
      new Option('新建活动…', 'new'),
      ...activities.map((a) => new Option(a.title + (a.date ? ' · ' + a.date : ''), a.id))
    );
    $('target-activity').value = getActivity() || 'new';
    $('activity-date').value = localDay();
    if (!edits && draft) {
      draftFields.forEach((id, i) => { $(id).value = draft.fields[i]; });
      ({ expected, previousPayload, key } = draft);
      submit.textContent = draft.label;
      notify(draft.status || '已恢复本页的投稿草稿。', draft.error);
    }
    activityFields();
    if (edits) $('pr-title').value = `整理 ${edits.ids.length} 张照片的标注`;
    if (files.length) addFiles(files);
    if (!compose.open) compose.showModal();
    if (edits) $('pr-title').focus();
  }
  function upload(files = []) {
    begin(null, '', files);
  }
  function edit(edits, summary) {
    begin(edits, summary, []);
  }
  $('target-activity').onchange = activityFields;
  $('file-input').onchange = (e) => {
    addFiles([...e.target.files]);
    e.target.value = '';
  };
  const drop = $('drop');
  drop.ondragover = (e) => {
    e.preventDefault();
    drop.classList.add('drag');
  };
  drop.ondragleave = () => drop.classList.remove('drag');
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove('drag');
    addFiles([...e.dataTransfer.files]);
  };
  function lock(on) {
    busy = on;
    for (const node of form.querySelectorAll('input,button,textarea,select')) node.disabled = on;
    $('target-activity').disabled = on || !!editing;
    activityFields();
    queue.lock(on);
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!editing && !queue.length) {
      notify('请先选择照片。', true);
      return;
    }
    const input = {
      title: $('pr-title').value.trim(),
      description: $('pr-description').value.trim(),
      expectedHead: expected,
    };
    if (!input.title) {
      notify('请填写投稿标题。', true);
      return;
    }
    if (editing) input.edits = editing;
    else if ($('target-activity').value === 'new') {
      input.activityName = $('activity-name').value.trim();
      input.date = $('activity-date').value;
    } else input.activityId = $('target-activity').value;
    lock(true);
    let created;
    try {
      if (!editing) {
        submit.textContent = '正在上传…';
        notify('');
        const batch = await queue.send();
        if (batch.paused) {
          submit.textContent = '继续上传';
          notify('已暂停。已就绪的照片保留在本页，继续时从未完成的照片开始。');
          return;
        }
        if (batch.failed) {
          submit.textContent = '重试并提交';
          notify(`${batch.failed} 张上传失败。可以重试，或移除有问题的照片后提交。`, true);
          return;
        }
        input.uploads = batch.ids;
      }
      const fingerprint = JSON.stringify(input);
      if (fingerprint !== previousPayload) {
        previousPayload = fingerprint;
        key = requestKey();
      }
      submit.textContent = '正在提交…';
      notify('正在创建投稿分支…');
      created = await request(endpoint, { method: 'POST', body: { ...input, key } });
    } catch (err) {
      submit.textContent = submitLabel;
      notify(err.message, true);
      if (err.status === 409 && /main/.test(err.message) && !editing) {
        try {
          expected = (await request(api + '?ref=main')).oid;
          notify('主相册已有更新，已读取新版本。请核对活动后再点提交。', true);
        } catch {
          /* Retain the server error. */
        }
      }
    } finally {
      lock(false);
    }
    if (created) {
      if (!editing) { queue.clear(); draft = null; }
      compose.close();
      if (created.state === 'merged') tab = 'merged';
      await afterChange(created.state === 'merged');
      showReview(created.number);
    }
  };
  function list(root, prs, searching) {
    root.replaceChildren();
    const tabs = el('div', 'state-tabs');
    for (const status of ['open', 'merged', 'closed']) {
      const count = prs.filter((p) => p.state === status).length;
      const item = button(
        `${labels[status]} ${count}`,
        () => {
          tab = status;
          list(root, prs, searching);
        },
        'filter'
      );
      item.setAttribute('aria-pressed', String(status === tab));
      tabs.append(item);
    }
    root.append(tabs);
    const entries = prs.filter((p) => p.state === tab);
    if (!entries.length) {
      const box = el('div');
      empty(box, 'pull', searching ? '没有匹配的投稿' : '暂无' + labels[tab] + '的投稿');
      root.append(box);
    }
    for (const p of entries) {
      const row = button('', () => showReview(p.number), 'pr-row', 'pull'),
        caption = el('span');
      caption.append(
        el('strong', '', p.title),
        el(
          'small',
          '',
          `#${p.number} · ${p.author} · ${p.createdAt.slice(0, 10)} · 新增 ${p.added} / 整理 ${p.edited}`
        )
      );
      row.append(caption, stateBadge(p.state));
      root.append(row);
    }
  }
  async function showReview(number) {
    clearTimeout(reviewClearTimer);
    const token = ++reviewToken;
    if (!review.open) review.showModal();
    $('review-title').textContent = `相册投稿 #${number}`;
    const root = $('review-content');
    root.textContent = '正在读取投稿…';
    try {
      const pr = await request(endpoint + '/' + number);
      if (token === reviewToken && review.open) renderReview(pr);
    } catch (err) {
      if (token === reviewToken && review.open)
        empty(
          root,
          'info',
          '无法读取投稿',
          err.message,
          button('重试', () => showReview(number))
        );
    }
  }
  function renderReview(pr) {
    const root = $('review-content');
    root.replaceChildren();
    $('review-title').textContent = `#${pr.number} ${pr.title}`;
    const state = el('div', 'state-line');
    state.append(
      stateBadge(pr.state),
      el('span', '', pr.author + ' · ' + pr.createdAt.slice(0, 10)),
      el('span', '', `新增 ${pr.added} · 整理 ${pr.edited}`)
    );
    root.append(state);
    if (pr.activity) root.append(el('p', 'muted', '活动 · ' + pr.activity));
    if (pr.description) root.append(el('p', 'note', pr.description));
    const group = el('div', 'section'),
      indexLabel = el('span', 'mono'),
      preview = el('div'),
      paging = el('div', 'review-paging');
    let index = 0;
    const prev = button(
        '上一张',
        () => {
          index--;
          photo();
        },
        'secondary',
        'left'
      ),
      next = button(
        '下一张',
        () => {
          index++;
          photo();
        },
        'secondary'
      );
    next.append(icon('right'));
    paging.append(prev, indexLabel, next);
    group.append(paging, preview);
    root.append(group);
    function photo() {
      const p = pr.photos[index];
      if (!p) return;
      indexLabel.textContent = `${index + 1} / ${pr.photos.length}`;
      prev.disabled = index === 0;
      next.disabled = index + 1 === pr.photos.length;
      const img = media(p.previewUrl, p.name);
      img.className = 'review-image';
      preview.replaceChildren(img, el('strong', '', p.name), el('p', 'muted', p.path));
      if (p.type === 'edit') {
        const diff = el('div', 'changes');
        for (const [label, value] of [
          ['修改前', p.before],
          ['修改后', p.after],
        ]) {
          const side = el('div');
          side.append(el('strong', '', label), el('p', '', marks(value)));
          diff.append(side);
        }
        preview.append(diff);
      }
    }
    photo();
    if (pr.reviewer)
      root.append(
        el('p', 'section muted', `${pr.reviewer} · ${labels[pr.state]} · ${pr.reviewedAt?.slice(0, 10) || ''}`)
      );
    if (pr.reason) root.append(el('p', 'note', '关闭原因 · ' + pr.reason));
    if (!pr.canReview && !pr.canClose) return;
    const actions = el('div', 'review-actions'),
      status = el('p', 'feedback'),
      reasonLabel = el('label', 'section', '关闭或撤回原因（可选）'),
      reason = el('textarea');
    reason.maxLength = 1000;
    reason.rows = 2;
    reasonLabel.append(reason);
    reasonLabel.hidden = true;
    const decision = async (action) => {
      if (deciding) return;
      deciding = true;
      for (const b of actions.children) b.disabled = true;
      review.querySelector('[data-dismiss]').disabled = true;
      status.textContent = '正在保存…';
      let updated;
      try {
        updated = await request(`${endpoint}/${pr.number}/${action}`, {
          method: 'POST',
          body: { expectedHead: pr.head, reason: reason.value.trim() },
        });
      } catch (err) {
        status.textContent = err.message;
        status.classList.add('error');
      } finally {
        deciding = false;
        review.querySelector('[data-dismiss]').disabled = false;
        for (const b of actions.children) b.disabled = false;
      }
      if (updated) {
        tab = 'open';
        renderReview(updated);
        await afterChange(updated.state === 'merged');
      }
    };
    if (pr.canReview) actions.append(button('合并到 main', () => decision('merge'), 'primary', 'check'));
    if (pr.canClose) {
      const close = button(pr.canReview ? '关闭投稿' : '撤回投稿', () => {
        if (reasonLabel.hidden) {
          reasonLabel.hidden = false;
          reason.focus();
          close.textContent = pr.canReview ? '确认关闭' : '确认撤回';
        } else decision('close');
      });
      actions.append(close);
    }
    root.append(reasonLabel, actions, status);
  }
  return { upload, edit, list, showReview };
}
