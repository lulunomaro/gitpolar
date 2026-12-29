// Both repository presets use this dialog. The commit is made in the displayed destination.
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) {
    const gb = value / 1024 ** 3;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(2)} GB`;
  }
  if (value >= 1024 ** 2) {
    const mb = value / 1024 ** 2;
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

function uploadWithProgress(url, formData, { onProgress, onUploadDone, onCreateXhr } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    onCreateXhr?.(xhr);
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total);
    };
    xhr.upload.onload = () => onUploadDone?.();
    xhr.onload = () => {
      let payload = {};
      try { payload = xhr.responseText ? JSON.parse(xhr.responseText) : {}; } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(payload);
      else reject(new Error(payload.error || `上传失败（${xhr.status}）`));
    };
    xhr.onerror = () => reject(new Error('网络连接中断，文件上传未完成，请重试。'));
    xhr.onabort = () => reject(new Error('已取消上传。'));
    xhr.send(formData);
  });
}

export async function showUpload({repo, branch, directory, expectedHead, propose, limits, api,
  openDialog, dialog, escape, repoHref, refresh, notify}) {
  const maxFiles = limits?.files || 10;
  const maxFileBytes = limits?.fileBytes || 5 * 1024 ** 3;
  const maxTotalBytes = limits?.totalBytes || maxFileBytes;
  const limitHint = maxFileBytes === maxTotalBytes
    ? `单次最多 ${maxFiles} 个文件，单文件及总大小上限 ${formatBytes(maxFileBytes)}。`
    : `单次最多 ${maxFiles} 个文件，单文件上限 ${formatBytes(maxFileBytes)}，总大小上限 ${formatBytes(maxTotalBytes)}。`;
  openDialog(propose ? '上传文件并提 PR' : '上传文件', `<form id="repository-upload-form">
    <p class="dialog-note" data-destination aria-live="polite"></p>
    <p class="dialog-note">${escape(limitHint)}</p>
    <label class="field">目标目录<input name="directory" value="${escape(directory)}" placeholder="仓库根目录" maxlength="1024"></label>
    <label class="field">选择文件<input type="file" name="files" multiple required></label>
    <label class="field">${propose ? '提交说明 / PR 标题' : '提交说明'}<input name="message" required maxlength="${propose ? 160 : 300}" placeholder="说明本次更改"></label>
    <p data-status role="status"></p><p class="field-error" role="alert" hidden></p>
    <div class="dialog-actions"><button class="button" type="button" data-action="close">关闭</button>
    <button class="button primary" type="submit" disabled>${propose ? '提交并发起 PR' : '提交文件'}</button></div></form>`);
  const form = dialog.querySelector('#repository-upload-form');
  const status = form.querySelector('[data-status]'), error = form.querySelector('[role=alert]');
  const destination = form.querySelector('[data-destination]'), submit = form.querySelector('[type=submit]');
  const {files, message} = form.elements;
  let target = propose ? null : {name:repo.name, branch, expectedHead};
  let saved;
  let activeXhr = null;
  const onDialogClose = () => {
    if (activeXhr) {
      activeXhr.abort();
      activeXhr = null;
    }
  };
  dialog.addEventListener('close', onDialogClose, { once: true });
  destination.textContent = `${repo.name} / ${branch}`;
  submit.disabled = false;
  files.addEventListener('change', () => {
    if (!message.value.trim() && files.files.length) message.value = `上传 ${files.files[0].name}${files.files.length > 1 ? ` 等 ${files.files.length} 个文件` : ''}`.slice(0,message.maxLength);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    error.hidden = true;
    const dir = form.elements.directory.value;
    try {
      if (!saved) {
        const selected = [...files.files];
        const totalSelectedBytes = selected.reduce((n, f) => n + f.size, 0);
        if (!selected.length || selected.length > maxFiles) {
          throw Error(`请一次选择 1–${maxFiles} 个文件。`);
        }
        if (selected.some(f => f.size > maxFileBytes) || totalSelectedBytes > maxTotalBytes) {
          throw Error(`所选文件超出网页上传限制（当前 ${formatBytes(totalSelectedBytes)}，上限 ${formatBytes(maxTotalBytes)}），请分批提交或使用 Git LFS。`);
        }
        const title = message.value.trim();
        if (!title || title.length > message.maxLength) throw Error('请填写有效的提交说明。');
        if (new Set(selected.map(f => f.name)).size !== selected.length) throw Error('本次选择的文件重名。');
        const byteLength = text => new TextEncoder().encode(text).length;
        for (const file of selected) {
          const path = dir ? `${dir}/${file.name}` : file.name;
          if (/[\\\x00-\x1f\x7f]/.test(path) || byteLength(path) > 1024 ||
              path.split('/').some(p => !p || ['.','..','.git'].includes(p.toLowerCase()) || byteLength(p) > 255)) throw Error('仓库文件路径无效。');
        }
        const data = new FormData(form);
        for (const input of form.querySelectorAll('input')) input.disabled = true;
        if (!target) {
          status.textContent = '正在准备你的派生仓库和投稿分支…';
          target = await api(`repos/${encodeURIComponent(repo.name)}/forks`, {method:'POST',body:{mode:'contribution',base:branch,expectedHead}});
          destination.textContent = `${target.name} / ${target.branch} → ${repo.name} / ${branch}`;
        }
        data.set('branch', target.branch); data.set('expectedHead', target.expectedHead);
        status.textContent = '正在上传文件…';
        saved = await uploadWithProgress(`/api/repos/${encodeURIComponent(target.name)}/uploads`, data, {
          onCreateXhr: xhr => { activeXhr = xhr; },
          onProgress: (loaded, total) => {
            const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
            status.textContent = `正在上传文件… ${pct}%（${formatBytes(loaded)} / ${formatBytes(total)}）`;
          },
          onUploadDone: () => {
            status.textContent = '文件已上传完成，正在写入仓库并生成提交…';
          },
        });
        activeXhr = null;
      }
      let link = repoHref(target.name,'code',target.branch,dir), notice = `已提交 ${saved.paths.length} 个文件 · ${saved.oid.slice(0,7)}`;
      if (propose) {
        status.textContent = `文件已提交 ${saved.oid.slice(0,7)}，正在打开 PR…`;
        const pull = await api(`repos/${encodeURIComponent(repo.name)}/pulls`, {method:'POST',body:{
          title:message.value.trim(), source:target.name, base:branch, head:target.branch, expectedHead:saved.oid, reuse:true
        }});
        link = repoHref(repo.name,'pulls')+'/'+pull.number;
        notice = `文件已提交到 ${target.name}，PR #${pull.number} 等待评审。`;
      }
      await refresh();
      if (dialog.open && form.isConnected) dialog.close();
      location.hash = link;
      notify(notice);
    } catch (e) {
      activeXhr = null;
      status.textContent = '';
      error.textContent = e.message;
      error.hidden = false;
      if (saved && propose) {
        const link = document.createElement('a');
        link.textContent = `查看已保存的提交 ${saved.oid.slice(0,7)}`;
        link.href = repoHref(target.name,'code',saved.oid,dir);
        link.onclick = () => dialog.close();
        status.append(link);
        submit.textContent = '继续打开 PR';
      }
    } finally {
      activeXhr = null;
      submit.disabled = false;
      if (!saved) for (const input of form.querySelectorAll('input')) input.disabled = false;
    }
  });
}
